import { spawn, ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import pc from "picocolors";
import {
  ActionNormalizer,
  ActionSource,
  RiskAnalyzer,
  computeToolFingerprint,
  ExternalToolDefinition,
  ActionStartedEvent,
  ActionCompletedEvent,
  ActionFailedEvent,
  ActionBlockedEvent,
  PolicyEvaluatedEvent,
  ApprovalRequestedEvent,
  ApprovalResolvedEvent,
  ToolDiscoveredEvent,
  ToolChangedEvent,
  computeActionContextHash,
} from "@agent-monitor/core";

import {
  resolveSafeWorkspacePath,
  computePolicyPathAliases,
} from "@agent-monitor/agent";
import {
  McpProxyOptions,
  ToolGateway,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  MCP_METHOD_SECURITY_TABLE,
} from "../types.js";
import {
  JsonRpcStreamParser,
  serializeJsonRpc,
  createJsonRpcError,
  isJsonRpcRequest,
  isJsonRpcNotification,
  isJsonRpcResponse,
} from "./jsonrpc.js";
import { McpResultInspector } from "./inspector.js";
import { RateLimiter } from "./ratelimit.js";

interface PendingClientRequest {
  request: JsonRpcRequest;
  resolve: (res: JsonRpcResponse) => void;
  startTime: number;
  normalizedAction?: any;
  actionId?: string;
  isOutsideWorkspace?: boolean;
  isToolMutated?: boolean;
  timeoutTimer?: NodeJS.Timeout;
}

/** Limits memory use when a server never answers. The oldest entry is evicted first. */
const MAX_TIMED_OUT_REQUESTS = 100;

/**
 * Events:
 * - `exit` ({ code, signal }): the downstream MCP server process exited.
 */
export class McpStdioProxy extends EventEmitter implements ToolGateway {
  private options: McpProxyOptions;
  private childProcess: ChildProcess | null = null;
  private running = false;
  private clientParser = new JsonRpcStreamParser();
  private downstreamParser = new JsonRpcStreamParser();
  private rateLimiter: RateLimiter;
  /** Client request id (JSON-encoded) -> approval id, while waiting on a human. */
  private pendingApprovalByRequest = new Map<string, string>();
  /** tools/call and resources/read requests currently being handled. */
  private inFlightClientRequests = new Set<string>();
  /** In-flight requests the client cancelled: their responses are dropped. */
  private cancelledClientRequests = new Set<string>();

  private pendingClientRequests = new Map<string | number, PendingClientRequest>();
  /**
   * Audited requests that timed out. The client already has an error for them,
   * but the server may still finish the action, and that must be recorded.
   */
  private timedOutRequests = new Map<string | number, PendingClientRequest>();

  constructor(options: McpProxyOptions) {
    super();
    this.options = {
      agentId: "mcp-client",
      agentName: "MCP Client Agent",
      clientInputStream: process.stdin,
      clientOutputStream: process.stdout,
      logStream: process.stderr,
      requestTimeoutMs: 30000,
      ...options,
    };
    this.rateLimiter = new RateLimiter(this.options.rateLimitPerMinute || 120);
  }

  /**
   * Records an action.blocked event for a post-approval revalidation failure and
   * returns the MCP tool error, so every approved action has a recorded outcome.
   */
  private async blockAfterApproval(
    request: JsonRpcRequest,
    actionId: string,
    canonical: { kind: string; category: string; params: Record<string, any> },
    risk: any,
    matchedPolicies: string[],
    reason: string,
  ): Promise<JsonRpcResponse> {
    const ev: ActionBlockedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: Date.now(),
      type: "action.blocked",
      actionId,
      kind: canonical.kind as any,
      category: canonical.category as any,
      params: canonical.params,
      reason,
      risk,
      policy: {
        decision: "DENY",
        matchedPolicies: ["post-approval-revalidation", ...matchedPolicies],
        reason,
      },
    };
    await this.options.eventSink.emit(ev);
    return {
      jsonrpc: "2.0",
      id: request.id,
      result: { isError: true, content: [{ type: "text", text: reason }] },
    };
  }

  private generateId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
  }

  private log(message: string): void {
    if (this.options.logStream) {
      this.options.logStream.write(`${message}\n`);
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;

    this.log(
      pc.cyan(
        `[Agent Monitor Gateway] Spawning downstream MCP server: ${this.options.command} ${(this.options.args || []).join(" ")}`,
      ),
    );

    let workingDir = this.options.cwd || this.options.workspaceRoot;
    if (!workingDir || !fs.existsSync(workingDir)) {
      workingDir = process.cwd();
    }

    // Spawn downstream child process
    this.childProcess = spawn(this.options.command, this.options.args || [], {
      cwd: workingDir,
      env: { ...process.env, ...this.options.env },
      stdio: ["pipe", "pipe", "inherit"], // child stderr passes through to terminal stderr
    });

    const sourceId = `mcp:${this.options.serverName || this.options.command}`;
    try {
      this.options.repository.upsertMcpSource({
        sourceId,
        name: this.options.serverName || this.options.command,
        command: this.options.command,
        args: this.options.args || [],
        env: this.options.env,
        cwd: workingDir,
        status: "HEALTHY",
        pid: this.childProcess.pid || null,
      });
    } catch {}

    this.running = true;

    // 1. Listen for data from Client (stdin) -> clientParser
    this.options.clientInputStream?.on("data", (chunk) => {
      this.clientParser.write(chunk);
    });

    // MCP stdio shutdown: when the client closes our stdin, close the server's
    // stdin so it can exit cleanly, then force-stop if it does not.
    this.options.clientInputStream?.once("end", () => {
      const proc = this.childProcess;
      if (!proc) return;
      try {
        proc.stdin?.end();
      } catch {}
      const forceTimer = setTimeout(() => {
        this.stop().catch(() => {});
      }, 2000);
      forceTimer.unref?.();
      proc.once("exit", () => clearTimeout(forceTimer));
    });

    this.clientParser.on("message", (msg: JsonRpcMessage) => {
      this.handleClientMessage(msg).catch((err) => {
        this.log(
          pc.red(
            `[Gateway Error] Failed to handle client message: ${err.message}`,
          ),
        );
      });
    });

    this.clientParser.on("error", (err) => {
      this.log(
        pc.yellow(
          `[Gateway Warning] Malformed JSON-RPC from client: ${err.message}`,
        ),
      );
    });

    // 2. Listen for data from Downstream Server (stdout) -> downstreamParser
    this.childProcess.stdout?.on("data", (chunk) => {
      this.downstreamParser.write(chunk);
    });

    this.downstreamParser.on("message", (msg: JsonRpcMessage) => {
      this.handleDownstreamMessage(msg);
    });

    this.downstreamParser.on("error", (err) => {
      this.log(
        pc.yellow(
          `[Gateway Warning] Malformed JSON-RPC from downstream: ${err.message}`,
        ),
      );
    });

    // 3. Child process lifecycle
    this.childProcess.on("exit", (code, signal) => {
      this.log(
        pc.dim(
          `[Gateway] Downstream MCP process exited (code=${code}, signal=${signal})`,
        ),
      );
      this.running = false;
      try {
        this.options.repository.recordSourceHealth(sourceId, {
          crashed: code !== 0 && code !== null,
        });
      } catch {}
      for (const [id, pending] of this.pendingClientRequests.entries()) {
        if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
        pending.resolve(
          createJsonRpcError(
            id,
            -32000,
            `Downstream MCP server process exited (code=${code}, signal=${signal})`,
          ),
        );
      }
      this.pendingClientRequests.clear();
      this.emit("exit", { code, signal });
    });

    this.childProcess.on("error", (err) => {
      this.log(
        pc.red(
          `[Gateway Error] Downstream child process error: ${err.message}`,
        ),
      );
      try {
        this.options.repository.recordSourceHealth(sourceId, {
          failed: true,
        });
      } catch {}
      for (const [id, pending] of this.pendingClientRequests.entries()) {
        if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
        pending.resolve(
          createJsonRpcError(
            id,
            -32000,
            `Downstream MCP server process error: ${err.message}`,
          ),
        );
      }
      this.pendingClientRequests.clear();
    });
  }

  async stop(): Promise<void> {
    if (!this.running || !this.childProcess) return;

    this.running = false;
    const proc = this.childProcess;
    this.childProcess = null;

    try {
      proc.stdin?.destroy();
      proc.stdout?.destroy();
    } catch {}

    for (const [id, pending] of this.pendingClientRequests.entries()) {
      pending.resolve(
        createJsonRpcError(id, -32000, "Downstream MCP server proxy stopped"),
      );
    }
    this.pendingClientRequests.clear();

    return new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(killTimer);
          resolve();
        }
      };

      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        done();
      }, 1000);

      proc.once("exit", done);

      try {
        proc.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Client Request Interception Pipeline
  // ─────────────────────────────────────────────────────────────

  private async handleClientMessage(msg: any): Promise<void> {
    // 1. JSON-RPC Batch handling (VULN-01 fix)
    if (Array.isArray(msg)) {
      if (msg.length === 0) {
        this.sendToClient(
          createJsonRpcError(null, -32600, "Invalid Request: empty batch"),
        );
        return;
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of msg) {
        const res = await this.handleSingleClientMessage(item);
        if (res && !this.consumeCancelledResponse(res)) {
          responses.push(res);
        }
      }
      if (responses.length > 0) {
        this.sendToClient(responses as any);
      }
      return;
    }

    // 2. Single JSON-RPC message handling
    const res = await this.handleSingleClientMessage(msg);
    if (res && !this.consumeCancelledResponse(res)) {
      this.sendToClient(res);
    }
  }

  private requestKey(id: unknown): string {
    return JSON.stringify(id ?? null);
  }

  /**
   * MCP: after `notifications/cancelled`, the receiver should not send a
   * response for that request. Returns true when `res` must be dropped.
   */
  private consumeCancelledResponse(res: JsonRpcResponse): boolean {
    const key = this.requestKey((res as any).id);
    this.inFlightClientRequests.delete(key);
    return this.cancelledClientRequests.delete(key);
  }

  /**
   * Handles `notifications/cancelled` from the client. If the request is
   * waiting for human approval, the approval is resolved as denied so the
   * action can never execute after the client has given up on it (for
   * example when the client's request timeout fires before the operator
   * answers).
   */
  private handleClientCancellation(requestId: unknown): void {
    const key = this.requestKey(requestId);
    if (!this.inFlightClientRequests.has(key)) return;
    this.cancelledClientRequests.add(key);
    const approvalId = this.pendingApprovalByRequest.get(key);
    if (approvalId && this.options.approvalManager) {
      this.log(
        pc.yellow(
          `[Gateway] Client cancelled request ${key} while awaiting approval ${approvalId}; denying it.`,
        ),
      );
      this.options.approvalManager.resolve(approvalId, "denied", "client-cancelled");
    }
  }

  private async waitForApprovalOrCancellation(
    requestId: unknown,
    approvalId: string,
  ): Promise<{ decision: "approved" | "denied" | "expired"; resolvedBy?: string }> {
    const key = this.requestKey(requestId);
    this.pendingApprovalByRequest.set(key, approvalId);
    try {
      return await this.options.approvalManager!.waitForResolution(approvalId);
    } finally {
      this.pendingApprovalByRequest.delete(key);
    }
  }

  private async handleSingleClientMessage(
    msg: any,
  ): Promise<JsonRpcResponse | null> {
    if (!msg || typeof msg !== "object") {
      return createJsonRpcError(
        null,
        -32600,
        "Invalid Request: message must be an object",
      );
    }

    if (msg.method === "notifications/cancelled") {
      this.handleClientCancellation(msg.params?.requestId);
      // Fall through: the notification is still forwarded downstream.
    }

    // Rate Limiting for actionable requests (tools/call, resources/read)
    if (msg.method === "tools/call" || msg.method === "resources/read") {
      if (msg.id !== undefined && msg.id !== null) {
        this.inFlightClientRequests.add(this.requestKey(msg.id));
      }
      if (!this.rateLimiter.isAllowed(this.options.sessionId)) {
        this.log(
          pc.yellow(
            `[Gateway Warning] Rate limit exceeded for session: ${this.options.sessionId}`,
          ),
        );
        return createJsonRpcError(
          msg.id ?? null,
          -32000,
          "Rate limit exceeded: maximum requests per minute reached for this session",
        );
      }
    }

    // A. Intercept tools/call
    if (msg.method === "tools/call") {
      // Notification on tools/call is forbidden in MCP (an 'id' is required)
      if (msg.id === undefined || msg.id === null) {
        return createJsonRpcError(
          null,
          -32600,
          "Invalid Request: 'tools/call' cannot be invoked as a notification. An 'id' is required.",
        );
      }
      return await this.interceptToolCall(msg as JsonRpcRequest);
    }

    // B. Intercept resources/read (FINDING-01 Fix: Resource Read Control Plane Interception)
    if (msg.method === "resources/read") {
      if (msg.id === undefined || msg.id === null) {
        return createJsonRpcError(
          null,
          -32600,
          "Invalid Request: 'resources/read' cannot be invoked as a notification. An 'id' is required.",
        );
      }
      return await this.interceptResourceRead(msg as JsonRpcRequest);
    }

    // C. Notifications (no response expected)
    if (isJsonRpcNotification(msg)) {
      this.forwardToDownstream(msg);
      return null;
    }

    // D. Not a request (e.g. response or invalid frame)
    if (!isJsonRpcRequest(msg)) {
      this.forwardToDownstream(msg);
      return null;
    }

    const request = msg as JsonRpcRequest;

    // E. Intercept tools/list (for tool discovery and fingerprinting)
    if (request.method === "tools/list") {
      return this.forwardWithCorrelation(request);
    }

    // F. Safe MCP discovery/lifecycle methods
    const classification = MCP_METHOD_SECURITY_TABLE[request.method];
    if (classification && classification.safePassthrough) {
      return this.forwardWithCorrelation(request);
    }

    // G. Fail closed on unsupported or unclassified requests
    if (!classification) {
      this.log(
        pc.yellow(
          `[Agent Monitor Warning] Blocked unclassified MCP method '${request.method}' to enforce security boundary.`,
        ),
      );
      return createJsonRpcError(
        request.id,
        -32601,
        `Method not supported or blocked by security control: ${request.method}`,
      );
    }

    return this.forwardWithCorrelation(request);
  }

  private startRequestTimeout(id: string | number): NodeJS.Timeout | undefined {
    const timeoutMs = this.options.requestTimeoutMs || 30000;
    if (timeoutMs <= 0) return undefined;
    return setTimeout(() => {
      const pending = this.pendingClientRequests.get(id);
      if (!pending) return;
      this.pendingClientRequests.delete(id);
      if (pending.actionId) {
        this.timedOutRequests.set(id, pending);
        if (this.timedOutRequests.size > MAX_TIMED_OUT_REQUESTS) {
          this.timedOutRequests.delete(this.timedOutRequests.keys().next().value!);
        }
      }
      pending.resolve(
        createJsonRpcError(id, -32000, `Request timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
  }

  private forwardWithCorrelation(
    request: JsonRpcRequest,
  ): Promise<JsonRpcResponse> {
    return new Promise<JsonRpcResponse>((resolve) => {
      this.pendingClientRequests.set(request.id, {
        request,
        resolve,
        startTime: Date.now(),
        timeoutTimer: this.startRequestTimeout(request.id),
      });
      this.forwardToDownstream(request);
    });
  }

  private forwardToDownstream(msg: JsonRpcMessage): void {
    if (
      !this.childProcess ||
      !this.childProcess.stdin ||
      !this.childProcess.stdin.writable
    ) {
      if (isJsonRpcRequest(msg)) {
        const pending = this.pendingClientRequests.get(msg.id);
        const err = createJsonRpcError(
          msg.id,
          -32000,
          "Downstream MCP server process is unavailable",
        );
        if (pending) {
          this.pendingClientRequests.delete(msg.id);
          pending.resolve(err);
        } else {
          this.sendToClient(err);
        }
      }
      return;
    }

    const serialized = serializeJsonRpc(msg, false);
    this.childProcess.stdin.write(serialized);
  }

  private sendToClient(msg: JsonRpcMessage | JsonRpcMessage[]): void {
    if (
      !this.options.clientOutputStream ||
      !this.options.clientOutputStream.writable
    ) {
      return;
    }
    const serialized = serializeJsonRpc(msg as any, false);
    this.options.clientOutputStream.write(serialized);
  }

  /**
   * Checks workspace containment for every target path and collects the policy
   * path aliases (decoded / resolved / symlink-resolved forms) for all of them.
   * An empty path on a file action is treated as outside (fail-closed).
   */
  private checkTargetPaths(
    extracted: string[] | undefined,
    primaryPath: unknown,
  ): { isOutsideWorkspace: boolean; targetPaths: string[] } {
    const paths = new Set<string>(extracted || []);
    if (typeof primaryPath === "string") paths.add(primaryPath);

    let isOutsideWorkspace = false;
    const aliases = new Set<string>();
    for (const p of paths) {
      if (resolveSafeWorkspacePath(p, this.options.workspaceRoot).isOutsideWorkspace) {
        isOutsideWorkspace = true;
      }
      for (const alias of computePolicyPathAliases(p, this.options.workspaceRoot)) {
        aliases.add(alias);
      }
    }
    return { isOutsideWorkspace, targetPaths: Array.from(aliases) };
  }

  // ─────────────────────────────────────────────────────────────
  // Core Tool Call Interception (Deterministic Policy + Kill Switch)
  // ─────────────────────────────────────────────────────────────

  private async interceptToolCall(
    request: JsonRpcRequest,
  ): Promise<JsonRpcResponse> {
    const rawParams = request.params || {};
    const toolName = String(rawParams.name || "unknown");
    const toolArgs = rawParams.arguments || {};
    // 0. Payload Size Bounding (1MB limit)
    const serializedArgs = JSON.stringify(toolArgs);
    if (Buffer.byteLength(serializedArgs, "utf8") > 1024 * 1024) {
      return createJsonRpcError(
        request.id,
        -32602,
        "Tool arguments exceed maximum allowed payload size of 1MB",
      );
    }
    const actionId = this.generateId("act");
    const startTime = Date.now();

    const actionSource: ActionSource = {
      type: "mcp",
      server: this.options.serverName || this.options.command,
      transport: "stdio",
      toolName,
    };

    // 1. Authoritative Kill Switch Check (Zero-Bypass Circuit Breaker)
    if (this.options.repository.isKillSwitchActive(this.options.sessionId)) {
      const blockedEvent: ActionBlockedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId,
        kind: toolName,
        category: "custom",
        params: toolArgs,
        reason: "Execution blocked: Session was killed by operator kill switch",
        risk: {
          level: "CRITICAL",
          score: 100,
          flags: [
            {
              ruleId: "KILL_SWITCH_ACTIVE",
              description: "Session killed by operator kill switch",
              severity: "CRITICAL",
              scoreImpact: 100,
            },
          ],
        },
        policy: {
          decision: "DENY",
          matchedPolicies: ["authoritative-kill-switch"],
          reason: "Session killed by operator",
        },
      };

      await this.options.eventSink.emit(blockedEvent);

      // Return standard MCP tool error result (isError: true) without invoking downstream
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Execution blocked: Session was killed by operator kill switch",
            },
          ],
        },
      };
    }

    // 1b. Authoritative Source Quarantine Check
    const sourceId = `mcp:${this.options.serverName || this.options.command}`;
    if (this.options.repository.isSourceQuarantined(sourceId)) {
      const blockedEvent: ActionBlockedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId,
        kind: toolName,
        category: "custom",
        params: toolArgs,
        reason: `Execution blocked: Source '${sourceId}' is quarantined by security operator`,
        risk: {
          level: "CRITICAL",
          score: 100,
          flags: [
            {
              ruleId: "SOURCE_QUARANTINED",
              description: `MCP source '${sourceId}' is in quarantined state`,
              severity: "CRITICAL",
              scoreImpact: 100,
            },
          ],
        },
        policy: {
          decision: "DENY",
          matchedPolicies: ["source-quarantined"],
          reason: `Source '${sourceId}' is quarantined`,
        },
      };

      await this.options.eventSink.emit(blockedEvent);

      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Execution blocked: MCP source '${sourceId}' is quarantined by security operator`,
            },
          ],
        },
      };
    }

    // 2. Action Normalization
    const canonical = ActionNormalizer.normalize(
      toolName,
      toolArgs,
      actionSource,
    );

    // 3. Behavioral Sequence Evaluation
    let hasPriorSensitiveRead = false;
    let hasPriorWorkspaceWrite = false;
    let bMatches: any[] = [];
    if (this.options.behavioralEngine) {
      const bCtx = this.options.behavioralEngine.getContext(
        this.options.sessionId,
      );
      hasPriorSensitiveRead = bCtx.sensitiveReads.length > 0;
      hasPriorWorkspaceWrite = bCtx.workspaceWrites.length > 0;

      bMatches = this.options.behavioralEngine.evaluate(
        this.options.sessionId,
        {
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
        },
      );

      for (const match of bMatches) {
        this.options.repository.recordBehavioralMatch({
          id: this.generateId("bm"),
          sessionId: this.options.sessionId,
          ruleId: match.ruleId,
          name: match.name,
          severity: match.severity,
          reason: match.reason,
          triggeringActionId: actionId,
          priorActionIds: match.priorActionIds,
          createdAt: Date.now(),
        });

        await this.options.eventSink.emit({
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "behavioral.match",
          match,
        } as any);
      }
    }

    // 4. Deterministic Risk Assessment & Workspace Boundary Check
    // 4. Deterministic Risk Assessment & Workspace Boundary Check & Rug-Pull Check
    // Contain EVERY path-like argument (e.g. move_file.source AND .destination,
    // read_multiple_files.paths[]), and give the policy engine every alias.
    const { isOutsideWorkspace, targetPaths } = this.checkTargetPaths(
      canonical.targetPaths,
      canonical.params?.path,
    );

    const source = `mcp:${this.options.serverName || this.options.command}`;
    const isToolMutated = this.options.repository.isToolMutated(
      this.options.sessionId,
      toolName,
      source,
    );

    const riskAnalyzer = this.options.riskAnalyzer || new RiskAnalyzer();
    const risk = riskAnalyzer.analyze(canonical.kind, canonical.params, {
      isOutsideWorkspace,
      isToolMutated,
    });

    // 5. Deterministic Policy Evaluation
    const policyEval = this.options.policyEngine.evaluate(
      {
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        risk,
        targetPaths,
      },
      {
        workspaceRoot: this.options.workspaceRoot,
        agentId: this.options.agentId,
        isOutsideWorkspace,
        isToolMutated,
        hasPriorSensitiveRead,
        hasPriorWorkspaceWrite,
        source: `mcp:${actionSource.server || "default"}`,
      },
    );

    // 5.1 Doom-Loop Protection: Escalate repeated identical actions to ASK
    const loopMatch = bMatches.find(
      (m) => m.ruleId === "SEC_REPETITIVE_FAILURE_LOOP",
    );
    if (loopMatch && policyEval.decision === "ALLOW") {
      policyEval.decision = "ASK";
      policyEval.reason = `[Doom-Loop Guardrail] ${loopMatch.reason}`;
    }

    // 6. Emit policy.evaluated Event
    const policyEv: PolicyEvaluatedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: Date.now(),
      type: "policy.evaluated",
      actionId,
      decision: policyEval.decision,
      matchedPolicies: policyEval.matchedPolicies,
      specificity: policyEval.specificity,
      reason: policyEval.reason,
    };
    await this.options.eventSink.emit(policyEv);

    // 7. Policy Decision: DENY
    if (policyEval.decision === "DENY") {
      const blockedEv: ActionBlockedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId,
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        reason: `Blocked by security policy: ${policyEval.reason}`,
        risk,
        policy: {
          decision: "DENY",
          matchedPolicies: policyEval.matchedPolicies,
          reason: policyEval.reason,
        },
      };
      await this.options.eventSink.emit(blockedEv);

      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Security Violation: Action '${toolName}' (${canonical.kind}) was blocked by policy: ${policyEval.reason}`,
            },
          ],
        },
      };
    }

    // 8. Policy Decision: ASK (Human Approval)
    if (policyEval.decision === "ASK") {
      if (!this.options.approvalManager) {
        // No approval manager -> auto-deny for safety
        const blockedEv: ActionBlockedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "action.blocked",
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
          reason:
            "Action requires approval, but approval manager is not configured",
          risk,
        };
        await this.options.eventSink.emit(blockedEv);

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: "Action requires human approval, but no approval manager is active",
              },
            ],
          },
        };
      }

      const approvalId = this.generateId("app");
      // Bind the approval to the revision this decision was made under (not a
      // later read, which could already reflect a concurrent policy change).
      const initialPolicyVersion =
        policyEval.policyVersion ?? this.options.policyEngine.getVersion?.() ?? 1;
      const timeoutMs = this.options.policyEngine.getTimeoutMs?.() ?? 300000;
      const expiresAt = Date.now() + timeoutMs;
      const actionContextHash = computeActionContextHash({
        sessionId: this.options.sessionId,
        actionKind: canonical.kind,
        params: canonical.params,
        source: sourceId,
        policyVersion: initialPolicyVersion,
        riskScore: risk.score,
      });

      const approvalReq = {
        id: approvalId,
        actionId,
        sessionId: this.options.sessionId,
        actionKind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        risk,
        reason: policyEval.reason,
        matchedPolicies: policyEval.matchedPolicies,
        status: "pending" as const,
        createdAt: Date.now(),
        policyVersion: initialPolicyVersion,
        expiresAt,
        actionContextHash,
      };

      const requestedEv: ApprovalRequestedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "approval.requested",
        approvalId,
        actionId,
        actionKind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        risk,
        reason: policyEval.reason,
        matchedPolicies: policyEval.matchedPolicies,
      };
      await this.options.eventSink.emit(requestedEv);

      await this.options.approvalManager.createApproval(approvalReq);
      const resolution = await this.waitForApprovalOrCancellation(
        request.id,
        approvalId,
      );

      const resolvedEv: ApprovalResolvedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "approval.resolved",
        approvalId,
        actionId,
        decision: resolution.decision,
        resolvedBy: resolution.resolvedBy,
      };
      await this.options.eventSink.emit(resolvedEv);

      if (resolution.decision !== "approved") {
        const blockedEv: ActionBlockedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "action.blocked",
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
          reason:
            resolution.decision === "expired"
              ? "Approval request timed out"
              : resolution.resolvedBy === "client-cancelled"
                ? "Request cancelled by the MCP client before approval"
                : "Approval denied by operator",
          risk,
        };
        await this.options.eventSink.emit(blockedEv);

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `Policy Error: Action '${toolName}' was ${resolution.decision === "expired" ? "timed out" : "denied by user"}`,
              },
            ],
          },
        };
      }

      // POST-APPROVAL COMPREHENSIVE SECURITY REVALIDATION
      if (Date.now() > expiresAt) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          "Execution blocked: Approval request expired prior to execution");
      }

      if (this.options.repository.isKillSwitchActive(this.options.sessionId)) {
        const raceBlockedEv: ActionBlockedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "action.blocked",
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
          reason:
            "Execution blocked: Session was killed by operator while approval was pending",
          risk: {
            level: "CRITICAL",
            score: 100,
            flags: [
              {
                ruleId: "KILL_SWITCH_ACTIVE",
                description:
                  "Session killed by operator kill switch during approval wait",
                severity: "CRITICAL",
                scoreImpact: 100,
              },
            ],
          },
          policy: {
            decision: "DENY",
            matchedPolicies: ["authoritative-kill-switch"],
            reason: "Session killed by operator during approval wait",
          },
        };
        await this.options.eventSink.emit(raceBlockedEv);

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: "Execution blocked: Session was killed by operator while approval was pending",
              },
            ],
          },
        };
      }

      if (this.options.repository.isSourceQuarantined(sourceId)) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          `Execution blocked: Source '${sourceId}' was quarantined prior to execution`);
      }

      const currentPolicyVersion =
        this.options.policyEngine.getVersion?.() ?? 1;
      if (currentPolicyVersion !== initialPolicyVersion) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          `Execution blocked: Policy version changed (v${initialPolicyVersion} -> v${currentPolicyVersion}) while approval was pending; action must be re-evaluated`);
      }

      const recomputedHash = computeActionContextHash({
        sessionId: this.options.sessionId,
        actionKind: canonical.kind,
        params: canonical.params,
        source: sourceId,
        policyVersion: currentPolicyVersion,
        riskScore: risk.score,
      });
      if (recomputedHash !== actionContextHash) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          "Security Violation: Action context hash mismatch between approval and execution");
      }
    }

    // 9. ALLOW or Approved -> Forward to Downstream Server
    const startedEv: ActionStartedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: startTime,
      type: "action.started",
      actionId,
      kind: canonical.kind,
      category: canonical.category,
      params: canonical.params,
      risk,
    };
    await this.options.eventSink.emit(startedEv);

    // Save correlation context for downstream response handling
    return new Promise<JsonRpcResponse>((resolve) => {
      this.pendingClientRequests.set(request.id, {
        request,
        resolve,
        startTime,
        normalizedAction: canonical,
        actionId,
        isOutsideWorkspace,
        isToolMutated,
        timeoutTimer: this.startRequestTimeout(request.id),
      });

      this.forwardToDownstream(request);
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Downstream Server Response Handling
  // ─────────────────────────────────────────────────────────────

  private handleDownstreamMessage(msg: any): void {
    if (Array.isArray(msg)) {
      for (const item of msg) {
        this.handleSingleDownstreamMessage(item);
      }
      return;
    }
    this.handleSingleDownstreamMessage(msg);
  }

  private handleSingleDownstreamMessage(msg: JsonRpcMessage): void {
    // If it's a notification from downstream, forward to client
    if (isJsonRpcNotification(msg)) {
      this.sendToClient(msg);
      return;
    }

    if (!isJsonRpcResponse(msg)) {
      // Requests from the server (such as roots/list) go to the client. Any
      // other frame is malformed and could carry an uninspected result.
      if (isJsonRpcRequest(msg)) {
        this.sendToClient(msg);
      } else {
        this.logDroppedMessage((msg as any)?.id, "it is not a valid JSON-RPC message");
      }
      return;
    }

    const response = msg as JsonRpcResponse;
    const pending =
      response.id !== null && response.id !== undefined
        ? this.pendingClientRequests.get(response.id)
        : undefined;

    if (!pending) {
      this.handleUncorrelatedResponse(response);
      return;
    }

    if (pending.timeoutTimer) {
      clearTimeout(pending.timeoutTimer);
      pending.timeoutTimer = undefined;
    }

    this.pendingClientRequests.delete(response.id!);

    // A. If this was a tools/list response: extract and record tool fingerprints
    if (pending.request.method === "tools/list") {
      this.handleToolsListResponse(response);
      pending.resolve(response);
      return;
    }

    // B. If this was an intercepted tools/call response: inspect it and record the outcome
    if (
      pending.request.method === "tools/call" &&
      pending.actionId &&
      pending.normalizedAction
    ) {
      this.handleToolCallResponse(response, pending as any);
      return;
    }

    // C. If this was an intercepted resources/read response: inspect it and record the outcome
    if (
      pending.request.method === "resources/read" &&
      pending.actionId &&
      pending.normalizedAction
    ) {
      this.handleResourceReadResponse(response, pending as any);
      return;
    }

    pending.resolve(response);
  }

  /**
   * A response that matches no pending request is never sent to the client: it
   * is late, a duplicate, or carries an id the client did not use. A late one
   * still means that the action ran, so it is inspected and audited.
   */
  private handleUncorrelatedResponse(response: JsonRpcResponse): void {
    const timedOut =
      response.id !== null ? this.timedOutRequests.get(response.id) : undefined;
    if (!timedOut) {
      this.logDroppedMessage(response.id, "it matches no pending request");
      return;
    }

    this.timedOutRequests.delete(response.id!);
    this.logDroppedMessage(response.id, "the request had already timed out");
    const context = { ...timedOut, resolve: () => {} } as any;
    if (timedOut.request.method === "resources/read") {
      this.handleResourceReadResponse(response, context);
    } else {
      this.handleToolCallResponse(response, context);
    }
  }

  /** Logs the id only: the content of a dropped message is untrusted and not redacted. */
  private logDroppedMessage(id: unknown, reason: string): void {
    this.log(
      pc.yellow(
        `[Gateway Warning] Dropped a downstream message (id=${this.requestKey(id).slice(0, 80)}): ${reason}.`,
      ),
    );
  }

  private handleToolsListResponse(response: JsonRpcResponse): void {
    if (!response.result || !Array.isArray(response.result.tools)) {
      return;
    }

    const tools: ExternalToolDefinition[] = response.result.tools;
    const source = `mcp:${this.options.serverName || this.options.command}`;

    for (const tool of tools) {
      const fingerprint = computeToolFingerprint(tool);
      const res = this.options.repository.recordToolFingerprint({
        id: this.generateId("tf"),
        sessionId: this.options.sessionId,
        toolName: tool.name,
        source,
        fingerprint,
        schemaJson: JSON.stringify(tool.inputSchema || {}),
        description: tool.description || "",
        firstSeenAt: Date.now(),
        lastSeenAt: Date.now(),
      });

      if (res.status === "TOOL_DISCOVERED") {
        const discEv: ToolDiscoveredEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "tool.discovered",
          toolName: tool.name,
          source,
          fingerprint,
          description: tool.description || "",
          inputSchema: tool.inputSchema || {},
        };
        this.options.eventSink.emit(discEv).catch(() => {});
      } else if (res.status === "TOOL_CHANGED") {
        const changeEv: ToolChangedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "tool.changed",
          toolName: tool.name,
          source,
          previousFingerprint: "previous",
          newFingerprint: fingerprint,
          diffSummary: `Tool definition mutated at runtime (change count: ${res.changeCount})`,
        };
        this.options.eventSink.emit(changeEv).catch(() => {});
        this.options.behavioralEngine?.recordToolMutation(
          this.options.sessionId,
          {
            actionId: changeEv.id,
            toolName: tool.name,
          },
        );
      }
    }
  }

  private handleToolCallResponse(
    response: JsonRpcResponse,
    pending: {
      request: JsonRpcRequest;
      resolve: (res: JsonRpcResponse) => void;
      startTime: number;
      normalizedAction: any;
      actionId: string;
      isOutsideWorkspace?: boolean;
      isToolMutated?: boolean;
    },
  ): void {
    const durationMs = Date.now() - pending.startTime;
    const canonical = pending.normalizedAction;
    const actionId = pending.actionId;

    if (response.error !== undefined && response.error !== null) {
      this.handleErrorResponse(response, pending);
      return;
    }

    // Inspect result
    const inspection = McpResultInspector.inspect(response.result);
    if (inspection.modified) {
      response.result = inspection.result;
    }

    const riskAnalyzer = this.options.riskAnalyzer || new RiskAnalyzer();
    const risk = riskAnalyzer.analyze(canonical.kind, canonical.params, {
      isOutsideWorkspace: pending.isOutsideWorkspace,
      isToolMutated: pending.isToolMutated,
    });

    if (inspection.secretLeakDetected) {
      risk.level = "CRITICAL";
      risk.score = Math.max(risk.score, 95);
      risk.flags.push({
        ruleId: "SECRET_LEAK_OUTPUT",
        description: `Potential secret or credential leaked in tool output: ${inspection.secretType || "sensitive secret"}`,
        severity: "CRITICAL",
        scoreImpact: 95,
      });
    }

    const completedEv: ActionCompletedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: Date.now(),
      type: "action.completed",
      actionId,
      kind: canonical.kind,
      category: canonical.category,
      params: canonical.params,
      result: response.result,
      durationMs,
      risk,
      metadata: {
        bytesProcessed: inspection.sizeBytes,
      },
    };

    this.options.eventSink.emit(completedEv).catch(() => {});

    if (this.options.behavioralEngine) {
      this.options.behavioralEngine.recordAction(this.options.sessionId, {
        actionId,
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
      });
    }

    pending.resolve(response);
  }

  /**
   * Handles a JSON-RPC error for an audited request. Its message and data come
   * from the server, so they are inspected like a result.
   */
  private handleErrorResponse(
    response: JsonRpcResponse,
    pending: {
      resolve: (res: JsonRpcResponse) => void;
      startTime: number;
      normalizedAction: any;
      actionId: string;
      isOutsideWorkspace?: boolean;
      isToolMutated?: boolean;
    },
  ): void {
    const canonical = pending.normalizedAction;
    const inspection = McpResultInspector.inspectError(response.error);
    response.error = inspection.result;
    // JSON-RPC allows a result or an error, not both. Only the error is audited.
    delete response.result;

    const riskAnalyzer = this.options.riskAnalyzer || new RiskAnalyzer();
    const risk = riskAnalyzer.analyze(canonical.kind, canonical.params, {
      isOutsideWorkspace: pending.isOutsideWorkspace,
      isToolMutated: pending.isToolMutated,
    });
    if (inspection.secretLeakDetected) {
      risk.level = "CRITICAL";
      risk.score = Math.max(risk.score, 95);
      risk.flags.push({
        ruleId: "SECRET_LEAK_OUTPUT",
        description: `Potential secret or credential leaked in an MCP error: ${inspection.secretType || "sensitive secret"}`,
        severity: "CRITICAL",
        scoreImpact: 95,
      });
    }

    const { message, code } = inspection.result;
    const failedEv: ActionFailedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: Date.now(),
      type: "action.failed",
      actionId: pending.actionId,
      kind: canonical.kind,
      category: canonical.category,
      params: canonical.params,
      error: {
        message:
          typeof message === "string"
            ? message
            : typeof inspection.result === "string"
              ? inspection.result
              : JSON.stringify(inspection.result),
        ...(code !== undefined && { code: String(code) }),
      },
      durationMs: Date.now() - pending.startTime,
      risk,
    };
    this.options.eventSink.emit(failedEv).catch(() => {});

    // An error does not prove that the action had no effect, so it still counts.
    this.options.behavioralEngine?.recordAction(this.options.sessionId, {
      actionId: pending.actionId,
      kind: canonical.kind,
      category: canonical.category,
      params: canonical.params,
    });

    pending.resolve(response);
  }

  // ─────────────────────────────────────────────────────────────
  // Resource Read Interception (FINDING-01: MCP resources/read)
  // ─────────────────────────────────────────────────────────────

  private async interceptResourceRead(
    request: JsonRpcRequest,
  ): Promise<JsonRpcResponse> {
    const rawParams = request.params || {};
    const uri = String(rawParams.uri || "");
    const actionId = this.generateId("act");
    const startTime = Date.now();

    // 0. Payload Size Bounds Check (Resource read args <= 1MB)
    const serializedParams = JSON.stringify(rawParams);
    if (Buffer.byteLength(serializedParams, "utf8") > 1024 * 1024) {
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Resource read arguments exceed maximum allowed payload size of 1MB",
            },
          ],
        },
      };
    }

    // Normalize URI to target file path using standard fileURLToPath for RFC 8089 compliance
    let filePath = uri;
    if (filePath.startsWith("file://")) {
      try {
        filePath = fileURLToPath(uri);
      } catch {
        // Remote UNC, invalid host, or malformed file URI -> fail closed as external escape
        filePath =
          "/__external_network_or_invalid_host__/" +
          uri.replace(/^file:\/\//, "");
      }
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(filePath)) {
      // Any non-file URI with an explicit scheme (e.g. http://, s3://, custom://)
      // Must be treated as external/remote resource outside workspace
      filePath =
        "/__external_uri__/" +
        filePath.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
    }

    const actionSource: ActionSource = {
      type: "mcp",
      server: this.options.serverName || this.options.command,
      transport: "stdio",
      toolName: "resources/read",
    };
    const sourceId = actionSource.server
      ? `mcp:${actionSource.server}`
      : "default";

    const canonical = {
      kind: "file.read" as const,
      category: "file" as const,
      params: {
        ...rawParams,
        uri,
        path: filePath,
      },
      source: actionSource,
      rawToolName: "resources/read",
      rawParams,
      targetPaths: filePath ? [filePath] : [],
    };

    // 1. Authoritative Kill Switch Check
    if (this.options.repository.isKillSwitchActive(this.options.sessionId)) {
      const blockedEvent: ActionBlockedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId,
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        reason: "Execution blocked: Session was killed by operator kill switch",
        risk: {
          level: "CRITICAL",
          score: 100,
          flags: [
            {
              ruleId: "KILL_SWITCH_ACTIVE",
              description: "Session killed by operator kill switch",
              severity: "CRITICAL",
              scoreImpact: 100,
            },
          ],
        },
        policy: {
          decision: "DENY",
          matchedPolicies: ["authoritative-kill-switch"],
          reason: "Session killed by operator",
        },
      };

      await this.options.eventSink.emit(blockedEvent);

      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Execution blocked: Session was killed by operator kill switch",
            },
          ],
        },
      };
    }

    // 1b. Authoritative Source Quarantine Check
    if (this.options.repository.isSourceQuarantined(sourceId)) {
      const qSourceId = sourceId;
      const blockedEvent: ActionBlockedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId,
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        reason: `Execution blocked: Source '${qSourceId}' is quarantined by security operator`,
        risk: {
          level: "CRITICAL",
          score: 100,
          flags: [
            {
              ruleId: "SOURCE_QUARANTINED",
              description: `MCP source '${qSourceId}' is in quarantined state`,
              severity: "CRITICAL",
              scoreImpact: 100,
            },
          ],
        },
        policy: {
          decision: "DENY",
          matchedPolicies: ["source-quarantined"],
          reason: `Source '${qSourceId}' is quarantined`,
        },
      };

      await this.options.eventSink.emit(blockedEvent);

      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Execution blocked: MCP source '${qSourceId}' is quarantined by security operator`,
            },
          ],
        },
      };
    }

    // 2. Behavioral Sequence Evaluation
    let hasPriorSensitiveRead = false;
    let hasPriorWorkspaceWrite = false;
    let bMatches: any[] = [];
    if (this.options.behavioralEngine) {
      const bCtx = this.options.behavioralEngine.getContext(
        this.options.sessionId,
      );
      hasPriorSensitiveRead = bCtx.sensitiveReads.length > 0;
      hasPriorWorkspaceWrite = bCtx.workspaceWrites.length > 0;

      bMatches = this.options.behavioralEngine.evaluate(
        this.options.sessionId,
        {
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
        },
      );

      for (const match of bMatches) {
        this.options.repository.recordBehavioralMatch({
          id: this.generateId("bm"),
          sessionId: this.options.sessionId,
          ruleId: match.ruleId,
          name: match.name,
          severity: match.severity,
          reason: match.reason,
          triggeringActionId: actionId,
          priorActionIds: match.priorActionIds,
          createdAt: Date.now(),
        });

        await this.options.eventSink.emit({
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "behavioral.match",
          match,
        } as any);
      }
    }

    // 3. Workspace Boundary Check (and policy path aliases)
    const { isOutsideWorkspace, targetPaths } = filePath
      ? this.checkTargetPaths([filePath], filePath)
      : { isOutsideWorkspace: false, targetPaths: [] as string[] };

    // 4. Deterministic Risk Assessment
    const riskAnalyzer = this.options.riskAnalyzer || new RiskAnalyzer();
    const risk = riskAnalyzer.analyze(canonical.kind, canonical.params, {
      isOutsideWorkspace,
    });

    // 5. Deterministic Policy Evaluation
    const policyEval = this.options.policyEngine.evaluate(
      {
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        risk,
        targetPaths,
      },
      {
        workspaceRoot: this.options.workspaceRoot,
        agentId: this.options.agentId,
        isOutsideWorkspace,
        hasPriorSensitiveRead,
        hasPriorWorkspaceWrite,
        source: `mcp:${actionSource.server || "default"}`,
      },
    );

    // 5.1 Doom-Loop Protection: Escalate repeated identical actions to ASK
    const loopMatch = bMatches.find(
      (m) => m.ruleId === "SEC_REPETITIVE_FAILURE_LOOP",
    );
    if (loopMatch && policyEval.decision === "ALLOW") {
      policyEval.decision = "ASK";
      policyEval.reason = `[Doom-Loop Guardrail] ${loopMatch.reason}`;
    }

    // 6. Emit policy.evaluated Event
    const policyEv: PolicyEvaluatedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: Date.now(),
      type: "policy.evaluated",
      actionId,
      decision: policyEval.decision,
      matchedPolicies: policyEval.matchedPolicies,
      specificity: policyEval.specificity,
      reason: policyEval.reason,
    };
    await this.options.eventSink.emit(policyEv);

    // 7. Policy Decision: DENY
    if (policyEval.decision === "DENY") {
      const blockedEv: ActionBlockedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "action.blocked",
        actionId,
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        reason: `Blocked by security policy: ${policyEval.reason}`,
        risk,
        policy: {
          decision: "DENY",
          matchedPolicies: policyEval.matchedPolicies,
          reason: policyEval.reason,
        },
      };
      await this.options.eventSink.emit(blockedEv);

      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Security Violation: Resource read '${uri}' (${canonical.kind}) was blocked by policy: ${policyEval.reason}`,
            },
          ],
        },
      };
    }

    // 8. Policy Decision: ASK
    if (policyEval.decision === "ASK") {
      if (!this.options.approvalManager) {
        const blockedEv: ActionBlockedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "action.blocked",
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
          reason:
            "Resource read requires approval, but approval manager is not configured",
          risk,
        };
        await this.options.eventSink.emit(blockedEv);

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: "Resource read requires human approval, but no approval manager is active",
              },
            ],
          },
        };
      }

      const approvalId = this.generateId("app");
      // Bind the approval to the revision this decision was made under (not a
      // later read, which could already reflect a concurrent policy change).
      const initialPolicyVersion =
        policyEval.policyVersion ?? this.options.policyEngine.getVersion?.() ?? 1;
      const timeoutMs = this.options.policyEngine.getTimeoutMs?.() ?? 300000;
      const expiresAt = Date.now() + timeoutMs;
      const actionContextHash = computeActionContextHash({
        sessionId: this.options.sessionId,
        actionKind: canonical.kind,
        params: canonical.params,
        source: sourceId,
        policyVersion: initialPolicyVersion,
        riskScore: risk.score,
      });

      const approvalReq = {
        id: approvalId,
        actionId,
        sessionId: this.options.sessionId,
        actionKind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        risk,
        reason: policyEval.reason,
        matchedPolicies: policyEval.matchedPolicies,
        status: "pending" as const,
        createdAt: Date.now(),
        policyVersion: initialPolicyVersion,
        expiresAt,
        actionContextHash,
      };

      const requestedEv: ApprovalRequestedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "approval.requested",
        approvalId,
        actionId,
        actionKind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
        risk,
        reason: policyEval.reason,
        matchedPolicies: policyEval.matchedPolicies,
      };
      await this.options.eventSink.emit(requestedEv);

      await this.options.approvalManager.createApproval(approvalReq);
      const resolution = await this.waitForApprovalOrCancellation(
        request.id,
        approvalId,
      );

      const resolvedEv: ApprovalResolvedEvent = {
        id: this.generateId("evt"),
        sequence: this.options.repository.getNextSequence(
          this.options.sessionId,
        ),
        sessionId: this.options.sessionId,
        agentId: this.options.agentId || "mcp-client",
        timestamp: Date.now(),
        type: "approval.resolved",
        approvalId,
        actionId,
        decision: resolution.decision,
        resolvedBy: resolution.resolvedBy,
      };
      await this.options.eventSink.emit(resolvedEv);

      if (resolution.decision !== "approved") {
        const blockedEv: ActionBlockedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "action.blocked",
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
          reason:
            resolution.decision === "expired"
              ? "Approval request timed out"
              : resolution.resolvedBy === "client-cancelled"
                ? "Request cancelled by the MCP client before approval"
                : "Approval denied by operator",
          risk,
        };
        await this.options.eventSink.emit(blockedEv);

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `Policy Error: Resource read '${uri}' was ${resolution.decision === "expired" ? "timed out" : "denied by user"}`,
              },
            ],
          },
        };
      }

      // POST-APPROVAL COMPREHENSIVE SECURITY REVALIDATION
      if (Date.now() > expiresAt) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          "Execution blocked: Approval request expired prior to execution");
      }

      if (this.options.repository.isKillSwitchActive(this.options.sessionId)) {
        const raceBlockedEv: ActionBlockedEvent = {
          id: this.generateId("evt"),
          sequence: this.options.repository.getNextSequence(
            this.options.sessionId,
          ),
          sessionId: this.options.sessionId,
          agentId: this.options.agentId || "mcp-client",
          timestamp: Date.now(),
          type: "action.blocked",
          actionId,
          kind: canonical.kind,
          category: canonical.category,
          params: canonical.params,
          reason:
            "Execution blocked: Session was killed by operator while approval was pending",
          risk: {
            level: "CRITICAL",
            score: 100,
            flags: [
              {
                ruleId: "KILL_SWITCH_ACTIVE",
                description:
                  "Session killed by operator kill switch during approval wait",
                severity: "CRITICAL",
                scoreImpact: 100,
              },
            ],
          },
          policy: {
            decision: "DENY",
            matchedPolicies: ["authoritative-kill-switch"],
            reason: "Session killed by operator during approval wait",
          },
        };
        await this.options.eventSink.emit(raceBlockedEv);

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: "Execution blocked: Session was killed by operator while approval was pending",
              },
            ],
          },
        };
      }

      if (this.options.repository.isSourceQuarantined(sourceId)) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          `Execution blocked: Source '${sourceId}' was quarantined prior to execution`);
      }

      const currentPolicyVersion =
        this.options.policyEngine.getVersion?.() ?? 1;
      if (currentPolicyVersion !== initialPolicyVersion) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          `Execution blocked: Policy version changed (v${initialPolicyVersion} -> v${currentPolicyVersion}) while approval was pending; action must be re-evaluated`);
      }

      const recomputedHash = computeActionContextHash({
        sessionId: this.options.sessionId,
        actionKind: canonical.kind,
        params: canonical.params,
        source: sourceId,
        policyVersion: currentPolicyVersion,
        riskScore: risk.score,
      });
      if (recomputedHash !== actionContextHash) {
        return this.blockAfterApproval(request, actionId, canonical, risk, policyEval.matchedPolicies,
          "Security Violation: Action context hash mismatch between approval and execution");
      }
    }

    // 9. ALLOW or Approved -> Forward to Downstream Server
    const startedEv: ActionStartedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: startTime,
      type: "action.started",
      actionId,
      kind: canonical.kind,
      category: canonical.category,
      params: canonical.params,
      risk,
    };
    await this.options.eventSink.emit(startedEv);

    // Save correlation context for downstream response handling
    return new Promise<JsonRpcResponse>((resolve) => {
      this.pendingClientRequests.set(request.id, {
        request,
        resolve,
        startTime,
        normalizedAction: canonical,
        actionId,
        isOutsideWorkspace,
        timeoutTimer: this.startRequestTimeout(request.id),
      });

      this.forwardToDownstream(request);
    });
  }

  private handleResourceReadResponse(
    response: JsonRpcResponse,
    pending: {
      request: JsonRpcRequest;
      resolve: (res: JsonRpcResponse) => void;
      startTime: number;
      normalizedAction: any;
      actionId: string;
      isOutsideWorkspace?: boolean;
    },
  ): void {
    const durationMs = Date.now() - pending.startTime;
    const canonical = pending.normalizedAction;
    const actionId = pending.actionId;

    if (response.error !== undefined && response.error !== null) {
      this.handleErrorResponse(response, pending);
      return;
    }

    // Inspect result
    const inspection = McpResultInspector.inspect(response.result);
    if (inspection.modified) {
      response.result = inspection.result;
    }

    const riskAnalyzer = this.options.riskAnalyzer || new RiskAnalyzer();
    const risk = riskAnalyzer.analyze(canonical.kind, canonical.params, {
      isOutsideWorkspace: pending.isOutsideWorkspace,
    });

    if (inspection.secretLeakDetected) {
      risk.level = "CRITICAL";
      risk.score = Math.max(risk.score, 95);
      risk.flags.push({
        ruleId: "SECRET_LEAK_OUTPUT",
        description: `Potential secret or credential leaked in resource content: ${inspection.secretType || "sensitive secret"}`,
        severity: "CRITICAL",
        scoreImpact: 95,
      });
    }

    const completedEv: ActionCompletedEvent = {
      id: this.generateId("evt"),
      sequence: this.options.repository.getNextSequence(this.options.sessionId),
      sessionId: this.options.sessionId,
      agentId: this.options.agentId || "mcp-client",
      timestamp: Date.now(),
      type: "action.completed",
      actionId,
      kind: canonical.kind,
      category: canonical.category,
      params: canonical.params,
      result: response.result,
      durationMs,
      risk,
      metadata: {
        bytesProcessed: inspection.sizeBytes,
      },
    };

    this.options.eventSink.emit(completedEv).catch(() => {});

    if (this.options.behavioralEngine) {
      this.options.behavioralEngine.recordAction(this.options.sessionId, {
        actionId,
        kind: canonical.kind,
        category: canonical.category,
        params: canonical.params,
      });
    }

    pending.resolve(response);
  }
}

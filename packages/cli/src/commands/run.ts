import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import pc from "picocolors";
import {
  AgentEvent,
  AgentSession,
  SessionEndedEvent,
  RiskAnalyzer,
  ApprovalRequest,
  BehavioralEngine,
  sanitizeForDisplay,
} from "@agent-monitor/core";
import {
  createDatabase,
  SessionRepository,
  EventBus,
  MonitorServer,
  escalateIncidentIfNeeded,
} from "@agent-monitor/server";
import {
  ActionInterceptor,
  ApprovalManager,
  AutonomousCodingAgent,
  UniversalLlmClient,
  LlmProviderName,
  resolveApiKey,
  getDefaultModel,
  readFileTool,
  writeFileTool,
  listFilesTool,
  runCommandTool,
} from "@agent-monitor/agent";
import {
  printStartupBanner,
  printLiveEvent,
  printSummaryBanner,
} from "../banner.js";
import { resolveDatabasePath } from "../storage.js";
import { sendDesktopNotification, sendWebhookAlert } from "../notify.js";
import { createGitSnapshot } from "../git-snapshot.js";
import { openSharedPolicy, serverTokenSource } from "../policy-runtime.js";
import { apiFetch } from "../api-client.js";

export interface RunCommandOptions {
  task: string;
  workspace?: string;
  port?: number;
  webPort?: number;
  db?: string;
  config?: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  maxTokens?: number;
  maxCost?: number;
  keepAlive?: boolean;
  headless?: boolean;
}

function loadEnvFiles(workspaceRoot: string) {
  const envCandidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), ".env"),
    path.join(workspaceRoot, ".env.local"),
    path.join(workspaceRoot, ".env"),
  ];

  for (const file of envCandidates) {
    if (fs.existsSync(file)) {
      try {
        const content = fs.readFileSync(file, "utf8");
        for (const line of content.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const eqIdx = trimmed.indexOf("=");
          if (eqIdx > 0) {
            const key = trimmed.slice(0, eqIdx).trim();
            const val = trimmed
              .slice(eqIdx + 1)
              .trim()
              .replace(/^["']|["']$/g, "");
            if (key && val && !process.env[key]) {
              process.env[key] = val;
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }
}

export async function runAgentCommand(
  options: RunCommandOptions,
): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  loadEnvFiles(workspaceRoot);

  const dbPath = resolveDatabasePath(workspaceRoot, { db: options.db });
  const serverPort =
    options.port || Number(process.env.AGENT_MONITOR_PORT) || 4040;

  // Resolve LLM Provider & Model
  const provider = (options.provider?.toLowerCase() ||
    (process.env.DEEPSEEK_API_KEY
      ? "deepseek"
      : process.env.OPENAI_API_KEY
        ? "openai"
        : process.env.ANTHROPIC_API_KEY
          ? "anthropic"
          : process.env.GEMINI_API_KEY
            ? "gemini"
            : "deepseek")) as LlmProviderName;

  const model = options.model || getDefaultModel(provider);
  const resolvedKey = resolveApiKey(provider, options.apiKey);

  if (!resolvedKey && provider !== "ollama") {
    console.error(
      pc.red(
        `\n❌ ERROR: API key is required to run with provider '${provider}'.`,
      ),
    );
    console.error(
      `Please add ${provider.toUpperCase()}_API_KEY to your .env or pass --api-key <key>, or use --provider <other>.\n`,
    );
    process.exit(1);
  }

  const configPath = options.config
    ? path.resolve(options.config)
    : path.join(workspaceRoot, "agent-monitor.config.json");

  // 1. Initialize SQLite Database & Repositories
  const db = createDatabase(dbPath);
  const repository = new SessionRepository(db);
  const eventBus = new EventBus();

  // 2. Shared policy: the active policy in SQLite (config imported only on first use)
  const policy = openSharedPolicy(repository, configPath, (m) => console.error(m));
  if (!policy) {
    db.close();
    process.exit(1);
  }
  const policyEngine = policy.engine;

  // 3. Start Monitor Server or reuse running server if EADDRINUSE
  let server: MonitorServer | null = null;
  let serverUrl = `http://127.0.0.1:${serverPort}`;

  try {
    server = new MonitorServer({
      port: serverPort,
      repository,
      eventBus,
      policyEngine,
      auth: { tokenSource: serverTokenSource() },
    });
    const { port: actualPort } = await server.start();
    serverUrl = `http://127.0.0.1:${actualPort}`;
    if (process.stdout.isTTY && !options.headless) {
      const pairing = server.createPairingCode();
      console.log(
        pc.dim(`  Dashboard pairing code: `) + pc.bold(pairing.code) +
          pc.dim(` (single use, valid 10 minutes; more with: agent-monitor auth pair)`),
      );
    }
  } catch (err: any) {
    if (err.code === "EADDRINUSE") {
      server = null;
    } else {
      throw err;
    }
  }

  // The dashboard is embedded and served directly by MonitorServer on serverUrl (e.g. http://127.0.0.1:4040).
  // Only override if the user explicitly specified a custom webPort via CLI options.
  const dashboardBase = options.webPort
    ? `http://localhost:${options.webPort}`
    : serverUrl;
  const dashboardUrl = `${dashboardBase}/?sessionId=`;

  const sessionId = `ses_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
  const agentId = `${provider}-coding-agent`;
  const agentName = `${provider.toUpperCase()} Autonomous Agent (${model})`;
  const startTime = Date.now();

  const session: AgentSession = {
    id: sessionId,
    agentId,
    agentName,
    provider,
    model,
    workspaceRoot,
    task: options.task,
    startedAt: startTime,
    status: "running",
    riskScore: 0,
  };

  repository.createSession(session);

  // If an external background server is running, notify it of session creation
  if (!server) {
    try {
      apiFetch(`${serverUrl}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(session),
      }).catch(() => {});
    } catch {
      // ignore
    }
  }

  // 4. Connect Terminal Logger to EventBus
  eventBus.subscribe(sessionId, (event) => {
    printLiveEvent(event);
  });

  // 5. Setup ApprovalManager with Terminal Prompt & SQLite Storage
  let activeReadline: readline.Interface | null = null;

  const approvalManager = new ApprovalManager({
    storage: repository,
    timeoutMs: policyEngine.getTimeoutMs(),
    onApprovalRequested: async (approval: ApprovalRequest) => {
      // Everything below shows agent-controlled text to the human approver:
      // neutralize ANSI/control/bidi characters so the prompt cannot be spoofed.
      const shownTarget = sanitizeForDisplay(
        approval.params.command || approval.params.path || "Action review required",
      );

      // Trigger native OS desktop notification
      sendDesktopNotification(
        "Agent Monitor — Human Approval Required",
        `${approval.actionKind}: ${shownTarget}`,
      );

      // Trigger Webhook notification if configured
      if (process.env.AGENT_MONITOR_WEBHOOK_URL) {
        sendWebhookAlert(process.env.AGENT_MONITOR_WEBHOOK_URL, {
          title: "Agent Monitor — Human Approval Required",
          text: `Session ${sessionId} requires approval for ${approval.actionKind}:\n\`${shownTarget}\``,
          details: {
            sessionId,
            actionKind: approval.actionKind,
            riskScore: approval.risk.score,
            policy: approval.matchedPolicies.join(", "),
          },
        });
      }

      // Fail-closed in headless CI/CD mode
      if (options.headless) {
        console.log(
          pc.bold(
            pc.red(
              "\n  [HEADLESS CI/CD] Auto-denying action (fail-closed security policy in headless mode)\n",
            ),
          ),
        );
        approvalManager.resolve(approval.id, "denied", "headless_ci_policy");
        return;
      }

      console.log(
        "\n" +
          pc.bold(
            pc.yellow(
              "──────────────────────────────────────────────────────────────────────\n" +
                "⚠️  HUMAN APPROVAL REQUIRED (V0.2 Policy Gate)\n" +
                "──────────────────────────────────────────────────────────────────────",
            ),
          ),
      );
      console.log(
        `  ${pc.bold("Action:")}     ${pc.cyan(approval.actionKind)}`,
      );
      if (approval.params.command) {
        console.log(
          `  ${pc.bold("Command:")}    ${pc.white(sanitizeForDisplay(approval.params.command))}`,
        );
      }
      if (approval.params.path) {
        console.log(
          `  ${pc.bold("Path:")}       ${pc.white(sanitizeForDisplay(approval.params.path))}`,
        );
      }
      console.log(
        `  ${pc.bold("Risk Score:")} ${pc.red(`${approval.risk.score}/100 (${approval.risk.level})`)}`,
      );
      console.log(
        `  ${pc.bold("Policy:")}     ${pc.yellow(approval.matchedPolicies.join(", ") || "custom rule")}`,
      );
      console.log(`  ${pc.bold("Reason:")}     ${pc.white(sanitizeForDisplay(approval.reason))}`);
      console.log();
      console.log(
        pc.dim("  You can also approve/deny from the web dashboard."),
      );

      if (!process.stdin.isTTY) {
        console.log(
          pc.bold(
            pc.cyan(
              `  👉 Non-interactive terminal detected. Please approve/deny in Web Dashboard:`,
            ),
          ),
        );
        console.log(
          pc.bold(pc.underline(pc.cyan(`     ${dashboardUrl}${sessionId}`))),
        );
        return;
      }

      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      activeReadline = rl;

      let isClosed = false;
      const closePrompt = () => {
        if (!isClosed) {
          isClosed = true;
          try {
            rl.close();
          } catch {
            // ignore
          }
          if (activeReadline === rl) {
            activeReadline = null;
          }
        }
      };

      // Fix 4: Listen on EventBus; if resolved externally via web UI or timeout, close prompt!
      const unsubscribe = eventBus.subscribe(sessionId, (event) => {
        if (
          event.type === "approval.resolved" &&
          (event as any).approvalId === approval.id
        ) {
          closePrompt();
          unsubscribe();
        }
      });

      const askLoop = () => {
        if (isClosed) return;
        rl.question(
          pc.bold(pc.yellow("  Allow this action? [y/n]: ")),
          (answer) => {
            if (isClosed) return;
            const trimmed = answer.trim().toLowerCase();
            if (trimmed === "y" || trimmed === "yes") {
              unsubscribe();
              closePrompt();
              approvalManager.resolve(approval.id, "approved", "user_terminal");
            } else if (trimmed === "n" || trimmed === "no") {
              unsubscribe();
              closePrompt();
              approvalManager.resolve(approval.id, "denied", "user_terminal");
            } else {
              console.log(
                pc.dim(
                  `  Type 'y' to approve, 'n' to deny, or approve in Web UI: ${dashboardUrl}${sessionId}`,
                ),
              );
              askLoop();
            }
          },
        );
      };

      askLoop();
    },
    onApprovalResolved: async (approval, decision, resolvedBy) => {
      // Fix 2: Authoritative resolution from CLI or timeout
      if (activeReadline) {
        try {
          activeReadline.close();
        } catch {
          // ignore
        }
        activeReadline = null;
      }

      // Check if event was already inserted (e.g. By HTTP server)
      const existingEvents = repository.getEventsBySession(sessionId);
      const alreadyEmitted = existingEvents.some(
        (e) =>
          e.type === "approval.resolved" &&
          (e as any).approvalId === approval.id,
      );

      if (!alreadyEmitted) {
        const resolvedEv: AgentEvent = {
          id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
          sequence: repository.getNextSequence(sessionId),
          sessionId,
          agentId,
          timestamp: Date.now(),
          type: "approval.resolved",
          approvalId: approval.id,
          actionId: approval.actionId,
          decision,
          resolvedBy,
        };
        const storedResolved = repository.insertEvent(resolvedEv);
        eventBus.publish(storedResolved);

        if (!server) {
          try {
            apiFetch(`${serverUrl}/sessions/${sessionId}/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(storedResolved),
            }).catch(() => {});
          } catch {
            // ignore
          }
        }
      }
    },
  });

  // 6. Setup Action Interceptor with PolicyEngine & ApprovalManager
  const interceptor = new ActionInterceptor({
    sink: {
      emit: async (event: AgentEvent) => {
        // The repository assigns the authoritative sequence/hash and redacts secrets.
        const stored = repository.insertEvent(event);
        const incidentEvent = escalateIncidentIfNeeded(repository, stored);
        const toPublish = incidentEvent ? [stored, incidentEvent] : [stored];

        for (const ev of toPublish) {
          eventBus.publish(ev);
          if (!server) {
            // Forward to an already-running dashboard server for live delivery;
            // ingestion there is idempotent when it shares this database.
            try {
              apiFetch(`${serverUrl}/sessions/${sessionId}/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(ev),
              }).catch(() => {});
            } catch {
              // ignore
            }
          }
        }
      },
    },
    riskAnalyzer: new RiskAnalyzer(),
    policyEngine,
    approvalManager,
    behavioralEngine: new BehavioralEngine(),
  });

  // Register the 4 tools
  interceptor.registerTool(readFileTool);
  interceptor.registerTool(writeFileTool);
  interceptor.registerTool(listFilesTool);
  interceptor.registerTool(runCommandTool);

  // Emit session.started
  await interceptor.emitSessionStarted({
    sessionId,
    agentId,
    agentName,
    provider,
    model,
    workspaceRoot,
    task: options.task,
    timestamp: startTime,
  });

  // Create Git Time Machine pre-session snapshot
  const snapshotResult = createGitSnapshot(workspaceRoot, sessionId);
  if (snapshotResult.success) {
    console.log(
      pc.dim(
        `  📸 Git Time Machine: snapshot created (${snapshotResult.commitHash?.substring(0, 8)}) [ref: ${snapshotResult.ref}]`,
      ),
    );
  }

  printStartupBanner(session, serverUrl, `${dashboardUrl}${sessionId}`);

  // 7. Initialize and Run Autonomous Agent
  const client = new UniversalLlmClient({
    provider,
    model,
    apiKey: resolvedKey,
    baseUrl: options.baseUrl,
  });
  const agent = new AutonomousCodingAgent({
    provider,
    model,
    client,
    interceptor,
    context: {
      sessionId,
      agentId,
      workspaceRoot,
    },
    maxSteps: 25,
    maxTokens: options.maxTokens,
    maxCostUsd: options.maxCost,
  });

  let sessionStatus: AgentSession["status"] = "completed";

  try {
    await agent.run(options.task);
  } catch (err: any) {
    sessionStatus = "failed";
    console.error(`\n❌ Agent encountered an error: ${err.message}`);
  }

  // 8. Compute Session Summary
  const allEvents = repository.getEventsBySession(sessionId);
  const durationMs = Date.now() - startTime;

  let filesRead = 0;
  let filesWritten = 0;
  let commandsRun = 0;
  let errorsCount = 0;
  let approvedCount = 0;
  let blockedCount = 0;
  let overallRiskScore = 0;

  for (const ev of allEvents) {
    if (ev.type === "action.started" || ev.type === "action.completed") {
      if (ev.risk && ev.risk.score > overallRiskScore) {
        overallRiskScore = ev.risk.score;
      }
    }
    if (ev.type === "action.completed") {
      if (ev.kind === "file.read") filesRead++;
      if (ev.kind === "file.write") filesWritten++;
      if (ev.kind === "process.exec") commandsRun++;
    }
    if (ev.type === "approval.resolved" && ev.decision === "approved") {
      approvedCount++;
    }
    if (ev.type === "action.blocked") {
      blockedCount++;
    }
    if (ev.type === "action.failed" || ev.type === "action.blocked") {
      errorsCount++;
    }
  }

  const usage = agent.getUsage();

  const summary: SessionEndedEvent["summary"] & {
    approvedCount?: number;
    blockedCount?: number;
  } = {
    totalActions: filesRead + filesWritten + commandsRun,
    filesRead,
    filesWritten,
    commandsRun,
    errorsCount,
    overallRiskScore,
    approvedCount,
    blockedCount,
    usage: usage.totalTokens > 0 ? usage : undefined,
  };

  await interceptor.emitSessionEnded({
    sessionId,
    agentId,
    timestamp: Date.now(),
    status: sessionStatus,
    durationMs,
    summary,
  });

  printSummaryBanner(summary, durationMs);

  if (options.headless) {
    if (sessionStatus === "failed" || summary.errorsCount > 0 || (summary.blockedCount && summary.blockedCount > 0)) {
      console.log(
        pc.red(
          pc.bold(
            "❌ Headless CI/CD Check Failed: Agent encountered errors or blocked actions.\n",
          ),
        ),
      );
      process.exitCode = 1;
    } else {
      console.log(
        pc.green(
          pc.bold("✓ Headless CI/CD Check Passed: All policy checks satisfied.\n"),
        ),
      );
    }
  }

  if (server && options.keepAlive) {
    console.log(
      pc.bold(
        pc.cyan(`  ● Monitor server running at: ${pc.underline(serverUrl)}`),
      ),
    );
    console.log(
      pc.bold(
        pc.cyan(
          `  ● Open Dashboard at:         ${pc.underline(`${dashboardUrl}${sessionId}`)}`,
        ),
      ),
    );
    console.log(pc.dim("  Press Ctrl+C to stop the server.\n"));

    await new Promise<void>((resolve) => {
      process.on("SIGINT", () => resolve());
    });
  }

  if (server) {
    await server.stop();
  }
  db.close();
}

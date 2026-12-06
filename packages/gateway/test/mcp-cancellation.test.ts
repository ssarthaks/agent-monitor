import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { McpStdioProxy } from "../src/index.js";
import { createDatabase, SessionRepository } from "@agent-monitor/server";
import { PolicyEngine, RiskAnalyzer, AgentEvent } from "@agent-monitor/core";
import { ApprovalManager } from "@agent-monitor/agent";

/**
 * REGRESSION: an MCP client that gives up on a request (its request timeout
 * fired, or the user aborted) sends notifications/cancelled. The pending
 * approval used to stay open, so a later "approve" executed an action whose
 * caller was gone. Cancellation must deny the approval and suppress the
 * response.
 */
describe("MCP request cancellation during approval", () => {
  let tmpDir: string;
  let executedLog: string;
  let clientIn: PassThrough;
  let clientOut: PassThrough;
  let output: string;
  let db: any;
  let repository: SessionRepository;
  let events: AgentEvent[];
  let approvalManager: ApprovalManager;
  let requested: string[];
  let proxy: McpStdioProxy;
  const sessionId = "ses_cancel";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-cancel-"));
    executedLog = path.join(tmpDir, "executed.log");
    const server = path.join(tmpDir, "server.cjs");
    fs.writeFileSync(
      server,
      `
      const fs = require('fs');
      const rl = require('readline').createInterface({ input: process.stdin, terminal: false });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const req = JSON.parse(line);
        if (req.method === 'tools/call') fs.appendFileSync(${JSON.stringify(executedLog)}, line + '\\n');
        if (req.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [] } }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
      `,
    );
    clientIn = new PassThrough();
    clientOut = new PassThrough();
    output = "";
    clientOut.on("data", (c: Buffer) => (output += c.toString("utf8")));
    db = createDatabase(":memory:");
    repository = new SessionRepository(db);
    repository.createSession({
      id: sessionId,
      agentId: "mcp-client",
      agentName: "test",
      provider: "mcp",
      model: "mock",
      workspaceRoot: tmpDir,
      task: "cancel",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    events = [];
    requested = [];
    approvalManager = new ApprovalManager({
      storage: repository,
      onApprovalRequested: (a) => void requested.push(a.id),
    });
    proxy = new McpStdioProxy({
      command: process.execPath,
      args: [server],
      sessionId,
      serverName: "cancel-test",
      workspaceRoot: tmpDir,
      repository,
      eventSink: {
        emit: async (e: AgentEvent) => {
          repository.insertEvent(e);
          events.push(e);
        },
      },
      policyEngine: new PolicyEngine(),
      riskAnalyzer: new RiskAnalyzer(),
      approvalManager,
      clientInputStream: clientIn,
      clientOutputStream: clientOut,
      logStream: new PassThrough(),
    });
    await proxy.start();
  });

  afterEach(async () => {
    await proxy.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const send = (msg: object) => clientIn.write(JSON.stringify(msg) + "\n");
  const until = async (cond: () => boolean, ms = 3000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const executed = () => (fs.existsSync(executedLog) ? fs.readFileSync(executedLog, "utf8").trim() : "");

  it("denies the pending approval, never executes, and sends no response", async () => {
    send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "run_command", arguments: { command: "git push origin main" } } });
    await until(() => requested.length === 1);

    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "timeout" } });
    await until(() => events.some((e) => e.type === "action.blocked"));

    // A late approval must not revive it.
    expect(approvalManager.resolve(requested[0], "approved", "ui").success).toBe(false);
    await new Promise((r) => setTimeout(r, 100));

    expect(executed()).toBe("");
    expect(repository.getApproval(requested[0])?.status).toBe("denied");
    expect(repository.getApproval(requested[0])?.resolvedBy).toBe("client-cancelled");
    const blocked = events.find((e) => e.type === "action.blocked") as any;
    expect(blocked.reason).toMatch(/cancelled by the MCP client/);
    expect(output.split("\n").filter(Boolean).map((l) => JSON.parse(l)).some((m) => m.id === 7)).toBe(false);
  });

  it("ignores cancellations for unknown requests and still answers others", async () => {
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });
    send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "run_command", arguments: { command: "git push origin main" } } });
    await until(() => requested.length === 1);
    approvalManager.resolve(requested[0], "approved", "ui");
    await until(() => output.includes('"id":8'));
    expect(executed()).toContain("git push origin main");
  });
});

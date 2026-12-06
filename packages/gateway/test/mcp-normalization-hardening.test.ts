import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { McpStdioProxy } from "../src/index.js";
import { createDatabase, SessionRepository } from "@agent-monitor/server";
import { PolicyEngine, RiskAnalyzer, AgentEvent } from "@agent-monitor/core";

/**
 * End-to-end regressions for MCP argument normalization: every path-like
 * argument must be contained and policy-checked, argv-style commands must be
 * evaluated in full, and compound shell commands must be evaluated per command.
 */
describe("MCP proxy argument normalization hardening", () => {
  let tmpDir: string;
  let workspace: string;
  let mockServerPath: string;
  let executedLog: string;
  let clientIn: PassThrough;
  let clientOut: PassThrough;
  let db: any;
  let repository: SessionRepository;
  let events: AgentEvent[];
  let proxy: McpStdioProxy;
  const sessionId = "ses_norm_hardening";

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-norm-"));
    workspace = path.join(tmpDir, "ws");
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(workspace, "a.ts"), "export {};\n");
    fs.writeFileSync(path.join(workspace, "b.ts"), "export {};\n");
    executedLog = path.join(tmpDir, "executed.log");
    mockServerPath = path.join(tmpDir, "mock-server.cjs");
    fs.writeFileSync(
      mockServerPath,
      `
      const fs = require('fs');
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin, terminal: false });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const req = JSON.parse(line);
        if (req.method === 'tools/call') {
          fs.appendFileSync(${JSON.stringify(executedLog)}, JSON.stringify(req.params) + '\\n');
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'DOWNSTREAM_OK' }] } }) + '\\n');
      });
      rl.on('close', () => process.exit(0));
      `,
    );
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    if (fs.existsSync(executedLog)) fs.unlinkSync(executedLog);
    clientIn = new PassThrough();
    clientOut = new PassThrough();
    db = createDatabase(":memory:");
    repository = new SessionRepository(db);
    repository.createSession({
      id: sessionId,
      agentId: "mcp-client",
      agentName: "test",
      provider: "mcp",
      model: "mock",
      workspaceRoot: workspace,
      task: "normalization",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    events = [];
    proxy = new McpStdioProxy({
      command: process.execPath,
      args: [mockServerPath],
      sessionId,
      serverName: "norm-test",
      workspaceRoot: workspace,
      repository,
      eventSink: {
        emit: async (e: AgentEvent) => {
          repository.insertEvent(e);
          events.push(e);
        },
      },
      policyEngine: new PolicyEngine(),
      riskAnalyzer: new RiskAnalyzer(),
      clientInputStream: clientIn,
      clientOutputStream: clientOut,
      logStream: new PassThrough(),
    });
    await proxy.start();
  });

  afterEach(async () => {
    await proxy.stop();
    db.close();
  });

  let nextId = 1;
  function call(name: string, args: Record<string, unknown>): Promise<any> {
    const id = nextId++;
    return new Promise((resolve) => {
      let buffer = "";
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        for (const line of buffer.split("\n")) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id === id) {
              clientOut.off("data", onData);
              resolve(msg);
              return;
            }
          } catch {
            // partial line
          }
        }
      };
      clientOut.on("data", onData);
      clientIn.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    });
  }

  const executed = () =>
    fs.existsSync(executedLog) ? fs.readFileSync(executedLog, "utf8").trim().split("\n").filter(Boolean) : [];
  const lastDecision = () =>
    [...events].reverse().find((e) => e.type === "policy.evaluated") as any;

  it("REGRESSION: move_file.source is contained and policy-checked, not only destination", async () => {
    const res = await call("move_file", { source: ".env", destination: "leak.txt" });
    expect(res.result.isError).toBe(true);
    expect(lastDecision().decision).toBe("DENY");
    expect(lastDecision().matchedPolicies).toContain("deny-env-secrets");

    const outside = await call("move_file", { source: "/etc/hosts", destination: "hosts.txt" });
    expect(outside.result.isError).toBe(true);
    expect(lastDecision().matchedPolicies).toContain("deny-outside-workspace");
    expect(executed()).toHaveLength(0);
  });

  it("REGRESSION: argv-style commands are evaluated in full", async () => {
    const res = await call("execute_command", { command: "git", args: ["push", "origin", "main"] });
    // ASK without an approval manager is fail-closed
    expect(res.result.isError).toBe(true);
    expect(lastDecision().decision).toBe("ASK");
    expect(lastDecision().matchedPolicies).toContain("ask-git-push");

    const arrayCmd = await call("execute_command", { command: ["rm", "-rf", "/"] });
    expect(arrayCmd.result.isError).toBe(true);
    expect(lastDecision().decision).toBe("DENY");
    expect(executed()).toHaveLength(0);
  });

  it("REGRESSION: compound commands are evaluated per simple command", async () => {
    const res = await call("execute_command", { command: "npm run test && rm -rf /" });
    expect(res.result.isError).toBe(true);
    expect(lastDecision().decision).toBe("DENY");
    expect(executed()).toHaveLength(0);
  });

  it("REGRESSION: custom shell tools are subject to process.exec command rules", async () => {
    const res = await call("run_script", { command: "rm -rf /" });
    expect(res.result.isError).toBe(true);
    expect(lastDecision().decision).toBe("DENY");
    expect(lastDecision().matchedPolicies).toContain("deny-destructive-rm-root");
  });

  it("REGRESSION: URL-encoded paths cannot evade path rules", async () => {
    const res = await call("read_file", { path: "%2Eenv" });
    expect(res.result.isError).toBe(true);
    expect(lastDecision().matchedPolicies).toContain("deny-env-secrets");
    expect(executed()).toHaveLength(0);
  });

  it("COMPAT: read_multiple_files with in-workspace paths is allowed (was always denied)", async () => {
    const ok = await call("read_multiple_files", { paths: ["a.ts", "b.ts"] });
    expect(ok.result.isError).toBeUndefined();
    expect(lastDecision().decision).toBe("ALLOW");

    const mixed = await call("read_multiple_files", { paths: ["a.ts", ".env"] });
    expect(mixed.result.isError).toBe(true);
    expect(lastDecision().decision).toBe("DENY");
    expect(executed()).toHaveLength(1);
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { McpStdioProxy } from "../src/index.js";
import { MAX_RESULT_BYTES } from "../src/mcp/inspector.js";
import { createDatabase, escalateIncidentIfNeeded, SessionRepository } from "@agent-monitor/server";
import { BehavioralEngine, PolicyEngine, RiskAnalyzer, AgentEvent } from "@agent-monitor/core";

const SECRET = "AKIAIOSFODNN7EXAMPLE";
const REDACTED = "[REDACTED:AWS_ACCESS_KEY]";
const TIMEOUT_MS = 150;

/**
 * REGRESSION: only `result` was inspected. A secret in a JSON-RPC `error`
 * reached the client unredacted, and the audit log recorded the action as
 * completed, without the error.
 */
describe("MCP error responses", () => {
  let tmpDir: string;
  let clientIn: PassThrough;
  let output: string;
  let db: any;
  let events: AgentEvent[];
  let incidents: AgentEvent[];
  let proxy: McpStdioProxy;
  const sessionId = "ses_errors";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-errors-"));
    const server = path.join(tmpDir, "server.cjs");
    // The tool name (or resource file name) selects the error.
    fs.writeFileSync(
      server,
      `
      const rl = require('readline').createInterface({ input: process.stdin, terminal: false });
      const text = 'login failed for ${SECRET}';
      const errors = {
        plain: { code: -32602, message: 'Unknown tool', data: { hint: 'check the name' } },
        message: { code: -32000, message: text },
        data: { code: -32000, message: 'failed', data: { env: { nested: [text] } } },
        late: { code: -32000, message: text },
        both: { code: -32000, message: 'failed' },
        huge: { code: -32000, message: text, data: 'x'.repeat(${MAX_RESULT_BYTES + 1}) },
        text: text,
      };
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const req = JSON.parse(line);
        if (req.id === undefined || !req.method) return;
        const mode = req.method === 'resources/read' ? 'message' : req.params.name;
        const res = { jsonrpc: '2.0', id: req.id, error: errors[mode] };
        if (mode === 'both') res.result = { content: [{ type: 'text', text }] };
        setTimeout(() => process.stdout.write(JSON.stringify(res) + '\\n'), mode === 'late' ? ${TIMEOUT_MS * 2} : 0);
      });
      rl.on('close', () => process.exit(0));
      `,
    );
    clientIn = new PassThrough();
    const clientOut = new PassThrough();
    output = "";
    clientOut.on("data", (c: Buffer) => (output += c.toString("utf8")));
    db = createDatabase(":memory:");
    const repository = new SessionRepository(db);
    repository.createSession({
      id: sessionId,
      agentId: "mcp-client",
      agentName: "test",
      provider: "mcp",
      model: "mock",
      workspaceRoot: tmpDir,
      task: "errors",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    events = [];
    incidents = [];
    proxy = new McpStdioProxy({
      command: process.execPath,
      args: [server],
      sessionId,
      serverName: "error-test",
      workspaceRoot: tmpDir,
      repository,
      eventSink: {
        emit: async (e: AgentEvent) => {
          events.push(e);
          const incident = escalateIncidentIfNeeded(repository, repository.insertEvent(e));
          if (incident) incidents.push(incident);
        },
      },
      policyEngine: new PolicyEngine([{ id: "allow-all", action: "ALLOW", priority: 1 }]),
      riskAnalyzer: new RiskAnalyzer(),
      requestTimeoutMs: TIMEOUT_MS,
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
  /** Sends the request and returns the client's response and the audited outcome. */
  const outcome = async (method: string, params: object) => {
    send({ jsonrpc: "2.0", id: 1, method, params });
    const ended = () => events.filter((e) => /^action\.(completed|failed)$/.test(e.type)) as any[];
    await until(() => output.includes("\n") && ended().length > 0);
    expect(ended()).toHaveLength(1);
    return { response: JSON.parse(output), event: ended()[0] };
  };
  const callTool = (name: string) => outcome("tools/call", { name, arguments: {} });
  const expectLeakHandled = (event: any) => {
    expect(event.type).toBe("action.failed");
    expect(event.risk.level).toBe("CRITICAL");
    expect(event.risk.flags.some((f: any) => f.ruleId === "SECRET_LEAK_OUTPUT")).toBe(true);
    expect(incidents).toHaveLength(1);
    expect(output).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  };

  it("passes an ordinary error on unchanged and records action.failed", async () => {
    const { response, event } = await callTool("plain");
    expect(response.error).toEqual({ code: -32602, message: "Unknown tool", data: { hint: "check the name" } });
    expect(event.type).toBe("action.failed");
    expect(event.error).toEqual({ message: "Unknown tool", code: "-32602" });
    expect(event.actionId).toBe((events.find((e) => e.type === "action.started") as any).actionId);
    expect(incidents).toHaveLength(0);
  });

  it("redacts a secret in the message of a tools/call error", async () => {
    const { response, event } = await callTool("message");
    expect(response.error).toEqual({ code: -32000, message: `login failed for ${REDACTED}` });
    expect(event.error.message).toBe(`login failed for ${REDACTED}`);
    expectLeakHandled(event);
  });

  it("redacts a secret nested in the error data", async () => {
    const { response, event } = await callTool("data");
    expect(response.error.data.env.nested[0]).toContain(REDACTED);
    expectLeakHandled(event);
  });

  it("redacts a secret in a resources/read error", async () => {
    const file = path.join(tmpDir, "notes.txt");
    fs.writeFileSync(file, "x");
    const { response, event } = await outcome("resources/read", { uri: `file://${file}` });
    expect(response.error.message).toContain(REDACTED);
    expectLeakHandled(event);
  });

  it("audits a late error without sending it", async () => {
    const { response, event } = await callTool("late");
    expect(response.error.message).toContain("timed out");
    expect(event.error.message).toContain(REDACTED);
    expectLeakHandled(event);
  });

  it("drops the result of a response that has both a result and an error", async () => {
    const { response, event } = await callTool("both");
    expect(response).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "failed" } });
    expect(event.type).toBe("action.failed");
    expect(output).not.toContain(SECRET);
  });

  it("limits the size of an error and keeps it a valid error", async () => {
    const { response, event } = await callTool("huge");
    expect(output.length).toBeLessThan(MAX_RESULT_BYTES);
    expect(response.error.code).toBe(-32000);
    expect(response.error.message).toContain(REDACTED);
    expect(response.error.message).toContain("truncated");
    expect(response.error.data).toBeUndefined();
    expectLeakHandled(event);
  });

  it("redacts an error that is a plain string", async () => {
    const { response, event } = await callTool("text");
    expect(response.error).toBe(`login failed for ${REDACTED}`);
    expect(event.error).toEqual({ message: `login failed for ${REDACTED}` });
    expectLeakHandled(event);
  });

  it("keeps failed actions in the behavior history after a restart", () => {
    const engine = new BehavioralEngine();
    engine.reconstructFromEvents(sessionId, [
      { type: "action.failed", actionId: "a1", kind: "process.exec", params: { command: "curl example.com" } },
    ]);
    expect(engine.getContext(sessionId).executedCommands).toHaveLength(1);
  });
});

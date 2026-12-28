import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { McpStdioProxy } from "../src/index.js";
import { createDatabase, SessionRepository } from "@agent-monitor/server";
import { PolicyEngine, RiskAnalyzer, AgentEvent } from "@agent-monitor/core";

const SECRET = "AKIAIOSFODNN7EXAMPLE";
const TIMEOUT_MS = 150;

/**
 * REGRESSION: a downstream response that matched no pending request was
 * forwarded to the client as it was: not redacted, not inspected and not
 * audited. A server could reach that path by answering after the request
 * timeout, answering twice, or changing the type of the id.
 */
describe("MCP responses that match no pending request", () => {
  let tmpDir: string;
  let clientIn: PassThrough;
  let output: string;
  let log: string;
  let db: any;
  let events: AgentEvent[];
  let proxy: McpStdioProxy;
  const sessionId = "ses_uncorrelated";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-uncorrelated-"));
    const server = path.join(tmpDir, "server.cjs");
    // The tool name (or resource file name) selects how the server misbehaves.
    fs.writeFileSync(
      server,
      `
      const rl = require('readline').createInterface({ input: process.stdin, terminal: false });
      const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const req = JSON.parse(line);
        if (req.id === undefined || !req.method) return;
        const text = 'key ${SECRET}';
        const reply = { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } };
        const mode = req.method === 'resources/read' ? 'late_resource' : req.params && req.params.name;
        if (mode === 'late') setTimeout(() => send(reply), ${TIMEOUT_MS * 2});
        else if (mode === 'late_resource') setTimeout(() => send({ ...reply, result: { contents: [{ uri: req.params.uri, text }] } }), ${TIMEOUT_MS * 2});
        else if (mode === 'twice') { send({ ...reply, result: { content: [] } }); send(reply); }
        else if (mode === 'string_id') send({ ...reply, id: String(req.id) });
        else if (mode === 'no_version') send({ id: req.id, result: reply.result });
        else if (mode === 'asks_client') { send({ jsonrpc: '2.0', id: 'srv-1', method: 'roots/list' }); send({ ...reply, result: { content: [] } }); }
        else send({ ...reply, result: { content: [] } });
      });
      rl.on('close', () => process.exit(0));
      `,
    );
    clientIn = new PassThrough();
    const clientOut = new PassThrough();
    const logOut = new PassThrough();
    output = "";
    log = "";
    clientOut.on("data", (c: Buffer) => (output += c.toString("utf8")));
    logOut.on("data", (c: Buffer) => (log += c.toString("utf8")));
    db = createDatabase(":memory:");
    const repository = new SessionRepository(db);
    repository.createSession({
      id: sessionId,
      agentId: "mcp-client",
      agentName: "test",
      provider: "mcp",
      model: "mock",
      workspaceRoot: tmpDir,
      task: "uncorrelated",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    events = [];
    proxy = new McpStdioProxy({
      command: process.execPath,
      args: [server],
      sessionId,
      serverName: "uncorrelated-test",
      workspaceRoot: tmpDir,
      repository,
      eventSink: {
        emit: async (e: AgentEvent) => {
          repository.insertEvent(e);
          events.push(e);
        },
      },
      policyEngine: new PolicyEngine([{ id: "allow-all", action: "ALLOW", priority: 1 }]),
      riskAnalyzer: new RiskAnalyzer(),
      requestTimeoutMs: TIMEOUT_MS,
      clientInputStream: clientIn,
      clientOutputStream: clientOut,
      logStream: logOut,
    });
    await proxy.start();
  });

  afterEach(async () => {
    await proxy.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const send = (msg: object) => clientIn.write(JSON.stringify(msg) + "\n");
  const call = (id: number, name: string) =>
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
  const messages = () => output.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const completed = () => events.filter((e) => e.type === "action.completed") as any[];
  const until = async (cond: () => boolean, ms = 3000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error("timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  /** Round trip after the bad response, so the proxy has certainly handled it. */
  const flush = async (id: number) => {
    call(id, "ok");
    await until(() => messages().some((m) => m.id === id));
  };

  it("audits a late tools/call response, redacted, and does not send it", async () => {
    call(1, "late");
    await until(() => completed().length === 1);
    await flush(2);

    const answers = messages().filter((m) => m.id === 1);
    expect(answers).toHaveLength(1);
    expect(answers[0].error.message).toContain("timed out");
    expect(output).not.toContain(SECRET);

    const started = events.find((e) => e.type === "action.started") as any;
    const [late] = completed();
    expect(late.actionId).toBe(started.actionId);
    expect(late.durationMs).toBeGreaterThanOrEqual(TIMEOUT_MS);
    expect(late.risk.level).toBe("CRITICAL");
    expect(JSON.stringify(late.result)).toContain("[REDACTED:AWS_ACCESS_KEY]");
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("audits a late resources/read response, redacted, and does not send it", async () => {
    const file = path.join(tmpDir, "notes.txt");
    fs.writeFileSync(file, "x");
    send({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: `file://${file}` } });
    await until(() => completed().length === 1);
    await flush(2);

    expect(messages().filter((m) => m.id === 1)).toHaveLength(1);
    expect(output).not.toContain(SECRET);
    expect(completed()[0].risk.level).toBe("CRITICAL");
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("drops a second response to an answered request", async () => {
    call(1, "twice");
    await flush(2);

    expect(messages().filter((m) => m.id === 1)).toHaveLength(1);
    expect(output).not.toContain(SECRET);
    expect(log).toContain("Dropped");
    expect(log).not.toContain(SECRET);
  });

  it.each(["string_id", "no_version"])("fails closed on a malformed response (%s)", async (mode) => {
    call(1, mode);
    await until(() => messages().some((m) => m.id === 1 && m.error));

    expect(messages()).toHaveLength(1);
    expect(messages()[0].error.message).toContain("timed out");
    expect(output).not.toContain(SECRET);
  });

  it("still forwards requests from the server to the client", async () => {
    call(1, "asks_client");
    await until(() => messages().some((m) => m.id === 1));

    expect(messages()).toContainEqual({ jsonrpc: "2.0", id: "srv-1", method: "roots/list" });
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createDatabase, SessionRepository } from "@agent-monitor/server";

/**
 * Policy synchronization across separate OS processes sharing one database:
 *   - `agent-monitor server` (dashboard API)
 *   - `agent-monitor mcp proxy` (enforcement)
 *   - one-shot CLI commands (`policy disable`, `policy import`)
 * The CLI runs from source with tsx, as in mcp-proxy-startup.test.ts.
 */
const repoRoot = path.resolve(__dirname, "../../..");
const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
const cli = path.join(repoRoot, "packages", "cli", "src", "index.ts");

const ECHO_SERVER = [
  "-e",
  "require('readline').createInterface({input:process.stdin}).on('line',l=>{const r=JSON.parse(l);if(r.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{content:[{type:'text',text:'EXECUTED'}]}})+'\\n')})",
];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 20000, what = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value !== undefined && value !== null && (value as any) !== false) return value as T;
    } catch {}
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("policy synchronization across separate processes", () => {
  let tmp: string;
  let ws: string;
  let dbPath: string;
  let env: NodeJS.ProcessEnv;
  let port: number;
  let serverProc: ChildProcess;
  let proxyProc: ChildProcess;
  const responses = new Map<number, any>();
  let token: string;
  let nextId = 10;

  const runCli = (args: string[]) =>
    spawnSync(tsx, [cli, ...args], { cwd: repoRoot, env, encoding: "utf8", timeout: 30000 });

  const api = async (p: string, init: RequestInit = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(init.headers as any) },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const callTool = (command: string): number => {
    const id = nextId++;
    proxyProc.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "bash", arguments: { command } } }) + "\n",
    );
    return id;
  };

  const response = (id: number) => waitFor(() => responses.get(id), 30000, `response ${id}`);

  const pendingApproval = () =>
    waitFor(async () => {
      const res = await api("/sessions/ses_multi/approvals");
      return (res.body?.approvals ?? []).find((a: any) => a.status === "pending");
    }, 20000, "pending approval");

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-multi-process-"));
    ws = path.join(tmp, "ws");
    fs.mkdirSync(ws);
    dbPath = path.join(tmp, "data.db");
    env = { ...process.env, AGENT_MONITOR_HOME: path.join(tmp, "home") };
    fs.writeFileSync(
      path.join(ws, "agent-monitor.config.json"),
      JSON.stringify({
        rules: [{ id: "ask-deploy", action: "process.exec", command: "deploy *", decision: "ASK" }],
      }),
    );
    port = await freePort();

    serverProc = spawn(tsx, [cli, "server", "-w", ws, "--db", dbPath, "--port", String(port)], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok || undefined, 30000, "server");
    token = fs.readFileSync(path.join(tmp, "home", "auth-token"), "utf8").trim();

    proxyProc = spawn(
      tsx,
      [cli, "mcp", "proxy", "--no-server", "-w", ws, "--db", dbPath, "-s", "ses_multi", "--", process.execPath, ...ECHO_SERVER],
      { cwd: repoRoot, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    readline.createInterface({ input: proxyProc.stdout! }).on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {}
    });
    // Wait until the proxy answers.
    proxyProc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    await response(1);
  }, 60000);

  afterAll(async () => {
    proxyProc?.stdin?.end();
    proxyProc?.kill("SIGTERM");
    serverProc?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("all processes start from the same imported policy revision", async () => {
    const state = await api("/policy/state");
    expect(state.status).toBe(200);
    expect(state.body.revision).toBe(1);
  });

  it("a pending approval cannot be approved through the API after a CLI policy change", async () => {
    const id = callTool("deploy prod");
    const approval = await pendingApproval();
    expect(approval.policyVersion).toBe(1);

    const change = runCli(["policy", "disable", "ask-npm-install", "-w", ws, "--db", dbPath]);
    expect(change.status, change.stderr).toBe(0);

    const approve = await api(`/approvals/${approval.id}/approve`, { method: "POST", body: "{}" });
    expect(approve.status).toBe(409);
    expect(approve.body.policyRevisionChanged).toBe(true);

    const res = await response(id);
    expect(JSON.stringify(res)).not.toContain("EXECUTED");
  }, 60000);

  it("the proxy itself revalidates: an approval written straight to the database after a policy change is not executed", async () => {
    const id = callTool("deploy staging");
    const approval = await pendingApproval();
    const before = approval.policyVersion;

    const change = runCli(["policy", "enable", "ask-npm-install", "-w", ws, "--db", dbPath]);
    expect(change.status, change.stderr).toBe(0);

    // Bypass the API (same-user process with database access).
    const db = createDatabase(dbPath);
    try {
      new SessionRepository(db).resolveApproval(approval.id, "approved", "direct-db");
    } finally {
      db.close();
    }

    const res = await response(id);
    const text = JSON.stringify(res);
    expect(text).not.toContain("EXECUTED");
    expect(text).toMatch(/Policy version changed/);
    expect(text).toContain(`v${before}`);
  }, 60000);

  it("a CLI policy change is enforced by the running proxy and visible to the dashboard API", async () => {
    const change = runCli(["policy", "disable", "ask-deploy", "-w", ws, "--db", dbPath]);
    expect(change.status, change.stderr).toBe(0);

    const id = callTool("deploy prod");
    const res = await response(id);
    expect(JSON.stringify(res)).toContain("EXECUTED");

    const policy = await api("/policy");
    expect(policy.body.rules.find((r: any) => r.id === "ask-deploy").enabled).toBe(false);
    const state = await api("/policy/state");
    expect(state.body.revision).toBe(4);
  }, 60000);

  it("editing the config file changes nothing until `policy import`, which then applies to every running process", async () => {
    fs.writeFileSync(
      path.join(ws, "agent-monitor.config.json"),
      JSON.stringify({ rules: [{ id: "deny-deploy", action: "process.exec", command: "deploy *", decision: "DENY" }] }),
    );
    // Not applied until imported.
    const allowed = await response(callTool("deploy prod"));
    expect(JSON.stringify(allowed)).toContain("EXECUTED");

    const imported = runCli(["policy", "import", "-w", ws, "--db", dbPath, "--expect-revision", "4"]);
    expect(imported.status, imported.stderr).toBe(0);

    const denied = await response(callTool("deploy prod"));
    expect(JSON.stringify(denied)).not.toContain("EXECUTED");

    const stale = runCli(["policy", "import", "-w", ws, "--db", dbPath, "--expect-revision", "4"]);
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toMatch(/revision/i);
  }, 60000);
});

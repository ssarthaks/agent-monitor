import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Process-level tests for `agent-monitor mcp proxy` startup and shutdown.
 * The CLI is run from source with tsx from the repository root so that the
 * tsconfig path mapping resolves workspace packages to their sources.
 */
const repoRoot = path.resolve(__dirname, "../../..");
const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
const cli = path.join(repoRoot, "packages", "cli", "src", "index.ts");

function runProxy(args: string[], input: string, env: Record<string, string> = {}) {
  return spawnSync(tsx, [cli, "mcp", "proxy", "--no-server", ...args], {
    cwd: repoRoot,
    input,
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, ...env },
  });
}

const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n";
// Minimal MCP-ish downstream: answers every request with an empty result.
const ECHO_SERVER = [
  "-e",
  "require('readline').createInterface({input:process.stdin}).on('line',l=>{const r=JSON.parse(l);if(r.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{}})+'\\n')})",
];

describe("mcp proxy startup and shutdown", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-proxy-startup-"));
  });

  afterEach(() => {
    try {
      fs.chmodSync(path.join(tmp, "ro"), 0o755);
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("REGRESSION: refuses to start with an invalid policy config instead of silently using defaults", () => {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(ws);
    fs.writeFileSync(
      path.join(ws, "agent-monitor.config.json"),
      JSON.stringify({ rules: [{ id: "typo", action: "file.read", decision: "DENNY" }] }),
    );
    const res = runProxy(["-w", ws, "--", process.execPath, ...ECHO_SERVER], PING);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Refusing to start");
    expect(res.stdout).toBe("");
  }, 30000);

  it("REGRESSION: falls back to per-user storage when the workspace is not writable, and answers requests", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const ro = path.join(tmp, "ro");
    fs.mkdirSync(ro);
    fs.chmodSync(ro, 0o555);
    const home = path.join(tmp, "home");
    fs.mkdirSync(home);

    const res = runProxy(["-w", ro, "--", process.execPath, ...ECHO_SERVER], PING, { HOME: home });
    expect(res.stderr).toContain("using per-user storage");
    expect(res.stdout).toContain('"id":1');
    expect(fs.existsSync(path.join(home, ".agent-monitor", "workspaces"))).toBe(true);
    // Client EOF shuts the proxy down cleanly.
    expect(res.status).toBe(0);
  }, 30000);

  it("exits with the downstream server's exit code when the server dies", () => {
    const ws = path.join(tmp, "ws2");
    fs.mkdirSync(ws);
    const res = runProxy(["-w", ws, "--", process.execPath, "-e", "process.exit(3)"], "");
    expect(res.status).toBe(3);
  }, 30000);
});

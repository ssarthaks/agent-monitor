import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommandTool } from "../src/index.js";

const posix = process.platform !== "win32";
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "am-exec-timeout-"));
const ctx = { sessionId: "s", agentId: "a", workspaceRoot: ws };

describe.skipIf(!posix)("run_command timeout enforcement", () => {
  it("REGRESSION: terminates a command that ignores SIGTERM", async () => {
    const started = Date.now();
    const res = await runCommandTool.execute(
      { command: "trap '' TERM; sleep 30", timeoutMs: 300 },
      ctx,
    );
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);

  it("REGRESSION: terminates background jobs that keep the output pipe open", async () => {
    const started = Date.now();
    const res = await runCommandTool.execute(
      { command: "sleep 30 & sleep 30", timeoutMs: 300 },
      ctx,
    );
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);

  it("does not affect commands that finish in time", async () => {
    const res = await runCommandTool.execute({ command: "echo ok", timeoutMs: 5000 }, ctx);
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("ok");
  });
});

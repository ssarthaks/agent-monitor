import { spawn } from "node:child_process";
import { ProcessExecParams, ProcessExecResult } from "@agent-monitor/core";
import { ToolDefinition } from "../runtime.js";
import {
  resolveSafeWorkspacePath,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_BYTES,
  truncateOutput,
} from "./guardrails.js";

/** Process groups of commands still running, killed if Agent Monitor exits first. */
const activeProcessGroups = new Set<number>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const pgid of activeProcessGroups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
    }
  });
}

/**
 * Sends a signal to the command and everything it spawned. On POSIX the shell
 * runs in its own process group, so background jobs and pipelines are included.
 */
function signalCommandTree(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Group already gone; fall back to the direct child.
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

export const runCommandTool: ToolDefinition<
  ProcessExecParams,
  ProcessExecResult
> = {
  name: "run_command",
  actionKind: "process.exec",
  category: "process",
  description:
    "Execute a shell command within the workspace directory with timeout and bounded buffer.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The shell command line to execute",
      },
      cwd: {
        type: "string",
        description: "Optional working subdirectory within workspace",
      },
      timeoutMs: {
        type: "integer",
        description: "Command timeout in milliseconds (defaults to 30000)",
      },
    },
    required: ["command"],
  },
  execute: async (params, ctx) => {
    let targetCwd = ctx.workspaceRoot;
    if (params.cwd) {
      const { safePath, isOutsideWorkspace, reason } = resolveSafeWorkspacePath(
        params.cwd,
        ctx.workspaceRoot,
      );
      if (isOutsideWorkspace) {
        throw new Error(`Security Violation: Cwd ${reason}`);
      }
      targetCwd = safePath;
    }

    const timeoutMs = params.timeoutMs || DEFAULT_COMMAND_TIMEOUT_MS;
    const startTime = Date.now();

    return new Promise<ProcessExecResult>((resolve) => {
      let stdoutBuffer = "";
      let stderrBuffer = "";
      let timedOut = false;

      const isWin = process.platform === "win32";
      const shell = isWin ? "cmd.exe" : "/bin/sh";
      const shellArgs = isWin
        ? ["/d", "/s", "/c", params.command]
        : ["-c", params.command];

      // Sanitize environment: do not pass parent API keys, secrets, or auth tokens
      const sensitivePattern =
        /(KEY|TOKEN|SECRET|AUTH|PASS|CREDENTIAL|PRIVATE|BEARER|DATABASE_URL)/i;
      const allowedExact = new Set([
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "USERNAME",
        "SHELL",
        "LANG",
        "TERM",
        "TMPDIR",
        "TEMP",
        "TMP",
        "NODE_ENV",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
      ]);

      const childEnv: Record<string, string> = { PAGER: "cat" };
      for (const [k, v] of Object.entries(process.env)) {
        if (!v) continue;
        if (sensitivePattern.test(k)) continue;
        if (
          allowedExact.has(k) ||
          k.startsWith("LC_") ||
          k.startsWith("npm_config_") ||
          k.startsWith("NVM_")
        ) {
          childEnv[k] = v;
        }
      }

      const child = spawn(shell, shellArgs, {
        cwd: targetCwd,
        env: childEnv,
        // Own process group on POSIX so a timeout can terminate the whole tree.
        detached: !isWin,
      });

      let exited = false;
      let killTimer: NodeJS.Timeout | undefined;
      child.once("exit", () => {
        exited = true;
        if (killTimer) clearTimeout(killTimer);
      });
      if (!isWin && child.pid) {
        installExitHook();
        activeProcessGroups.add(child.pid);
      }

      const timer = setTimeout(() => {
        timedOut = true;
        signalCommandTree(child, "SIGTERM");
        // `child.killed` only means a signal was delivered, not that the process
        // exited; escalate unconditionally unless we observed the exit.
        killTimer = setTimeout(() => {
          if (!exited) signalCommandTree(child, "SIGKILL");
        }, 1000);
      }, timeoutMs);

      const releaseGroup = () => {
        if (child.pid) activeProcessGroups.delete(child.pid);
      };

      child.stdout.on("data", (data) => {
        if (
          Buffer.byteLength(stdoutBuffer, "utf8") <
          MAX_COMMAND_OUTPUT_BYTES * 2
        ) {
          stdoutBuffer += data.toString("utf8");
        }
      });

      child.stderr.on("data", (data) => {
        if (
          Buffer.byteLength(stderrBuffer, "utf8") <
          MAX_COMMAND_OUTPUT_BYTES * 2
        ) {
          stderrBuffer += data.toString("utf8");
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        releaseGroup();
        const durationMs = Date.now() - startTime;
        resolve({
          command: params.command,
          stdout: truncateOutput(stdoutBuffer),
          stderr: truncateOutput(
            `Process spawn error: ${err.message}\n${stderrBuffer}`,
          ),
          exitCode: 1,
          durationMs,
          timedOut,
        });
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (timedOut && !isWin) {
          // Reap any stragglers left in the group after the shell exited.
          signalCommandTree(child, "SIGKILL");
        }
        releaseGroup();
        const durationMs = Date.now() - startTime;

        if (timedOut) {
          stderrBuffer += `\n[Command timed out after ${timeoutMs}ms]`;
        }

        resolve({
          command: params.command,
          stdout: truncateOutput(stdoutBuffer),
          stderr: truncateOutput(stderrBuffer),
          exitCode: timedOut ? 124 : code,
          durationMs,
          timedOut,
        });
      });
    });
  },
};

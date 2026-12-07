import pc from "picocolors";
import {
  AuthTokenSource,
  FileAuthTokenSource,
  PolicyConfigError,
  PolicyInitResult,
  SessionRepository,
  StaticAuthTokenSource,
  SyncedPolicyEngine,
  ensureAuthToken,
  generateAuthToken,
  initializePolicy,
} from "@agent-monitor/server";

export type LogFn = (message: string) => void;

const stderrLog: LogFn = (message) => process.stderr.write(`${message}\n`);

/**
 * Opens the shared policy for a CLI process. The active policy in SQLite is
 * enforced; `configPath` is imported only when the database has no policy
 * yet. A config file that differs from the active policy is reported, never
 * applied. Returns null (after printing why) when the initial import is
 * required but the file is invalid: callers must refuse to start.
 */
export function openSharedPolicy(
  repository: SessionRepository,
  configPath: string,
  log: LogFn = stderrLog,
): { engine: SyncedPolicyEngine; result: PolicyInitResult } | null {
  try {
    const { engine, result } = initializePolicy(repository, { configPath, actor: "system" });
    if (result.action === "imported-config") {
      log(pc.green(`[Agent Monitor] Imported ${configPath} as policy v${result.versionNumber} (revision ${result.revision}).`));
    } else if (result.action === "bootstrapped-defaults") {
      log(pc.dim(`[Agent Monitor] No policy found; activated the built-in default policy (revision ${result.revision}).`));
    }
    if (result.drift.status === "differs" || result.drift.status === "invalid-config") {
      log(pc.yellow(`[Agent Monitor] Note: ${result.drift.message}`));
    }
    return { engine, result };
  } catch (err) {
    if (err instanceof PolicyConfigError) {
      // Fail closed: silently falling back to defaults would drop the user's
      // DENY/ASK rules while appearing to protect them.
      log(
        pc.red(
          `[Agent Monitor] Refusing to start: ${err.message}\n` +
            `Fix the file (validate with: agent-monitor config validate ${configPath}) or remove it to use the built-in defaults.`,
        ),
      );
      return null;
    }
    throw err;
  }
}

/**
 * Token source for a server started by the CLI: the per-install token file,
 * created on first use. If it cannot be created (for example a read-only
 * home directory), falls back to a token that exists only in this process:
 * the API stays authenticated, but CLI clients in other processes cannot
 * reach it until the file problem is fixed.
 */
export function serverTokenSource(log: LogFn = stderrLog): AuthTokenSource {
  try {
    ensureAuthToken();
    return new FileAuthTokenSource();
  } catch (err: any) {
    log(
      pc.yellow(
        `[Agent Monitor] Warning: cannot use the API token file (${err.message}). ` +
          `Using a temporary token for this process; other CLI commands cannot call this server. Recover with: agent-monitor auth rotate`,
      ),
    );
    return new StaticAuthTokenSource(generateAuthToken());
  }
}

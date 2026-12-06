import pc from "picocolors";
import {
  AuthTokenError,
  ensureAuthToken,
  inspectAuthToken,
  rotateAuthToken,
} from "@agent-monitor/server";
import { ServerIdentityError, apiFetch, authFailureHint } from "../api-client.js";

export interface AuthCliOptions {
  port?: number;
  json?: boolean;
}

function serverPort(options: AuthCliOptions): number {
  return options.port || Number(process.env.AGENT_MONITOR_PORT) || 4040;
}

/** `agent-monitor auth status`: token file location, permissions and fingerprint. Never prints the token. */
export async function runAuthStatusCommand(options: AuthCliOptions = {}): Promise<void> {
  const status = inspectAuthToken();
  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(pc.bold("\nAGENT MONITOR — API authentication\n"));
    console.log(`  Token file:   ${status.path}`);
    if (!status.exists) {
      console.log(`  Status:       ${pc.yellow("missing")} ${pc.dim("(created by `agent-monitor setup`, the first server start, or `agent-monitor auth rotate`)")}`);
    } else {
      console.log(`  Status:       ${status.valid && status.permissionsOk ? pc.green("ok") : pc.red("problem")}`);
      if (status.fingerprint) console.log(`  Fingerprint:  ${status.fingerprint} ${pc.dim("(identifies the token; not the token itself)")}`);
      if (status.modifiedAt) console.log(`  Last changed: ${new Date(status.modifiedAt).toISOString()}`);
      for (const problem of status.problems) console.log(pc.red(`  ! ${problem}`));
      if (status.problems.length > 0) console.log(pc.dim("  Recover with: agent-monitor auth rotate"));
    }
    console.log();
  }
  if (!status.exists || !status.valid || !status.permissionsOk) process.exitCode = 1;
}

/**
 * `agent-monitor auth rotate`: replaces the token. Running servers that read
 * the token file pick up the new token on the next request; every dashboard
 * session issued under the old token is invalidated. Also the recovery path
 * for a missing, corrupt or exposed token.
 */
export async function runAuthRotateCommand(options: AuthCliOptions = {}): Promise<void> {
  const rotated = rotateAuthToken();
  if (options.json) {
    console.log(JSON.stringify({ rotated: true, path: rotated.path, fingerprint: rotated.fingerprint }, null, 2));
    return;
  }
  console.log(pc.green(`\n✓ Generated a new API token`));
  console.log(`  Token file:  ${rotated.path}`);
  console.log(`  Fingerprint: ${rotated.fingerprint}`);
  console.log(pc.dim("  Running servers switch to it on their next request. Dashboards must pair again (agent-monitor auth pair).\n"));
}

/** `agent-monitor auth pair`: asks the running server for a single-use dashboard pairing code. */
export async function runAuthPairCommand(options: AuthCliOptions = {}): Promise<void> {
  try {
    ensureAuthToken();
  } catch (err) {
    if (err instanceof AuthTokenError) throw new Error(`${err.message}`);
    throw err;
  }
  const port = serverPort(options);
  const url = `http://127.0.0.1:${port}`;
  let res: Response;
  try {
    res = await apiFetch(`${url}/auth/pairing-codes`, { method: "POST" });
  } catch (err) {
    if (err instanceof ServerIdentityError) throw err;
    throw new Error(`No Agent Monitor server is reachable at ${url}. Start one with: agent-monitor server --port ${port}`);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(authFailureHint(res.status) ?? body.error ?? `Server returned ${res.status}`);
  }
  const pairing = (await res.json()) as { code: string; expiresAt: number };
  if (options.json) {
    console.log(JSON.stringify({ ...pairing, dashboard: url }, null, 2));
    return;
  }
  console.log(`\n  Dashboard:     ${pc.underline(url)}`);
  console.log(`  Pairing code:  ${pc.bold(pc.green(pairing.code))}`);
  console.log(pc.dim(`  Single use, expires ${new Date(pairing.expiresAt).toLocaleTimeString()}.\n`));
}

import path from "node:path";
import fs from "node:fs";
import pc from "picocolors";
import {
  createDatabase,
  checkDatabaseHealth,
  DatabaseHealthInfo,
  PolicyDrift,
  PolicyStore,
  SessionRepository,
  TokenFileStatus,
  inspectAuthToken,
} from "@agent-monitor/server";
import { locateDatabasePath } from "../storage.js";

export interface HealthCommandOptions {
  workspace?: string;
  db?: string;
  port?: number;
  json?: boolean;
}

export async function runHealthCommand(
  options: HealthCommandOptions = {},
): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const dbPath = locateDatabasePath(workspaceRoot, { db: options.db });
  const serverPort = options.port || 4040;

  let dbHealth: DatabaseHealthInfo | null = null;
  let serverHealth: any = null;
  let policy: { revision: number; versionNumber: number | null; drift: PolicyDrift } | null = null;
  const configPath = path.join(workspaceRoot, "agent-monitor.config.json");

  if (fs.existsSync(dbPath)) {
    try {
      const db = createDatabase(dbPath);
      dbHealth = checkDatabaseHealth(db);
      try {
        const store = new PolicyStore(new SessionRepository(db));
        const snapshot = store.snapshot();
        policy = {
          revision: snapshot.revision,
          versionNumber: snapshot.version?.versionNumber ?? null,
          drift: store.checkDrift(configPath),
        };
      } finally {
        db.close();
      }
    } catch (err: any) {
      dbHealth = {
        status: "corrupt",
        journalMode: "unknown",
        foreignKeys: false,
        busyTimeout: 0,
        pageSize: 0,
        pageCount: 0,
        integrityCheck: err.message,
        quickCheck: err.message,
        migrationsVersion: 0,
        checkedAt: Date.now(),
      };
    }
  }

  try {
    const res = await fetch(`http://127.0.0.1:${serverPort}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      serverHealth = await res.json();
    }
  } catch {}

  let token: TokenFileStatus;
  try {
    token = inspectAuthToken();
  } catch (err: any) {
    token = { path: "", exists: false, valid: false, permissionsOk: false, problems: [err.message] };
  }

  const overallStatus =
    dbHealth?.status === "corrupt"
      ? "unhealthy"
      : dbHealth?.status === "ok"
        ? "healthy"
        : "degraded";

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          status: overallStatus,
          database: dbHealth,
          server: serverHealth,
          policy,
          apiToken: {
            path: token.path,
            exists: token.exists,
            valid: token.valid,
            permissionsOk: token.permissionsOk,
            problems: token.problems,
          },
          workspace: workspaceRoot,
          timestamp: Date.now(),
          version: "5.0.0",
        },
        null,
        2,
      ),
    );
    if (overallStatus === "unhealthy") {
      process.exitCode = 3;
    }
    return;
  }

  console.log(pc.bold("\nAGENT MONITOR — Health Diagnostics (v5.0.0)\n"));
  console.log(
    `  Overall Status:  ${
      overallStatus === "healthy"
        ? pc.green("● HEALTHY")
        : pc.red("● " + overallStatus.toUpperCase())
    }`,
  );
  console.log(`  Database Path:   ${pc.white(dbPath)}`);
  if (dbHealth) {
    console.log(
      `  DB Status:       ${
        dbHealth.status === "ok" ? pc.green("OK") : pc.red(dbHealth.status)
      }`,
    );
    console.log(
      `  Journal Mode:    ${pc.cyan(dbHealth.journalMode.toUpperCase())}`,
    );
    console.log(
      `  Integrity Check: ${
        dbHealth.integrityCheck === "ok"
          ? pc.green("ok")
          : pc.red(dbHealth.integrityCheck)
      }`,
    );
    console.log(
      `  Quick Check:     ${
        dbHealth.quickCheck === "ok"
          ? pc.green("ok")
          : pc.red(dbHealth.quickCheck)
      }`,
    );
    console.log(
      `  Migration Ver:   ${pc.yellow(dbHealth.migrationsVersion.toString())}`,
    );
  } else {
    console.log(`  DB Status:       ${pc.dim("Database file not found")}`);
  }
  if (policy) {
    console.log(
      `  Active Policy:   ${policy.versionNumber !== null ? `v${policy.versionNumber}, ` : ""}revision ${policy.revision}`,
    );
    const driftLabel: Record<PolicyDrift["status"], string> = {
      "in-sync": pc.green("matches agent-monitor.config.json"),
      differs: pc.yellow("differs from agent-monitor.config.json"),
      "no-config": pc.dim("no agent-monitor.config.json"),
      "invalid-config": pc.red("agent-monitor.config.json is invalid"),
      "no-active-policy": pc.yellow("no active policy yet"),
    };
    console.log(`  Policy File:     ${driftLabel[policy.drift.status]}`);
    if (policy.drift.message) console.log(pc.dim(`                   ${policy.drift.message}`));
  }
  console.log(
    `  API Token:       ${
      !token.exists
        ? pc.yellow("missing (created on first server start or by `agent-monitor setup`)")
        : token.valid && token.permissionsOk
          ? pc.green("ok")
          : pc.red(token.problems.join("; "))
    }`,
  );

  if (serverHealth) {
    console.log(
      `  Server API:      ${pc.green("Online")} on http://127.0.0.1:${serverPort}`,
    );
  } else {
    console.log(`  Server API:      ${pc.dim("Offline")}`);
  }
  console.log();

  if (overallStatus === "unhealthy") {
    process.exitCode = 3;
  }
}

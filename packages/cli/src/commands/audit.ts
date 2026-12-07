import path from "node:path";
import fs from "node:fs";
import pc from "picocolors";
import { createDatabase, SessionRepository } from "@agent-monitor/server";
import {
  verifyEventChain,
  generateSarifReport,
  AgentEvent,
} from "@agent-monitor/core";

export interface AuditCliOptions {
  workspace?: string;
  db?: string;
  session?: string;
  json?: boolean;
}

function getRepo(options: AuditCliOptions): {
  repo: SessionRepository;
  close: () => void;
} {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const dbDir = path.join(workspaceRoot, ".agent-monitor");
  const dbPath = options.db
    ? path.resolve(options.db)
    : path.join(dbDir, "data.db");

  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found at: ${dbPath}`);
  }

  const db = createDatabase(dbPath);
  const repo = new SessionRepository(db);
  return { repo, close: () => db.close() };
}

function collectEvents(
  repo: SessionRepository,
  sessionId?: string,
): AgentEvent[] {
  if (sessionId) return repo.getEvents(sessionId);
  return repo.listSessions(50).flatMap((s) => repo.getEvents(s.id));
}

export async function runAuditVerifyCommand(
  options: AuditCliOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    let sessionIds: string[] = [];
    if (options.session) {
      sessionIds = [options.session];
    } else {
      const sessions = repo.listSessions(100);
      sessionIds = sessions.map((s) => s.id);
    }

    const results: Array<{
      sessionId: string;
      eventCount: number;
      verified: boolean;
      brokenAtSequence?: number;
      reason?: string;
    }> = [];

    for (const sid of sessionIds) {
      const events = repo.getEvents(sid);
      const verification = verifyEventChain(events);
      results.push({
        sessionId: sid,
        eventCount: events.length,
        verified: verification.verified,
        brokenAtSequence: verification.brokenAtSequence,
        reason: verification.reason,
      });
    }

    const allValid = results.every((r) => r.verified);

    if (options.json) {
      console.log(
        JSON.stringify({ verified: allValid, sessions: results }, null, 2),
      );
      return;
    }

    console.log(
      pc.bold("\nAGENT MONITOR — Cryptographic Audit Log Verification (V4)\n"),
    );
    if (results.length === 0) {
      console.log(pc.dim("  No sessions found to verify.\n"));
      return;
    }

    for (const r of results) {
      if (r.verified) {
        console.log(
          `  ✓ Session ${pc.cyan(r.sessionId)}: ${pc.green("CHAIN VALID")} (${r.eventCount} events)`,
        );
      } else {
        console.log(
          `  ❌ Session ${pc.cyan(r.sessionId)}: ${pc.red("TAMPER DETECTED / BROKEN CHAIN")}`,
        );
        console.log(`     Failed at Sequence #${r.brokenAtSequence}`);
        if (r.reason) console.log(`     Reason: ${r.reason}`);
      }
    }

    console.log();
    if (allValid) {
      console.log(
        pc.green(
          "✓ Hash chain verified: no gaps, reordering or edited events found. (The chain is unkeyed: a process that can write the database could rebuild it. See SECURITY_ASSESSMENT.md, AM-23.)\n",
        ),
      );
    } else {
      console.log(
        pc.red(
          "❌ Audit trail verification failed! Potential database tampering detected.\n",
        ),
      );
      process.exitCode = 3;
    }
  } finally {
    close();
  }
}

export interface AuditExportOptions extends AuditCliOptions {
  output?: string;
  format?: "ledger" | "sarif" | "json";
}

export async function runAuditExportCommand(
  options: AuditExportOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    const format = options.format || (options.json ? "json" : "ledger");

    let outputContent = "";

    if (format === "sarif") {
      const events = collectEvents(repo, options.session);
      const session = options.session ? repo.getSession(options.session) : null;
      const sarifReport = generateSarifReport(events, session);
      outputContent = JSON.stringify(sarifReport, null, 2);
    } else if (format === "json") {
      const events = collectEvents(repo, options.session);
      outputContent = JSON.stringify({ events }, null, 2);
    } else {
      // canonical text ledger
      outputContent = repo.exportLedger(options.session);
    }

    if (options.output) {
      const outPath = path.resolve(options.output);
      fs.writeFileSync(outPath, outputContent, "utf8");
      if (!options.json) {
        console.log(
          pc.green(`✓ Exported ${format.toUpperCase()} audit log to: ${outPath}`),
        );
      } else {
        console.log(JSON.stringify({ exported: true, format, path: outPath }));
      }
    } else {
      console.log(outputContent);
    }
  } finally {
    close();
  }
}

import path from "node:path";
import fs from "node:fs";
import pc from "picocolors";
import {
  PolicyEngine,
  RiskAnalyzer,
  ActionKind,
  ActionCategory,
  PolicyDecision,
  PolicyRuleCandidate,
  sanitizeForDisplay,
} from "@agent-monitor/core";
import {
  resolveSafeWorkspacePath,
  computePolicyPathAliases,
} from "@agent-monitor/agent";
import { PolicyStore, createDatabase, SessionRepository } from "@agent-monitor/server";
import { locateDatabasePath } from "../storage.js";

export interface PolicyCheckOptions {
  action?: string;
  command?: string;
  path?: string;
  workspace?: string;
  config?: string;
  /** Database to read the active policy from (default: the workspace database). */
  db?: string;
  /** Show every matching rule in precedence order and how the winner was chosen. */
  explain?: boolean;
  /** Print the full evaluation trace as JSON. */
  json?: boolean;
}

function colorDecision(decision: PolicyDecision): string {
  if (decision === "DENY") return pc.red(decision);
  if (decision === "ASK") return pc.yellow(decision);
  return pc.green(decision);
}

function printCandidates(candidates: PolicyRuleCandidate[], indent: string): void {
  if (candidates.length === 0) {
    console.log(`${indent}${pc.dim("(no rule matched)")}`);
    return;
  }
  candidates.forEach((c, i) => {
    const marker = i === 0 ? pc.bold("→") : " ";
    console.log(
      `${indent}${marker} ${pc.white(c.ruleId)} ${colorDecision(c.decision)} ` +
        pc.dim(`specificity ${c.specificity} [${c.specificityBreakdown.join(", ") || "action only"}], declared #${c.declarationOrder + 1}`),
    );
  });
}

export async function runPolicyCheckCommand(
  options: PolicyCheckOptions,
): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const configPath = options.config
    ? path.resolve(options.config)
    : path.join(workspaceRoot, "agent-monitor.config.json");

  // Which policy to simulate: an explicit --config is a what-if preview of
  // that file. Otherwise the active policy in the workspace database (what
  // enforcement uses), or, before first start, the file / defaults that will
  // be imported.
  let policyEngine: PolicyEngine | undefined;
  let policySource: { kind: "database" | "config" | "defaults"; path?: string; revision?: number; versionNumber?: number };
  let driftNote: string | undefined;
  const dbPath = locateDatabasePath(workspaceRoot, { db: options.db });
  if (!options.config && fs.existsSync(dbPath)) {
    const db = createDatabase(dbPath);
    try {
      const store = new PolicyStore(new SessionRepository(db));
      const { revision, version } = store.snapshot();
      if (version) {
        const engine = new PolicyEngine();
        engine.setRules(store.createEngine().getRules());
        engine.setDefaultDecision(version.defaultDecision);
        engine.setTimeoutMs(version.timeoutMs);
        engine.setVersion(revision);
        policyEngine = engine;
        policySource = { kind: "database", path: dbPath, revision, versionNumber: version.versionNumber };
        const drift = store.checkDrift(configPath);
        if (drift.status === "differs" || drift.status === "invalid-config") driftNote = drift.message;
      }
    } finally {
      db.close();
    }
  }
  if (!policyEngine) {
    if (fs.existsSync(configPath)) {
      try {
        const config = PolicyEngine.loadFromFile(configPath);
        policyEngine = new PolicyEngine(config);
        policySource = { kind: "config", path: configPath };
      } catch (err: any) {
        console.error(pc.red(`\n❌ Configuration Error: ${err.message}\n`));
        process.exit(1);
      }
    } else {
      policyEngine = new PolicyEngine();
      policySource = { kind: "defaults" };
    }
  }

  const actionKind = (options.action ||
    (options.command ? "process.exec" : "file.read")) as ActionKind;
  let category: ActionCategory = "file";
  if (actionKind.startsWith("process.")) category = "process";
  if (actionKind.startsWith("network.")) category = "network";

  const params: Record<string, any> = {};
  if (options.command) params.command = options.command;
  if (options.path) params.path = options.path;

  // 1. Check workspace containment and compute the same path aliases the
  //    runtime and MCP proxy evaluate (decoded, absolute, symlink-resolved).
  let isOutsideWorkspace = false;
  let targetPaths: string[] | undefined;
  if (params.path) {
    const pathCheck = resolveSafeWorkspacePath(params.path, workspaceRoot);
    isOutsideWorkspace = pathCheck.isOutsideWorkspace;
    targetPaths = computePolicyPathAliases(params.path, workspaceRoot);
  }

  // 2. Calculate Risk (Dry-Run)
  const riskAnalyzer = new RiskAnalyzer();
  const risk = riskAnalyzer.analyze(actionKind, params, {
    isOutsideWorkspace,
  });

  // 3. Evaluate Policy (Dry-Run). explain() runs the same code path as
  //    evaluate(); its `evaluation` is exactly what enforcement would decide.
  const explanation = policyEngine.explain(
    {
      kind: actionKind,
      category,
      params,
      risk,
      targetPaths,
    },
    {
      workspaceRoot,
      isOutsideWorkspace,
    },
  );
  const evaluation = explanation.evaluation;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          action: actionKind,
          category,
          params,
          workspace: workspaceRoot,
          isOutsideWorkspace,
          targetPaths: targetPaths ?? [],
          risk,
          decision: evaluation.decision,
          policySource: policySource!,
          policyDrift: driftNote,
          explanation,
        },
        null,
        2,
      ),
    );
    return;
  }

  // 3. Render Formatted Output
  console.log(
    "\n" +
      pc.bold(
        pc.cyan(
          "╔════════════════════════════════════════════════════════════════════╗",
        ),
      ),
  );
  console.log(
    pc.bold(pc.cyan("║")) +
      "  " +
      pc.bold(pc.white("AGENT MONITOR — Policy Dry Run Simulator")) +
      " " +
      pc.dim("(v5.0.0)") +
      "        " +
      pc.bold(pc.cyan("║")),
  );
  console.log(
    pc.bold(
      pc.cyan(
        "╚════════════════════════════════════════════════════════════════════╝",
      ),
    ),
  );
  console.log();
  const src = policySource!;
  console.log(
    `  ${pc.bold("Policy:")}         ${
      src.kind === "database"
        ? `active policy v${src.versionNumber}, revision ${src.revision} ${pc.dim(`(${src.path})`)}`
        : src.kind === "config"
          ? `${src.path} ${pc.dim("(preview of the file)")}`
          : pc.dim("built-in defaults")
    }`,
  );
  if (driftNote) console.log(pc.yellow(`  Note: ${driftNote}`));
  console.log(`  ${pc.bold("Action:")}         ${pc.white(actionKind)}`);
  if (params.command) {
    console.log(`  ${pc.bold("Command:")}        ${pc.cyan(sanitizeForDisplay(params.command))}`);
  }
  if (params.path) {
    console.log(`  ${pc.bold("Path:")}           ${pc.cyan(sanitizeForDisplay(params.path))}`);
    if (isOutsideWorkspace) {
      console.log(
        `  ${pc.bold("Workspace:")}      ${pc.red("OUTSIDE WORKSPACE")}`,
      );
    }
  }
  console.log(
    `  ${pc.bold("Risk Score:")}     ${
      risk.score >= 50
        ? pc.red(`${risk.score}/100 (${risk.level})`)
        : pc.green(`${risk.score}/100 (${risk.level})`)
    }`,
  );
  console.log();

  let decisionBadge = pc.green("● ALLOW (Permitted to execute immediately)");
  if (evaluation.decision === "DENY") {
    decisionBadge = pc.red("⛔ DENY (Blocked by policy — will not execute)");
  } else if (evaluation.decision === "ASK") {
    decisionBadge = pc.yellow(
      "⚠️  ASK (Requires human approval before execution)",
    );
  }

  console.log(`  ${pc.bold("Decision:")}       ${decisionBadge}`);
  console.log(
    `  ${pc.bold("Specificity:")}    ${pc.dim(evaluation.specificity.toString())}`,
  );
  console.log(
    `  ${pc.bold("Matched Rules:")}  ${
      evaluation.matchedPolicies.length > 0
        ? pc.yellow(evaluation.matchedPolicies.join(", "))
        : pc.dim("(default fallback)")
    }`,
  );
  console.log(`  ${pc.bold("Reason:")}         ${pc.white(evaluation.reason)}`);

  if (explanation.segments && explanation.segments.length > 1) {
    console.log();
    console.log(
      `  ${pc.bold("Compound command:")} each simple command is evaluated; the most restrictive decision wins.`,
    );
    for (const seg of explanation.segments) {
      const winner = seg.matchingRules[0]?.ruleId ?? "default";
      console.log(
        `    ${colorDecision(seg.decision).padEnd(15)} ${pc.cyan(sanitizeForDisplay(seg.command, 200))} ${pc.dim(`(${winner})`)}`,
      );
    }
  }

  if (options.explain) {
    console.log();
    console.log(`  ${pc.bold("Precedence:")}     ${pc.dim(explanation.precedence)}`);
    console.log(
      `  ${pc.bold("Default:")}        ${colorDecision(explanation.defaultDecision)}${
        explanation.usedDefault ? pc.yellow(" (applied: no rule matched)") : pc.dim(" (not applied)")
      }`,
    );
    if (targetPaths && targetPaths.length > 1) {
      console.log(
        `  ${pc.bold("Path aliases:")}   ${pc.dim(targetPaths.map((p) => sanitizeForDisplay(p, 200)).join(", "))}`,
      );
    }
    const compound = Boolean(explanation.segments && explanation.segments.length > 1);
    console.log(
      `  ${pc.bold(compound ? "Rules matching the full command string (winner first):" : "Matching rules (winner first):")}`,
    );
    printCandidates(explanation.matchingRules, "    ");
    if (compound && explanation.segments) {
      for (const seg of explanation.segments) {
        console.log(`  ${pc.bold("Segment:")} ${pc.cyan(sanitizeForDisplay(seg.command, 200))}`);
        printCandidates(seg.matchingRules, "    ");
      }
    }
    console.log();
    console.log(`  ${pc.bold("Next step:")}      ${explanation.recommendation}`);
  }
  console.log();
}

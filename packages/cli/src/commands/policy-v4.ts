import path from "node:path";
import fs from "node:fs";
import pc from "picocolors";
import {
  CONFIG_FILE_NAME,
  PolicyExportConflictError,
  PolicyRevisionConflictError,
  PolicyStore,
  createDatabase,
  SessionRepository,
} from "@agent-monitor/server";
import {
  validatePolicy,
  MAX_POLICY_BYTES,
  listPolicyPresets,
  getPolicyPreset,
} from "@agent-monitor/core";
import { ensureGitIgnore, locateDatabasePath, resolveDatabasePath } from "../storage.js";

export interface PolicyCliOptions {
  workspace?: string;
  db?: string;
  port?: number;
  json?: boolean;
  /** Refuse the change unless the active policy is still at this revision. */
  expectRevision?: string | number;
}

function parseExpectedRevision(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--expect-revision must be a non-negative integer, got '${value}'`);
  }
  return n;
}

function getRepo(options: PolicyCliOptions): {
  repo: SessionRepository;
  dbPath: string;
  close: () => void;
} {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  // Same lookup as the proxy and server (including global-storage fallbacks).
  const dbPath = locateDatabasePath(workspaceRoot, { db: options.db });

  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `SQLite database not found at: ${dbPath}. Start Agent Monitor once in this workspace, or run \`agent-monitor policy import\`.`,
    );
  }

  const db = createDatabase(dbPath);
  const repo = new SessionRepository(db);
  return { repo, dbPath, close: () => db.close() };
}

function describeConflict(err: PolicyRevisionConflictError): string {
  return `${err.message}. Review the current policy (agent-monitor policy versions) and retry with --expect-revision ${err.currentRevision}.`;
}

export async function runPolicyVersionsCommand(
  options: PolicyCliOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    const versions = repo.listPolicyVersions();

    if (options.json) {
      console.log(JSON.stringify({ versions }, null, 2));
      return;
    }

    console.log(pc.bold("\nAGENT MONITOR — Policy Versions\n"));
    if (versions.length === 0) {
      console.log(pc.dim("  No policy versions found in database.\n"));
      return;
    }

    for (const v of versions) {
      const activeMarker = v.isActive ? pc.green(" [ACTIVE]") : "";
      console.log(
        `  ${pc.cyan(v.id)} (v${v.versionNumber}) - ${pc.bold(v.description || v.name || "No description")}${activeMarker}`,
      );
      console.log(
        `    Created By: ${v.createdBy} | Rules: ${v.rules.length} | Hash: ${v.hash.substring(0, 12)} | Created: ${new Date(v.createdAt).toISOString()}`,
      );
      console.log();
    }
  } finally {
    close();
  }
}

export async function runPolicyRollbackCommand(
  targetVersion: string | number,
  options: PolicyCliOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    const vNum = parseInt(String(targetVersion).replace(/^v/, ""), 10);
    if (isNaN(vNum)) {
      throw new Error(
        `Invalid version number for rollback: '${targetVersion}'`,
      );
    }

    const newVersion = repo.rollbackPolicyVersion(
      vNum,
      "operator-cli",
      parseExpectedRevision(options.expectRevision),
    );

    if (options.json) {
      console.log(
        JSON.stringify(
          { success: true, activatedVersion: newVersion },
          null,
          2,
        ),
      );
      return;
    }

    console.log(
      pc.green(
        `\n✓ Successfully rolled back to policy version ${pc.bold(String(targetVersion))}`,
      ),
    );
    console.log(
      `  New active version created: ${pc.cyan(newVersion.id)} (v${newVersion.versionNumber}), policy revision ${repo.getPolicyRevision()}\n`,
    );
  } catch (err) {
    if (err instanceof PolicyRevisionConflictError) throw new Error(describeConflict(err));
    throw err;
  } finally {
    close();
  }
}

export async function runPolicyToggleRuleCommand(
  ruleId: string,
  enabled: boolean,
  options: PolicyCliOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    const newVersion = repo.togglePolicyRule(
      ruleId,
      enabled,
      "operator-cli",
      parseExpectedRevision(options.expectRevision),
    );

    if (options.json) {
      console.log(
        JSON.stringify(
          { success: true, ruleId, enabled, version: newVersion },
          null,
          2,
        ),
      );
      return;
    }

    const stateStr = enabled ? pc.green("ENABLED") : pc.yellow("DISABLED");
    console.log(`\n✓ Policy rule '${pc.bold(ruleId)}' is now ${stateStr}`);
    console.log(
      `  Updated policy version: ${pc.cyan(newVersion.id)} (v${newVersion.versionNumber}), policy revision ${repo.getPolicyRevision()}`,
    );
    console.log(
      pc.dim(`  Running proxies and servers using this database apply it on their next decision.\n`),
    );
  } catch (err) {
    if (err instanceof PolicyRevisionConflictError) throw new Error(describeConflict(err));
    throw err;
  } finally {
    close();
  }
}

export async function runPolicyDiffCommand(
  versionA: string | number,
  versionB: string | number,
  options: PolicyCliOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    const vANum = parseInt(String(versionA).replace(/^v/, ""), 10);
    const vBNum = parseInt(String(versionB).replace(/^v/, ""), 10);

    if (isNaN(vANum) || isNaN(vBNum)) {
      throw new Error(
        `Invalid version numbers for diff: '${versionA}', '${versionB}'`,
      );
    }

    const diff = repo.diffPolicyVersions(vANum, vBNum);

    if (options.json) {
      console.log(JSON.stringify({ diff }, null, 2));
      return;
    }

    console.log(
      pc.bold(`\nAGENT MONITOR — Policy Diff (v${vANum} -> v${vBNum})\n`),
    );
    console.log(`  Rules Added (${diff.addedRules.length}):`);
    for (const r of diff.addedRules) {
      console.log(
        pc.green(
          `    + [${r.id}] ${r.action || "*"} -> ${r.decision || "ALLOW"}`,
        ),
      );
    }
    console.log(`  Rules Removed (${diff.removedRules.length}):`);
    for (const r of diff.removedRules) {
      console.log(
        pc.red(
          `    - [${r.id}] ${r.action || "*"} -> ${r.decision || "ALLOW"}`,
        ),
      );
    }
    console.log(`  Rules Modified (${diff.modifiedRules.length}):`);
    for (const m of diff.modifiedRules) {
      console.log(pc.yellow(`    ~ [${m.ruleId}]`));
      for (const c of m.changes) {
        console.log(`        ${c}`);
      }
    }
    console.log();
  } finally {
    close();
  }
}

export async function runPolicyHistoryCommand(
  options: PolicyCliOptions = {},
): Promise<void> {
  const { repo, close } = getRepo(options);
  try {
    const history = repo.getPolicyAuditLog(50);

    if (options.json) {
      console.log(JSON.stringify({ history }, null, 2));
      return;
    }

    console.log(pc.bold("\nAGENT MONITOR — Policy Mutation Audit History\n"));
    if (history.length === 0) {
      console.log(pc.dim("  No policy mutation records found.\n"));
      return;
    }

    for (const item of history) {
      console.log(
        `  ${new Date(item.timestamp).toISOString()} [${pc.cyan(item.action)}] by ${pc.bold(item.actor)}`,
      );
      if (item.details?.reason)
        console.log(`    Reason: ${item.details.reason}`);
      if (item.details?.ruleId)
        console.log(`    Rule ID: ${item.details.ruleId}`);
      console.log();
    }
  } finally {
    close();
  }
}

export async function runPolicyValidateCommand(
  filePath: string,
  options: { json?: boolean } = {},
): Promise<void> {
  const fullPath = path.resolve(filePath);
  if (!fs.existsSync(fullPath)) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { valid: false, errors: [`Policy file not found: ${fullPath}`] },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
    console.error(
      pc.red(`\n❌ Error: Policy file not found at: ${fullPath}\n`),
    );
    process.exitCode = 1;
    return;
  }

  try {
    const raw = fs.readFileSync(fullPath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_POLICY_BYTES) {
      throw new Error(
        `Policy file size exceeds maximum limit of ${MAX_POLICY_BYTES / 1024} KB`,
      );
    }
    const parsed = JSON.parse(raw);
    const rules = parsed.rules || (Array.isArray(parsed) ? parsed : []);
    const defaultDecision =
      parsed.policy?.default || parsed.defaultDecision || "ALLOW";
    const timeoutMs = parsed.approval?.timeoutMs || parsed.timeoutMs || 300000;

    const validation = validatePolicy(rules, defaultDecision, timeoutMs);

    if (options.json) {
      console.log(JSON.stringify(validation, null, 2));
      if (!validation.valid) process.exitCode = 2;
      return;
    }

    console.log(
      pc.bold(`\nAGENT MONITOR — Policy Validation: ${pc.white(fullPath)}\n`),
    );
    if (validation.valid) {
      console.log(
        pc.green(
          `  ✓ Policy is VALID (${rules.length} rules, default: ${defaultDecision}, timeout: ${timeoutMs}ms)\n`,
        ),
      );
      if (validation.warnings.length > 0) {
        console.log(pc.yellow("  Warnings:"));
        validation.warnings.forEach((w) => console.log(`    - ${w}`));
        console.log();
      }
    } else {
      console.log(
        pc.red(
          `  ❌ Policy is INVALID (${validation.errors.length} errors):\n`,
        ),
      );
      validation.errors.forEach((e) => console.log(`    ${pc.red("•")} ${e}`));
      console.log();
      process.exitCode = 2;
    }
  } catch (err: any) {
    if (options.json) {
      console.log(
        JSON.stringify({ valid: false, errors: [err.message] }, null, 2),
      );
      process.exitCode = 1;
      return;
    }
    console.error(pc.red(`\n❌ Validation Error: ${err.message}\n`));
    process.exitCode = 1;
  }
}

export async function runPolicyPresetListCommand(
  options: { json?: boolean } = {},
): Promise<void> {
  const presets = listPolicyPresets();

  if (options.json) {
    console.log(JSON.stringify({ presets }, null, 2));
    return;
  }

  console.log(pc.bold("\nAGENT MONITOR — Curated Policy Presets (v5.0.0)\n"));
  for (const preset of presets) {
    console.log(
      `  ${pc.cyan(pc.bold(preset.id.padEnd(8)))} - ${pc.bold(preset.name)}`,
    );
    console.log(`    ${pc.dim(preset.description)}`);
    console.log(
      `    Default: ${pc.yellow(preset.defaultDecision)} | Rules: ${preset.rules.length} | Timeout: ${preset.timeoutMs / 1000}s`,
    );
    console.log();
  }
  console.log(
    pc.dim(
      "To apply a preset: agent-monitor policy preset use <id> [--force]\n",
    ),
  );
}

export async function runPolicyPresetShowCommand(
  presetName: string,
  options: { json?: boolean } = {},
): Promise<void> {
  const preset = getPolicyPreset(presetName);
  if (!preset) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { error: `Unknown policy preset: '${presetName}'` },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
    console.error(pc.red(`\n❌ Unknown policy preset: '${presetName}'`));
    console.log(pc.dim("Run 'agent-monitor policy preset list' to view available presets.\n"));
    process.exitCode = 1;
    return;
  }

  if (options.json) {
    console.log(JSON.stringify(preset, null, 2));
    return;
  }

  console.log(pc.bold(`\nAGENT MONITOR — Preset Details: ${pc.cyan(preset.id)}`));
  console.log(`  Name:        ${preset.name}`);
  console.log(`  Description: ${preset.description}`);
  console.log(`  Default:     ${pc.yellow(preset.defaultDecision)}`);
  console.log(`  Timeout:     ${preset.timeoutMs / 1000}s`);
  console.log(pc.bold(`\n  Rules (${preset.rules.length}):`));

  for (const r of preset.rules) {
    const color =
      r.decision === "DENY"
        ? pc.red
        : r.decision === "ASK"
          ? pc.yellow
          : pc.green;
    console.log(`    [${color(r.decision)}] ${pc.bold(r.id)} - ${r.name || ""}`);
    if (r.action) console.log(`      Action:  ${r.action}`);
    if (r.path) console.log(`      Path:    ${r.path}`);
    if (r.command) console.log(`      Command: ${r.command}`);
    if (r.reason) console.log(`      Reason:  ${pc.dim(r.reason)}`);
  }
  console.log();
}

export async function runPolicyPresetUseCommand(
  presetName: string,
  options: { workspace?: string; force?: boolean; json?: boolean } = {},
): Promise<void> {
  const preset = getPolicyPreset(presetName);
  if (!preset) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { error: `Unknown policy preset: '${presetName}'` },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
    console.error(pc.red(`\n❌ Unknown policy preset: '${presetName}'`));
    console.log(pc.dim("Run 'agent-monitor policy preset list' to view available presets.\n"));
    process.exitCode = 1;
    return;
  }

  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const configPath = path.join(workspaceRoot, "agent-monitor.config.json");

  if (fs.existsSync(configPath) && !options.force) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            applied: false,
            error: "Config file already exists. Use force=true to overwrite.",
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
    console.log(pc.yellow(`\n⚠️  Configuration file already exists:`));
    console.log(`   ${pc.white(configPath)}`);
    console.log(
      pc.dim(`\nUse --force to overwrite existing configuration with preset '${preset.id}'.\n`),
    );
    process.exitCode = 1;
    return;
  }

  const configContent = {
    policy: {
      default: preset.defaultDecision,
    },
    approval: {
      timeoutMs: preset.timeoutMs,
    },
    rules: preset.rules,
  };

  fs.writeFileSync(
    configPath,
    JSON.stringify(configContent, null, 2) + "\n",
    "utf8",
  );
  ensureGitIgnore(workspaceRoot);

  // The active policy lives in the database. Writing the file alone would not
  // change enforcement for an existing installation, so import it explicitly
  // (a new, reversible policy version). Without a database yet, the file is
  // imported on first start.
  const dbPath = locateDatabasePath(workspaceRoot);
  let imported: { revision: number; versionNumber?: number; previousVersion?: number } | null = null;
  if (fs.existsSync(dbPath)) {
    const db = createDatabase(dbPath);
    try {
      const repo = new SessionRepository(db);
      const previous = repo.getActivePolicyVersion();
      const result = new PolicyStore(repo).importConfig(configPath, { actor: "operator-cli" });
      imported = {
        revision: result.revision,
        versionNumber: result.version?.versionNumber ?? previous?.versionNumber,
        previousVersion: result.changed ? previous?.versionNumber : undefined,
      };
    } finally {
      db.close();
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          applied: true,
          preset: preset.id,
          configPath,
          rulesCount: preset.rules.length,
          activePolicy: imported
            ? { revision: imported.revision, versionNumber: imported.versionNumber, database: dbPath }
            : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    pc.bold(pc.green(`\n✓ Successfully applied preset '${pc.cyan(preset.id)}'`)),
  );
  console.log(`  Config location: ${pc.white(configPath)}`);
  console.log(`  Rules injected:  ${pc.bold(String(preset.rules.length))}`);
  console.log(`  Default mode:    ${pc.yellow(preset.defaultDecision)}`);
  console.log(
    pc.dim(`  ✓ Ensured .agent-monitor/ is excluded in .gitignore`),
  );
  if (imported) {
    console.log(
      `  Active policy:   v${imported.versionNumber}, revision ${imported.revision} (${dbPath})`,
    );
    if (imported.previousVersion !== undefined) {
      console.log(
        pc.dim(`  Undo with: agent-monitor policy rollback ${imported.previousVersion}`),
      );
    }
  } else {
    console.log(pc.dim(`  The policy is imported into the database on the first start.`));
  }
  console.log();
  console.log(pc.bold("Next steps:"));
  console.log(
    `  1. Test your policy: agent-monitor policy check --command "git push origin main"`,
  );
  console.log(`  2. Run an agent:     agent-monitor run --task "Your task"\n`);
}

export interface PolicyImportCliOptions extends PolicyCliOptions {
  file?: string;
  dryRun?: boolean;
}

/** `agent-monitor policy import`: apply a config file as a new active policy version. */
export async function runPolicyImportCommand(
  options: PolicyImportCliOptions = {},
): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const file = path.resolve(options.file || path.join(workspaceRoot, CONFIG_FILE_NAME));
  if (!fs.existsSync(file)) {
    throw new Error(`Policy file not found: ${file}`);
  }
  // Importing is how a fresh install gets its policy, so create the database if needed.
  const dbPath = options.dryRun
    ? locateDatabasePath(workspaceRoot, { db: options.db })
    : resolveDatabasePath(workspaceRoot, { db: options.db });
  const db = createDatabase(options.dryRun && !fs.existsSync(dbPath) ? ":memory:" : dbPath);
  try {
    const repo = new SessionRepository(db);
    const store = new PolicyStore(repo);
    let result;
    try {
      result = store.importConfig(file, {
        actor: "operator-cli",
        dryRun: options.dryRun,
        expectedRevision: parseExpectedRevision(options.expectRevision),
      });
    } catch (err) {
      if (err instanceof PolicyRevisionConflictError) throw new Error(describeConflict(err));
      throw err;
    }

    if (options.json) {
      console.log(JSON.stringify({ file, database: dbPath, ...result }, null, 2));
      return;
    }

    const { diff } = result;
    const lines = [
      ...diff.added.map((id) => pc.green(`    + ${id}`)),
      ...diff.removed.map((id) => pc.red(`    - ${id}`)),
      ...diff.changed.map((id) => pc.yellow(`    ~ ${id}`)),
      ...diff.settingsChanged.map((d) => pc.yellow(`    ~ ${d}`)),
    ];
    if (!result.changed && !result.dryRun) {
      console.log(pc.green(`\n✓ ${file} already matches the active policy (revision ${result.revision}). Nothing to import.\n`));
      return;
    }
    console.log(
      pc.bold(result.dryRun ? `\nDry run: importing ${file} would change:` : `\n✓ Imported ${file}`),
    );
    if (lines.length > 0) console.log(lines.join("\n"));
    else if (result.dryRun) console.log(pc.dim("    (no effective change)"));
    if (!result.dryRun && result.version) {
      console.log(
        `  Active policy: v${result.version.versionNumber}, revision ${result.previousRevision} -> ${result.revision}`,
      );
      console.log(pc.dim(`  Running proxies and servers using ${dbPath} apply it on their next decision.`));
      console.log(pc.dim(`  Pending approvals requested under the previous revision can no longer be approved.`));
    }
    console.log();
  } finally {
    db.close();
  }
}

export interface PolicyExportCliOptions extends PolicyCliOptions {
  output?: string;
  force?: boolean;
}

/** `agent-monitor policy export`: write the active policy to a config file. */
export async function runPolicyExportCommand(
  options: PolicyExportCliOptions = {},
): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const target = options.output === "-"
    ? "-"
    : path.resolve(options.output || path.join(workspaceRoot, CONFIG_FILE_NAME));
  const { repo, dbPath, close } = getRepo(options);
  try {
    const store = new PolicyStore(repo);
    let result;
    try {
      result = store.exportConfig(target, { force: options.force, actor: "operator-cli" });
    } catch (err) {
      if (err instanceof PolicyExportConflictError) {
        process.exitCode = 1;
        if (options.json) {
          console.log(JSON.stringify({ written: false, error: err.message }, null, 2));
        } else {
          console.error(pc.yellow(`\n⚠️  ${err.message}\n`));
        }
        return;
      }
      throw err;
    }
    if (target === "-") {
      process.stdout.write(result.content);
      return;
    }
    if (options.json) {
      const { content: _content, ...rest } = result;
      console.log(JSON.stringify({ ...rest, database: dbPath, revision: store.revision() }, null, 2));
      return;
    }
    if (!result.written) {
      console.log(pc.green(`\n✓ ${result.path} already matches the active policy (revision ${store.revision()}).\n`));
      return;
    }
    console.log(pc.green(`\n✓ Wrote the active policy (revision ${store.revision()}) to ${result.path}`));
    if (result.backupPath) console.log(pc.dim(`  Previous file saved as ${result.backupPath}`));
    console.log();
  } finally {
    close();
  }
}

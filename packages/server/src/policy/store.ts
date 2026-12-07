import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  DEFAULT_POLICY_RULES,
  EvaluatedAction,
  PolicyActionContext,
  PolicyDecision,
  PolicyDocument,
  PolicyEngine,
  PolicyEvaluation,
  PolicyExplanation,
  PolicyRule,
  PolicyVersion,
  canonicalRuleJson,
  policyDocumentFromConfig,
  policyDocumentToConfig,
  semanticPolicyHash,
  validatePolicy,
  withCurrentDefaultRules,
} from "@agent-monitor/core";
import { PolicyRevisionConflictError, SessionRepository } from "../db/repository.js";

/**
 * SQLite is the single source of truth for the active policy.
 *
 * - Every change of the active policy increments a global revision in the
 *   same transaction (see SessionRepository.bumpPolicyRevision).
 * - Every process (CLI, MCP proxy, dashboard server) evaluates with a
 *   SyncedPolicyEngine, which reloads whenever the revision changes.
 * - agent-monitor.config.json is an import/export format. It is imported
 *   automatically only when no policy exists yet; afterwards a difference
 *   between the file and the active policy is reported, never applied
 *   silently.
 */

export const CONFIG_FILE_NAME = "agent-monitor.config.json";

export interface PolicyConfigFile {
  /** Parsed file content, including non-policy keys (preserved on export). */
  raw: Record<string, unknown>;
  document: PolicyDocument;
}

export class PolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyConfigError";
  }
}

/** Reads and validates a config file. Throws PolicyConfigError when it cannot be used. */
export function readPolicyConfigFile(configPath: string): PolicyConfigFile {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (err: any) {
    throw new PolicyConfigError(`Cannot read ${configPath}: ${err.message}`);
  }
  const structural = PolicyEngine.validateConfig(raw);
  if (!structural.valid) {
    throw new PolicyConfigError(
      `Invalid policy configuration in ${configPath}:\n - ${structural.errors.join("\n - ")}`,
    );
  }
  const userRules = Array.isArray(raw.rules) ? (raw.rules as PolicyRule[]) : [];
  const document = policyDocumentFromConfig(raw as any);
  // Validate what the user wrote (bounds, duplicate ids among their rules,
  // matchers). A user rule may reuse a built-in id to override it.
  const semantic = validatePolicy(
    userRules.length > 0 ? userRules : DEFAULT_POLICY_RULES,
    document.defaultDecision,
    document.timeoutMs,
  );
  if (!semantic.valid) {
    throw new PolicyConfigError(
      `Invalid policy configuration in ${configPath}:\n - ${semantic.errors.join("\n - ")}`,
    );
  }
  return { raw, document };
}

export type PolicyDriftStatus =
  | "in-sync"
  | "differs"
  | "no-config"
  | "invalid-config"
  | "no-active-policy";

export interface PolicyDrift {
  status: PolicyDriftStatus;
  configPath?: string;
  revision: number;
  message?: string;
}

export interface PolicyRuleDiff {
  added: string[];
  removed: string[];
  changed: string[];
  settingsChanged: string[];
}

export interface PolicyInitResult {
  action: "existing" | "imported-config" | "bootstrapped-defaults";
  revision: number;
  versionNumber: number;
  drift: PolicyDrift;
}

export interface PolicyImportResult {
  changed: boolean;
  dryRun: boolean;
  previousRevision: number;
  revision: number;
  version?: PolicyVersion;
  diff: PolicyRuleDiff;
}

export interface PolicyExportResult {
  written: boolean;
  path: string;
  backupPath?: string;
  reason: "written" | "in-sync" | "stdout";
  content: string;
}

export class PolicyExportConflictError extends Error {
  constructor(public readonly targetPath: string) {
    super(
      `${targetPath} differs from the active policy. Re-run with --force to overwrite it (a backup copy is written first), or export to another path with --output.`,
    );
    this.name = "PolicyExportConflictError";
  }
}

function documentOf(version: PolicyVersion): PolicyDocument {
  return {
    rules: version.rules,
    defaultDecision: version.defaultDecision,
    timeoutMs: version.timeoutMs,
  };
}

/** Rule-level difference between two policies, by effective rule set. */
export function diffPolicyDocuments(from: PolicyDocument, to: PolicyDocument): PolicyRuleDiff {
  const index = (doc: PolicyDocument) => {
    const map = new Map<string, string[]>();
    for (const rule of withCurrentDefaultRules(doc.rules)) {
      const list = map.get(rule.id) ?? [];
      list.push(canonicalRuleJson(rule));
      map.set(rule.id, list);
    }
    return map;
  };
  const a = index(from);
  const b = index(to);
  const added = [...b.keys()].filter((id) => !a.has(id));
  const removed = [...a.keys()].filter((id) => !b.has(id));
  const changed = [...b.keys()].filter(
    (id) => a.has(id) && JSON.stringify([...a.get(id)!].sort()) !== JSON.stringify([...b.get(id)!].sort()),
  );
  const settingsChanged: string[] = [];
  if (from.defaultDecision !== to.defaultDecision) {
    settingsChanged.push(`default decision ${from.defaultDecision} -> ${to.defaultDecision}`);
  }
  if (from.timeoutMs !== to.timeoutMs) {
    settingsChanged.push(`approval timeout ${from.timeoutMs}ms -> ${to.timeoutMs}ms`);
  }
  return { added, removed, changed, settingsChanged };
}

function writeFileAtomic(target: string, content: string): void {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
  fs.renameSync(tmp, target);
}

export class PolicyStore {
  constructor(public readonly repository: SessionRepository) {}

  revision(): number {
    return this.repository.getPolicyRevision();
  }

  snapshot(): { revision: number; version: PolicyVersion | null } {
    return this.repository.getActivePolicySnapshot();
  }

  /**
   * Ensures an active policy exists. Imports `configPath` (or the built-in
   * defaults) only when the database has no policy yet. An existing active
   * policy is never replaced here. Throws PolicyConfigError when the initial
   * import is needed but the file is invalid (fail closed).
   */
  initialize(options: { configPath?: string; actor?: string } = {}): PolicyInitResult {
    const actor = options.actor || "system";
    const configPath = options.configPath;

    const run = () => {
      const existing = this.repository.getActivePolicyVersion();
      if (existing) {
        return { action: "existing" as const, version: existing };
      }
      if (configPath && fs.existsSync(configPath)) {
        const file = readPolicyConfigFile(configPath);
        const version = this.repository.createPolicyVersion({
          name: `Imported from ${path.basename(configPath)}`,
          description: `Initial import of ${configPath}`,
          rules: file.document.rules,
          defaultDecision: file.document.defaultDecision,
          timeoutMs: file.document.timeoutMs,
          createdBy: actor,
          changeSummary: `Initial import from ${configPath}`,
          activate: true,
        });
        this.repository.recordPolicyAudit({
          versionId: version.id,
          action: "imported",
          actor,
          details: { configPath, initial: true },
        });
        return { action: "imported-config" as const, version };
      }
      const version = this.repository.createPolicyVersion({
        name: "Built-in default policy",
        description: "Agent Monitor built-in default rules",
        rules: DEFAULT_POLICY_RULES,
        defaultDecision: "ALLOW",
        createdBy: actor,
        changeSummary: "Automatic bootstrap from built-in defaults",
        activate: true,
      });
      return { action: "bootstrapped-defaults" as const, version };
    };

    const result = this.repository.runImmediate(run);
    return {
      action: result.action,
      revision: this.revision(),
      versionNumber: result.version.versionNumber,
      drift: this.checkDrift(configPath),
    };
  }

  /** Compares the config file with the active policy without changing anything. */
  checkDrift(configPath?: string): PolicyDrift {
    const { revision, version } = this.snapshot();
    if (!version) {
      return { status: "no-active-policy", configPath, revision };
    }
    if (!configPath || !fs.existsSync(configPath)) {
      return { status: "no-config", configPath, revision };
    }
    let file: PolicyConfigFile;
    try {
      file = readPolicyConfigFile(configPath);
    } catch (err: any) {
      return {
        status: "invalid-config",
        configPath,
        revision,
        message: `${configPath} is invalid and cannot be imported; the active policy (revision ${revision}) remains in effect. ${err.message}`,
      };
    }
    if (semanticPolicyHash(file.document) === semanticPolicyHash(documentOf(version))) {
      return { status: "in-sync", configPath, revision };
    }
    return {
      status: "differs",
      configPath,
      revision,
      message:
        `${configPath} differs from the active policy (revision ${revision}, v${version.versionNumber}). ` +
        `The active policy in the Agent Monitor database is enforced. ` +
        `To apply the file: agent-monitor policy import. To update the file: agent-monitor policy export --force.`,
    };
  }

  /** Imports a config file as a new active policy version. */
  importConfig(
    configPath: string,
    options: { actor?: string; expectedRevision?: number; dryRun?: boolean } = {},
  ): PolicyImportResult {
    const actor = options.actor || "operator-cli";
    const file = readPolicyConfigFile(configPath);
    const run = () => {
      const { revision, version } = this.snapshot();
      if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
        throw new PolicyRevisionConflictError(options.expectedRevision, revision);
      }
      const current = version ? documentOf(version) : { rules: [], defaultDecision: "ALLOW" as PolicyDecision, timeoutMs: 300000 };
      const diff = diffPolicyDocuments(current, file.document);
      const unchanged =
        version !== null &&
        semanticPolicyHash(current) === semanticPolicyHash(file.document);
      if (unchanged || options.dryRun) {
        return { changed: false, dryRun: Boolean(options.dryRun), previousRevision: revision, revision, diff };
      }
      const created = this.repository.createPolicyVersion({
        name: `Imported from ${path.basename(configPath)}`,
        description: `Imported from ${configPath}`,
        rules: file.document.rules,
        defaultDecision: file.document.defaultDecision,
        timeoutMs: file.document.timeoutMs,
        createdBy: actor,
        changeSummary: `Imported from ${configPath}`,
        activate: true,
      });
      this.repository.recordPolicyAudit({
        versionId: created.id,
        action: "imported",
        actor,
        details: { configPath, previousRevision: revision, diff },
      });
      return {
        changed: true,
        dryRun: false,
        previousRevision: revision,
        revision: this.revision(),
        version: created,
        diff,
      };
    };
    return this.repository.runImmediate(run);
  }

  /**
   * Writes the active policy as a config file. An existing file that differs
   * from the active policy is only replaced with `force`, after a backup copy.
   * Non-policy keys of an existing file are preserved.
   */
  exportConfig(
    targetPath: string | "-",
    options: { force?: boolean; actor?: string } = {},
  ): PolicyExportResult {
    const { version } = this.snapshot();
    if (!version) {
      throw new Error("No active policy to export. Start Agent Monitor once or run `agent-monitor policy import`.");
    }
    const doc = documentOf(version);
    if (targetPath === "-") {
      const content = JSON.stringify(policyDocumentToConfig(doc), null, 2) + "\n";
      return { written: false, path: "-", reason: "stdout", content };
    }

    let base: Record<string, unknown> = {};
    let backupPath: string | undefined;
    if (fs.existsSync(targetPath)) {
      let existing: PolicyConfigFile | null = null;
      try {
        existing = readPolicyConfigFile(targetPath);
        base = existing.raw;
      } catch {
        if (!options.force) throw new PolicyExportConflictError(targetPath);
      }
      if (existing && semanticPolicyHash(existing.document) === semanticPolicyHash(doc)) {
        const content = fs.readFileSync(targetPath, "utf8");
        return { written: false, path: targetPath, reason: "in-sync", content };
      }
      if (!options.force) throw new PolicyExportConflictError(targetPath);
      backupPath = `${targetPath}.bak.${Date.now()}`;
      fs.copyFileSync(targetPath, backupPath);
    }

    const content = JSON.stringify(policyDocumentToConfig(doc, base), null, 2) + "\n";
    writeFileAtomic(targetPath, content);
    this.repository.recordPolicyAudit({
      versionId: version.id,
      action: "exported",
      actor: options.actor || "operator-cli",
      details: { path: targetPath, backupPath },
    });
    return { written: true, path: targetPath, backupPath, reason: "written", content };
  }

  createEngine(): SyncedPolicyEngine {
    return new SyncedPolicyEngine(this);
  }
}

/**
 * A PolicyEngine that always evaluates with the active policy in SQLite.
 * Before each evaluation (and each revision read used by post-approval
 * revalidation) it reads the global revision and reloads when it changed.
 */
export class SyncedPolicyEngine extends PolicyEngine {
  private appliedRevision = -1;

  constructor(public readonly store: PolicyStore) {
    super();
    this.sync();
  }

  /** Reloads the active policy if another process changed it. Returns the revision in effect. */
  sync(): number {
    const revision = this.store.revision();
    if (revision === this.appliedRevision) return revision;
    const snapshot = this.store.snapshot();
    if (snapshot.version) {
      super.setRules(withCurrentDefaultRules(snapshot.version.rules));
      super.setDefaultDecision(snapshot.version.defaultDecision);
      super.setTimeoutMs(snapshot.version.timeoutMs);
    }
    super.setVersion(snapshot.revision);
    this.appliedRevision = snapshot.revision;
    return snapshot.revision;
  }

  override evaluate(action: EvaluatedAction, context?: PolicyActionContext): PolicyEvaluation {
    this.sync();
    return super.evaluate(action, context);
  }

  override explain(action: EvaluatedAction, context?: PolicyActionContext): PolicyExplanation {
    this.sync();
    return super.explain(action, context);
  }

  override getVersion(): number {
    return this.sync();
  }

  override getRules(): PolicyRule[] {
    this.sync();
    return super.getRules();
  }

  override getRule(ruleId: string): PolicyRule | undefined {
    this.sync();
    return super.getRule(ruleId);
  }

  override getDefaultDecision(): PolicyDecision {
    this.sync();
    return super.getDefaultDecision();
  }

  override getTimeoutMs(): number {
    this.sync();
    return super.getTimeoutMs();
  }

  // Local, in-memory policy edits would silently diverge from the shared
  // policy. Changes go through the repository (and so the revision).
  override setRules(_rules: PolicyRule[]): void {
    throw new Error("SyncedPolicyEngine: change the policy through the policy store, not the engine");
  }
  override enableRule(_ruleId: string): boolean {
    throw new Error("SyncedPolicyEngine: use `agent-monitor policy enable` (repository.togglePolicyRule)");
  }
  override disableRule(_ruleId: string): boolean {
    throw new Error("SyncedPolicyEngine: use `agent-monitor policy disable` (repository.togglePolicyRule)");
  }
  override setDefaultDecision(_decision: PolicyDecision): void {
    throw new Error("SyncedPolicyEngine: change the policy through the policy store, not the engine");
  }
  override setTimeoutMs(_timeoutMs: number): void {
    throw new Error("SyncedPolicyEngine: change the policy through the policy store, not the engine");
  }
  override setVersion(_version: number): void {
    throw new Error("SyncedPolicyEngine: the version is the global policy revision");
  }
}

/** Opens the policy store, imports the initial policy if needed, and returns a synced engine. */
export function initializePolicy(
  repository: SessionRepository,
  options: { configPath?: string; actor?: string } = {},
): { store: PolicyStore; engine: SyncedPolicyEngine; result: PolicyInitResult } {
  const store = new PolicyStore(repository);
  const result = store.initialize(options);
  return { store, engine: store.createEngine(), result };
}

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import DatabaseConstructor from "better-sqlite3";
import { AgentEvent, DEFAULT_POLICY_RULES, PolicyEngine } from "@agent-monitor/core";
import { ActionInterceptor, ApprovalManager, ToolDefinition } from "@agent-monitor/agent";
import { createDatabase } from "../src/db/database.js";
import { MigrationRunner } from "../src/db/migrations/runner.js";
import { MIGRATIONS } from "../src/db/migrations/definitions.js";
import { PolicyRevisionConflictError, SessionRepository } from "../src/db/repository.js";
import {
  PolicyConfigError,
  PolicyExportConflictError,
  PolicyStore,
  SyncedPolicyEngine,
  initializePolicy,
} from "../src/policy/store.js";

const evalExec = (engine: PolicyEngine, command: string, ws: string) =>
  engine.evaluate(
    { kind: "process.exec", category: "process", params: { command }, risk: { score: 0, level: "NONE", flags: [] } } as any,
    { workspaceRoot: ws },
  );

function writeConfig(file: string, config: unknown): void {
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

describe("PolicyStore: SQLite as the single source of truth", () => {
  let dir: string;
  let dbPath: string;
  let configPath: string;
  const open: Array<{ close: () => void }> = [];

  const openRepo = () => {
    const db = createDatabase(dbPath);
    open.push(db);
    return new SessionRepository(db);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-policy-store-"));
    dbPath = path.join(dir, "data.db");
    configPath = path.join(dir, "agent-monitor.config.json");
  });

  afterEach(() => {
    for (const db of open.splice(0)) {
      try {
        db.close();
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fresh install without a config file activates the built-in defaults at revision 1", () => {
    const { result, engine } = initializePolicy(openRepo(), { configPath });
    expect(result.action).toBe("bootstrapped-defaults");
    expect(result.revision).toBe(1);
    expect(result.drift.status).toBe("no-config");
    expect(engine.getVersion()).toBe(1);
    expect(engine.getRules().map((r) => r.id)).toEqual(DEFAULT_POLICY_RULES.map((r) => r.id));
  });

  it("fresh install imports agent-monitor.config.json once and audits the import", () => {
    writeConfig(configPath, {
      policy: { default: "ASK" },
      rules: [{ id: "deny-deploy", action: "process.exec", command: "deploy *", decision: "DENY" }],
    });
    const repo = openRepo();
    const { result, engine } = initializePolicy(repo, { configPath });
    expect(result.action).toBe("imported-config");
    expect(result.drift.status).toBe("in-sync");
    expect(evalExec(engine, "deploy prod", dir).decision).toBe("DENY");
    expect(engine.getDefaultDecision()).toBe("ASK");
    expect(repo.getPolicyAuditLog(10).some((e) => e.action === "imported")).toBe(true);
  });

  it("fails closed when the initial import is needed but the config file is invalid", () => {
    fs.writeFileSync(configPath, '{"rules": [{"id": "x", "action": "process.exec", "decision": "MAYBE"}]}');
    const repo = openRepo();
    expect(() => initializePolicy(repo, { configPath })).toThrow(PolicyConfigError);
    expect(repo.getActivePolicyVersion()).toBeNull();
    expect(repo.getPolicyRevision()).toBe(0);
  });

  it("never silently applies a config file that differs from an existing active policy", () => {
    const repo = openRepo();
    initializePolicy(repo, { configPath }); // defaults, revision 1
    writeConfig(configPath, {
      rules: [{ id: "deny-all-exec", action: "process.exec", decision: "DENY" }],
    });

    const second = initializePolicy(openRepo(), { configPath });
    expect(second.result.action).toBe("existing");
    expect(second.result.revision).toBe(1);
    expect(second.result.drift.status).toBe("differs");
    expect(second.result.drift.message).toContain("agent-monitor policy import");
    expect(second.result.drift.message).toContain("agent-monitor policy export --force");
    expect(evalExec(second.engine, "ls", dir).decision).toBe("ALLOW");
  });

  it("an invalid config file does not stop an installation that already has a policy", () => {
    const repo = openRepo();
    initializePolicy(repo, { configPath });
    fs.writeFileSync(configPath, "{ not json");
    const { result } = initializePolicy(openRepo(), { configPath });
    expect(result.action).toBe("existing");
    expect(result.drift.status).toBe("invalid-config");
  });

  it("a policy change from another connection is enforced on the next evaluation", () => {
    writeConfig(configPath, {
      rules: [{ id: "ask-deploy", action: "process.exec", command: "deploy *", decision: "ASK" }],
    });
    const proxyEngine = initializePolicy(openRepo(), { configPath }).engine; // e.g. the MCP proxy
    expect(evalExec(proxyEngine, "deploy prod", dir).decision).toBe("ASK");
    const before = proxyEngine.getVersion();

    // e.g. `agent-monitor policy disable ask-deploy` in another process
    const cliRepo = openRepo();
    cliRepo.togglePolicyRule("ask-deploy", false, "operator-cli");

    const after = evalExec(proxyEngine, "deploy prod", dir);
    expect(after.decision).toBe("ALLOW");
    expect(after.policyVersion).toBe(before + 1);
    expect(proxyEngine.getVersion()).toBe(before + 1);
  });

  it("rejects a change made against a stale revision (atomic compare-and-set)", () => {
    const repo = openRepo();
    initializePolicy(repo, { configPath });
    const revision = repo.getPolicyRevision();
    repo.togglePolicyRule("ask-npm-install", false, "a", revision);
    expect(repo.getPolicyRevision()).toBe(revision + 1);

    expect(() => repo.togglePolicyRule("ask-npm-install", true, "b", revision)).toThrow(PolicyRevisionConflictError);
    expect(repo.getPolicyRevision()).toBe(revision + 1);
    expect(repo.getActivePolicyVersion()!.rules.find((r) => r.id === "ask-npm-install")!.enabled).toBe(false);
  });

  it("activating the already-active version does not bump the revision", () => {
    const repo = openRepo();
    initializePolicy(repo, { configPath });
    const active = repo.getActivePolicyVersion()!;
    repo.activatePolicyVersion(active.id, "x");
    expect(repo.getPolicyRevision()).toBe(1);
  });

  it("import: dry run, apply, and no-op on identical content", () => {
    const repo = openRepo();
    const store = new PolicyStore(repo);
    store.initialize({ configPath });
    writeConfig(configPath, {
      rules: [{ id: "deny-curl", action: "process.exec", command: "curl *", decision: "DENY" }],
    });

    const dry = store.importConfig(configPath, { dryRun: true });
    expect(dry.changed).toBe(false);
    expect(dry.diff.added).toEqual(["deny-curl"]);
    expect(repo.getPolicyRevision()).toBe(1);

    const applied = store.importConfig(configPath, { expectedRevision: 1 });
    expect(applied.changed).toBe(true);
    expect(applied.revision).toBe(2);

    const again = store.importConfig(configPath);
    expect(again.changed).toBe(false);
    expect(repo.getPolicyRevision()).toBe(2);

    expect(() => store.importConfig(configPath, { expectedRevision: 1 })).toThrow(PolicyRevisionConflictError);
  });

  it("export: writes, detects in-sync, refuses to overwrite a differing file without --force, keeps a backup and non-policy keys", () => {
    const repo = openRepo();
    const store = new PolicyStore(repo);
    store.initialize({ configPath });

    const first = store.exportConfig(configPath);
    expect(first.written).toBe(true);
    expect(store.checkDrift(configPath).status).toBe("in-sync");
    expect(store.exportConfig(configPath).reason).toBe("in-sync");

    const custom = {
      notifications: { webhook: "https://example.invalid/hook" },
      rules: [{ id: "mine", action: "process.exec", command: "make *", decision: "ASK" }],
    };
    writeConfig(configPath, custom);
    expect(() => store.exportConfig(configPath)).toThrow(PolicyExportConflictError);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual(custom);

    const forced = store.exportConfig(configPath, { force: true });
    expect(forced.written).toBe(true);
    expect(forced.backupPath && fs.existsSync(forced.backupPath)).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(forced.backupPath!, "utf8"))).toEqual(custom);
    const written = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(written.notifications).toEqual(custom.notifications);
    expect(store.checkDrift(configPath).status).toBe("in-sync");
  });

  it("built-in rules added in a later release are enforced for stored policies that predate them", () => {
    const repo = openRepo();
    const newest = DEFAULT_POLICY_RULES[DEFAULT_POLICY_RULES.length - 1];
    repo.createPolicyVersion({
      name: "old",
      rules: DEFAULT_POLICY_RULES.filter((r) => r.id !== newest.id),
      defaultDecision: "ALLOW",
      createdBy: "test",
      activate: true,
    });
    const engine = new PolicyStore(repo).createEngine();
    expect(engine.getRule(newest.id)).toBeDefined();
  });

  it("REGRESSION: export then import is lossless when a built-in rule was disabled", () => {
    const repo = openRepo();
    const store = new PolicyStore(repo);
    store.initialize({ configPath });
    repo.togglePolicyRule("ask-git-push", false, "dashboard");
    store.exportConfig(configPath, { force: true });

    expect(store.checkDrift(configPath).status).toBe("in-sync");
    const reimport = store.importConfig(configPath);
    expect(reimport.changed).toBe(false);

    // The file alone (e.g. `policy check --config`) decides the same way.
    const fromFile = new PolicyEngine(JSON.parse(fs.readFileSync(configPath, "utf8")));
    expect(fromFile.getRules().filter((r) => r.id === "ask-git-push")).toHaveLength(1);
    expect(evalExec(fromFile, "git push origin main", dir).decision).toBe("ALLOW");
    expect(evalExec(store.createEngine(), "git push origin main", dir).decision).toBe("ALLOW");
  });

  it("SyncedPolicyEngine refuses in-memory edits that would diverge from the shared policy", () => {
    const { engine } = initializePolicy(openRepo(), { configPath });
    expect(engine).toBeInstanceOf(SyncedPolicyEngine);
    expect(() => engine.setRules([])).toThrow();
    expect(() => engine.disableRule("ask-npm-install")).toThrow();
    expect(() => engine.setVersion(99)).toThrow();
  });

  it("a pending approval is rejected after another process changes the policy", async () => {
    writeConfig(configPath, {
      rules: [{ id: "ask-deploy", action: "process.exec", command: "deploy *", decision: "ASK" }],
    });
    const engine = initializePolicy(openRepo(), { configPath }).engine;
    const otherProcess = openRepo();
    const events: AgentEvent[] = [];
    const approvalManager = new ApprovalManager({
      onApprovalRequested: (approval) => {
        setTimeout(() => {
          otherProcess.togglePolicyRule("ask-npm-install", false, "operator-cli"); // unrelated rule
          approvalManager.resolve(approval.id, "approved", "test");
        }, 10);
      },
    });
    let executed = 0;
    const tool: ToolDefinition = {
      name: "deploy",
      actionKind: "process.exec",
      category: "process",
      description: "",
      parameters: {},
      execute: async () => {
        executed++;
        return { exitCode: 0 };
      },
    };
    const interceptor = new ActionInterceptor({
      sink: { emit: async (e) => void events.push(e) },
      policyEngine: engine,
      approvalManager,
    });
    interceptor.registerTool(tool);

    await expect(
      interceptor.invoke("deploy", { command: "deploy prod" }, { sessionId: "s", agentId: "a", workspaceRoot: dir }),
    ).rejects.toThrow(/Policy version changed \(from v1 to v2\)/);
    expect(executed).toBe(0);
    expect(events.some((e) => e.type === "action.blocked")).toBe(true);
  });
});

describe("upgrade from a v4.2 database", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-upgrade-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the active policy, repairs duplicate active rows, starts at revision 1 and does not apply the config file", () => {
    const dbPath = path.join(dir, "data.db");
    const legacy = new DatabaseConstructor(dbPath);
    new MigrationRunner(legacy).runMigrations(MIGRATIONS.filter((m) => !m.id.startsWith("008")));
    const insert = legacy.prepare(
      `INSERT INTO policy_versions (id, version_number, name, rules_json, default_decision, timeout_ms, is_active, created_at, created_by, hash)
       VALUES (?, ?, ?, ?, 'ALLOW', 300000, 1, ?, 'system', ?)`,
    );
    const userRules = [{ id: "deny-deploy", action: "process.exec", command: "deploy *", decision: "DENY" }];
    insert.run("pol_old", 1, "Baseline", JSON.stringify(DEFAULT_POLICY_RULES), 1000, "h1");
    insert.run("pol_new", 2, "Edited in dashboard", JSON.stringify([...userRules, ...DEFAULT_POLICY_RULES]), 2000, "h2");
    legacy.close();

    fs.writeFileSync(
      path.join(dir, "agent-monitor.config.json"),
      JSON.stringify({ rules: [{ id: "allow-everything", action: "process.exec", decision: "ALLOW" }] }),
    );

    const db = createDatabase(dbPath);
    try {
      const repo = new SessionRepository(db);
      const active = db.prepare("SELECT id FROM policy_versions WHERE is_active = 1").all() as Array<{ id: string }>;
      expect(active.map((r) => r.id)).toEqual(["pol_new"]);
      expect(repo.getPolicyRevision()).toBe(1);

      const { result, engine } = initializePolicy(repo, { configPath: path.join(dir, "agent-monitor.config.json") });
      expect(result.action).toBe("existing");
      expect(result.drift.status).toBe("differs");
      expect(evalExec(engine, "deploy prod", dir).decision).toBe("DENY");

      // The single-active invariant is now enforced by the schema.
      expect(() => db.prepare("UPDATE policy_versions SET is_active = 1 WHERE id = 'pol_old'").run()).toThrow();
    } finally {
      db.close();
    }
  });
});

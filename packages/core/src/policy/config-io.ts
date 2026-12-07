import crypto from "node:crypto";
import { PolicyConfig, PolicyDecision, PolicyRule } from "./types.js";
import { DEFAULT_POLICY_RULES } from "./defaults.js";

/**
 * Conversion between `agent-monitor.config.json` (the import/export format)
 * and stored policy versions (the source of truth in SQLite).
 *
 * A stored policy holds the complete rule list: the user's rules followed by
 * the built-in defaults, exactly as `new PolicyEngine(config)` composes them.
 */
export interface PolicyDocument {
  rules: PolicyRule[];
  defaultDecision: PolicyDecision;
  timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 300000;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * User rules first, then the built-in defaults (the composition `PolicyEngine`
 * uses). A user rule with the id of a built-in rule replaces it: this is how a
 * config file disables or customizes a built-in rule, and what makes
 * `policy export` followed by `policy import` lossless.
 */
export function composeStoredRules(userRules: PolicyRule[] = []): PolicyRule[] {
  const userIds = new Set(userRules.map((r) => r.id));
  return clone([
    ...userRules,
    ...DEFAULT_POLICY_RULES.filter((d) => !userIds.has(d.id)),
  ]);
}

/**
 * Rules to enforce for a stored policy. Built-in rules added by a newer
 * release are appended, so upgrades add protections without rewriting the
 * stored policy. A stored rule always wins for an id it already defines, which
 * is how a user disables or customizes a built-in rule.
 */
export function withCurrentDefaultRules(stored: PolicyRule[]): PolicyRule[] {
  const ids = new Set(stored.map((r) => r.id));
  return [
    ...clone(stored),
    ...clone(DEFAULT_POLICY_RULES.filter((d) => !ids.has(d.id))),
  ];
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/** Canonical JSON for a rule; `enabled: true` and an absent `enabled` are equivalent. */
export function canonicalRuleJson(rule: PolicyRule): string {
  const copy: Record<string, unknown> = { ...rule };
  if (copy.enabled === true) delete copy.enabled;
  return JSON.stringify(sortKeys(copy));
}

/** The rules of a stored policy that belong in a config file: everything except unmodified built-in defaults. */
export function userRulesForExport(stored: PolicyRule[]): PolicyRule[] {
  const builtIn = new Set(DEFAULT_POLICY_RULES.map(canonicalRuleJson));
  return clone(stored.filter((r) => !builtIn.has(canonicalRuleJson(r))));
}

/**
 * Hash of what a policy decides. Declaration order only breaks ties between
 * rules with the same decision (specificity first, then DENY > ASK > ALLOW),
 * so it cannot change a decision and is excluded. Used for drift detection
 * between the config file and the active stored policy.
 */
export function semanticPolicyHash(doc: PolicyDocument): string {
  const rules = withCurrentDefaultRules(doc.rules).map(canonicalRuleJson).sort();
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        defaultDecision: doc.defaultDecision,
        timeoutMs: doc.timeoutMs,
        rules,
      }),
    )
    .digest("hex");
}

/** Policy defined by a parsed config file, composed the same way `PolicyEngine` does. */
export function policyDocumentFromConfig(config: PolicyConfig): PolicyDocument {
  return {
    rules: composeStoredRules(config.rules || []),
    defaultDecision: config.policy?.default || "ALLOW",
    timeoutMs:
      config.approval?.timeoutMs || config.policy?.timeoutMs || DEFAULT_TIMEOUT_MS,
  };
}

/**
 * Config file content for a stored policy. Keys of `base` (an existing file)
 * that are not policy settings are preserved.
 */
export function policyDocumentToConfig(
  doc: PolicyDocument,
  base: Record<string, unknown> = {},
): Record<string, unknown> {
  const basePolicy =
    base.policy && typeof base.policy === "object" ? (base.policy as Record<string, unknown>) : {};
  const baseApproval =
    base.approval && typeof base.approval === "object"
      ? (base.approval as Record<string, unknown>)
      : {};
  const { timeoutMs: _ignored, ...policyRest } = basePolicy;
  return {
    ...base,
    policy: { ...policyRest, default: doc.defaultDecision },
    approval: { ...baseApproval, timeoutMs: doc.timeoutMs },
    rules: userRulesForExport(doc.rules),
  };
}

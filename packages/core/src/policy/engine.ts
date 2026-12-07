import fs from "node:fs";
import {
  PolicyConfig,
  PolicyDecision,
  PolicyEvaluation,
  PolicyRule,
  PolicyActionContext,
  EvaluatedAction,
  PolicyExplanation,
  PolicyRuleCandidate,
  PolicySegmentEvaluation,
} from "./types.js";
import { composeStoredRules } from "./config-io.js";
import {
  calculateRuleSpecificity,
  explainRuleSpecificity,
  matchesRule,
} from "./matcher.js";
import { analyzeShellCommand } from "./command.js";

type RankedRule = { rule: PolicyRule; specificity: number; order: number };

/** Rules are copied so enabling/disabling a rule never mutates shared defaults. */
function cloneRules(rules: PolicyRule[]): PolicyRule[] {
  return rules.map((r) => ({ ...r, when: r.when ? { ...r.when } : undefined }));
}

function isShellCommandAction(action: EvaluatedAction): boolean {
  return (
    typeof action.params?.command === "string" &&
    (action.kind === "process.exec" || action.category === "process")
  );
}

const SAFETY_PREFERENCE_ORDER: Record<PolicyDecision, number> = {
  DENY: 3,
  ASK: 2,
  ALLOW: 1,
};

export class PolicyEngine {
  private config: PolicyConfig;
  private rules: Array<{
    rule: PolicyRule;
    specificity: number;
    order: number;
  }>;
  private defaultDecision: PolicyDecision;
  private timeoutMs: number;
  private version: number = 1;

  constructor(config?: PolicyConfig) {
    this.config = config || {};
    this.version = (this.config as any).version || 1;
    this.defaultDecision = this.config.policy?.default || "ALLOW";
    this.timeoutMs =
      this.config.approval?.timeoutMs ||
      this.config.policy?.timeoutMs ||
      300000;

    // User rules first, then built-in rules; a user rule reusing a built-in
    // id replaces that built-in rule (see composeStoredRules).
    const combinedRules = composeStoredRules(this.config.rules || []);

    // Pre-calculate specificity and track declaration order for deterministic evaluation
    this.rules = cloneRules(combinedRules).map((rule, order) => ({
      rule,
      specificity: calculateRuleSpecificity(rule),
      order,
    }));
  }

  /**
   * Evaluates an agent action against all policies deterministically.
   *
   * Precedence algorithm:
   * 1. Specificity score (highest numerical score wins)
   * 2. Safety precedence (DENY > ASK > ALLOW)
   * 3. Rule declaration order (earlier declared in config wins)
   * 4. Default policy fallback
   *
   * Shell commands that contain several simple commands (`a && b`, `a | b`,
   * `bash -c 'a; b'`) are evaluated per simple command as well as as a whole;
   * the most restrictive decision wins. If the command uses command or process
   * substitution, which cannot be analyzed statically, an ALLOW is escalated to ASK.
   */
  evaluate(
    action: EvaluatedAction,
    context: PolicyActionContext = { workspaceRoot: process.cwd() },
  ): PolicyEvaluation {
    return this.evaluateInternal(action, context).evaluation;
  }

  /**
   * Explains a decision: every matching rule in precedence order, specificity
   * breakdowns, per-command results for compound commands, and a recommended
   * next step. Uses exactly the same code path as `evaluate`.
   */
  explain(
    action: EvaluatedAction,
    context: PolicyActionContext = { workspaceRoot: process.cwd() },
  ): PolicyExplanation {
    const { evaluation, ranked, segmentRanks } = this.evaluateInternal(
      action,
      context,
    );

    const toCandidates = (items: RankedRule[]): PolicyRuleCandidate[] =>
      items.map((m) => ({
        ruleId: m.rule.id,
        name: m.rule.name,
        decision: m.rule.decision,
        specificity: m.specificity,
        specificityBreakdown: explainRuleSpecificity(m.rule).parts,
        declarationOrder: m.order,
        reason: m.rule.reason,
      }));

    const segments = segmentRanks?.map((s) => ({
      command: s.command,
      decision: s.evaluation.decision,
      matchingRules: toCandidates(s.ranked),
      usedDefault: s.ranked.length === 0,
    }));

    return {
      evaluation,
      matchingRules: toCandidates(ranked),
      defaultDecision: this.defaultDecision,
      usedDefault: ranked.length === 0 && !evaluation.rule,
      precedence:
        "Highest specificity wins; ties resolve DENY > ASK > ALLOW, then earlier declaration order. No match applies the default decision. Compound shell commands take the most restrictive decision of all their simple commands.",
      segments,
      recommendation: this.recommend(evaluation, ranked.length === 0),
    };
  }

  private recommend(evaluation: PolicyEvaluation, usedDefault: boolean): string {
    const ruleRef = evaluation.rule ? `rule '${evaluation.rule.id}'` : "the default decision";
    switch (evaluation.decision) {
      case "DENY":
        return `Blocked by ${ruleRef}. If this action is legitimate, change that rule or add a narrower ALLOW rule with specificity greater than ${evaluation.specificity}; DENY wins ties.`;
      case "ASK":
        return `Requires human approval because of ${ruleRef}. Approve it in the dashboard or terminal, or add a narrower ALLOW rule with specificity greater than ${evaluation.specificity} if it should run unattended.`;
      default:
        return usedDefault
          ? `Allowed only because no rule matched and policy.default is ALLOW. Consider policy.default "ASK" or an explicit rule for actions of this kind.`
          : `Allowed by ${ruleRef}.`;
    }
  }

  private rank(
    action: EvaluatedAction,
    context: PolicyActionContext,
  ): RankedRule[] {
    const matching: RankedRule[] = [];

    for (const item of this.rules) {
      if (item.rule.enabled === false) {
        continue;
      }
      if (matchesRule(item.rule, action, context)) {
        matching.push(item);
      }
    }

    // Sort matching rules by precedence:
    matching.sort((a, b) => {
      // 1. Specificity (higher specificity wins)
      if (b.specificity !== a.specificity) {
        return b.specificity - a.specificity;
      }

      // 2. Safety Precedence (DENY > ASK > ALLOW)
      const safetyA = SAFETY_PREFERENCE_ORDER[a.rule.decision] || 0;
      const safetyB = SAFETY_PREFERENCE_ORDER[b.rule.decision] || 0;
      if (safetyB !== safetyA) {
        return safetyB - safetyA;
      }

      // 3. Declaration Order (earlier declared wins)
      return a.order - b.order;
    });

    return matching;
  }

  private decide(ranked: RankedRule[]): PolicyEvaluation {
    if (ranked.length === 0) {
      return {
        decision: this.defaultDecision,
        matchedPolicies: [],
        specificity: 0,
        reason: `No specific policy matched. Applied default decision: ${this.defaultDecision}.`,
      };
    }

    const winner = ranked[0];
    return {
      decision: winner.rule.decision,
      matchedPolicies: ranked.map((m) => m.rule.id),
      specificity: winner.specificity,
      reason:
        winner.rule.reason ||
        `Matched policy rule '${winner.rule.id}' with decision ${winner.rule.decision}.`,
      rule: winner.rule,
    };
  }

  private evaluateInternal(
    action: EvaluatedAction,
    context: PolicyActionContext,
  ): {
    evaluation: PolicyEvaluation;
    ranked: RankedRule[];
    segmentRanks?: Array<{
      command: string;
      ranked: RankedRule[];
      evaluation: PolicyEvaluation;
    }>;
  } {
    const result = this.evaluateUnversioned(action, context);
    // Bind every decision to the policy revision that produced it, so an
    // approval can be invalidated if the policy changes before execution.
    result.evaluation = { ...result.evaluation, policyVersion: this.version };
    return result;
  }

  private evaluateUnversioned(
    action: EvaluatedAction,
    context: PolicyActionContext,
  ): {
    evaluation: PolicyEvaluation;
    ranked: RankedRule[];
    segmentRanks?: Array<{
      command: string;
      ranked: RankedRule[];
      evaluation: PolicyEvaluation;
    }>;
  } {
    const ranked = this.rank(action, context);
    const whole = this.decide(ranked);

    if (!isShellCommandAction(action)) {
      return { evaluation: whole, ranked };
    }

    const analysis = analyzeShellCommand(action.params.command);
    if (!analysis.isCompound && !analysis.hasSubstitution) {
      return { evaluation: whole, ranked };
    }

    const segmentRanks = analysis.segments.map((command) => {
      const segRanked = this.rank(
        { ...action, params: { ...action.params, command } },
        context,
      );
      return { command, ranked: segRanked, evaluation: this.decide(segRanked) };
    });

    // Most restrictive decision wins; the whole-command result wins ties.
    let final: PolicyEvaluation = whole;
    let finalSource: string | null = null;
    for (const seg of segmentRanks) {
      if (
        SAFETY_PREFERENCE_ORDER[seg.evaluation.decision] >
        SAFETY_PREFERENCE_ORDER[final.decision]
      ) {
        final = seg.evaluation;
        finalSource = seg.command;
      }
    }

    const matchedPolicies = Array.from(
      new Set([
        ...whole.matchedPolicies,
        ...segmentRanks.flatMap((s) => s.evaluation.matchedPolicies),
      ]),
    );

    const segments: PolicySegmentEvaluation[] = segmentRanks.map((s) => ({
      command: s.command,
      decision: s.evaluation.decision,
      ruleId: s.evaluation.rule?.id,
      reason: s.evaluation.reason,
    }));

    let evaluation: PolicyEvaluation = {
      ...final,
      matchedPolicies,
      reason: finalSource
        ? `Compound command: '${finalSource}' resolved to ${final.decision}. ${final.reason}`
        : final.reason,
      segments,
    };

    if (analysis.hasSubstitution && evaluation.decision === "ALLOW") {
      evaluation = {
        ...evaluation,
        decision: "ASK",
        reason:
          "Command uses command or process substitution ($(...), backticks, <(...)) that cannot be evaluated statically; human approval required.",
        rule: undefined,
        specificity: 0,
      };
    }

    return { evaluation, ranked, segmentRanks };
  }

  getRules(): PolicyRule[] {
    return this.rules.map((r) => r.rule);
  }

  getRule(ruleId: string): PolicyRule | undefined {
    return this.rules.find((r) => r.rule.id === ruleId)?.rule;
  }

  enableRule(ruleId: string): boolean {
    const item = this.rules.find((r) => r.rule.id === ruleId);
    if (!item) return false;
    item.rule.enabled = true;
    return true;
  }

  disableRule(ruleId: string): boolean {
    const item = this.rules.find((r) => r.rule.id === ruleId);
    if (!item) return false;
    item.rule.enabled = false;
    return true;
  }

  setRules(rules: PolicyRule[]): void {
    this.rules = cloneRules(rules).map((rule, order) => ({
      rule,
      specificity: calculateRuleSpecificity(rule),
      order,
    }));
  }

  setDefaultDecision(decision: PolicyDecision): void {
    this.defaultDecision = decision;
  }

  setTimeoutMs(timeoutMs: number): void {
    this.timeoutMs = timeoutMs;
  }

  getTimeoutMs(): number {
    return this.timeoutMs;
  }

  getDefaultDecision(): PolicyDecision {
    return this.defaultDecision;
  }

  getVersion(): number {
    return this.version;
  }

  setVersion(version: number): void {
    this.version = version;
  }

  /**
   * Validates a policy configuration object.
   */
  static validateConfig(raw: any): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!raw || typeof raw !== "object") {
      return {
        valid: false,
        errors: ["Configuration must be a valid JSON object"],
      };
    }

    if (
      raw.policy?.default &&
      !["ALLOW", "DENY", "ASK"].includes(raw.policy.default)
    ) {
      errors.push(
        `Invalid default policy decision '${raw.policy.default}'. Must be ALLOW, DENY, or ASK.`,
      );
    }

    if (raw.approval?.timeoutMs !== undefined) {
      if (
        typeof raw.approval.timeoutMs !== "number" ||
        raw.approval.timeoutMs <= 0
      ) {
        errors.push(
          "approval.timeoutMs must be a positive integer milliseconds",
        );
      }
    }

    if (raw.rules !== undefined) {
      if (!Array.isArray(raw.rules)) {
        errors.push('Property "rules" must be an array of policy rules');
      } else {
        raw.rules.forEach((rule: any, index: number) => {
          const ruleIdentifier = rule?.id || `rules[${index}]`;

          if (!rule || typeof rule !== "object") {
            errors.push(`Rule ${ruleIdentifier} must be an object`);
            return;
          }

          if (!rule.id || typeof rule.id !== "string") {
            errors.push(
              `Rule ${ruleIdentifier} is missing a required non-empty "id"`,
            );
          }

          if (
            !rule.decision ||
            !["ALLOW", "DENY", "ASK"].includes(rule.decision)
          ) {
            errors.push(
              `Rule ${ruleIdentifier} has invalid decision '${rule.decision}'. Must be ALLOW, DENY, or ASK.`,
            );
          }

          if (!rule.action && !rule.path && !rule.command) {
            errors.push(
              `Rule ${ruleIdentifier} must specify at least one of "action", "path", or "command"`,
            );
          }
        });
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Loads and validates a policy configuration from file or returns defaults.
   */
  static loadFromFile(filePath: string): PolicyConfig {
    if (!fs.existsSync(filePath)) {
      return {};
    }

    try {
      const content = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(content);
      const validation = PolicyEngine.validateConfig(parsed);
      if (!validation.valid) {
        throw new Error(
          `Invalid policy configuration in '${filePath}':\n - ${validation.errors.join("\n - ")}`,
        );
      }
      return parsed as PolicyConfig;
    } catch (err: any) {
      throw new Error(`Failed to load policy configuration: ${err.message}`);
    }
  }
}

import { ActionCategory, ActionKind } from "../actions/types.js";
import { RiskAssessment } from "../risk/types.js";

export type PolicyDecision = "ALLOW" | "DENY" | "ASK";

export interface PolicyRuleWhen {
  priorSensitiveRead?: boolean;
  priorWorkspaceWrite?: boolean;
  source?: string; // e.g. "mcp", "runtime", "mcp:filesystem"
}

export interface PolicyRule {
  id: string;
  name?: string;
  action?: string; // e.g. "file.read", "file.*", "process.exec", "*"
  path?: string; // e.g. "**/.env*", "~/.ssh/**", "credentials.json"
  command?: string; // e.g. "git push *", "npm test", "rm -rf *"
  decision: PolicyDecision;
  reason?: string;
  agentId?: string;
  maxRiskScore?: number;
  when?: PolicyRuleWhen;
  enabled?: boolean; // Default: true. If false, rule is bypassed in evaluation
}

export interface PolicyPreset {
  id: string;
  name: string;
  description: string;
  defaultDecision: PolicyDecision;
  timeoutMs: number;
  rules: PolicyRule[];
}

export interface PolicyVersion {
  id: string;
  versionNumber: number;
  name: string;
  description?: string;
  rules: PolicyRule[];
  defaultDecision: PolicyDecision;
  timeoutMs: number;
  isActive: boolean;
  createdAt: number;
  createdBy: string;
  changeSummary?: string;
  hash: string;
}

export interface PolicyVersionDiff {
  versionA: number;
  versionB: number;
  addedRules: PolicyRule[];
  removedRules: PolicyRule[];
  modifiedRules: {
    ruleId: string;
    before: PolicyRule;
    after: PolicyRule;
    changes: string[];
  }[];
  defaultDecisionChanged?: { before: PolicyDecision; after: PolicyDecision };
}

export interface PolicyMutationAudit {
  id: string;
  versionId: string;
  action: "created" | "activated" | "rolled_back" | "rule_toggled" | "imported" | "exported";
  actor: string;
  timestamp: number;
  details: Record<string, any>;
}

export interface PolicyConfig {
  policy?: {
    default?: PolicyDecision;
    timeoutMs?: number;
  };
  approval?: {
    timeoutMs?: number;
  };
  rules?: PolicyRule[];
}

export interface PolicyEvaluation {
  decision: PolicyDecision;
  matchedPolicies: string[];
  specificity: number;
  reason: string;
  rule?: PolicyRule;
  /**
   * Present for compound shell commands: the decision for each simple command.
   * The overall decision is the most restrictive of these.
   */
  segments?: PolicySegmentEvaluation[];
  /**
   * Policy revision (`PolicyEngine.getVersion()`) this decision was made under.
   * Approvals are bound to it and invalidated if the revision changes.
   */
  policyVersion?: number;
}

export interface PolicySegmentEvaluation {
  command: string;
  decision: PolicyDecision;
  ruleId?: string;
  reason: string;
}

export interface PolicyRuleCandidate {
  ruleId: string;
  name?: string;
  decision: PolicyDecision;
  specificity: number;
  specificityBreakdown: string[];
  declarationOrder: number;
  reason?: string;
}

/** Full trace of a policy decision, produced by the same code path as `evaluate`. */
export interface PolicyExplanation {
  evaluation: PolicyEvaluation;
  /** Every enabled rule that matched, in precedence order (winner first). */
  matchingRules: PolicyRuleCandidate[];
  defaultDecision: PolicyDecision;
  usedDefault: boolean;
  precedence: string;
  segments?: Array<{
    command: string;
    decision: PolicyDecision;
    matchingRules: PolicyRuleCandidate[];
    usedDefault: boolean;
  }>;
  recommendation: string;
}

export interface PolicyActionContext {
  workspaceRoot: string;
  agentId?: string;
  isOutsideWorkspace?: boolean;
  isToolMutated?: boolean;
  hasPriorSensitiveRead?: boolean;
  hasPriorWorkspaceWrite?: boolean;
  source?: string;
}

export interface EvaluatedAction {
  kind: ActionKind | string;
  category?: ActionCategory | string;
  params: Record<string, any>;
  risk?: RiskAssessment;
  source?: any;
  /**
   * Every representation of every path the action touches (raw, URL-decoded,
   * resolved and symlink-resolved). Path rules are matched against all of them;
   * falls back to `params.path` when omitted.
   */
  targetPaths?: string[];
}

/**
 * What the website runs in the browser: Agent Monitor's own policy engine, risk rules, path checks,
 * secret redactor and audit chain, bundled from the packages. Build it with `build.sh`.
 */
import { computeEventHash, verifyEventChain } from "../../packages/core/src/audit/hash.js";
import { DEFAULT_POLICY_RULES } from "../../packages/core/src/policy/defaults.js";
import { PolicyEngine } from "../../packages/core/src/policy/engine.js";
import { ALL_PRESETS } from "../../packages/core/src/policy/presets.js";
import type { PolicyConfig } from "../../packages/core/src/policy/types.js";
import { RiskAnalyzer } from "../../packages/core/src/risk/analyzer.js";
import { redactSecretsString } from "../../packages/core/src/secrets/redactor.js";
import { computePolicyPathAliases, resolveSafeWorkspacePath } from "../../packages/agent/src/tools/guardrails.js";
import { HOME, WORKSPACE } from "./shims/place.js";

/** The same steps as `agent-monitor check` (packages/cli/src/commands/check.ts). */
function check(action: { kind: string; command?: string; path?: string }, config?: PolicyConfig) {
  const { kind } = action;
  const params: Record<string, string> = {};
  if (action.command) params.command = action.command;
  if (action.path) params.path = action.path;

  let isOutsideWorkspace = false;
  let targetPaths: string[] | undefined;
  if (params.path) {
    isOutsideWorkspace = resolveSafeWorkspacePath(params.path, WORKSPACE).isOutsideWorkspace;
    targetPaths = computePolicyPathAliases(params.path, WORKSPACE);
  }
  const risk = new RiskAnalyzer().analyze(kind, params, { isOutsideWorkspace });
  const explanation = new PolicyEngine(config).explain(
    { kind, category: kind.split(".")[0], params, risk, targetPaths },
    { workspaceRoot: WORKSPACE, isOutsideWorkspace },
  );
  return { ...explanation, risk, isOutsideWorkspace };
}

export {
  ALL_PRESETS as presets,
  DEFAULT_POLICY_RULES as defaultRules,
  HOME as home,
  WORKSPACE as workspace,
  check,
  computeEventHash as hashEvent,
  redactSecretsString as redact,
  verifyEventChain as verifyChain,
};

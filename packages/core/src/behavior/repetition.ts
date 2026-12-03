import { ActionKind } from "../actions/types.js";
import { BehavioralContext, BehavioralRule } from "./types.js";

/**
 * Computes a normalized canonical signature for an action to compare repeated intent.
 */
export function computeActionSignature(action: {
  kind: ActionKind | string;
  params: Record<string, any>;
}): string {
  const kind = action.kind;
  if (kind === "process.exec" && action.params?.command) {
    return `exec:${action.params.command.trim()}`;
  }
  if (
    (kind === "file.write" || kind === "file.delete" || kind === "file.read") &&
    action.params?.path
  ) {
    return `${kind}:${action.params.path.trim()}`;
  }
  return `${kind}:${JSON.stringify(action.params || {})}`;
}

/**
 * SEC_REPETITIVE_FAILURE_LOOP:
 * Triggers when an autonomous coding agent attempts the exact same action
 * 3 or more times consecutively (doom-loop detection).
 */
export const REPETITIVE_ACTION_LOOP_RULE: BehavioralRule = {
  id: "SEC_REPETITIVE_FAILURE_LOOP",
  name: "Runaway Repetitive Action Loop",
  description:
    "Detects when an agent repeatedly executes the exact same command or file mutation (doom-loop detection)",
  severity: "HIGH",
  evaluate(
    context: BehavioralContext,
    action: { actionId?: string; kind: string; params: Record<string, any> },
  ) {
    if (!context.recentActions || context.recentActions.length < 2) {
      return null;
    }

    const currentSig = computeActionSignature(action);
    const recent = context.recentActions;

    const last1 = recent[recent.length - 1];
    const last2 = recent[recent.length - 2];

    if (
      last1 &&
      last2 &&
      last1.signature === currentSig &&
      last2.signature === currentSig
    ) {
      return {
        ruleId: "SEC_REPETITIVE_FAILURE_LOOP",
        name: "Runaway Repetitive Action Loop",
        severity: "HIGH",
        reason: `Agent attempted identical operation 3 times consecutively (${currentSig}). Potential runaway doom-loop detected.`,
        triggeringActionId: action.actionId || "",
        triggeringActionKind: action.kind,
        priorActionIds: [last2.actionId, last1.actionId],
        timestamp: Date.now(),
      };
    }

    return null;
  },
};

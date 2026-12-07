import { ActionCategory, ActionKind, ActionSource } from "../actions/types.js";

export interface CanonicalAction {
  kind: ActionKind;
  category: ActionCategory;
  params: Record<string, any>;
  source: ActionSource;
  rawToolName: string;
  rawParams: Record<string, any>;
  /**
   * Every path-like argument of the call (path, paths[], source, destination, ...).
   * Gateways must contain and policy-check all of them, not only `params.path`.
   */
  targetPaths: string[];
}

export interface NormalizerRule {
  matchTool: (toolName: string) => boolean;
  normalize: (
    toolName: string,
    rawParams: Record<string, any>,
    source: ActionSource,
  ) => CanonicalAction;
}

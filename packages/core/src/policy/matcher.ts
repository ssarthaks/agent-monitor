import os from "node:os";
import path from "node:path";
import { PolicyRule, PolicyActionContext, EvaluatedAction } from "./types.js";
import { unwrapCommandOnce, dequoteShellWords } from "./command.js";

/**
 * How a pattern is matched against the different representations of a target.
 *
 * - `restrictive` (DENY / ASK rules): the rule matches if ANY representation matches
 *   (the literal string, an unwrapped command, a decoded or symlink-resolved path).
 * - `permissive` (ALLOW rules): the rule matches only the literal command, and a path
 *   rule must match EVERY representation of the target.
 *
 * This asymmetry means an alias (wrapper, encoding, symlink) can only make a
 * decision stricter, never more permissive.
 */
export type RuleMatchMode = "restrictive" | "permissive";

export function ruleMatchMode(rule: PolicyRule): RuleMatchMode {
  return rule.decision === "ALLOW" ? "permissive" : "restrictive";
}

// Calculates deterministic, additive specificity for a PolicyRule.
// Specificity is the sum of applicable dimensions:
// 1. Action Dimension:
//    - Exact action (e.g. 'file.read', 'process.exec') = 20
//    - Category wildcard (e.g. 'file.*', 'process.*') = 10
//    - Universal wildcard ('*', undefined) = 0
// 2. Path Dimension:
//    - Path traversal boundary / exact file (e.g. outside workspace, '.env', 'credentials.json') = 50
//    - Sub-directory or extension glob (e.g. 'src/**', '**/.env*') = 30
//    - Broad glob (e.g. '**/*', '*', '**') = 10
//    - None = 0
// 3. Command Dimension:
//    - Exact command (e.g. 'npm test', 'git status') = 50
//    - Sub-command pattern (e.g. 'git push *', 'npm install *') = 40
//    - Base command pattern (e.g. 'git *', 'npm *') = 20
//    - Universal wildcard ('*') = 10
//    - None = 0
// 4. Context Dimension:
//    - Targeted agent or risk score condition = +10
export function calculateRuleSpecificity(rule: PolicyRule): number {
  return explainRuleSpecificity(rule).score;
}

/**
 * Returns the specificity score of a rule together with the contribution of each dimension.
 * `calculateRuleSpecificity` is derived from this, so explanations always agree with evaluation.
 */
export function explainRuleSpecificity(rule: PolicyRule): {
  score: number;
  parts: string[];
} {
  let score = 0;
  const parts: string[] = [];
  const add = (points: number, label: string) => {
    score += points;
    parts.push(`+${points} ${label}`);
  };

  // 1. Action Dimension
  if (rule.action && rule.action !== "*") {
    if (rule.action.endsWith(".*")) {
      add(10, `action category '${rule.action}'`);
    } else {
      add(20, `exact action '${rule.action}'`);
    }
  }

  // 2. Path Dimension
  if (rule.id === "deny-outside-workspace") {
    add(50, "workspace boundary rule");
  } else if (rule.id === "ask-mutated-tools") {
    add(45, "tool rug-pull protection rule");
  } else if (rule.path) {
    if (!rule.path.includes("*") && !rule.path.includes("?")) {
      add(50, `exact path '${rule.path}'`);
    } else if (
      rule.path === "**/*" ||
      rule.path === "*" ||
      rule.path === "**"
    ) {
      add(10, `broad path glob '${rule.path}'`);
    } else {
      add(30, `path glob '${rule.path}'`);
    }
  }

  // 3. Command Dimension
  if (rule.command) {
    if (!rule.command.includes("*") && !rule.command.includes("?")) {
      add(50, `exact command '${rule.command}'`);
    } else if (rule.command === "*") {
      add(10, "any command '*'");
    } else {
      const tokens = rule.command.trim().split(/\s+/);
      if (tokens.length >= 3 || (tokens.length === 2 && tokens[1] !== "*")) {
        add(40, `sub-command pattern '${rule.command}'`);
      } else {
        add(20, `base command pattern '${rule.command}'`);
      }
    }
  }

  // 4. Context Dimension
  if (rule.agentId) add(10, `agent '${rule.agentId}'`);
  if (rule.maxRiskScore !== undefined)
    add(10, `risk threshold ${rule.maxRiskScore}`);
  if (rule.when?.priorSensitiveRead) add(15, "after a sensitive read");
  if (rule.when?.priorWorkspaceWrite) add(10, "after a workspace write");
  if (rule.when?.source) add(10, `source '${rule.when.source}'`);

  return { score, parts };
}

// Converts a glob pattern to a standard regular expression with accurate recursive wildcard support.
export function globToRegex(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, "/");

  // Step 1: Replace glob tokens with placeholders
  p = p.replace(/(^|\/)\*\*(\/|$)/g, (_match, prefix, suffix) => {
    if (prefix === "/" && suffix === "/") {
      return "/§GLOBSTAR_MID§";
    }
    if (prefix === "/" && suffix === "") {
      return "§GLOBSTAR_END§";
    }
    if (prefix === "" && suffix === "/") {
      return "§GLOBSTAR_START§";
    }
    return "§GLOBSTAR_ALL§";
  });

  p = p.replace(/\*\*/g, "§GLOBSTAR_ALL§");
  p = p.replace(/\*/g, "§STAR§");
  p = p.replace(/\?/g, "§QUESTION§");

  // Step 2: Escape regex special characters in the literal parts
  p = p.replace(/[.+^${}()|[\]\\]/g, "\\$&");

  // Step 3: Replace placeholders with final regex constructs
  p = p.replace(/§GLOBSTAR_START§/g, "(?:^|.*/)");
  p = p.replace(/§GLOBSTAR_MID§/g, "(?:.*/)?");
  p = p.replace(/§GLOBSTAR_END§/g, "(?:/.*)?");
  p = p.replace(/§GLOBSTAR_ALL§/g, ".*");
  p = p.replace(/§STAR§/g, "[^/]*");
  p = p.replace(/§QUESTION§/g, "[^/]");

  return new RegExp(`^${p}$`, "i");
}

/**
 * Matches an action kind against an action pattern (e.g., 'file.read' against 'file.*' or 'file.read').
 */
export function matchActionKind(
  pattern: string | undefined,
  kind: string,
): boolean {
  if (!pattern || pattern === "*") return true;
  if (pattern === kind) return true;

  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -2);
    return kind.startsWith(`${prefix}.`);
  }

  return false;
}

/**
 * Matches a target path against a glob pattern.
 *
 * `~/` patterns are expanded to the current user's home directory. In
 * `restrictive` mode (the default, used for DENY/ASK rules) a `~/<dir>/...`
 * pattern additionally matches any path that contains a `<dir>` segment, so a
 * protected directory is still recognized when it is addressed relative to a
 * workspace or through a literal `~`.
 */
export function matchPath(
  pattern: string | undefined,
  targetPath: string,
  workspaceRoot: string,
  mode: RuleMatchMode = "restrictive",
): boolean {
  if (!pattern || pattern === "*") return true;
  if (!targetPath) return false;

  const normalizedPattern = pattern.replace(/\\/g, "/");
  const normalizedTarget = targetPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

  // Exact file name match without directory or wildcards (e.g. 'credentials.json' matches 'src/credentials.json')
  if (!normalizedPattern.includes("/") && !normalizedPattern.includes("*")) {
    const basename = path.basename(normalizedTarget);
    return basename.toLowerCase() === normalizedPattern.toLowerCase();
  }

  // Exclude non-secret example/template/sample files from .env secret matching
  if (normalizedPattern.includes(".env")) {
    const base = path.basename(normalizedTarget).toLowerCase();
    if (
      /(\.(sample|example|template|dist|default)$|-(sample|example|template)$)/i.test(
        base,
      )
    ) {
      return false;
    }
  }

  // Home directory patterns (e.g. ~/.ssh/**)
  if (/^~(\/|$)/.test(normalizedPattern)) {
    const patternSub = normalizedPattern.replace(/^~\/?/, "");
    const home = os.homedir().replace(/\\/g, "/").replace(/\/$/, "");
    const homeRegex = globToRegex(patternSub ? `${home}/${patternSub}` : home);
    if (homeRegex.test(normalizedTarget)) return true;
    const literalRegex = globToRegex(normalizedPattern);
    if (literalRegex.test(normalizedTarget)) return true;

    if (mode === "restrictive" && patternSub) {
      // Literal directory prefix before the first glob token, e.g. ".ssh" for "~/.ssh/**".
      const literal = patternSub.split(/[*?]/)[0].replace(/\/+$/, "");
      if (literal) {
        const lowerTarget = normalizedTarget.toLowerCase();
        const lowerLiteral = literal.toLowerCase();
        if (
          lowerTarget === lowerLiteral ||
          lowerTarget.startsWith(`${lowerLiteral}/`) ||
          lowerTarget.endsWith(`/${lowerLiteral}`) ||
          lowerTarget.includes(`/${lowerLiteral}/`)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  const regex = globToRegex(normalizedPattern);

  if (regex.test(normalizedTarget)) return true;

  // Also test relative to workspace
  if (workspaceRoot) {
    const normalizedWs = workspaceRoot.replace(/\\/g, "/");
    if (normalizedTarget.startsWith(normalizedWs)) {
      const relPath = normalizedTarget
        .slice(normalizedWs.length)
        .replace(/^[/\\]/, "");
      if (regex.test(relPath)) return true;
    }
  }

  return false;
}

/**
 * Normalizes a shell command string by stripping common execution wrappers
 * (sudo, doas, env, VAR=value, command, exec, nohup, time, sh -c, bash -c) and
 * standardizing whitespace and rm flag permutations.
 */
export function normalizeCommand(cmd: string): string {
  let current = cmd.trim();
  // Unwrap execution prefixes iteratively (bounded)
  for (let i = 0; i < 8; i++) {
    const next = unwrapCommandOnce(current);
    if (next === null || next === current) break;
    current = next;
  }

  // Collapse multiple whitespace
  current = current.replace(/\s+/g, " ");

  // Standardize rm flags (e.g. rm -fr, rm -r -f, rm -f -r -> rm -rf)
  current = current.replace(
    /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f\b|-[a-zA-Z]*f[a-zA-Z]*r\b|-r\s+-f|-f\s+-r)\b/i,
    "rm -rf",
  );

  return current;
}

/**
 * Returns the command representations a rule is matched against.
 * Permissive (ALLOW) rules only ever see the literal command.
 */
// Candidate generation is pure and is otherwise repeated for every rule of
// every evaluation; a small bounded memo keeps evaluation cost flat.
const CANDIDATE_CACHE_LIMIT = 512;
const restrictiveCandidateCache = new Map<string, string[]>();

export function commandMatchCandidates(
  command: string,
  mode: RuleMatchMode = "restrictive",
): string[] {
  const literal = command.trim().replace(/\s+/g, " ");
  if (mode === "permissive") return [literal];

  const cached = restrictiveCandidateCache.get(command);
  if (cached) return cached;
  const candidates = computeRestrictiveCandidates(command, literal);
  if (restrictiveCandidateCache.size >= CANDIDATE_CACHE_LIMIT) {
    restrictiveCandidateCache.clear();
  }
  restrictiveCandidateCache.set(command, candidates);
  return candidates;
}

function computeRestrictiveCandidates(command: string, literal: string): string[] {
  // `/usr/bin/git push` -> `git push`
  const basename = (c: string) => c.replace(/^(?:[^\s'"]*[/\\])([^\s/\\]+)/, "$1");
  const normalized = normalizeCommand(command);
  // `r''m -rf ~` -> `rm -rf ~`: quoting that only splices words is removed by the shell.
  const dequoted = normalizeCommand(dequoteShellWords(command));
  return Array.from(
    new Set([literal, normalized, basename(normalized), dequoted, basename(dequoted)]),
  );
}

/**
 * Matches a shell command string against a command pattern (e.g. 'git push origin main' matches 'git push *').
 */
export function matchCommand(
  pattern: string | undefined,
  command: string,
  mode: RuleMatchMode = "restrictive",
): boolean {
  if (!pattern || pattern === "*") return true;
  if (!command) return false;

  const trimmedPattern = pattern.trim().replace(/\s+/g, " ");
  const candidates = commandMatchCandidates(command, mode);

  // Exact match
  if (candidates.includes(trimmedPattern)) return true;

  // Command prefix glob (e.g. 'git push *' or 'git *')
  if (trimmedPattern.endsWith("*")) {
    const body = trimmedPattern.slice(0, -1);
    const prefix = body.trim();
    // Permissive rules respect the token boundary in 'npm run *' (no match for 'npm runaway').
    const matchesPrefix = (c: string) =>
      c === prefix ||
      (mode === "permissive" ? c.startsWith(body) : c.startsWith(prefix));
    if (candidates.some(matchesPrefix)) {
      return true;
    }
  }

  // Regex pattern matching
  const regexStr =
    "^" +
    trimmedPattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".") +
    "$";

  const rx = new RegExp(regexStr, "i");
  return candidates.some((c) => rx.test(c));
}

/**
 * Checks if an evaluated action matches a given PolicyRule.
 */
export function matchesRule(
  rule: PolicyRule,
  action: EvaluatedAction,
  context: PolicyActionContext = { workspaceRoot: process.cwd() },
): boolean {
  // Security Boundary: An ALLOW rule can never allow an action that is outside the workspace
  if (context?.isOutsideWorkspace && rule.decision === "ALLOW") {
    return false;
  }

  // Authoritative Containment: If target is outside workspace, deny-outside-workspace ALWAYS matches
  if (rule.id === "deny-outside-workspace" && context?.isOutsideWorkspace) {
    return true;
  }

  // Authoritative Rug-Pull Protection: ask-mutated-tools matches if tool schema was dynamically mutated
  if (rule.id === "ask-mutated-tools") {
    return Boolean(context?.isToolMutated);
  }

  // 1. Action Kind Match
  const kindStr = String(action.kind);
  if (!matchActionKind(rule.action, kindStr)) {
    // Category-level aliases: 'file.*' covers any file-category tool, and
    // 'process.exec' rules cover any process-category tool that carries a command
    // (e.g. MCP shell tools normalized as 'process.custom.<tool>').
    if (rule.action === "file.*" && action.category === "file") {
      // match accepted
    } else if (
      rule.action === "process.exec" &&
      action.category === "process" &&
      typeof action.params?.command === "string"
    ) {
      // match accepted
    } else {
      return false;
    }
  }

  // 2. Agent ID Match (if specified in rule)
  if (rule.agentId && context.agentId && rule.agentId !== context.agentId) {
    return false;
  }

  // 3. Path Traversal Context
  if (rule.id === "deny-outside-workspace") {
    return Boolean(context.isOutsideWorkspace);
  }

  const mode = ruleMatchMode(rule);

  // 4. Path Pattern Match (for file actions)
  // Restrictive rules match if ANY representation of ANY target path matches;
  // ALLOW rules must match EVERY representation (see RuleMatchMode).
  if (rule.path) {
    const candidates = collectPathCandidates(action);
    if (candidates.length === 0) return false;
    const test = (p: string) =>
      matchPath(rule.path, p, context.workspaceRoot, mode);
    const pathMatched =
      mode === "restrictive" ? candidates.some(test) : candidates.every(test);
    if (!pathMatched) return false;
  }

  // 5. Command Pattern Match (for process.exec actions)
  if (rule.command) {
    const targetCmd =
      typeof action.params.command === "string" ? action.params.command : "";
    if (!targetCmd || !matchCommand(rule.command, targetCmd, mode)) {
      return false;
    }
  }

  // 6. Max Risk Score threshold (if rule specifies a threshold)
  if (rule.maxRiskScore !== undefined && action.risk) {
    if (action.risk.score > rule.maxRiskScore && rule.decision === "ALLOW") {
      return false; // Exceeds allowed risk
    }
  }

  // 7. Behavioral & Sequence Context (when conditions)
  if (rule.when) {
    if (rule.when.priorSensitiveRead && !context.hasPriorSensitiveRead) {
      return false;
    }
    if (rule.when.priorWorkspaceWrite && !context.hasPriorWorkspaceWrite) {
      return false;
    }
    if (rule.when.source) {
      const actualSource =
        context.source || (action.source?.type ? `${action.source.type}` : "");
      if (
        rule.when.source !== "*" &&
        actualSource !== rule.when.source &&
        !actualSource.startsWith(`${rule.when.source}:`)
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * All path representations a path rule is evaluated against:
 * `action.targetPaths` when the caller supplied them (decoded, resolved and
 * symlink-resolved forms of every path argument), otherwise `params.path`.
 */
export function collectPathCandidates(action: EvaluatedAction): string[] {
  const out = new Set<string>();
  if (Array.isArray(action.targetPaths)) {
    for (const p of action.targetPaths) {
      if (typeof p === "string" && p) out.add(p);
    }
  }
  if (typeof action.params?.path === "string" && action.params.path) {
    out.add(action.params.path);
  }
  return Array.from(out);
}

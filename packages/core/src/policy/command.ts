/**
 * Lexical shell command analysis used by the policy engine.
 *
 * Commands executed by `process.exec` tools run through a shell (`/bin/sh -c` or
 * `cmd.exe /c`), so a single command string can contain several commands joined
 * by control operators (`;`, `&&`, `||`, `|`, `&`, newlines) or nested inside
 * wrappers such as `bash -c '...'`. Matching policy rules against the whole
 * string lets `npm run test && rm -rf ~` be ALLOWed by an `npm run *` rule.
 *
 * This module splits a command into the simple commands the shell would run so
 * that every one of them can be evaluated. It is deliberately conservative and
 * lexical: it does not expand variables, aliases, functions or globs, and it
 * reports command/process substitution (`$(...)`, backticks, `<(...)`) as
 * statically unanalyzable instead of guessing.
 */

export interface ShellCommandAnalysis {
  /** Every simple command found, including the bodies of `sh -c` wrappers. */
  segments: string[];
  /** True when the command contains more than one simple command. */
  isCompound: boolean;
  /** True when `$(...)`, backticks, `<(...)` or `>(...)` appear outside single quotes. */
  hasSubstitution: boolean;
}

const MAX_WRAPPER_DEPTH = 4;

/**
 * Splits a command on unquoted shell control operators.
 * Returns the trimmed, non-empty simple commands and whether substitution was seen.
 */
function splitOnControlOperators(cmd: string): {
  parts: string[];
  hasSubstitution: boolean;
} {
  const parts: string[] = [];
  let current = "";
  let hasSubstitution = false;
  let inSingle = false;
  let inDouble = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    current = "";
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const next = cmd[i + 1];

    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (ch === "\\" && i + 1 < cmd.length) {
      // Escaped character (including escaped newline): keep it literal.
      current += ch + next;
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === '"') inDouble = false;
      if (ch === "`" || (ch === "$" && next === "(")) hasSubstitution = true;
      current += ch;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }

    if (ch === "`" || (ch === "$" && next === "(")) {
      hasSubstitution = true;
      current += ch;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      hasSubstitution = true;
      current += ch;
      continue;
    }

    if (ch === ";" || ch === "\n" || ch === "\r") {
      flush();
      continue;
    }

    if (ch === "&") {
      const prev = cmd[i - 1];
      // Redirections such as `2>&1`, `>&2`, `<&3` and `&>file` are not control operators.
      if (prev === ">" || prev === "<" || next === ">") {
        current += ch;
        continue;
      }
      flush();
      if (next === "&") i++;
      continue;
    }

    if (ch === "|") {
      flush();
      // `||` and `|&` are single operators.
      if (next === "|" || next === "&") i++;
      continue;
    }

    current += ch;
  }

  flush();
  return { parts, hasSubstitution };
}

/** xargs options that consume the following token as their argument. */
const XARGS_OPTS_WITH_ARG = new Set(["-n", "-I", "-L", "-P", "-s", "-d", "-E", "-a"]);

function unwrapXargs(current: string): string | null {
  const tokens = current.split(/\s+/);
  if (tokens[0] !== "xargs") return null;
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    i += XARGS_OPTS_WITH_ARG.has(tokens[i]) ? 2 : 1;
  }
  return i < tokens.length ? tokens.slice(i).join(" ") : null;
}

/**
 * Removes shell quoting that only splices words together, as the shell does
 * before running a command: `r''m -rf ~` runs `rm -rf ~` and `cat .e""nv`
 * reads `.env`. Used only for restrictive (DENY/ASK) matching.
 */
export function dequoteShellWords(cmd: string): string {
  return cmd.replace(/\\(.)/g, "$1").replace(/['"]/g, "");
}

/**
 * Strips one layer of execution wrapper from a simple command:
 * `sudo`, `doas`, `env [-opts] [VAR=val]`, leading `VAR=val` assignments,
 * `command`, `exec`, `nohup`, `time`, `builtin`, `eval`, `xargs [opts]`,
 * and `sh|bash|zsh|dash -c '<body>'`.
 * Returns null when no wrapper is present.
 */
export function unwrapCommandOnce(cmd: string): string | null {
  const current = cmd.trim();

  const evalQuoted = current.match(/^eval\s+(['"])([\s\S]*)\1\s*$/);
  if (evalQuoted) return evalQuoted[2].trim();
  const evalBare = current.match(/^eval\s+([\s\S]+)$/);
  if (evalBare) return evalBare[1].trim();

  const xargs = unwrapXargs(current);
  if (xargs) return xargs;

  const prefix = current.match(
    /^(?:sudo|doas|command|exec|nohup|time|builtin)\s+(.*)$/is,
  );
  if (prefix) return prefix[1].trim();

  const envMatch = current.match(/^env(?:\s+-[a-zA-Z0-9_-]+)*\s+(.*)$/is);
  if (envMatch) return envMatch[1].trim();

  const assignment = current.match(
    /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"]*)\s+(.*)$/s,
  );
  if (assignment) return assignment[1].trim();

  const shell = current.match(
    /^(?:\S*\/)?(?:(?:ba|z|k|da)?sh)\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*c[a-zA-Z]*\s+(['"])([\s\S]*)\1\s*$/,
  );
  if (shell) return shell[2].trim();

  return null;
}

/**
 * Analyzes a shell command and returns every simple command it would run.
 */
export function analyzeShellCommand(command: string): ShellCommandAnalysis {
  const segments: string[] = [];
  let hasSubstitution = false;

  const visit = (cmd: string, depth: number) => {
    const split = splitOnControlOperators(cmd);
    if (split.hasSubstitution) hasSubstitution = true;

    for (const part of split.parts) {
      segments.push(part);
      if (depth >= MAX_WRAPPER_DEPTH) continue;

      // Peel wrappers; if a wrapper body contains further commands, analyze it too.
      let unwrapped: string | null = part;
      let layers = 0;
      while (layers < MAX_WRAPPER_DEPTH) {
        const next: string | null = unwrapCommandOnce(unwrapped);
        if (next === null || next === unwrapped) break;
        unwrapped = next;
        layers++;
      }
      if (layers > 0 && unwrapped) {
        const inner = splitOnControlOperators(unwrapped);
        if (inner.hasSubstitution) hasSubstitution = true;
        if (inner.parts.length > 1 || inner.parts[0] !== unwrapped.trim()) {
          visit(unwrapped, depth + 1);
        }
      }
    }
  };

  visit(command, 0);

  const unique = Array.from(new Set(segments));
  return {
    segments: unique,
    isCompound: unique.length > 1,
    hasSubstitution,
  };
}

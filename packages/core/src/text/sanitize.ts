/**
 * Display sanitization for agent-controlled text shown to humans
 * (terminal approval prompts, desktop notifications, webhooks).
 *
 * An approval prompt is a security decision point: if an agent can embed ANSI
 * escape sequences (cursor movement, line clearing), carriage returns or
 * Unicode bidirectional overrides in a command, the operator may approve a
 * command that looks different from the one that will run. These characters
 * are rendered as visible escapes instead of being interpreted.
 */

// C0 controls (except none), DEL, and C1 controls.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
// Bidi embeddings/overrides/isolates, zero-width and other invisible formatting characters.
const INVISIBLE_FORMATTING = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

const NAMED_ESCAPES: Record<string, string> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\u001b": "\\x1b",
};

export function sanitizeForDisplay(value: unknown, maxLength = 2000): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  let out = text
    .replace(CONTROL_CHARS, (ch) => {
      if (NAMED_ESCAPES[ch]) return NAMED_ESCAPES[ch];
      return `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
    })
    .replace(
      INVISIBLE_FORMATTING,
      (ch) => `\\u{${ch.charCodeAt(0).toString(16)}}`,
    );
  if (out.length > maxLength) {
    out = `${out.slice(0, maxLength)}… [${out.length - maxLength} more characters]`;
  }
  return out;
}

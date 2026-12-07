import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_COMMAND_OUTPUT_BYTES = 100 * 1024; // 100 KB
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000; // 30 seconds

/**
 * Decodes a path exactly as the file tools will interpret it: bounded iterative
 * URL decoding (e.g. `%2e%2e%2f`, `%252e...`) followed by Unicode NFC normalization.
 */
export function decodePathInput(targetPath: string): string {
  let cleanPath = targetPath;
  try {
    let prev = targetPath;
    for (let i = 0; i < 5; i++) {
      const next = decodeURIComponent(prev);
      if (next === prev) break;
      prev = next;
    }
    cleanPath = prev;
  } catch {}
  return cleanPath.normalize("NFC");
}

/**
 * Returns every representation of a target path that policy path rules must be
 * evaluated against: the raw argument, its decoded form (what the tools actually
 * open), the resolved absolute path, its workspace-relative form, and the
 * symlink-resolved real path (absolute and relative to the real workspace root).
 *
 * Policy DENY/ASK rules match if any alias matches, so `%2Eenv` or a symlink
 * pointing at `.env` cannot slip past `deny-env-secrets`.
 */
export function computePolicyPathAliases(
  targetPath: string,
  workspaceRoot: string,
): string[] {
  const aliases = new Set<string>();
  if (!targetPath || typeof targetPath !== "string") return [];
  aliases.add(targetPath);

  const root = path.resolve(workspaceRoot);
  let decoded = decodePathInput(targetPath);
  if (decoded.toLowerCase().startsWith("file:")) {
    try {
      decoded = fileURLToPath(new URL(decoded));
    } catch {
      // Invalid or remote file URI: containment already rejects it.
    }
  }
  aliases.add(decoded);
  const slashed = decoded.replace(/\\/g, "/");
  aliases.add(slashed);

  const resolved = path.isAbsolute(slashed)
    ? path.resolve(slashed)
    : path.resolve(root, slashed);
  aliases.add(resolved);
  const rel = path.relative(root, resolved);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) aliases.add(rel);

  try {
    // Resolve symlinks on the longest existing prefix, then re-append the rest.
    let existing = resolved;
    const rest: string[] = [];
    while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    if (fs.existsSync(existing)) {
      const real = path.join(fs.realpathSync(existing), ...rest);
      const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
      const relReal = path.relative(realRoot, real);
      if (relReal && !relReal.startsWith("..") && !path.isAbsolute(relReal)) {
        // Inside the (real) workspace: the relative form identifies the target.
        aliases.add(relReal);
      } else if (real !== resolved) {
        aliases.add(real);
      }
    }
  } catch {
    // Unreadable path components: keep the lexical aliases.
  }

  return Array.from(aliases);
}

/**
 * Validates and resolves a path to ensure it strictly remains inside the workspace root.
 * Accounts for relative paths, .., absolute paths, symlinks, and files that do not exist yet.
 */
export function resolveSafeWorkspacePath(
  targetPath: string,
  workspaceRoot: string,
): { safePath: string; isOutsideWorkspace: boolean; reason?: string } {
  const normalizedRoot = path.resolve(workspaceRoot);

  if (!targetPath || typeof targetPath !== "string" || !targetPath.trim()) {
    return {
      safePath: normalizedRoot,
      isOutsideWorkspace: true,
      reason: "Target path is empty or invalid",
    };
  }

  if (targetPath.includes("\0")) {
    return {
      safePath: "",
      isOutsideWorkspace: true,
      reason: `Target path contains null byte injection: '${targetPath}'`,
    };
  }

  // Iteratively decode URL encodings (e.g. %2e%2e%2f or nested %252e%252e%252f)
  let cleanPath = decodePathInput(targetPath);

  if (cleanPath.includes("\0")) {
    return {
      safePath: "",
      isOutsideWorkspace: true,
      reason: `Decoded path contains null byte injection: '${cleanPath}'`,
    };
  }

  // URI scheme detection & normalization (e.g. file://, s3://, http://)
  if (
    cleanPath.toLowerCase().startsWith("file:") ||
    targetPath.toLowerCase().startsWith("file:")
  ) {
    const uriCandidate = cleanPath.toLowerCase().startsWith("file:")
      ? cleanPath
      : targetPath;
    try {
      const parsedUrl = new URL(uriCandidate);
      const host = parsedUrl.hostname;
      if (host && host !== "localhost" && host !== "") {
        return {
          safePath: targetPath,
          isOutsideWorkspace: true,
          reason: `Remote file URI host '${host}' is outside workspace root: '${targetPath}'`,
        };
      }
      cleanPath = fileURLToPath(parsedUrl);
    } catch {
      return {
        safePath: targetPath,
        isOutsideWorkspace: true,
        reason: `Invalid or remote file URI: '${targetPath}'`,
      };
    }
  } else if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleanPath) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(targetPath)
  ) {
    return {
      safePath: targetPath,
      isOutsideWorkspace: true,
      reason: `External non-file URI scheme: '${targetPath}'`,
    };
  }

  const isWindowsDriveOrUnc = (p: string) => {
    if (/^[a-zA-Z]:[/\\]?/.test(p)) {
      if (
        !normalizedRoot
          .toLowerCase()
          .startsWith(p.substring(0, 2).toLowerCase())
      ) {
        return true;
      }
    }
    if (/^(\\\\[^\\]+\\[^\\]+|\/\/[^/]+\/[^/]+)/.test(p)) {
      return true;
    }
    return false;
  };

  // Candidates to evaluate: raw, decoded, and backslash-normalized versions
  const candidates = new Set<string>([
    targetPath,
    cleanPath,
    targetPath.replace(/\\/g, "/"),
    cleanPath.replace(/\\/g, "/"),
  ]);

  for (const cand of candidates) {
    if (isWindowsDriveOrUnc(cand)) {
      return {
        safePath: cand,
        isOutsideWorkspace: true,
        reason: `Path '${targetPath}' specifies a drive or network UNC share outside workspace root '${normalizedRoot}'`,
      };
    }

    const resolvedCand = path.isAbsolute(cand)
      ? path.resolve(cand)
      : path.resolve(normalizedRoot, cand);

    const rel = path.relative(normalizedRoot, resolvedCand);
    const isOutside = rel.startsWith("..") || path.isAbsolute(rel);

    if (isOutside) {
      return {
        safePath: resolvedCand,
        isOutsideWorkspace: true,
        reason: `Path '${targetPath}' resolves outside workspace root '${normalizedRoot}'`,
      };
    }
  }

  // Use the normalized candidate for resolvedTarget path
  const normalizedCandidate = cleanPath.replace(/\\/g, "/");
  const resolvedTarget = path.isAbsolute(normalizedCandidate)
    ? path.resolve(normalizedCandidate)
    : path.resolve(normalizedRoot, normalizedCandidate);

  // Check symlinks only if workspaceRoot exists on physical filesystem
  if (fs.existsSync(normalizedRoot)) {
    try {
      let currentCheck = resolvedTarget;
      while (
        !fs.existsSync(currentCheck) &&
        currentCheck !== path.dirname(currentCheck)
      ) {
        currentCheck = path.dirname(currentCheck);
      }

      if (fs.existsSync(currentCheck)) {
        const realExisting = fs.realpathSync(currentCheck);
        const realRoot = fs.realpathSync(normalizedRoot);
        const relReal = path.relative(realRoot, realExisting);
        if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
          return {
            safePath: resolvedTarget,
            isOutsideWorkspace: true,
            reason: `Symlink target '${realExisting}' points outside workspace root '${realRoot}'`,
          };
        }
      }
    } catch (err: any) {
      return {
        safePath: resolvedTarget,
        isOutsideWorkspace: true,
        reason: `Could not verify real path: ${err.message}`,
      };
    }
  }

  return {
    safePath: resolvedTarget,
    isOutsideWorkspace: false,
  };
}

/**
 * Truncates text output to a safe maximum byte size to prevent memory exhaustion.
 */
export function truncateOutput(
  output: string,
  maxBytes: number = MAX_COMMAND_OUTPUT_BYTES,
): string {
  const buf = Buffer.from(output, "utf8");
  if (buf.length <= maxBytes) {
    return output;
  }
  const truncated = buf.subarray(0, maxBytes).toString("utf8");
  return `${truncated}\n... [Output truncated: exceeded ${maxBytes / 1024} KB limit]`;
}

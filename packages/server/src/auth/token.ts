import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Per-install API token for the local Agent Monitor API.
 *
 * Stored in `~/.agent-monitor/auth-token` (directory 0700, file 0600; override
 * the directory with AGENT_MONITOR_HOME). The CLI sends it as a Bearer token.
 * It is never printed, logged, placed in URLs or served to the browser; the
 * dashboard authenticates by exchanging a short-lived pairing code instead.
 *
 * Limitation: any process running as the same OS user can read this file.
 * The token protects against other OS users, web pages and DNS rebinding,
 * not against same-user code execution (see docs/SECURITY_ASSESSMENT.md).
 */

export const AUTH_TOKEN_FILE_NAME = "auth-token";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

export class AuthTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthTokenError";
  }
}

export function agentMonitorHome(): string {
  return process.env.AGENT_MONITOR_HOME
    ? path.resolve(process.env.AGENT_MONITOR_HOME)
    : path.join(os.homedir(), ".agent-monitor");
}

export function authTokenPath(): string {
  return path.join(agentMonitorHome(), AUTH_TOKEN_FILE_NAME);
}

export function generateAuthToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Short, non-secret identifier for a token (safe to display and store). */
export function tokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(`agent-monitor-token:${token}`).digest("hex").slice(0, 16);
}

/** Constant-time comparison of two secrets of possibly different length. */
export function secretsEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

const isPosix = process.platform !== "win32";

function ensureHomeDir(): string {
  const dir = agentMonitorHome();
  // Always verify ownership after mkdir: recursive mkdir succeeds silently if
  // another user created the directory first (e.g. under a shared parent).
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isPosix) {
    const st = fs.statSync(dir);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new AuthTokenError(`${dir} is owned by another user; refusing to store the API token there.`);
    }
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  }
  return dir;
}

export interface TokenFileStatus {
  path: string;
  exists: boolean;
  valid: boolean;
  permissionsOk: boolean;
  problems: string[];
  fingerprint?: string;
  modifiedAt?: number;
}

/** Inspects the token file without creating or repairing anything. */
export function inspectAuthToken(): TokenFileStatus {
  const file = authTokenPath();
  const status: TokenFileStatus = { path: file, exists: false, valid: false, permissionsOk: true, problems: [] };
  if (!fs.existsSync(file)) return status;
  status.exists = true;
  const st = fs.statSync(file);
  status.modifiedAt = st.mtimeMs;
  if (isPosix) {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      status.permissionsOk = false;
      status.problems.push("token file is owned by another user");
    }
    if ((st.mode & 0o077) !== 0) {
      status.permissionsOk = false;
      status.problems.push(`token file mode is ${(st.mode & 0o777).toString(8)}, expected 600`);
    }
  }
  const token = fs.readFileSync(file, "utf8").trim();
  status.valid = TOKEN_PATTERN.test(token);
  if (!status.valid) status.problems.push("token file content is not a valid token");
  else status.fingerprint = tokenFingerprint(token);
  return status;
}

/**
 * Reads the token. Returns null if no token exists. Repairs group/other
 * permissions (chmod 600). Throws if the file is owned by another user or
 * is corrupt (recover with `agent-monitor auth rotate`).
 */
export function readAuthToken(): string | null {
  const file = authTokenPath();
  if (!fs.existsSync(file)) return null;
  if (isPosix) {
    const st = fs.statSync(file);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new AuthTokenError(`${file} is owned by another user; refusing to use it.`);
    }
    if ((st.mode & 0o077) !== 0) {
      fs.chmodSync(file, 0o600);
      process.stderr.write(`[Agent Monitor] Fixed permissions of ${file} (was readable by other users). Consider rotating it: agent-monitor auth rotate\n`);
    }
  }
  const token = fs.readFileSync(file, "utf8").trim();
  if (!TOKEN_PATTERN.test(token)) {
    throw new AuthTokenError(`${file} does not contain a valid API token. Recover with: agent-monitor auth rotate`);
  }
  return token;
}

function writeTokenAtomic(token: string): string {
  const dir = ensureHomeDir();
  const file = path.join(dir, AUTH_TOKEN_FILE_NAME);
  const tmp = path.join(dir, `.${AUTH_TOKEN_FILE_NAME}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, `${token}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  return file;
}

/** Returns the existing token or creates one. Safe against concurrent first starts. */
export function ensureAuthToken(): { token: string; path: string; created: boolean } {
  const existing = readAuthToken();
  if (existing) return { token: existing, path: authTokenPath(), created: false };
  const dir = ensureHomeDir();
  const file = path.join(dir, AUTH_TOKEN_FILE_NAME);
  const token = generateAuthToken();
  // Write the complete token to a private temp file, then link() it into
  // place: link fails with EEXIST if another process won the race, and the
  // file is never visible to other readers while still empty.
  const tmp = path.join(dir, `.${AUTH_TOKEN_FILE_NAME}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, `${token}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
    return { token, path: file, created: true };
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      const theirs = readAuthToken();
      if (theirs) return { token: theirs, path: file, created: false };
    }
    throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const SERVER_PROOF_CONTEXT = "agent-monitor-server-proof:v1";
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

export function isValidProofNonce(nonce: unknown): nonce is string {
  return typeof nonce === "string" && NONCE_PATTERN.test(nonce);
}

/**
 * Proof that a server holds the install token, bound to the port it listens
 * on. Clients check it before sending the token, so a process squatting the
 * port (or relaying to a real server on another port) never receives it.
 */
export function computeServerProof(token: string, port: number, nonce: string): string {
  return crypto
    .createHmac("sha256", token)
    .update(`${SERVER_PROOF_CONTEXT}:${port}:${nonce}`)
    .digest("base64url");
}

/** Replaces the token. Every dashboard session issued under the old token becomes invalid. */
export function rotateAuthToken(): { token: string; path: string; fingerprint: string } {
  const token = generateAuthToken();
  const file = writeTokenAtomic(token);
  return { token, path: file, fingerprint: tokenFingerprint(token) };
}

/** Supplies the current token; implementations must pick up rotation. */
export interface AuthTokenSource {
  current(): string;
}

/** Reads the token file, re-reading only when it changes on disk. */
export class FileAuthTokenSource implements AuthTokenSource {
  private cached: { token: string; key: string } | null = null;

  current(): string {
    const file = authTokenPath();
    let key: string;
    try {
      const st = fs.statSync(file);
      key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      throw new AuthTokenError(`API token file ${file} is missing. Recover with: agent-monitor auth rotate`);
    }
    if (this.cached && this.cached.key === key) return this.cached.token;
    const token = readAuthToken();
    if (!token) throw new AuthTokenError(`API token file ${file} is missing. Recover with: agent-monitor auth rotate`);
    this.cached = { token, key };
    return token;
  }
}

/** Fixed token (tests, embedding). */
export class StaticAuthTokenSource implements AuthTokenSource {
  constructor(private readonly token: string) {
    if (!token || token.length < 16) throw new AuthTokenError("API token must be at least 16 characters");
  }
  current(): string {
    return this.token;
  }
}

import http from "node:http";
import crypto from "node:crypto";
import { SessionRepository } from "../db/repository.js";
import {
  AuthTokenSource,
  computeServerProof,
  isValidProofNonce,
  secretsEqual,
  tokenFingerprint,
} from "./token.js";

/**
 * Authentication for the local HTTP API.
 *
 * - CLI and scripts: `Authorization: Bearer <install token>`.
 * - Dashboard: the operator exchanges a short-lived, single-use pairing code
 *   (printed by `agent-monitor server` / `agent-monitor auth pair`) for an
 *   HttpOnly, SameSite=Strict session cookie. The response also carries a
 *   CSRF token, which the dashboard keeps in origin-scoped storage and sends
 *   as `X-CSRF-Token` on every state-changing request. The CSRF token is
 *   returned only at pairing time, so possessing the cookie alone does not
 *   allow changes.
 * - Sessions are stored hashed in SQLite, bound to the current install token:
 *   rotating the token invalidates every session.
 */

export const CSRF_HEADER = "x-csrf-token";
const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const PAIRING_CODE_LENGTH = 10; // ~49.5 bits
const MAX_OUTSTANDING_PAIRING_CODES = 5;
const PAIRING_FAILURE_WINDOW_MS = 15 * 60_000;
const PAIRING_FAILURE_LIMIT = 10;
const TOUCH_INTERVAL_MS = 60_000;
// Returned to unauthenticated callers: no file paths or user names.
const TOKEN_UNAVAILABLE = "The server's API token is unavailable. Check with: agent-monitor auth status";

export interface ApiAuthOptions {
  tokenSource: AuthTokenSource;
  repository: SessionRepository;
  /** Absolute session lifetime. Default 7 days. */
  sessionTtlMs?: number;
  /** Idle timeout. Default 24 hours. */
  idleTtlMs?: number;
  /** Pairing code lifetime. Default 10 minutes. */
  pairingCodeTtlMs?: number;
}

export type AuthResult =
  | { ok: true; method: "bearer" }
  | { ok: true; method: "session"; sessionIdHash: string; csrfHash: string; expiresAt: number }
  | { ok: false; reason: string };

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hashesEqual(hexA: string, hexB: string): boolean {
  const a = Buffer.from(hexA, "hex");
  const b = Buffer.from(hexB, "hex");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

export function normalizePairingCode(input: unknown): string {
  return String(input ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "");
}

export class ApiAuth {
  private readonly sessionTtlMs: number;
  private readonly idleTtlMs: number;
  private readonly pairingCodeTtlMs: number;
  private pairingCodes = new Map<string, number>(); // sha256(code) -> expiresAt
  private pairingFailures: number[] = [];
  private pairingLockedUntil = 0;

  constructor(private readonly options: ApiAuthOptions) {
    this.sessionTtlMs = options.sessionTtlMs ?? 7 * 24 * 60 * 60_000;
    this.idleTtlMs = options.idleTtlMs ?? 24 * 60 * 60_000;
    this.pairingCodeTtlMs = options.pairingCodeTtlMs ?? 10 * 60_000;
  }

  currentToken(): string {
    return this.options.tokenSource.current();
  }

  authenticate(req: http.IncomingMessage, cookieName: string): AuthResult {
    const authorization = req.headers.authorization;
    if (authorization !== undefined) {
      // An explicit Authorization header is never combined with the cookie.
      const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
      if (!match) return { ok: false, reason: "Malformed Authorization header" };
      let current: string;
      try {
        current = this.currentToken();
      } catch {
        return { ok: false, reason: TOKEN_UNAVAILABLE };
      }
      return secretsEqual(match[1], current)
        ? { ok: true, method: "bearer" }
        : { ok: false, reason: "Invalid API token" };
    }

    const sid = parseCookies(req.headers.cookie)[cookieName];
    if (!sid) return { ok: false, reason: "Authentication required" };
    const idHash = sha256(sid);
    const record = this.options.repository.getAuthSession(idHash);
    const now = Date.now();
    if (!record) return { ok: false, reason: "Session not found or revoked" };
    let fingerprint: string;
    try {
      fingerprint = tokenFingerprint(this.currentToken());
    } catch {
      return { ok: false, reason: TOKEN_UNAVAILABLE };
    }
    if (record.tokenFingerprint !== fingerprint) {
      this.options.repository.deleteAuthSession(idHash);
      return { ok: false, reason: "Session was issued under a rotated API token" };
    }
    if (record.expiresAt <= now || now - record.lastSeenAt > this.idleTtlMs) {
      this.options.repository.deleteAuthSession(idHash);
      return { ok: false, reason: "Session expired" };
    }
    if (now - record.lastSeenAt > TOUCH_INTERVAL_MS) {
      this.options.repository.touchAuthSession(idHash, now);
    }
    return {
      ok: true,
      method: "session",
      sessionIdHash: idHash,
      csrfHash: record.csrfHash,
      expiresAt: record.expiresAt,
    };
  }

  /** CSRF check for cookie-authenticated, state-changing requests. Bearer requests need none. */
  checkCsrf(req: http.IncomingMessage, auth: AuthResult): boolean {
    if (!auth.ok) return false;
    if (auth.method === "bearer") return true;
    const header = req.headers[CSRF_HEADER];
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) return false;
    return hashesEqual(sha256(value), auth.csrfHash);
  }

  createPairingCode(): { code: string; expiresAt: number } {
    const now = Date.now();
    for (const [hash, expiresAt] of this.pairingCodes) {
      if (expiresAt <= now) this.pairingCodes.delete(hash);
    }
    while (this.pairingCodes.size >= MAX_OUTSTANDING_PAIRING_CODES) {
      const oldest = this.pairingCodes.keys().next().value as string;
      this.pairingCodes.delete(oldest);
    }
    let raw = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
      raw += PAIRING_ALPHABET[crypto.randomInt(PAIRING_ALPHABET.length)];
    }
    const expiresAt = now + this.pairingCodeTtlMs;
    this.pairingCodes.set(sha256(raw), expiresAt);
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt };
  }

  exchangePairingCode(
    input: unknown,
  ):
    | { ok: true; sessionId: string; csrfToken: string; expiresAt: number }
    | { ok: false; status: number; error: string } {
    const now = Date.now();
    if (this.pairingLockedUntil > now) {
      return { ok: false, status: 429, error: "Too many failed pairing attempts. Generate a new code later with `agent-monitor auth pair`." };
    }
    const code = normalizePairingCode(input);
    const hash = sha256(code);
    const expiresAt = code.length === PAIRING_CODE_LENGTH ? this.pairingCodes.get(hash) : undefined;
    if (!expiresAt || expiresAt <= now) {
      if (expiresAt) this.pairingCodes.delete(hash);
      this.pairingFailures = this.pairingFailures.filter((t) => now - t < PAIRING_FAILURE_WINDOW_MS);
      this.pairingFailures.push(now);
      if (this.pairingFailures.length >= PAIRING_FAILURE_LIMIT) {
        this.pairingCodes.clear();
        this.pairingFailures = [];
        this.pairingLockedUntil = now + PAIRING_FAILURE_WINDOW_MS;
      }
      return { ok: false, status: 401, error: "Invalid or expired pairing code" };
    }
    this.pairingCodes.delete(hash); // single use

    let fingerprint: string;
    try {
      fingerprint = tokenFingerprint(this.currentToken());
    } catch {
      return { ok: false, status: 503, error: TOKEN_UNAVAILABLE };
    }
    const sessionId = crypto.randomBytes(32).toString("base64url");
    const csrfToken = crypto.randomBytes(32).toString("base64url");
    const sessionExpiresAt = now + this.sessionTtlMs;
    this.options.repository.purgeAuthSessions(fingerprint, now);
    this.options.repository.createAuthSession({
      idHash: sha256(sessionId),
      csrfHash: sha256(csrfToken),
      tokenFingerprint: fingerprint,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: sessionExpiresAt,
    });
    return { ok: true, sessionId, csrfToken, expiresAt: sessionExpiresAt };
  }

  /**
   * Answers a client's identity challenge (see computeServerProof). Reveals
   * nothing usable: the Bearer credential is the token itself, never a proof.
   */
  serverProof(
    port: number,
    nonce: unknown,
  ): { ok: true; proof: string } | { ok: false; status: number; error: string } {
    if (!isValidProofNonce(nonce)) {
      return { ok: false, status: 400, error: "nonce must be 22-128 base64url characters" };
    }
    let token: string;
    try {
      token = this.currentToken();
    } catch {
      return { ok: false, status: 503, error: TOKEN_UNAVAILABLE };
    }
    return { ok: true, proof: computeServerProof(token, port, nonce) };
  }

  revokeSession(auth: AuthResult): void {
    if (auth.ok && auth.method === "session") {
      this.options.repository.deleteAuthSession(auth.sessionIdHash);
    }
  }

  sessionCookie(cookieName: string, sessionId: string, expiresAt: number): string {
    const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
    return `${cookieName}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
  }

  clearedCookie(cookieName: string): string {
    return `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }
}

import crypto from "node:crypto";
import { computeServerProof, readAuthToken } from "@agent-monitor/server";

/**
 * HTTP client for the local Agent Monitor API. Sends the per-install token
 * (from ~/.agent-monitor/auth-token) as a Bearer token. The token is never
 * printed or put in a URL, and it is sent only to a server that has proved
 * it holds the same token (see verifyServerIdentity).
 */

/** The service at a URL could not prove it is this install's Agent Monitor server. */
export class ServerIdentityError extends Error {
  constructor(origin: string, detail: string) {
    super(
      `Refusing to send the API token to ${origin}: ${detail}. ` +
        "Another program may be using that port, or the server uses a different AGENT_MONITOR_HOME.",
    );
    this.name = "ServerIdentityError";
  }
}

function readTokenOrWarn(): string | null {
  try {
    return readAuthToken();
  } catch (err: any) {
    process.stderr.write(`[Agent Monitor] ${err.message}\n`);
    return null;
  }
}

const warnedOrigins = new Set<string>();

function originPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/**
 * Challenge-response check before each request that carries the token: the
 * server must return HMAC(token, port + random nonce) for the port this
 * client connects to. A process squatting the port cannot compute it, and
 * relaying the challenge to a real server on another port yields a proof for
 * the wrong port. Not cached, so a server that stopped and was replaced by
 * another program mid-session is detected too.
 */
export async function verifyServerIdentity(baseUrl: string, token: string): Promise<void> {
  const url = new URL(baseUrl);
  const origin = url.origin;
  const nonce = crypto.randomBytes(24).toString("base64url");
  const res = await fetch(`${origin}/auth/server-proof?nonce=${nonce}`);
  if (!res.ok) {
    throw new ServerIdentityError(origin, `identity check returned HTTP ${res.status}`);
  }
  const body = (await res.json().catch(() => ({}))) as { proof?: unknown };
  const expected = Buffer.from(computeServerProof(token, originPort(url), nonce));
  const received = Buffer.from(typeof body.proof === "string" ? body.proof : "");
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    throw new ServerIdentityError(origin, "it could not prove it holds this install's API token");
  }
}

export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const extra = (init.headers as Record<string, string> | undefined) ?? {};
  const token = readTokenOrWarn();
  if (token) {
    try {
      await verifyServerIdentity(url, token);
    } catch (err) {
      const origin = new URL(url).origin;
      if (err instanceof ServerIdentityError && !warnedOrigins.has(origin)) {
        warnedOrigins.add(origin); // warn once per origin, not per request
        process.stderr.write(`[Agent Monitor] ${err.message}\n`);
      }
      throw err;
    }
  }
  return fetch(url, {
    ...init,
    headers: token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra },
  });
}

/** Human-readable hint for an authentication failure from the local API. */
export function authFailureHint(status: number): string | null {
  if (status === 401) {
    return "The Agent Monitor API rejected the request (401): the API token is missing or does not match the server's (is AGENT_MONITOR_HOME the same for both processes?). Check with: agent-monitor auth status";
  }
  return null;
}

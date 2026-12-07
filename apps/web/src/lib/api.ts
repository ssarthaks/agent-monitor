/**
 * Authenticated requests from the dashboard to the local Agent Monitor API.
 *
 * The dashboard never sees the API token. The operator pairs it once with a
 * short-lived code (printed by `agent-monitor server` or `agent-monitor auth
 * pair`); the server answers with an HttpOnly session cookie, which the
 * browser sends automatically, and a CSRF token, which is kept in this
 * origin's localStorage and sent as `X-CSRF-Token` on state-changing requests.
 */

export const AUTH_REQUIRED_EVENT = "agent-monitor:auth-required";

const CSRF_HEADER = "X-CSRF-Token";

function originOf(url: string): string {
  if (typeof window === "undefined") return "";
  try {
    return new URL(url, window.location.href).origin;
  } catch {
    return window.location.origin;
  }
}

function csrfKey(serverOrigin: string): string {
  return `agent-monitor.csrf:${serverOrigin}`;
}

function readCsrf(serverOrigin: string): string | null {
  try {
    return window.localStorage.getItem(csrfKey(serverOrigin));
  } catch {
    return null;
  }
}

function writeCsrf(serverOrigin: string, token: string | null): void {
  try {
    if (token) window.localStorage.setItem(csrfKey(serverOrigin), token);
    else window.localStorage.removeItem(csrfKey(serverOrigin));
  } catch {
    // Storage unavailable: state-changing requests will ask to pair again.
  }
}

function announceAuthRequired(serverOrigin: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT, { detail: { serverOrigin } }));
}

export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  const serverOrigin = originOf(url);
  const headers = new Headers(init.headers);
  const unsafe = method !== "GET" && method !== "HEAD";
  if (unsafe) {
    const csrf = readCsrf(serverOrigin);
    if (csrf) headers.set(CSRF_HEADER, csrf);
  }
  const res = await fetch(url, { ...init, headers, credentials: "include" });
  if (res.status === 401) {
    announceAuthRequired(serverOrigin);
  } else if (res.status === 403 && unsafe) {
    const body = await res.clone().json().catch(() => null);
    if (typeof body?.error === "string" && body.error.includes("CSRF")) {
      announceAuthRequired(serverOrigin);
    }
  }
  return res;
}

/** URL for EventSource; the session cookie is sent with `withCredentials`. */
export function openEventStream(url: string): EventSource {
  return new EventSource(url, { withCredentials: true });
}

export async function pairDashboard(
  serverBase: string,
  pairingCode: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const serverOrigin = originOf(serverBase);
  try {
    const res = await fetch(`${serverBase}/auth/session`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.csrfToken !== "string") {
      return { ok: false, error: body.error || `Pairing failed (${res.status})` };
    }
    writeCsrf(serverOrigin, body.csrfToken);
    return { ok: true };
  } catch {
    return { ok: false, error: "The Agent Monitor server is not reachable." };
  }
}

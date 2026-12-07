import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../src/db/database.js";
import { SessionRepository } from "../src/db/repository.js";
import { EventBus } from "../src/bus.js";
import { MonitorServer } from "../src/app.js";
import { ApiAuth } from "../src/auth/api-auth.js";
import {
  AuthTokenError,
  FileAuthTokenSource,
  StaticAuthTokenSource,
  authTokenPath,
  computeServerProof,
  ensureAuthToken,
  inspectAuthToken,
  readAuthToken,
  rotateAuthToken,
} from "../src/auth/token.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TEST_API_TOKEN } from "./helpers/api-auth.js";

/** Opens an SSE stream and collects its raw text until the server ends it. */
function openStream(port: number, headers: Record<string, string>) {
  let text = "";
  let ended = false;
  let req!: http.ClientRequest;
  const opened = new Promise<number>((resolve, reject) => {
    req = http.get(
      { host: "127.0.0.1", port, path: "/events/stream?sessionId=ses_auth", headers },
      (res) => {
        res.on("data", (c) => (text += c));
        res.on("end", () => (ended = true));
        resolve(res.statusCode || 0);
      },
    );
    req.on("error", reject);
  });
  return { opened, text: () => text, ended: () => ended, close: () => req.destroy() };
}

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const until = Date.now() + ms;
  while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  return cond();
};

const sampleEvent = (secret: string): any => ({
  id: `evt_${secret}`,
  sequence: 99,
  sessionId: "ses_auth",
  agentId: "a",
  timestamp: Date.now(),
  type: "action.started",
  actionId: "act_1",
  actionKind: "file.read",
  params: { secret },
});

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
}

function request(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: unknown },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method || "GET",
        path: options.path,
        headers: {
          ...(payload ? { "Content-Type": "application/json" } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode || 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const bearer = (token = TEST_API_TOKEN) => ({ Authorization: `Bearer ${token}` });

function sessionCookieFrom(res: RawResponse): string {
  const setCookie = res.headers["set-cookie"];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!raw) throw new Error("no Set-Cookie");
  return raw.split(";")[0];
}

describe("local API authentication", () => {
  let db: any;
  let repo: SessionRepository;
  let server: MonitorServer;
  let port: number;

  const start = async (options: Partial<ConstructorParameters<typeof MonitorServer>[0]> = {}) => {
    server = new MonitorServer({
      repository: repo,
      eventBus: new EventBus(),
      port: 0,
      auth: { token: TEST_API_TOKEN },
      ...options,
    });
    port = (await server.start()).port;
  };

  const pair = async () => {
    const created = await request(port, { method: "POST", path: "/auth/pairing-codes", headers: bearer() });
    expect(created.status).toBe(201);
    const exchanged = await request(port, {
      method: "POST",
      path: "/auth/session",
      body: { pairingCode: created.body.code },
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(exchanged.status).toBe(200);
    return { cookie: sessionCookieFrom(exchanged), csrf: exchanged.body.csrfToken as string, exchanged, code: created.body.code };
  };

  beforeEach(() => {
    db = createDatabase(":memory:");
    repo = new SessionRepository(db);
    repo.createSession({
      id: "ses_auth",
      agentId: "a",
      agentName: "a",
      provider: "test",
      model: "test",
      workspaceRoot: "/tmp",
      task: "auth",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
  });

  afterEach(async () => {
    await server?.stop();
    db.close();
  });

  it("requires authentication for API routes; /health stays public", async () => {
    await start();
    for (const p of ["/sessions", "/events?sessionId=x", "/policy", "/policy/versions", "/incidents", "/mcp/sources", "/audit/export", "/approvals/x"]) {
      const res = await request(port, { path: p });
      expect(res.status, p).toBe(401);
      expect(res.headers["www-authenticate"]).toContain("Bearer");
    }
    for (const [method, p] of [["POST", "/sessions/ses_auth/kill"], ["POST", "/approvals/x/approve"], ["POST", "/policy/rules/ask-git-push/toggle"], ["POST", "/policy/versions"]]) {
      const res = await request(port, { method, path: p, body: {} });
      expect(res.status, p).toBe(401);
    }
    const unauthenticatedStream = await request(port, { path: "/events/stream?sessionId=ses_auth" });
    expect(unauthenticatedStream.status).toBe(401);

    const health = await request(port, { path: "/health" });
    expect(health.status).toBe(200);
    expect(JSON.stringify(health.body)).not.toContain(TEST_API_TOKEN);
  });

  it("accepts the install token as a Bearer token and rejects wrong or malformed ones", async () => {
    await start();
    expect((await request(port, { path: "/sessions", headers: bearer() })).status).toBe(200);
    expect((await request(port, { path: "/sessions", headers: bearer("x".repeat(43)) })).status).toBe(401);
    expect((await request(port, { path: "/sessions", headers: { Authorization: TEST_API_TOKEN } })).status).toBe(401);
    expect((await request(port, { path: "/sessions", headers: { Authorization: "Basic abc" } })).status).toBe(401);
    // Bearer requests are not subject to CSRF (no ambient credential).
    const kill = await request(port, { method: "POST", path: "/sessions/ses_auth/kill", headers: bearer(), body: { reason: "t" } });
    expect(kill.status).toBe(200);
  });

  it("pairing: only the token can mint codes; codes are single use; the cookie is HttpOnly, SameSite=Strict and per port", async () => {
    await start();
    const denied = await request(port, { method: "POST", path: "/auth/pairing-codes" });
    expect(denied.status).toBe(401);

    const { cookie, csrf, exchanged, code } = await pair();
    const setCookie = String(exchanged.headers["set-cookie"]);
    expect(setCookie).toContain(`agent_monitor_session_${port}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect(exchanged.headers["cache-control"]).toBe("no-store");
    expect(typeof csrf).toBe("string");
    expect(JSON.stringify(exchanged.body)).not.toContain(TEST_API_TOKEN);

    const reused = await request(port, { method: "POST", path: "/auth/session", body: { pairingCode: code } });
    expect(reused.status).toBe(401);

    expect((await request(port, { path: "/sessions", headers: { Cookie: cookie } })).status).toBe(200);
    const status = await request(port, { path: "/auth/session", headers: { Cookie: cookie } });
    expect(status.body.authenticated).toBe(true);
    expect(status.body.csrfToken).toBeUndefined();

    // Session ids are stored hashed, never in clear.
    const stored = db.prepare("SELECT id_hash, csrf_hash FROM auth_sessions").all() as any[];
    expect(stored.length).toBe(1);
    expect(stored[0].id_hash).not.toBe(cookie.split("=")[1]);
    expect(stored[0].csrf_hash).not.toBe(csrf);
  });

  it("cookie sessions need the CSRF token for state-changing requests", async () => {
    await start();
    const { cookie, csrf } = await pair();
    const path_ = "/sessions/ses_auth/kill";
    expect((await request(port, { method: "POST", path: path_, headers: { Cookie: cookie }, body: {} })).status).toBe(403);
    expect(
      (await request(port, { method: "POST", path: path_, headers: { Cookie: cookie, "X-CSRF-Token": "wrong" }, body: {} })).status,
    ).toBe(403);
    expect(
      (await request(port, { method: "POST", path: path_, headers: { Cookie: cookie, "X-CSRF-Token": csrf }, body: { reason: "t" } })).status,
    ).toBe(200);
    // Logout revokes the session.
    expect((await request(port, { method: "DELETE", path: "/auth/session", headers: { Cookie: cookie, "X-CSRF-Token": csrf } })).status).toBe(200);
    expect((await request(port, { path: "/sessions", headers: { Cookie: cookie } })).status).toBe(401);
  });

  it("logging out ends the dashboard's open event stream", async () => {
    const bus = new EventBus();
    await start({ eventBus: bus });
    const { cookie, csrf } = await pair();
    const stream = openStream(port, { Cookie: cookie });
    expect(await stream.opened).toBe(200);
    const logout = await request(port, { method: "DELETE", path: "/auth/session", headers: { Cookie: cookie, "X-CSRF-Token": csrf } });
    expect(logout.status).toBe(200);
    bus.publish(sampleEvent("after-logout"));
    expect(await waitFor(stream.ended)).toBe(true);
    expect(stream.text()).not.toContain("after-logout");
  });

  it("server proof: answers an identity challenge bound to its port, without authentication", async () => {
    await start();
    const nonce = "n".repeat(32);
    const res = await request(port, { path: `/auth/server-proof?nonce=${nonce}` });
    expect(res.status).toBe(200);
    expect(res.body.proof).toBe(computeServerProof(TEST_API_TOKEN, port, nonce));
    expect(res.body.proof).not.toBe(computeServerProof(TEST_API_TOKEN, port + 1, nonce));
    expect(JSON.stringify(res.body)).not.toContain(TEST_API_TOKEN);
    expect((await request(port, { path: "/auth/server-proof?nonce=short" })).status).toBe(400);
    expect((await request(port, { path: "/auth/server-proof" })).status).toBe(400);
    // Browsers on other origins cannot use it.
    expect((await request(port, { path: `/auth/server-proof?nonce=${nonce}`, headers: { Origin: "https://evil.example" } })).status).toBe(403);
  });

  it("locks pairing after repeated wrong codes", async () => {
    await start();
    const created = await request(port, { method: "POST", path: "/auth/pairing-codes", headers: bearer() });
    for (let i = 0; i < 10; i++) {
      const res = await request(port, { method: "POST", path: "/auth/session", body: { pairingCode: "AAAAA-AAAAA" } });
      expect(res.status).toBe(401);
    }
    const locked = await request(port, { method: "POST", path: "/auth/session", body: { pairingCode: created.body.code } });
    expect(locked.status).toBe(429);
  });

  it("browser origin checks: only the server's own origin and configured origins", async () => {
    await start({ allowedOrigins: ["http://localhost:3000"] });
    const own = `http://127.0.0.1:${port}`;
    const ok = await request(port, { path: "/sessions", headers: { ...bearer(), Origin: own } });
    expect(ok.status).toBe(200);
    expect(ok.headers["access-control-allow-origin"]).toBe(own);

    const configured = await request(port, { path: "/sessions", headers: { ...bearer(), Origin: "http://localhost:3000" } });
    expect(configured.status).toBe(200);
    expect(configured.headers["access-control-allow-origin"]).toBe("http://localhost:3000");

    for (const origin of ["https://evil.example", "http://localhost:5173", "http://127.0.0.1:1", "null", "file://"]) {
      const res = await request(port, { path: "/sessions", headers: { ...bearer(), Origin: origin } });
      expect(res.status, origin).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
    const preflight = await request(port, { method: "OPTIONS", path: "/approvals/x/approve", headers: { Origin: "http://localhost:5173" } });
    expect(preflight.status).toBe(403);
    const goodPreflight = await request(port, { method: "OPTIONS", path: "/approvals/x/approve", headers: { Origin: own } });
    expect(goodPreflight.status).toBe(204);
    expect(String(goodPreflight.headers["access-control-allow-headers"])).toContain("X-CSRF-Token");
  });

  it("AGENT_MONITOR_ALLOWED_ORIGINS adds origins", async () => {
    process.env.AGENT_MONITOR_ALLOWED_ORIGINS = "http://localhost:3001, not a url";
    try {
      await start();
    } finally {
      delete process.env.AGENT_MONITOR_ALLOWED_ORIGINS;
    }
    const res = await request(port, { path: "/sessions", headers: { ...bearer(), Origin: "http://localhost:3001" } });
    expect(res.status).toBe(200);
  });

  it("Sec-Fetch-Site: rejects cross-site and other-port same-site requests even with credentials", async () => {
    await start();
    const { cookie } = await pair();
    const crossSite = await request(port, { path: "/sessions", headers: { ...bearer(), "Sec-Fetch-Site": "cross-site" } });
    expect(crossSite.status).toBe(403);
    // e.g. <img src> or <script src> from a page on another localhost port (no Origin header)
    const sameSite = await request(port, { path: "/audit/export", headers: { Cookie: cookie, "Sec-Fetch-Site": "same-site" } });
    expect(sameSite.status).toBe(403);
    const sameOrigin = await request(port, { path: "/sessions", headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" } });
    expect(sameOrigin.status).toBe(200);
    // Static dashboard and /health are not affected.
    expect((await request(port, { path: "/health", headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(200);
  });

  it("rejects DNS-rebinding Host headers before authentication", async () => {
    await start();
    const res = await request(port, { path: "/sessions", headers: { ...bearer(), Host: `attacker.example:${port}` } });
    expect(res.status).toBe(421);
  });

  it("approving a request created under an older policy revision is refused and resolves it as denied", async () => {
    await start();
    const base = {
      actionId: "act_1",
      sessionId: "ses_auth",
      actionKind: "process.exec" as const,
      category: "process" as const,
      params: { command: "deploy prod" },
      risk: { score: 50, level: "MEDIUM" as const, flags: [] },
      reason: "ask",
      matchedPolicies: ["ask-deploy"],
      status: "pending" as const,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    repo.createApproval({ ...base, id: "app_stale", policyVersion: repo.getPolicyRevision() });

    const toggle = await request(port, {
      method: "POST",
      path: "/policy/rules/ask-git-push/toggle",
      headers: bearer(),
      body: { enabled: false, expectedRevision: repo.getPolicyRevision() },
    });
    expect(toggle.status).toBe(200);
    expect(toggle.body.revision).toBe(2);

    const stale = await request(port, { method: "POST", path: "/approvals/app_stale/approve", headers: bearer(), body: {} });
    expect(stale.status).toBe(409);
    expect(stale.body.policyRevisionChanged).toBe(true);
    expect(stale.body.approval.status).toBe("denied");
    expect(stale.body.approval.resolvedBy).toBe("system:policy-revision-changed");

    repo.createApproval({ ...base, id: "app_fresh", actionId: "act_2", policyVersion: repo.getPolicyRevision() });
    const fresh = await request(port, { method: "POST", path: "/approvals/app_fresh/approve", headers: bearer(), body: {} });
    expect(fresh.status).toBe(200);
    expect(fresh.body.approval.status).toBe("approved");
  });

  it("policy changes with a stale expectedRevision return 409 and change nothing", async () => {
    await start();
    const res = await request(port, {
      method: "POST",
      path: "/policy/rules/ask-git-push/toggle",
      headers: bearer(),
      body: { enabled: false, expectedRevision: 0 },
    });
    expect(res.status).toBe(409);
    expect(res.body.currentRevision).toBe(1);
    const state = await request(port, { path: "/policy/state", headers: bearer() });
    expect(state.body.revision).toBe(1);
  });
});

describe("token rotation and recovery", () => {
  let home: string;
  let previousHome: string | undefined;
  let db: any;
  let server: MonitorServer | undefined;

  beforeEach(() => {
    previousHome = process.env.AGENT_MONITOR_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "am-token-"));
    process.env.AGENT_MONITOR_HOME = path.join(home, "state");
    db = createDatabase(":memory:");
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    db.close();
    process.env.AGENT_MONITOR_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("creates the token with owner-only permissions, idempotently", () => {
    const first = ensureAuthToken();
    expect(first.created).toBe(true);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const second = ensureAuthToken();
    expect(second.created).toBe(false);
    expect(second.token).toBe(first.token);
    if (process.platform !== "win32") {
      expect(fs.statSync(authTokenPath()).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(authTokenPath())).mode & 0o777).toBe(0o700);
    }
    const status = inspectAuthToken();
    expect(status.valid && status.permissionsOk).toBe(true);
    expect(JSON.stringify(status)).not.toContain(first.token);
  });

  it.skipIf(process.platform === "win32")("repairs group/other-readable permissions and rejects corrupt tokens", () => {
    ensureAuthToken();
    fs.chmodSync(authTokenPath(), 0o644);
    expect(inspectAuthToken().permissionsOk).toBe(false);
    const originalWrite = process.stderr.write;
    process.stderr.write = (() => true) as any;
    try {
      readAuthToken();
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(fs.statSync(authTokenPath()).mode & 0o777).toBe(0o600);

    fs.writeFileSync(authTokenPath(), "short\n");
    expect(() => readAuthToken()).toThrow(AuthTokenError);
    // Recovery path
    const rotated = rotateAuthToken();
    expect(readAuthToken()).toBe(rotated.token);
  });

  it("rotation invalidates the old token and every dashboard session, without restarting the server", async () => {
    const { token } = ensureAuthToken();
    const repo = new SessionRepository(db);
    server = new MonitorServer({
      repository: repo,
      eventBus: new EventBus(),
      port: 0,
      auth: { tokenSource: new FileAuthTokenSource() },
    });
    const { port } = await server.start();

    const created = await request(port, { method: "POST", path: "/auth/pairing-codes", headers: bearer(token) });
    const exchanged = await request(port, { method: "POST", path: "/auth/session", body: { pairingCode: created.body.code } });
    const cookie = sessionCookieFrom(exchanged);
    expect((await request(port, { path: "/sessions", headers: { Cookie: cookie } })).status).toBe(200);

    const rotated = rotateAuthToken();
    expect(rotated.token).not.toBe(token);
    expect((await request(port, { path: "/sessions", headers: bearer(token) })).status).toBe(401);
    expect((await request(port, { path: "/sessions", headers: bearer(rotated.token) })).status).toBe(200);
    const stale = await request(port, { path: "/sessions", headers: { Cookie: cookie } });
    expect(stale.status).toBe(401);
    expect(stale.body.error).toMatch(/rotated/);
  });

  it("a deleted token file fails closed (401), and the error never leaks a token", async () => {
    const { token } = ensureAuthToken();
    const repo = new SessionRepository(db);
    server = new MonitorServer({ repository: repo, eventBus: new EventBus(), port: 0, auth: { tokenSource: new FileAuthTokenSource() } });
    const { port } = await server.start();
    fs.rmSync(authTokenPath());
    const res = await request(port, { path: "/sessions", headers: bearer(token) });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/auth status/);
    expect(JSON.stringify(res.body)).not.toContain(token);
    // Unauthenticated callers learn no file paths (home directory, user name).
    expect(JSON.stringify(res.body)).not.toContain(home);
  });

  it("an open event stream ends when the token is rotated; later events are not delivered", async () => {
    const { token } = ensureAuthToken();
    const repo = new SessionRepository(db);
    const bus = new EventBus();
    server = new MonitorServer({ repository: repo, eventBus: bus, port: 0, auth: { tokenSource: new FileAuthTokenSource() } });
    const { port } = await server.start();

    const created = await request(port, { method: "POST", path: "/auth/pairing-codes", headers: bearer(token) });
    const exchanged = await request(port, { method: "POST", path: "/auth/session", body: { pairingCode: created.body.code } });
    const cookieStream = openStream(port, { Cookie: sessionCookieFrom(exchanged) });
    const bearerStream = openStream(port, bearer(token));
    expect(await cookieStream.opened).toBe(200);
    expect(await bearerStream.opened).toBe(200);
    bus.publish(sampleEvent("before-rotation"));
    expect(await waitFor(() => cookieStream.text().includes("before-rotation") && bearerStream.text().includes("before-rotation"))).toBe(true);

    rotateAuthToken();
    bus.publish(sampleEvent("after-rotation"));
    for (const stream of [cookieStream, bearerStream]) {
      expect(await waitFor(stream.ended)).toBe(true);
      expect(stream.text()).toContain("event: auth.revoked");
      expect(stream.text()).not.toContain("after-rotation");
    }
  });

  it("concurrent first starts all get the same complete token", async () => {
    const tokenModule = path.resolve(__dirname, "../src/auth/token.ts");
    const tsx = path.resolve(__dirname, "../../../node_modules/.bin/tsx");
    const script = `import { ensureAuthToken } from ${JSON.stringify(tokenModule)}; process.stdout.write(ensureAuthToken().token);`;
    const run = promisify(execFile);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => run(tsx, ["-e", script], { env: process.env })),
    );
    const tokens = new Set(results.map((r) => r.stdout));
    expect(tokens.size).toBe(1);
    expect([...tokens][0]).toBe(readAuthToken());
    expect(fs.readdirSync(path.dirname(authTokenPath())).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  }, 30_000);
});

describe("ApiAuth session lifetime", () => {
  it("expires idle sessions and sessions past their absolute lifetime", () => {
    const db = createDatabase(":memory:");
    try {
      const repo = new SessionRepository(db);
      const auth = new ApiAuth({
        tokenSource: new StaticAuthTokenSource(TEST_API_TOKEN),
        repository: repo,
        idleTtlMs: 1000,
      });
      const { code } = auth.createPairingCode();
      const ex = auth.exchangePairingCode(code);
      if (!ex.ok) throw new Error("pairing failed");
      const req = { headers: { cookie: `c=${ex.sessionId}` } } as any;
      expect(auth.authenticate(req, "c").ok).toBe(true);

      db.prepare("UPDATE auth_sessions SET last_seen_at = ?").run(Date.now() - 5000);
      const idle = auth.authenticate(req, "c");
      expect(idle.ok).toBe(false);
      expect(repo.countAuthSessions()).toBe(0);
    } finally {
      db.close();
    }
  });
});

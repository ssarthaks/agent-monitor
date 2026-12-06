import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { URL } from "node:url";
import {
  AgentEvent,
  AgentSession,
  PolicyEngine,
  calculateSessionRisk,
  verifyEventChain,
  IncidentSeverity,
  IncidentTrigger,
  withCurrentDefaultRules,
} from "@agent-monitor/core";
import { PolicyRevisionConflictError, SessionRepository } from "./db/repository.js";
import { EventBus } from "./bus.js";
import { checkDatabaseHealth } from "./db/database.js";
import { escalateIncidentIfNeeded } from "./incidents.js";
import { PolicyStore, SyncedPolicyEngine } from "./policy/store.js";
import { ApiAuth, AuthResult } from "./auth/api-auth.js";
import { AuthTokenSource, StaticAuthTokenSource, generateAuthToken } from "./auth/token.js";

export interface ServerOptions {
  port?: number;
  host?: string;
  repository: SessionRepository;
  eventBus: EventBus;
  /**
   * Policy engine shared with in-process interceptors. A SyncedPolicyEngine
   * (from initializePolicy) is used as is. A plain PolicyEngine is supported
   * for embedding and tests: it seeds the database when no policy exists and
   * is kept in step with policy changes made through this server.
   */
  policyEngine?: PolicyEngine;
  /** Config file imported when the database has no policy yet (when no policyEngine is given). */
  policyConfigPath?: string;
  publicDir?: string;
  /**
   * API authentication. Defaults to a random token that lives only in this
   * process (embedding and tests). The CLI passes a FileAuthTokenSource.
   */
  auth?: { tokenSource?: AuthTokenSource; token?: string };
  /**
   * Extra browser origins allowed to call the API (for example the Next.js dev
   * server, http://localhost:3000). Also read from AGENT_MONITOR_ALLOWED_ORIGINS
   * (comma-separated). The server's own origin is always allowed.
   */
  allowedOrigins?: string[];
}

/** Routes that require authentication. `/health` and the static dashboard stay public. */
/** How often an open event stream re-checks its credentials. */
const SSE_REAUTH_INTERVAL_MS = 5_000;

const PROTECTED_API_PREFIXES = [
  "/sessions",
  "/events",
  "/approvals",
  "/policy",
  "/incidents",
  "/mcp",
  "/audit",
];

function expectedRevisionOf(body: unknown): number | undefined {
  const value = (body as { expectedRevision?: unknown } | null)?.expectedRevision;
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error("expectedRevision must be a non-negative integer");
  }
  return n;
}

function matchesPrefix(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function normalizeOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseAllowedOrigins(values: Array<string | undefined>): Set<string> {
  const out = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    for (const part of value.split(",")) {
      const origin = normalizeOrigin(part.trim());
      if (origin) out.add(origin);
    }
  }
  return out;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function findPublicDir(customDir?: string): string | null {
  if (customDir && fs.existsSync(customDir)) {
    return customDir;
  }

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);

  const candidates = [
    path.join(__dirname, "../public"),
    path.join(__dirname, "public"),
    path.join(__dirname, "../../public"),
    path.join(__dirname, "../../../apps/web/out"),
    path.join(process.cwd(), "apps/web/out"),
    path.join(process.cwd(), "packages/server/public"),
  ];

  for (const candidate of candidates) {
    if (
      fs.existsSync(candidate) &&
      fs.existsSync(path.join(candidate, "index.html"))
    ) {
      return candidate;
    }
  }

  return null;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * DNS-rebinding defense: a browser page on attacker.example that rebinds its
 * name to 127.0.0.1 sends same-origin GETs (no Origin header) with
 * `Host: attacker.example`. Only accept Host values that name this server.
 */
export function isAllowedHost(hostHeader: string | undefined, boundHost: string): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true;
  const bound = boundHost.toLowerCase();
  if (bound === "0.0.0.0" || bound === "::" || bound === "[::]") {
    // Explicitly bound to all interfaces: the operator opted out of loopback-only access.
    return true;
  }
  return hostname === bound || hostname === `[${bound}]`;
}

/**
 * Browser origin check. Only the server's own origin (as named by the
 * already-validated Host header) and explicitly configured origins are
 * accepted. Other localhost ports are not trusted: any local process can
 * serve a page there. `Origin: null` (sandboxed frames, file://) is rejected.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  hostHeader: string | undefined,
  extraOrigins: ReadonlySet<string> = new Set(),
): boolean {
  if (origin === undefined) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (extraOrigins.has(normalized)) return true;
  if (!hostHeader) return false;
  const own = normalizeOrigin(`http://${hostHeader}`);
  return own !== null && own === normalized;
}

export class MonitorServer {
  private server: http.Server;
  private port: number;
  private host: string;
  private repository: SessionRepository;
  private eventBus: EventBus;
  /** Evaluates with the active policy in SQLite (reloads on revision change). */
  private policyEngine: SyncedPolicyEngine;
  /** A plain engine supplied by an embedder, mirrored from the database. */
  private legacyEngine: PolicyEngine | null = null;
  private policyStore: PolicyStore;
  private auth: ApiAuth;
  private extraOrigins: Set<string>;
  private publicDir: string | null;

  constructor(options: ServerOptions) {
    this.port = options.port ?? 4040;
    this.host = options.host || "127.0.0.1";
    this.repository = options.repository;
    this.eventBus = options.eventBus;
    this.publicDir = findPublicDir(options.publicDir);
    this.extraOrigins = parseAllowedOrigins([
      ...(options.allowedOrigins ?? []),
      process.env.AGENT_MONITOR_ALLOWED_ORIGINS,
    ]);

    const tokenSource =
      options.auth?.tokenSource ??
      new StaticAuthTokenSource(options.auth?.token ?? generateAuthToken());
    this.auth = new ApiAuth({ tokenSource, repository: this.repository });

    this.server = http.createServer((req, res) => this.handleRequest(req, res));

    // SQLite is the single source of truth for the active policy.
    if (options.policyEngine instanceof SyncedPolicyEngine) {
      this.policyStore = options.policyEngine.store;
      this.policyEngine = options.policyEngine;
    } else {
      this.policyStore = new PolicyStore(this.repository);
      const legacy = options.policyEngine;
      if (legacy) {
        this.legacyEngine = legacy;
        this.repository.runImmediate(() => {
          if (!this.repository.getActivePolicyVersion()) {
            this.repository.createPolicyVersion({
              name: "Baseline Policy v1",
              description: "Initial baseline security policy version",
              rules: legacy.getRules(),
              defaultDecision: legacy.getDefaultDecision(),
              timeoutMs: legacy.getTimeoutMs(),
              createdBy: "system",
              changeSummary: "Automatic bootstrap from defaults",
              activate: true,
            });
          }
        });
      } else {
        this.policyStore.initialize({ configPath: options.policyConfigPath, actor: "system" });
      }
      this.policyEngine = this.policyStore.createEngine();
      this.mirrorLegacyEngine();
    }
  }

  /** The install token in effect (for in-process clients and tests). Never log it. */
  getAuthToken(): string {
    return this.auth.currentToken();
  }

  /** Creates a single-use dashboard pairing code (valid 10 minutes). */
  createPairingCode(): { code: string; expiresAt: number } {
    return this.auth.createPairingCode();
  }

  getPolicyStore(): PolicyStore {
    return this.policyStore;
  }

  getPolicyEngine(): SyncedPolicyEngine {
    return this.policyEngine;
  }

  /** Session cookie name, per port: cookies are not isolated by port. */
  private cookieName(): string {
    return `agent_monitor_session_${this.port}`;
  }

  private mirrorLegacyEngine(): void {
    if (!this.legacyEngine) return;
    const { revision, version } = this.policyStore.snapshot();
    if (version) {
      this.legacyEngine.setRules(withCurrentDefaultRules(version.rules));
      this.legacyEngine.setDefaultDecision(version.defaultDecision);
      this.legacyEngine.setTimeoutMs(version.timeoutMs);
    }
    this.legacyEngine.setVersion(revision);
  }

  async start(): Promise<{ port: number; host: string }> {
    return new Promise((resolve, reject) => {
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        const actualPort =
          typeof addr === "object" && addr ? addr.port : this.port;
        this.port = actualPort;
        resolve({ port: actualPort, host: this.host });
      });
      this.server.on("error", reject);
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      try {
        this.repository.expirePendingApprovals(0);
      } catch {}

      if (typeof this.server.closeAllConnections === "function") {
        this.server.closeAllConnections();
      }
      this.server.close(() => {
        try {
          const db = (this.repository as any).db;
          if (db && typeof db.pragma === "function") {
            db.pragma("wal_checkpoint(TRUNCATE)");
          }
        } catch {}
        resolve();
      });
      setTimeout(() => resolve(), 500);
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!isAllowedHost(req.headers.host, this.host)) {
      res.writeHead(421, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Misdirected request: Host header not allowed" }));
      return;
    }

    const origin = req.headers.origin;
    const isAllowed = isAllowedOrigin(origin, req.headers.host, this.extraOrigins);

    if (origin && isAllowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Last-Event-ID, Authorization, X-CSRF-Token",
    );

    if (req.method === "OPTIONS") {
      if (origin && !isAllowed) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden: Origin not allowed" }));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (origin && !isAllowed) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "Forbidden: Cross-origin request denied" }),
      );
      return;
    }

    try {
      const parsedUrl = new URL(
        req.url || "/",
        `http://${req.headers.host || "localhost"}`,
      );
      const pathname = parsedUrl.pathname;
      const isProtectedApi = matchesPrefix(pathname, PROTECTED_API_PREFIXES);
      const isAuthApi = matchesPrefix(pathname, ["/auth"]);

      if (isProtectedApi || isAuthApi) {
        res.setHeader("Cache-Control", "no-store");
        // Browsers label requests made by other sites. Requests from another
        // localhost port are "same-site": allowed only with an allowed Origin
        // (blocks no-cors subresource loads that would carry the cookie).
        const fetchSite = req.headers["sec-fetch-site"];
        if (fetchSite === "cross-site" || (fetchSite === "same-site" && !(origin && isAllowed))) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Forbidden: cross-site request denied" }));
          return;
        }
      }

      if (isAuthApi) {
        await this.handleAuthRequest(req, res, pathname);
        return;
      }

      if (isProtectedApi) {
        const auth = this.auth.authenticate(req, this.cookieName());
        if (!auth.ok) {
          res.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": 'Bearer realm="agent-monitor"',
          });
          res.end(JSON.stringify({ error: auth.reason, authRequired: true }));
          return;
        }
        const safeMethod = req.method === "GET" || req.method === "HEAD";
        if (!safeMethod && !this.auth.checkCsrf(req, auth)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing or invalid CSRF token" }));
          return;
        }
      }

      // API: Health check with database diagnostics
      if (pathname === "/health" && req.method === "GET") {
        const dbHealth = checkDatabaseHealth((this.repository as any).db);
        const statusCode = dbHealth.status === "ok" ? 200 : 503;
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: dbHealth.status,
            database: dbHealth,
            timestamp: Date.now(),
            version: "5.0.0",
          }),
        );
        return;
      }

      // API: Audit Ledger Export
      if (pathname === "/audit/export" && req.method === "GET") {
        const sessionId = parsedUrl.searchParams.get("sessionId") || undefined;
        const ledgerJson = this.repository.exportLedger(sessionId);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename="audit-ledger-${sessionId || "all"}-${Date.now()}.json"`,
        });
        res.end(ledgerJson);
        return;
      }

      // API: Policy Inspection & Dry-Run Evaluation
      if (pathname === "/policy" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            revision: this.policyEngine.sync(),
            default: this.policyEngine.getDefaultDecision(),
            timeoutMs: this.policyEngine.getTimeoutMs(),
            rules: this.policyEngine.getRules(),
          }),
        );
        return;
      }

      if (pathname === "/policy/evaluate" && req.method === "POST") {
        const body = await this.readJsonBody(req);
        const action = body.action || {};
        const context = body.context || { workspaceRoot: process.cwd() };
        const evaluation = this.policyEngine.evaluate(action, context);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ evaluation }));
        return;
      }

      // API: V4 Policy Versioning & Management
      if (pathname === "/policy/versions" && req.method === "GET") {
        const versions = this.repository.listPolicyVersions();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ versions }));
        return;
      }

      if (pathname === "/policy/versions/active" && req.method === "GET") {
        const { revision, version } = this.policyStore.snapshot();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version, revision }));
        return;
      }

      if (pathname === "/policy/state" && req.method === "GET") {
        const { revision, version } = this.policyStore.snapshot();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            revision,
            activeVersionId: version?.id ?? null,
            activeVersionNumber: version?.versionNumber ?? null,
          }),
        );
        return;
      }

      if (pathname === "/policy/versions/diff" && req.method === "GET") {
        const vA = Number(parsedUrl.searchParams.get("vA"));
        const vB = Number(parsedUrl.searchParams.get("vB"));
        if (!vA || !vB) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Query parameters vA and vB are required",
            }),
          );
          return;
        }
        try {
          const diff = this.repository.diffPolicyVersions(vA, vB);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ diff }));
          return;
        } catch (err: any) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
      }

      if (pathname === "/policy/history" && req.method === "GET") {
        const limit = Number(parsedUrl.searchParams.get("limit")) || 50;
        const history = this.repository.getPolicyAuditLog(limit);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ history }));
        return;
      }

      const policyVersionMatch = pathname.match(
        /^\/policy\/versions\/([^/]+)(\/(activate|rollback))?$/,
      );
      if (policyVersionMatch) {
        const versionParam = policyVersionMatch[1];
        const actionType = policyVersionMatch[3]; // 'activate' | 'rollback' | undefined

        if (!actionType && req.method === "GET") {
          const version = this.repository.getPolicyVersion(versionParam);
          if (!version) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Policy version not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ version }));
          return;
        }

        if (actionType === "activate" && req.method === "POST") {
          const body = await this.readJsonBody(req).catch(() => ({}));
          const actor = body?.actor || "operator";
          try {
            const version = this.repository.activatePolicyVersion(
              versionParam,
              actor,
              expectedRevisionOf(body),
            );
            this.emitPolicyChangedEvent("activated", version.id, actor);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, version, revision: this.policyStore.revision() }));
            return;
          } catch (err: any) {
            if (this.respondRevisionConflict(res, err)) return;
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
        }

        if (actionType === "rollback" && req.method === "POST") {
          const body = await this.readJsonBody(req).catch(() => ({}));
          const actor = body?.actor || "operator";
          try {
            const version = this.repository.rollbackPolicyVersion(
              Number(versionParam),
              actor,
              expectedRevisionOf(body),
            );
            this.emitPolicyChangedEvent("rolled_back", version.id, actor);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, version, revision: this.policyStore.revision() }));
            return;
          } catch (err: any) {
            if (this.respondRevisionConflict(res, err)) return;
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
        }
      }

      if (pathname === "/policy/versions" && req.method === "POST") {
        const body = await this.readJsonBody(req);
        if (!body.name || !Array.isArray(body.rules)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Version name and rules array are required",
            }),
          );
          return;
        }
        let created;
        try {
          created = this.repository.createPolicyVersion({
            name: body.name,
            description: body.description,
            rules: body.rules,
            defaultDecision: body.defaultDecision,
            timeoutMs: body.timeoutMs,
            createdBy: body.createdBy || "operator",
            changeSummary: body.changeSummary,
            activate: body.activate,
            expectedRevision: expectedRevisionOf(body),
          });
        } catch (err: any) {
          if (this.respondRevisionConflict(res, err)) return;
          throw err;
        }

        if (created.isActive) {
          this.emitPolicyChangedEvent("created", created.id, created.createdBy);
        }

        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: created, revision: this.policyStore.revision() }));
        return;
      }

      const ruleToggleMatch = pathname.match(
        /^\/policy\/rules\/([^/]+)\/toggle$/,
      );
      if (ruleToggleMatch && req.method === "POST") {
        const ruleId = ruleToggleMatch[1];
        const body = await this.readJsonBody(req);
        const enabled = Boolean(body.enabled);
        const actor = body.actor || "operator";
        try {
          const version = this.repository.togglePolicyRule(
            ruleId,
            enabled,
            actor,
            expectedRevisionOf(body),
          );
          this.emitPolicyChangedEvent(
            "rule_toggled",
            version.id,
            actor,
            ruleId,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, version, revision: this.policyStore.revision() }));
          return;
        } catch (err: any) {
          if (this.respondRevisionConflict(res, err)) return;
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
      }

      // API: V4 Security Incident Management
      if (pathname === "/incidents" && req.method === "GET") {
        const sessionId = parsedUrl.searchParams.get("sessionId") || undefined;
        const status =
          (parsedUrl.searchParams.get("status") as any) || undefined;
        const severity =
          (parsedUrl.searchParams.get("severity") as any) || undefined;
        const limit = Number(parsedUrl.searchParams.get("limit")) || 50;

        const incidents = this.repository.listIncidents({
          sessionId,
          status,
          severity,
          limit,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ incidents }));
        return;
      }

      if (pathname === "/incidents" && req.method === "POST") {
        const body = await this.readJsonBody(req);
        if (!body.sessionId || !body.title) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: "sessionId and title are required" }),
          );
          return;
        }

        const incident = this.repository.createIncident({
          sessionId: body.sessionId,
          severity: body.severity || "MEDIUM",
          triggerType: body.triggerType || "OPERATOR_MANUAL",
          title: body.title,
          description: body.description || "",
          triggerEventId: body.triggerEventId,
          relatedEventIds: body.relatedEventIds,
        });

        const incEv: AgentEvent = {
          id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
          sequence: this.repository.getNextSequence(incident.sessionId),
          sessionId: incident.sessionId,
          agentId: "control-plane",
          timestamp: Date.now(),
          type: "incident.created",
          incidentId: incident.id,
          incidentNumber: incident.incidentNumber,
          severity: incident.severity,
          triggerType: incident.triggerType,
          title: incident.title,
        };
        this.eventBus.publish(this.repository.insertEvent(incEv));

        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ incident }));
        return;
      }

      const incidentMatch = pathname.match(/^\/incidents\/([^/]+)(\/events)?$/);
      if (incidentMatch) {
        const incidentId = incidentMatch[1];
        const isEvents = Boolean(incidentMatch[2]);

        if (isEvents && req.method === "GET") {
          const events = this.repository.getIncidentEvents(incidentId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ events }));
          return;
        }

        if (!isEvents && req.method === "GET") {
          const incident = this.repository.getIncident(incidentId);
          if (!incident) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Incident not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ incident }));
          return;
        }

        if (!isEvents && req.method === "PATCH") {
          const body = await this.readJsonBody(req);
          const updated = this.repository.updateIncident(incidentId, {
            status: body.status,
            severity: body.severity,
            resolvedBy: body.resolvedBy,
            resolutionNotes: body.resolutionNotes,
          });

          if (!updated) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Incident not found" }));
            return;
          }

          const incUpdateEv: AgentEvent = {
            id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
            sequence: this.repository.getNextSequence(updated.sessionId),
            sessionId: updated.sessionId,
            agentId: "control-plane",
            timestamp: Date.now(),
            type: "incident.updated",
            incidentId: updated.id,
            status: updated.status,
            updatedBy: body.resolvedBy,
            notes: body.resolutionNotes,
          };
          this.eventBus.publish(this.repository.insertEvent(incUpdateEv));

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ incident: updated }));
          return;
        }
      }

      // API: V4 MCP Source Registry & Quarantine
      if (pathname === "/mcp/sources" && req.method === "GET") {
        const sources = this.repository.listMcpSources();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sources }));
        return;
      }

      const mcpSourceMatch = pathname.match(
        /^\/mcp\/sources\/([^/]+)(\/(quarantine|trust))?$/,
      );
      if (mcpSourceMatch) {
        const sourceId = decodeURIComponent(mcpSourceMatch[1]);
        const actionType = mcpSourceMatch[3]; // 'quarantine' | 'trust' | undefined

        if (!actionType && req.method === "GET") {
          const source = this.repository.getMcpSource(sourceId);
          if (!source) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "MCP source not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ source }));
          return;
        }

        if (actionType === "quarantine" && req.method === "POST") {
          const body = await this.readJsonBody(req).catch(() => ({}));
          const reason = body?.reason || "Quarantined by operator";
          const actor = body?.actor || "operator";

          try {
            const source = this.repository.quarantineMcpSource(
              sourceId,
              reason,
              actor,
            );

            const quarEv: AgentEvent = {
              id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
              sequence: 1,
              sessionId: "global",
              agentId: "control-plane",
              timestamp: Date.now(),
              type: "mcp.quarantined",
              sourceId,
              reason,
              quarantinedBy: actor,
            };
            this.eventBus.publish(quarEv);

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, source }));
            return;
          } catch (err: any) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
        }

        if (actionType === "trust" && req.method === "POST") {
          try {
            const source = this.repository.trustMcpSource(sourceId);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, source }));
            return;
          } catch (err: any) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
        }
      }

      // API: V4 Event Investigation Query Engine
      if (pathname === "/events" && req.method === "GET") {
        const sessionId = parsedUrl.searchParams.get("sessionId") || undefined;
        const type = parsedUrl.searchParams.get("type") || undefined;
        const tool = parsedUrl.searchParams.get("tool") || undefined;
        const risk = parsedUrl.searchParams.get("risk") || undefined;
        const since = parsedUrl.searchParams.get("since");
        const until = parsedUrl.searchParams.get("until");
        const limit = Number(parsedUrl.searchParams.get("limit")) || 100;
        const offset = Number(parsedUrl.searchParams.get("offset")) || 0;

        const events = this.repository.queryEvents({
          sessionId,
          type,
          toolName: tool,
          riskLevel: risk,
          since: since ? Number(since) : undefined,
          until: until ? Number(until) : undefined,
          limit,
          offset,
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ events, count: events.length }));
        return;
      }

      // API: V4 Audit Verification Engine
      if (pathname === "/audit/verify" && req.method === "GET") {
        const sessionId = parsedUrl.searchParams.get("sessionId");
        if (!sessionId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: "sessionId query parameter is required" }),
          );
          return;
        }

        const events = this.repository.getEventsBySession(sessionId, 0);
        const verification = verifyEventChain(events as any);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ verification }));
        return;
      }

      // API: List Sessions
      if (pathname === "/sessions" && req.method === "GET") {
        const limit = Number(parsedUrl.searchParams.get("limit")) || 50;
        const sessions = this.repository.listSessions(limit);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sessions }));
        return;
      }

      // API: Create Session
      if (pathname === "/sessions" && req.method === "POST") {
        const body = await this.readJsonBody(req);
        const session: AgentSession = {
          id: body.id,
          agentId: body.agentId,
          agentName: body.agentName,
          provider: body.provider,
          model: body.model,
          workspaceRoot: body.workspaceRoot,
          task: body.task,
          startedAt: body.startedAt || Date.now(),
          status: "running",
          riskScore: 0,
        };

        this.repository.createSession(session);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session }));
        return;
      }

      // API: Session Approvals
      const sessionApprovalsMatch = pathname.match(
        /^\/sessions\/([^/]+)\/approvals$/,
      );
      if (sessionApprovalsMatch && req.method === "GET") {
        const sessionId = sessionApprovalsMatch[1];
        const statusParam = parsedUrl.searchParams.get("status") as any;
        const approvals = this.repository.listApprovals(
          sessionId,
          statusParam || undefined,
        );

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ approvals }));
        return;
      }

      // API: Direct Approval Actions (/approvals/:id, /approvals/:id/approve, /approvals/:id/deny)
      const approvalMatch = pathname.match(
        /^\/approvals\/([^/]+)(\/(approve|deny))?$/,
      );
      if (approvalMatch) {
        const approvalId = approvalMatch[1];
        const actionType = approvalMatch[3]; // 'approve' | 'deny' | undefined

        // GET /approvals/:id
        if (!actionType && req.method === "GET") {
          const approval = this.repository.getApproval(approvalId);
          if (!approval) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Approval request not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ approval }));
          return;
        }

        // POST /approvals/:id/approve or /approvals/:id/deny
        if (
          (actionType === "approve" || actionType === "deny") &&
          req.method === "POST"
        ) {
          const body = await this.readJsonBody(req);
          let resolvedBy = body.resolvedBy || "user_browser";
          let decision: "approved" | "denied" = actionType === "approve" ? "approved" : "denied";

          // An approval is bound to the policy revision it was requested
          // under. If the policy changed since, approving it is refused and
          // the request is resolved as denied so the agent stops waiting;
          // the action must be re-evaluated under the current policy.
          let invalidatedByRevision: { requested: number; current: number } | null = null;
          if (decision === "approved") {
            const pending = this.repository.getApproval(approvalId);
            const currentRevision = this.policyStore.revision();
            if (
              pending &&
              pending.status === "pending" &&
              (pending.policyVersion ?? 1) !== currentRevision
            ) {
              invalidatedByRevision = { requested: pending.policyVersion ?? 1, current: currentRevision };
              decision = "denied";
              resolvedBy = "system:policy-revision-changed";
            }
          }

          const resResolve = this.repository.resolveApproval(
            approvalId,
            decision,
            resolvedBy,
          );

          if (!resResolve.approval) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Approval request not found" }));
            return;
          }

          if (!resResolve.success) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Approval request has already been resolved or expired",
                approval: resResolve.approval,
              }),
            );
            return;
          }

          // Authoritative SQLite update succeeded -> derive agentId dynamically (Fix 3)
          const session = this.repository.getSession(
            resResolve.approval.sessionId,
          );
          const agentId = session?.agentId || "unknown-agent";

          // Emit exactly ONE authoritative approval.resolved event (Fix 2)
          const resolvedEv: AgentEvent = {
            id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
            sequence: this.repository.getNextSequence(
              resResolve.approval.sessionId,
            ),
            sessionId: resResolve.approval.sessionId,
            agentId,
            timestamp: Date.now(),
            type: "approval.resolved",
            approvalId: resResolve.approval.id,
            actionId: resResolve.approval.actionId,
            decision,
            resolvedBy,
          };
          this.eventBus.publish(this.repository.insertEvent(resolvedEv));

          if (invalidatedByRevision) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: `The policy changed (revision ${invalidatedByRevision.requested} -> ${invalidatedByRevision.current}) after this approval was requested. It was not approved; the action must be re-evaluated under the current policy.`,
                policyRevisionChanged: true,
                approval: resResolve.approval,
              }),
            );
            return;
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ success: true, approval: resResolve.approval }),
          );
          return;
        }
      }

      // API: Session Details & Events
      const sessionMatch = pathname.match(/^\/sessions\/([^/]+)(\/events)?$/);
      if (sessionMatch) {
        const sessionId = sessionMatch[1];
        const isEventsRoute = Boolean(sessionMatch[2]);

        if (!isEventsRoute && req.method === "GET") {
          const session = this.repository.getSession(sessionId);
          if (!session) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Session not found" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ session }));
          return;
        }

        if (isEventsRoute && req.method === "GET") {
          const afterSeq = Number(parsedUrl.searchParams.get("afterSeq")) || 0;
          const events = this.repository.getEventsBySession(
            sessionId,
            afterSeq,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ events }));
          return;
        }

        if (isEventsRoute && req.method === "POST") {
          const body = await this.readJsonBody(req);
          const event: AgentEvent = body;
          if (!event || typeof event !== "object" || !event.id || !event.type) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Event id and type are required" }));
            return;
          }
          (event as any).sessionId = sessionId;

          // Idempotent ingestion: a runtime that already persisted the event to the
          // same database still forwards it here for live delivery.
          const existing = this.repository.getEventById(event.id);
          if (existing) {
            this.eventBus.publish(existing);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, event: existing, duplicate: true }));
            return;
          }

          const stored = this.repository.insertEvent(event);

          if (event.type === "session.ended") {
            this.repository.updateSession(sessionId, {
              status: event.status,
              endedAt: event.timestamp,
              summary: event.summary,
              riskScore: event.summary?.overallRiskScore,
            });
          }

          this.eventBus.publish(stored);

          // Automated Incident Creation (V4)
          this.autoCreateIncidentIfNeeded(stored);

          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, event: stored }));
          return;
        }
      }

      // API: V4 Session Risk Breakdown
      const riskBreakdownMatch = pathname.match(
        /^\/sessions\/([^/]+)\/risk-breakdown$/,
      );
      if (riskBreakdownMatch && req.method === "GET") {
        const sessionId = riskBreakdownMatch[1];
        const events = this.repository.getEventsBySession(sessionId, 0);
        const breakdown = calculateSessionRisk(sessionId, events);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ breakdown }));
        return;
      }

      // API: V0.3 Kill Switch Controls
      const killMatch = pathname.match(/^\/sessions\/([^/]+)\/kill$/);
      if (killMatch && req.method === "POST") {
        const sessionId = killMatch[1];
        const body = await this.readJsonBody(req).catch(() => ({}));
        const reason = body?.reason || "Operator kill switch triggered via API";
        const actor = body?.actor || "operator";

        this.repository.setKillSwitch(sessionId, true, reason, actor);

        const killEv: any = {
          id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
          sequence: this.repository.getNextSequence(sessionId),
          sessionId,
          agentId: "control",
          timestamp: Date.now(),
          type: "control.kill_switch_enabled",
          activatedBy: actor,
          reason,
        };
        const storedKill = this.repository.insertEvent(killEv);
        this.eventBus.publish(storedKill);
        this.autoCreateIncidentIfNeeded(storedKill);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            controlState: this.repository.getControlState(sessionId),
          }),
        );
        return;
      }

      const resumeMatch = pathname.match(/^\/sessions\/([^/]+)\/resume$/);
      if (resumeMatch && req.method === "POST") {
        const sessionId = resumeMatch[1];
        const body = await this.readJsonBody(req).catch(() => ({}));
        const actor = body?.actor || "operator";

        this.repository.setKillSwitch(sessionId, false, undefined, actor);

        const resumeEv: any = {
          id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
          sequence: this.repository.getNextSequence(sessionId),
          sessionId,
          agentId: "control",
          timestamp: Date.now(),
          type: "control.kill_switch_disabled",
          resumedBy: actor,
        };
        this.eventBus.publish(this.repository.insertEvent(resumeEv));

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            controlState: this.repository.getControlState(sessionId),
          }),
        );
        return;
      }

      const controlMatch = pathname.match(/^\/sessions\/([^/]+)\/control$/);
      if (controlMatch && req.method === "GET") {
        const sessionId = controlMatch[1];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            controlState: this.repository.getControlState(sessionId),
          }),
        );
        return;
      }

      // API: V0.3 Tool Fingerprints
      const toolsMatch = pathname.match(/^\/sessions\/([^/]+)\/tools$/);
      if (toolsMatch && req.method === "GET") {
        const sessionId = toolsMatch[1];
        const tools = this.repository.getToolFingerprints(sessionId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ tools }));
        return;
      }

      // API: V0.3 Behavioral Security Flows
      const flowsMatch = pathname.match(
        /^\/sessions\/([^/]+)\/security-flows$/,
      );
      if (flowsMatch && req.method === "GET") {
        const sessionId = flowsMatch[1];
        const matches = this.repository.getBehavioralMatches(sessionId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ matches }));
        return;
      }

      // API: Real-time SSE Stream
      if (pathname === "/events/stream" && req.method === "GET") {
        const sessionId = parsedUrl.searchParams.get("sessionId");
        if (!sessionId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: "sessionId query parameter is required" }),
          );
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        res.write(`: connected\n\n`);

        const lastEventId = req.headers["last-event-id"];
        const afterSeqParam = parsedUrl.searchParams.get("afterSeq");

        if (lastEventId !== undefined || afterSeqParam !== null) {
          const afterSeq = Number(lastEventId || afterSeqParam) || 0;
          const missedEvents = this.repository.getEventsBySession(
            sessionId,
            afterSeq,
          );
          for (const ev of missedEvents) {
            res.write(
              `id: ${ev.sequence}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`,
            );
          }
        }

        // Authentication was checked when the stream opened. Re-check before
        // every event and periodically, so token rotation, logout and session
        // expiry also end streams that are already open.
        const cookieName = this.cookieName();
        const stillAuthenticated = () => this.auth.authenticate(req, cookieName).ok;
        let closed = false;
        const close = (reason?: string) => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          clearInterval(reauth);
          unsubscribe();
          if (reason) res.write(`event: auth.revoked\ndata: ${JSON.stringify({ reason })}\n\n`);
          res.end();
        };

        const heartbeat = setInterval(() => {
          res.write(`: heartbeat\n\n`);
        }, 15000);
        const reauth = setInterval(() => {
          if (!stillAuthenticated()) close("authentication expired or revoked");
        }, SSE_REAUTH_INTERVAL_MS);

        const unsubscribe = this.eventBus.subscribe(sessionId, (event) => {
          if (closed) return;
          if (!stillAuthenticated()) {
            close("authentication expired or revoked");
            return;
          }
          res.write(
            `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
        });

        req.on("close", () => close());
        return;
      }

      // Static UI File Serving (Serves Next.js exported Dashboard UI)
      if (this.publicDir && req.method === "GET") {
        let filePath = path.join(
          this.publicDir,
          pathname === "/" ? "index.html" : pathname,
        );

        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(this.publicDir, "index.html");
        }

        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const contentType = MIME_TYPES[ext] || "application/octet-stream";
          const fileContent = fs.readFileSync(filePath);

          res.writeHead(200, {
            "Content-Type": contentType,
            "Cache-Control":
              ext === ".html"
                ? "no-cache"
                : "public, max-age=31536000, immutable",
          });
          res.end(fileContent);
          return;
        }
      }

      // Fallback API 404
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Endpoint not found" }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: err.message || "Internal Server Error" }),
      );
    }
  }

  private readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      let body = "";
      let tooLarge = false;
      req.on("data", (chunk) => {
        if (tooLarge) return;
        body += chunk;
        if (body.length > 10 * 1024 * 1024) {
          // Stop buffering: rejecting alone kept accumulating the stream.
          tooLarge = true;
          body = "";
          reject(new Error("Payload too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        if (tooLarge) return;
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch {
          reject(new Error("Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  private respondRevisionConflict(res: http.ServerResponse, err: unknown): boolean {
    if (!(err instanceof PolicyRevisionConflictError)) return false;
    res.writeHead(409, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: err.message,
        expectedRevision: err.expectedRevision,
        currentRevision: err.currentRevision,
      }),
    );
    return true;
  }

  private async handleAuthRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const cookieName = this.cookieName();

    if (pathname === "/auth/session" && req.method === "GET") {
      const auth = this.auth.authenticate(req, cookieName);
      // The CSRF token is never returned here, only at pairing time.
      json(200, auth.ok
        ? { authenticated: true, method: auth.method, expiresAt: auth.method === "session" ? auth.expiresAt : undefined }
        : { authenticated: false });
      return;
    }

    if (pathname === "/auth/session" && req.method === "POST") {
      const body = await this.readJsonBody(req).catch(() => ({}));
      const result = this.auth.exchangePairingCode(body?.pairingCode);
      if (!result.ok) {
        json(result.status, { error: result.error });
        return;
      }
      json(
        200,
        { authenticated: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt },
        { "Set-Cookie": this.auth.sessionCookie(cookieName, result.sessionId, result.expiresAt) },
      );
      return;
    }

    if (pathname === "/auth/session" && req.method === "DELETE") {
      const auth: AuthResult = this.auth.authenticate(req, cookieName);
      if (auth.ok && auth.method === "session") {
        if (!this.auth.checkCsrf(req, auth)) {
          json(403, { error: "Missing or invalid CSRF token" });
          return;
        }
        this.auth.revokeSession(auth);
      }
      json(200, { authenticated: false }, { "Set-Cookie": this.auth.clearedCookie(cookieName) });
      return;
    }

    // Unauthenticated identity challenge: lets the CLI verify it is talking to
    // the server holding this install's token before it sends the token.
    if (pathname === "/auth/server-proof" && req.method === "GET") {
      const nonce = new URL(req.url ?? "/", "http://localhost").searchParams.get("nonce");
      const result = this.auth.serverProof(this.port, nonce);
      if (!result.ok) {
        json(result.status, { error: result.error });
        return;
      }
      json(200, { proof: result.proof, port: this.port });
      return;
    }

    if (pathname === "/auth/pairing-codes" && req.method === "POST") {
      const auth = this.auth.authenticate(req, cookieName);
      if (!auth.ok || auth.method !== "bearer") {
        json(401, { error: "The API token is required to create pairing codes" }, {
          "WWW-Authenticate": 'Bearer realm="agent-monitor"',
        });
        return;
      }
      json(201, this.auth.createPairingCode());
      return;
    }

    json(404, { error: "Endpoint not found" });
  }

  private emitPolicyChangedEvent(
    action: "created" | "activated" | "rolled_back" | "rule_toggled",
    versionId: string,
    actor: string,
    ruleId?: string,
  ): void {
    const revision = this.policyEngine.sync();
    this.mirrorLegacyEngine();

    const ev: AgentEvent = {
      id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`,
      sequence: 1,
      sessionId: "global",
      agentId: "control-plane",
      timestamp: Date.now(),
      type: "policy.changed",
      action,
      versionId,
      ruleId,
      actor,
      revision,
    };
    this.eventBus.publish(ev);
  }

  private autoCreateIncidentIfNeeded(event: AgentEvent): void {
    const incidentEvent = escalateIncidentIfNeeded(this.repository, event);
    if (incidentEvent) {
      this.eventBus.publish(incidentEvent);
    }
  }
}

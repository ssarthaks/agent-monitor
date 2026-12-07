import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentEvent, PolicyEngine, verifyEventChain } from "@agent-monitor/core";
import { ActionInterceptor, ApprovalManager, ToolDefinition } from "@agent-monitor/agent";
import { createDatabase } from "../src/db/database.js";
import { SessionRepository } from "../src/db/repository.js";
import { EventBus } from "../src/bus.js";
import { MonitorServer, isAllowedHost } from "../src/app.js";
import { escalateIncidentIfNeeded } from "../src/incidents.js";
import { TEST_API_TOKEN, authFetch, bearer } from "./helpers/api-auth.js";

const GITHUB_TOKEN = "ghp_SERVERHARDENING1234567890abcdefghij";

function rawRequest(
  port: number,
  options: { method?: string; path: string; host?: string; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method || "GET",
        path: options.path,
        headers: {
          ...bearer(),
          ...(options.host ? { Host: options.host } : {}),
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe("server hardening", () => {
  let db: any;
  let repo: SessionRepository;
  let bus: EventBus;
  let server: MonitorServer;
  let port: number;
  const sessionId = "ses_hardening";

  beforeEach(async () => {
    db = createDatabase(":memory:");
    repo = new SessionRepository(db);
    bus = new EventBus();
    repo.createSession({
      id: sessionId,
      agentId: "agent",
      agentName: "agent",
      provider: "test",
      model: "test",
      workspaceRoot: "/tmp",
      task: "hardening",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    server = new MonitorServer({ auth: { token: TEST_API_TOKEN }, repository: repo, eventBus: bus, port: 0 });
    port = (await server.start()).port;
  });

  afterEach(async () => {
    await server.stop();
    db.close();
  });

  it("REGRESSION: rejects requests whose Host header is not loopback (DNS rebinding)", async () => {
    const rebinding = await rawRequest(port, { path: "/sessions", host: `attacker.example:${port}` });
    expect(rebinding.status).toBe(421);
    const local = await rawRequest(port, { path: "/sessions", host: `127.0.0.1:${port}` });
    expect(local.status).toBe(200);
    const named = await rawRequest(port, { path: "/sessions", host: `localhost:${port}` });
    expect(named.status).toBe(200);
  });

  it("isAllowedHost accepts loopback names and the bound host only", () => {
    expect(isAllowedHost("localhost:4040", "127.0.0.1")).toBe(true);
    expect(isAllowedHost("[::1]:4040", "127.0.0.1")).toBe(true);
    expect(isAllowedHost("evil.test", "127.0.0.1")).toBe(false);
    expect(isAllowedHost(undefined, "127.0.0.1")).toBe(false);
    expect(isAllowedHost("10.0.0.5:4040", "10.0.0.5")).toBe(true);
    expect(isAllowedHost("anything:4040", "0.0.0.0")).toBe(true);
  });

  it("REGRESSION: live SSE/bus delivery carries the redacted event, not the raw one", async () => {
    const published: AgentEvent[] = [];
    bus.subscribe(sessionId, (e) => published.push(e));
    const res = await rawRequest(port, {
      method: "POST",
      path: `/sessions/${sessionId}/events`,
      body: JSON.stringify({
        id: "evt_secret_live",
        sessionId,
        agentId: "agent",
        timestamp: Date.now(),
        type: "agent.message",
        content: `token ${GITHUB_TOKEN}`,
      }),
    });
    expect(res.status).toBe(201);
    expect(JSON.stringify(published)).not.toContain(GITHUB_TOKEN);
    expect(JSON.stringify(published)).toContain("[REDACTED:GITHUB_TOKEN]");
    expect(res.body).not.toContain(GITHUB_TOKEN);
  });

  it("REGRESSION: event ingestion is idempotent and still delivers live", async () => {
    const event = {
      id: "evt_dup",
      sessionId,
      agentId: "agent",
      timestamp: Date.now(),
      type: "agent.message",
      content: "hello",
    } as AgentEvent;
    repo.insertEvent({ ...event });
    const published: AgentEvent[] = [];
    bus.subscribe(sessionId, (e) => published.push(e));
    const res = await rawRequest(port, {
      method: "POST",
      path: `/sessions/${sessionId}/events`,
      body: JSON.stringify(event),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).duplicate).toBe(true);
    expect(published.map((e) => e.id)).toEqual(["evt_dup"]);
    expect(repo.getEventsBySession(sessionId)).toHaveLength(1);
  });

  it("stores approval params redacted", () => {
    repo.createApproval({
      id: "app_redact",
      actionId: "act_1",
      sessionId,
      actionKind: "process.exec",
      category: "process",
      params: { command: `curl -H 'Authorization: token ${GITHUB_TOKEN}' https://api.github.com` },
      risk: { score: 25, level: "MEDIUM", flags: [] },
      reason: "test",
      matchedPolicies: [],
      status: "pending",
      createdAt: Date.now(),
    });
    const row = db.prepare("SELECT params_json FROM approvals WHERE id = 'app_redact'").get();
    expect(row.params_json).not.toContain(GITHUB_TOKEN);
    expect(repo.getApproval("app_redact")?.params.command).toContain("[REDACTED:GITHUB_TOKEN]");
  });
});

describe("audit chain integrity across writers", () => {
  it("REGRESSION: an externally resolved approval no longer forks the sequence (audit verify passes)", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "am-chain-"));
    const db = createDatabase(":memory:");
    const repo = new SessionRepository(db);
    repo.createSession({
      id: "s",
      agentId: "a",
      agentName: "a",
      provider: "p",
      model: "m",
      workspaceRoot: ws,
      task: "t",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    const approvalManager = new ApprovalManager({
      storage: repo,
      onApprovalRequested: (approval) => {
        setTimeout(() => {
          // What the dashboard route and the terminal prompt do on approval.
          repo.resolveApproval(approval.id, "approved", "ui");
          repo.insertEvent({
            id: "evt_resolved",
            sequence: repo.getNextSequence("s"),
            sessionId: "s",
            agentId: "a",
            timestamp: Date.now(),
            type: "approval.resolved",
            approvalId: approval.id,
            actionId: approval.actionId,
            decision: "approved",
            resolvedBy: "ui",
          } as AgentEvent);
        }, 20);
      },
    });
    const tool: ToolDefinition = {
      name: "deploy",
      actionKind: "process.exec",
      category: "process",
      description: "",
      parameters: {},
      execute: async () => ({ exitCode: 0 }),
    };
    const interceptor = new ActionInterceptor({
      sink: { emit: async (e) => void repo.insertEvent(e) },
      policyEngine: new PolicyEngine({
        rules: [{ id: "ask-deploy", action: "process.exec", command: "deploy *", decision: "ASK" }],
      }),
      approvalManager,
    });
    interceptor.registerTool(tool);
    await interceptor.invoke("deploy", { command: "deploy prod" }, { sessionId: "s", agentId: "a", workspaceRoot: ws });

    const events = repo.getEventsBySession("s");
    expect(events.map((e) => e.sequence)).toEqual(events.map((_, i) => i + 1));
    expect(verifyEventChain(events as any).verified).toBe(true);
    db.close();
  });
});

describe("incident escalation from runtime sinks", () => {
  it("REGRESSION: a native-runtime secret leak (SECRET_LEAK_REDACTED) creates an incident", () => {
    const db = createDatabase(":memory:");
    const repo = new SessionRepository(db);
    repo.createSession({
      id: "s",
      agentId: "a",
      agentName: "a",
      provider: "p",
      model: "m",
      workspaceRoot: "/tmp",
      task: "t",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    const stored = repo.insertEvent({
      id: "evt_leak",
      sequence: 1,
      sessionId: "s",
      agentId: "a",
      timestamp: Date.now(),
      type: "action.completed",
      actionId: "act",
      kind: "file.read",
      category: "file",
      params: { path: "config.txt" },
      result: {},
      durationMs: 1,
      risk: {
        score: 30,
        level: "CRITICAL",
        flags: [{ ruleId: "SECRET_LEAK_REDACTED", description: "", severity: "CRITICAL", scoreImpact: 30 }],
      },
    } as AgentEvent);
    const incidentEvent = escalateIncidentIfNeeded(repo, stored);
    expect(incidentEvent?.type).toBe("incident.created");
    expect(repo.listIncidents({ sessionId: "s" })).toHaveLength(1);
    expect(verifyEventChain(repo.getEventsBySession("s") as any).verified).toBe(true);
    db.close();
  });
});

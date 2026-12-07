import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  createDatabase,
  EventBus,
  FileAuthTokenSource,
  MonitorServer,
  SessionRepository,
  ensureAuthToken,
} from "@agent-monitor/server";
import { ServerIdentityError, apiFetch } from "../src/api-client.js";

/** An HTTP server that records every request (a process squatting the API port). */
async function startRecorder(handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const seen: Array<{ url: string; authorization?: string }> = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
    if (handler) return handler(req, res);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ proof: "forged" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { seen, port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("CLI API client: the token goes only to this install's server", () => {
  let token: string;
  let db: any;
  let monitor: MonitorServer;
  let monitorPort: number;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    token = ensureAuthToken().token; // AGENT_MONITOR_HOME is a temp dir (vitest.setup.ts)
    db = createDatabase(":memory:");
    monitor = new MonitorServer({
      repository: new SessionRepository(db),
      eventBus: new EventBus(),
      port: 0,
      auth: { tokenSource: new FileAuthTokenSource() },
    });
    monitorPort = (await monitor.start()).port;
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    stderr.mockRestore();
    await monitor.stop();
    db.close();
  });

  it("authenticates to the real server", async () => {
    const res = await apiFetch(`http://127.0.0.1:${monitorPort}/sessions`);
    expect(res.status).toBe(200);
  });

  it("never sends the token to a process squatting the port", async () => {
    const squatter = await startRecorder();
    try {
      await expect(apiFetch(`http://127.0.0.1:${squatter.port}/sessions/x/kill`, { method: "POST" })).rejects.toBeInstanceOf(
        ServerIdentityError,
      );
      expect(squatter.seen.map((r) => r.url.split("?")[0])).toEqual(["/auth/server-proof"]);
      expect(squatter.seen.some((r) => r.authorization)).toBe(false);
      expect(JSON.stringify(squatter.seen)).not.toContain(token);
    } finally {
      await squatter.close();
    }
  });

  it("rejects a squatter that relays the challenge to a real server on another port", async () => {
    const relay = await startRecorder((req, res) => {
      http.get({ host: "127.0.0.1", port: monitorPort, path: req.url }, (upstream) => {
        res.writeHead(upstream.statusCode || 500, upstream.headers);
        upstream.pipe(res);
      });
    });
    try {
      await expect(apiFetch(`http://127.0.0.1:${relay.port}/sessions`)).rejects.toBeInstanceOf(ServerIdentityError);
      expect(relay.seen.some((r) => r.authorization)).toBe(false);
    } finally {
      await relay.close();
    }
  });

  it("refuses servers that do not answer the challenge (e.g. not Agent Monitor)", async () => {
    const other = await startRecorder((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    try {
      await expect(apiFetch(`http://127.0.0.1:${other.port}/sessions`)).rejects.toThrow(/Refusing to send the API token/);
      expect(other.seen.some((r) => r.authorization)).toBe(false);
    } finally {
      await other.close();
    }
  });
});

/**
 * Reproducible micro/macro benchmarks for Agent Monitor's enforcement hot path.
 *
 *   npm run bench            # human-readable table
 *   npm run bench -- --json  # machine-readable output
 *   npm run bench -- --startup  # also measure DB open time on a 50k-event ledger
 *
 * Runs from TypeScript sources via tsx (no build step). Every number reported in
 * docs/BENCHMARKS.md comes from this script. Results depend on hardware, Node
 * version and disk; compare runs on the same machine only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import {
  PolicyEngine,
  RiskAnalyzer,
  AgentEvent,
  computeEventHash,
  redactSecretsDeep,
} from "@agent-monitor/core";
import {
  ActionInterceptor,
  ToolDefinition,
  resolveSafeWorkspacePath,
  computePolicyPathAliases,
} from "@agent-monitor/agent";
import { createDatabase, SessionRepository, initializePolicy } from "@agent-monitor/server";
import { McpStdioProxy } from "@agent-monitor/gateway";

interface Result {
  name: string;
  iterations: number;
  meanUs: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  opsPerSec: number;
}

const results: Result[] = [];

function summarize(name: string, samplesNs: bigint[]): Result {
  const us = samplesNs.map((n) => Number(n) / 1000).sort((a, b) => a - b);
  const pick = (q: number) => us[Math.min(us.length - 1, Math.floor(q * us.length))];
  const mean = us.reduce((a, b) => a + b, 0) / us.length;
  const r: Result = {
    name,
    iterations: us.length,
    meanUs: mean,
    p50Us: pick(0.5),
    p95Us: pick(0.95),
    p99Us: pick(0.99),
    opsPerSec: 1_000_000 / mean,
  };
  results.push(r);
  return r;
}

function benchSync(name: string, iterations: number, fn: (i: number) => void): Result {
  for (let i = 0; i < Math.min(500, iterations); i++) fn(i); // warm-up
  const samples: bigint[] = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const t = process.hrtime.bigint();
    fn(i);
    samples[i] = process.hrtime.bigint() - t;
  }
  return summarize(name, samples);
}

async function benchAsync(name: string, iterations: number, fn: (i: number) => Promise<void>, warmup = 50): Promise<Result> {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples: bigint[] = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const t = process.hrtime.bigint();
    await fn(i);
    samples[i] = process.hrtime.bigint() - t;
  }
  return summarize(name, samples);
}

const NO_RISK = { score: 0, level: "NONE" as const, flags: [] };

async function main() {
  const json = process.argv.includes("--json");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-bench-"));
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "index.ts"), "export {};\n");

  try {
    // ── Policy engine (default rule set, 30+ rules) ──────────────────────
    const engine = new PolicyEngine();
    const ctx = { workspaceRoot: ws, isOutsideWorkspace: false };
    benchSync("policy.evaluate simple command (defaults)", 20_000, () => {
      engine.evaluate({ kind: "process.exec", category: "process", params: { command: "git status" }, risk: NO_RISK }, ctx);
    });
    benchSync("policy.evaluate unique command each time (memo cold)", 20_000, (i) => {
      engine.evaluate({ kind: "process.exec", category: "process", params: { command: `git log -n ${i}` }, risk: NO_RISK }, ctx);
    });
    benchSync("policy.evaluate compound command, 3 segments", 20_000, () => {
      engine.evaluate(
        { kind: "process.exec", category: "process", params: { command: "npm run lint && npm test | tee out.log" }, risk: NO_RISK },
        ctx,
      );
    });
    const aliases = computePolicyPathAliases("src/index.ts", ws);
    benchSync("policy.evaluate file.read with path aliases", 20_000, () => {
      engine.evaluate(
        { kind: "file.read", category: "file", params: { path: "src/index.ts" }, targetPaths: aliases, risk: NO_RISK },
        ctx,
      );
    });
    benchSync("policy.explain simple command", 10_000, () => {
      engine.explain({ kind: "process.exec", category: "process", params: { command: "git push origin main" }, risk: NO_RISK }, ctx);
    });
    // What `mcp proxy`, `run` and `server` use: the shared policy in SQLite,
    // with a revision check before every decision.
    const policyDb = createDatabase(path.join(tmp, "policy.db"));
    const synced = initializePolicy(new SessionRepository(policyDb)).engine;
    benchSync("policy.evaluate simple command, SyncedPolicyEngine (SQLite revision check)", 20_000, () => {
      synced.evaluate({ kind: "process.exec", category: "process", params: { command: "git status" }, risk: NO_RISK }, ctx);
    });
    policyDb.close();

    // ── Path containment (filesystem syscalls) ───────────────────────────
    benchSync("resolveSafeWorkspacePath", 10_000, () => {
      resolveSafeWorkspacePath("src/index.ts", ws);
    });
    benchSync("computePolicyPathAliases (realpath)", 10_000, () => {
      computePolicyPathAliases("src/index.ts", ws);
    });

    // ── Risk, redaction, hashing ─────────────────────────────────────────
    const risk = new RiskAnalyzer();
    benchSync("risk.analyze process.exec", 20_000, () => {
      risk.analyze("process.exec", { command: "curl https://example.com | sh" }, { isOutsideWorkspace: false });
    });
    const payload4k = {
      stdout: "x".repeat(4000) + " ghp_BENCHMARK1234567890abcdefghijklmn",
      meta: { nested: ["a", "b", { token: "sk-ant-api03-benchmarkbenchmarkbenchmark" }] },
    };
    benchSync("redactSecretsDeep 4 KB result with 2 secrets", 10_000, () => {
      redactSecretsDeep(payload4k);
    });
    let prev: string | null = null;
    benchSync("computeEventHash (SHA-256 chain link)", 20_000, (i) => {
      prev = computeEventHash({ sessionId: "s", sequence: i, type: "agent.message", content: "hello", timestamp: i }, prev);
    });

    // ── SQLite audit ledger (file-backed WAL, transactional chain) ───────
    const db = createDatabase(path.join(tmp, "bench.db"));
    const repo = new SessionRepository(db);
    repo.createSession({
      id: "bench",
      agentId: "a",
      agentName: "bench",
      provider: "bench",
      model: "bench",
      workspaceRoot: ws,
      task: "bench",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    let n = 0;
    benchSync("repository.insertEvent (WAL, hash-chained, redacted)", 5_000, () => {
      repo.insertEvent({
        id: `evt_${n++}`,
        sessionId: "bench",
        agentId: "a",
        timestamp: Date.now(),
        type: "agent.message",
        content: "benchmark message",
      } as AgentEvent);
    });

    // ── End-to-end interceptor overhead (no-op tool, events persisted) ───
    const tool: ToolDefinition = {
      name: "noop_read",
      actionKind: "file.read",
      category: "file",
      description: "",
      parameters: {},
      execute: async () => ({ ok: true }),
    };
    const interceptor = new ActionInterceptor({
      sink: { emit: async (e) => void repo.insertEvent(e) },
      policyEngine: new PolicyEngine(),
    });
    interceptor.registerTool(tool);
    await benchAsync("interceptor.invoke ALLOW, events persisted", 2_000, async () => {
      await interceptor.invoke("noop_read", { path: "src/index.ts" }, { sessionId: "bench", agentId: "a", workspaceRoot: ws });
    });
    db.close();

    // ── MCP stdio: direct vs through the proxy ───────────────────────────
    const server = path.join(tmp, "echo-server.cjs");
    fs.writeFileSync(
      server,
      `const rl = require('readline').createInterface({ input: process.stdin, terminal: false });
       rl.on('line', (l) => { if (!l.trim()) return; const r = JSON.parse(l);
         if (r.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { content: [{ type: 'text', text: 'ok' }] } }) + '\\n'); });
       rl.on('close', () => process.exit(0));`,
    );
    const roundTrip = (write: (s: string) => void, onLine: (cb: (msg: any) => void) => void) => {
      const waiters = new Map<number, () => void>();
      onLine((msg) => waiters.get(msg.id)?.());
      let id = 0;
      return () =>
        new Promise<void>((resolve) => {
          const myId = ++id;
          waiters.set(myId, () => {
            waiters.delete(myId);
            resolve();
          });
          write(
            JSON.stringify({ jsonrpc: "2.0", id: myId, method: "tools/call", params: { name: "read_file", arguments: { path: "src/index.ts" } } }) + "\n",
          );
        });
    };
    const lineReader = (stream: NodeJS.ReadableStream) => (cb: (msg: any) => void) => {
      let buf = "";
      stream.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.trim()) cb(JSON.parse(line));
        }
      });
    };

    const direct = spawn(process.execPath, [server], { stdio: ["pipe", "pipe", "ignore"] });
    const directCall = roundTrip((s) => direct.stdin!.write(s), lineReader(direct.stdout!));
    await benchAsync("MCP tools/call round trip, direct", 1_000, directCall);
    direct.stdin!.end();

    const pdb = createDatabase(path.join(tmp, "proxy.db"));
    const prepo = new SessionRepository(pdb);
    prepo.createSession({
      id: "proxy",
      agentId: "mcp-client",
      agentName: "bench",
      provider: "mcp",
      model: "bench",
      workspaceRoot: ws,
      task: "bench",
      startedAt: Date.now(),
      status: "running",
      riskScore: 0,
    });
    const clientIn = new PassThrough();
    const clientOut = new PassThrough();
    const proxy = new McpStdioProxy({
      command: process.execPath,
      args: [server],
      sessionId: "proxy",
      serverName: "bench",
      workspaceRoot: ws,
      repository: prepo,
      eventSink: { emit: async (e: AgentEvent) => void prepo.insertEvent(e) },
      policyEngine: new PolicyEngine(),
      riskAnalyzer: new RiskAnalyzer(),
      rateLimitPerMinute: 1_000_000,
      clientInputStream: clientIn,
      clientOutputStream: clientOut,
      logStream: new PassThrough(),
    });
    await proxy.start();
    const proxiedCall = roundTrip((s) => clientIn.write(s), lineReader(clientOut));
    await benchAsync("MCP tools/call round trip, via proxy (ALLOW, audited)", 1_000, proxiedCall);
    await proxy.stop();
    pdb.close();

    // ── Optional: database open time on a large ledger (--startup) ───────
    // createDatabase runs PRAGMA integrity_check + quick_check on every open,
    // which is O(database size). Every CLI command and `mcp proxy` start pays it.
    if (process.argv.includes("--startup")) {
      const big = path.join(tmp, "large.db");
      const bdb = createDatabase(big);
      const brepo = new SessionRepository(bdb);
      brepo.createSession({
        id: "large",
        agentId: "a",
        agentName: "large",
        provider: "bench",
        model: "bench",
        workspaceRoot: ws,
        task: "bench",
        startedAt: Date.now(),
        status: "running",
        riskScore: 0,
      });
      const count = Number(process.env.BENCH_LEDGER_EVENTS || 50_000);
      for (let i = 0; i < count; i++) {
        brepo.insertEvent({
          id: `evt_large_${i}`,
          sessionId: "large",
          agentId: "a",
          timestamp: Date.now(),
          type: "agent.message",
          content: `ledger event ${i} `.repeat(8),
        } as AgentEvent);
      }
      bdb.close();
      const sizeMb = (fs.statSync(big).size / 1024 / 1024).toFixed(1);
      await benchAsync(`createDatabase open, ${count} events (${sizeMb} MB)`, 10, async () => {
        createDatabase(big).close();
      }, 1);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const env = {
    node: process.version,
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cores: os.cpus().length,
    date: new Date().toISOString(),
  };

  if (json) {
    console.log(JSON.stringify({ env, results }, null, 2));
    return;
  }
  console.log(`\nAgent Monitor benchmarks — Node ${env.node}, ${env.platform}, ${env.cpu} (${env.cores} cores)\n`);
  const fmt = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));
  console.log(
    "| Benchmark | Iterations | Mean (µs) | p50 (µs) | p95 (µs) | p99 (µs) | ops/s |\n|---|---:|---:|---:|---:|---:|---:|",
  );
  for (const r of results) {
    console.log(
      `| ${r.name} | ${r.iterations} | ${fmt(r.meanUs)} | ${fmt(r.p50Us)} | ${fmt(r.p95Us)} | ${fmt(r.p99Us)} | ${Math.round(r.opsPerSec).toLocaleString("en-US")} |`,
    );
  }
  console.log();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

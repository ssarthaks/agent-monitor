# Benchmarks

Every number in this document was produced by `scripts/bench.ts` on the machine listed below. The script runs from TypeScript sources through `tsx`, so no build is needed. Re-run it on your own hardware before drawing conclusions. Absolute numbers vary with CPU, disk, Node version and background load; compare runs on one machine only.

```bash
npm run bench                 # table (Markdown)
npm run bench -- --json       # machine-readable, for tracking regressions
npm run bench -- --startup    # also measures database open time on a 50,000-event ledger
BENCH_LEDGER_EVENTS=200000 npm run bench -- --startup   # bigger ledger
```

**Environment for the results below:** Apple M4 (10 cores), macOS (Darwin 27.2.0, arm64), Node v24.12.0, internal SSD, 2026-12-05.

**Method:** each benchmark runs a warm-up, then times every iteration individually with `process.hrtime.bigint()` and reports mean, p50, p95 and p99. Files live in a fresh temporary directory, and SQLite runs file-backed in WAL mode with the production pragmas, not in memory.

---

## Results

| Benchmark | Iterations | Mean (µs) | p50 (µs) | p95 (µs) | p99 (µs) | ops/s |
|---|---:|---:|---:|---:|---:|---:|
| policy.evaluate simple command (defaults) | 20000 | 8.82 | 8.54 | 9.67 | 12.7 | 113,344 |
| policy.evaluate unique command each time (memo cold) | 20000 | 11.3 | 10.8 | 12.6 | 16.3 | 88,868 |
| policy.evaluate compound command, 3 segments | 20000 | 37.6 | 37.1 | 40.0 | 48.2 | 26,582 |
| policy.evaluate file.read with path aliases | 20000 | 9.33 | 9.17 | 9.79 | 11.5 | 107,149 |
| policy.explain simple command | 10000 | 10.2 | 10.0 | 10.3 | 12.5 | 98,357 |
| policy.evaluate simple command, SyncedPolicyEngine (SQLite revision check) ¹ | 20000 | 12.3 | 12.0 | 12.8 | 16.3 | 81,469 |
| resolveSafeWorkspacePath | 10000 | 32.0 | 31.8 | 34.6 | 41.1 | 31,253 |
| computePolicyPathAliases (realpath) | 10000 | 31.9 | 32.2 | 33.6 | 38.1 | 31,343 |
| risk.analyze process.exec | 20000 | 0.21 | 0.21 | 0.29 | 0.46 | 4,817,160 |
| redactSecretsDeep 4 KB result with 2 secrets | 10000 | 6.31 | 6.25 | 6.63 | 7.42 | 158,405 |
| computeEventHash (SHA-256 chain link) | 20000 | 1.23 | 1.13 | 1.29 | 1.75 | 811,341 |
| repository.insertEvent (WAL, hash-chained, redacted) | 5000 | 65.0 | 51.3 | 71.8 | 156 | 15,373 |
| interceptor.invoke ALLOW, events persisted | 2000 | 305 | 260 | 316 | 1656 | 3,275 |
| MCP tools/call round trip, direct | 1000 | 17.1 | 16.2 | 25.1 | 45.2 | 58,320 |
| MCP tools/call round trip, via proxy (ALLOW, audited) | 1000 | 373 | 327 | 438 | 1683 | 2,682 |
| createDatabase open, 50000 events (38.7 MB) | 10 | 19739 | 19369 | 21631 | 21631 | 51 |

¹ Added for v5.0.0 and measured in a separate run on the same machine. In that run the plain-engine row above measured 8.94 µs mean. The other rows were re-measured with v5.0.0 and stayed within run-to-run noise (proxy round trip 327–328 µs p50 in both runs).

### What the numbers mean

- **Per-action overhead is dominated by persistence, not decisions.**
  - An allowed MCP `tools/call` through the proxy costs about 0.33 ms (p50) more than a direct round trip.
  - Policy evaluation, path containment, risk scoring and hashing together take well under 0.1 ms of that.
  - Most of the rest is the three hash-chained, redacted SQLite writes an allowed MCP call produces (`policy.evaluated`, `action.started`, `action.completed`) at about 50–65 µs each, plus a second JSON-RPC hop and result inspection.

  For comparison, a typical MCP tool (file read, git command, HTTP call) takes milliseconds to seconds.
- **The p99 tail (about 1.7 ms) comes from SQLite WAL checkpoints and fsync** during sustained writes. It does not grow with ledger size.
- **Path containment costs about 32 µs** because it resolves symlinks with `realpath` on every component. Traversal attempts that are rejected lexically cost under 2 µs (about 550,000 checks/s), which is where the earlier README figure of 200,000/s came from.
- **Database open is O(size).** See below.

---

## Changes measured during the audit

### Database open: full integrity check moved off the startup path

`createDatabase` ran `PRAGMA integrity_check` and `PRAGMA quick_check` on every open. Every CLI command and every `mcp proxy` start (one per MCP server, per client launch) paid for both. Breakdown measured on the same 38 MB, 50,000-event ledger:

| Step | Time |
| :--- | ---: |
| open only | 0.1 ms |
| `quick_check` | 18.5 ms |
| `integrity_check` | 66.6 ms |
| `createDatabase` before (both checks) | 82.8–83.9 ms |
| `createDatabase` after (`quick_check` only) | 19–23 ms |

`quick_check` still detects page and b-tree corruption. The full check, which also cross-checks indexes against tables, runs in `agent-monitor health`, or on every open when `AGENT_MONITOR_DB_FULL_INTEGRITY_CHECK=1` is set.

### Policy evaluation: cost of the bypass fixes

The fixes for compound-command and alias bypasses (AM-02 to AM-04 in [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md)) do more work per evaluation. The same micro-benchmark run against `ed28af1` and against the current tree:

| Input | `ed28af1` | Now | Note |
| :--- | ---: | ---: | :--- |
| `git status` | 6.1 µs | 8.9 µs | extra restrictive candidates (unwrapped, dequoted, basename) |
| unique command each call | 7.9 µs | 11.3 µs | bounded memo is cold for the first rule, warm for the remaining 30+ |
| `npm run lint && npm test \| tee out.log` | 10.7 µs | 37.6 µs | three segments plus the whole string are evaluated. At `ed28af1` the decision was based on the first prefix only, which was the AM-02 bug. |

A first version without memoization measured 17.6 µs and 85.7 µs for the first and third rows. Memoizing the pure candidate computation (bounded at 512 entries) brought them to the values above. Worst case, the added cost is about 30 µs per action, under 10% of the proxy round trip.

### Path containment: no regression

`resolveSafeWorkspacePath` measured the same at `ed28af1` and now: about 36,000/s for an existing file, 33,000/s for a new file and 560,000/s for a traversal attempt. The added URL decoding and Unicode normalization are not measurable at this resolution.

### v5.0.0: shared policy revision check

`mcp proxy`, `run` and `server` now evaluate through `SyncedPolicyEngine`. It reads the global policy revision from SQLite (one primary-key lookup) before every decision, and reloads the policy only when the revision changed. Cost: about 2.5–3.5 µs per decision (8.9 → 12.3 µs mean for the same command), under 1% of an allowed proxied call. A reload after a policy change costs one snapshot read plus rule cloning, once per change per process.

---

## Existing CI-style thresholds

`packages/server/test/benchmarks.test.ts` asserts loose lower bounds as part of `npm test`: hash chaining above 5,000/s, policy evaluation above 5,000/s and path checks above 40,000/s with its simpler inputs, each after a short warm-up. The policy floor is low because shared CI runners measured 12,000–16,000/s cold, about 7× below an Apple M4. These protect against order-of-magnitude regressions only. Use `npm run bench -- --json` and compare against a stored baseline to track smaller changes.

## Not yet measured

- Windows and Linux numbers. The script is portable, but only macOS has been run. CI does not run benchmarks.
- Approval round-trip latency, which is dominated by human response time and not meaningful as a benchmark.
- Dashboard and SSE fan-out with many concurrent subscribers.
- Memory growth over multi-hour proxy sessions. Recommended next step: run `--json` in a loop and sample RSS.

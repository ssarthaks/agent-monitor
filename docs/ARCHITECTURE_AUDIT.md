# Architecture Audit

**Scope:** Repository structure, enforcement data flow and process model of Agent Monitor v4.2.0 (`ed28af1`), plus the changes made during this audit and the v5.0.0 security release (sections 3.1 and 3.2, decided by the owner and implemented).
**Companion documents:** [architecture.md](architecture.md) describes the intended design and the 14-stage invariant. This document records what the code actually does, where it diverges, and which structural decisions remain open. Security findings are numbered `AM-xx` in [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md).

---

## 1. System as built

```text
                    ┌───────────────────────── one OS user ─────────────────────────┐
 MCP client ──stdio──► agent-monitor mcp proxy ──stdio──► downstream MCP server      │
 (Claude Desktop,      (gateway/McpStdioProxy)                                        │
  Cursor, …)              │ policy, containment, approvals, redaction                 │
                          ▼                                                           │
                    SQLite (WAL) .agent-monitor/data.db  ◄── agent-monitor server ◄── browser dashboard
                          ▲                                   (HTTP + SSE, 127.0.0.1:4040)
                          │                                                           │
 agent-monitor run ───────┘ (agent/ActionInterceptor + native tools + LLM providers)  │
                    └──────────────────────────────────────────────────────────────────┘
```

| Package | Responsibility | Assessment |
| :--- | :--- | :--- |
| `core` | Types, normalizer, risk analyzer, policy engine, hash chain, redactor, display sanitizer | Pure and well-tested. The policy engine is the single decision point for every runtime. |
| `server` | SQLite repository, migrations, HTTP/SSE API, incidents, policy store, API authentication | Repository and API are the only writers of sequence and hash. The repository owns the policy revision. Every API route except `/health` and static files is authenticated (AM-20). |
| `agent` | `ActionInterceptor`, guardrails, tools, approval manager, LLM adapters | The interceptor implements the full stage pipeline for native tools. |
| `gateway` | `McpStdioProxy` | Implements the same pipeline for MCP. It duplicates much of the interceptor's logic (see 3.3). |
| `cli` | Process entry points: `run`, `server`, `mcp proxy`, `setup`, `policy`, `auth`, inspection commands | Each command opens its own repository; every enforcing command uses the shared `SyncedPolicyEngine`. |
| `apps/web` | Next.js dashboard, static export served by `server` | v5.0.0 adds only an authenticated fetch wrapper and a pairing prompt; no redesign. |

**Process model.** Several independent processes share one SQLite file:
- one `mcp proxy` per wrapped server, started by the MCP client;
- optionally one `run`;
- optionally one `server` serving the dashboard.

WAL mode plus `busy_timeout = 5000` makes concurrent writers safe at the SQLite level. Before this audit, application-level invariants did not hold across processes: event sequence numbers (2.2) and the active policy (3.1).

---

## 2. Verified divergences from the documented design (fixed)

### 2.1 The policy decision depended on how an action was phrased

`architecture.md` presents stage 8 as a deterministic gate. It was deterministic for a given string, but the same operation could be phrased so that it matched a weaker rule (AM-02, AM-03, AM-04). The structural fix keeps one engine and one precedence algorithm and adds two concepts:

- **Segments.** `analyzeShellCommand` splits compound commands and `PolicyEngine` evaluates each segment with the same ranking. The most restrictive segment decision wins; command substitution escalates ALLOW to ASK.
- **Aliases with match modes.** `EvaluatedAction.targetPaths` carries every representation of every path. `ruleMatchMode(rule)` makes DENY and ASK rules *restrictive*: they match any alias, unwrapped, dequoted or basename command. ALLOW rules are *permissive*: they need the literal command, and every path alias must match.

  Restrictive matching can only add DENY or ASK outcomes, and permissive matching can only remove ALLOW outcomes. So for any single rule, the new semantics are never less strict than the old.

`PolicyEngine.explain()` is built on the same internal path (`evaluateInternal`) as `evaluate()`, so explanations cannot drift from enforcement. `policy check --explain/--json` exposes it.

### 2.2 The audit chain had more than one writer of sequence numbers

Callers computed `sequence = getNextSequence()` and the hash before calling `insertEvent`. When two writers interleaved, for example a dashboard approval written by the server process while the interceptor wrote events, they produced duplicate sequences. `audit verify` then reported tampering.

**Now:** `SessionRepository.insertEvent` is the only place sequence, `prevHash` and hash are assigned, inside a `BEGIN IMMEDIATE` transaction. Caller-supplied values are ignored and the stored values are copied back. This also made idempotent ingestion possible: a duplicate event id returns the stored copy.

### 2.3 Incident escalation was attached to one transport

Escalation was a private method of `MonitorServer` that ran only for events arriving over HTTP. It now lives in `server/src/incidents.ts` and is called by every sink: the HTTP route, the `run` sink, the `mcp proxy` sink and the kill route.

### 2.4 Live delivery bypassed redaction

Routes persisted the redacted event but published the caller's original object. All routes now publish the value `insertEvent` returns.

---

## 3. Structural decisions and open issues

### 3.1 Decision 1: policy source of truth (implemented in v5.0.0)

**Observed in v4.2.0:**
- `run` and `mcp proxy` built their engine from `agent-monitor.config.json` plus the defaults.
- `MonitorServer`'s constructor then replaced the rules of the engine passed to it with the database's active `policy_versions` row, creating a baseline row if none existed. It ran even when the port was busy, so in practice the database usually won, but only at process start.
- `policy enable/disable/rollback` and the dashboard mutated the database versions, which a running proxy never re-read.
- Nothing called `PolicyEngine.setVersion` outside tests, so the post-approval "policy version changed" recheck only worked within one process.

| Option | How it works | Pros | Cons |
| :--- | :--- | :--- | :--- |
| A. Config file is authoritative; the DB stores an audit history of the file. | Every process loads the file; the dashboard is read-only for rules. | Git-reviewable policy. | The dashboard loses rule toggling and rollback. |
| **B. Database is authoritative** (chosen); the config file is an import/export format. | Every process evaluates the active DB version and reloads on change. | Keeps every shipped dashboard feature; the cross-process recheck becomes real. | Needs an explicit export/import path for review. |
| C. Layered: file rules immutable, DB holds overrides. | Merge of both. | Best for teams. | Most complex; a later option. |

**Decision:** B, chosen by the owner. The implementation:

```text
   policy enable/disable/rollback/import ─┐                 ┌─► mcp proxy  (SyncedPolicyEngine)
   dashboard toggle/rollback (HTTP) ──────┼─► SQLite ───────┼─► run        (SyncedPolicyEngine)
                                          │  policy_versions│
                                          │  policy_state   └─► server     (SyncedPolicyEngine)
                                          │  .revision ++ in the same IMMEDIATE transaction
```

- **Revision.** `policy_state` (migration 008) holds one global, monotonic revision and the active version id. `createPolicyVersion`, `activatePolicyVersion`, `rollbackPolicyVersion` and `togglePolicyRule` increment it inside the same `BEGIN IMMEDIATE` transaction that changes `is_active`. Each takes an optional `expectedRevision` (compare-and-set): the CLI exposes it as `--expect-revision`, and HTTP returns 409 on conflict. A partial unique index enforces a single active version.
- **Synchronization.** `SyncedPolicyEngine` (`server/src/policy/store.ts`) reads the revision before every `evaluate`, `explain` and `getVersion`, and reloads the snapshot when it changed. The read is one primary-key lookup, about 2.5 µs on an M4. Its in-memory mutators throw, so no process can drift from the shared policy. Polling per decision was chosen over file watching because it has no platform-specific behavior and no window in which a stale policy is used.
- **Approvals.** `PolicyEvaluation.policyVersion` records the revision each decision used; approvals store it (`approvals.policy_version`). Approval is checked against the current revision in two places:
  - the API refuses to approve a request from an older revision and resolves it as denied, so the agent stops waiting;
  - the interceptor and the proxy compare it again just before execution, which also covers approvals written straight to the database.
- **Built-in rules.** Stored versions contain the full rule list. At load, built-in rules added by a newer release whose ids are not stored are appended (`withCurrentDefaultRules`), so upgrades add protections, and a stored rule always wins for its id.
- **Config file.** `agent-monitor.config.json` is imported automatically only when the database has no policy (fail closed if it is invalid at that point). After that, every start compares it semantically with the active policy (order-insensitive hash, see below) and reports `in-sync`, `differs` or `invalid-config` without applying anything. `policy import` applies the file as a new reversible version (`--dry-run`, `--expect-revision`). `policy export` writes the active policy, keeping non-policy keys; it refuses to overwrite a differing file without `--force`, and makes a `.bak.<timestamp>` copy first.
- **Why order can be ignored in the drift hash.** Precedence is specificity first, then DENY > ASK > ALLOW. Declaration order only breaks ties between rules with the same decision, so it cannot change a decision.
- **Migration.** v4.2.0 effectively enforced the database already (constructor sync), so an existing active policy is kept as revision 1. A config file that differs is reported, never applied.

### 3.2 Decision 2: local API authentication (implemented in v5.0.0)

The approve, resume, kill and policy endpoints were reachable by any local process and any `localhost` origin (AM-20). The owner chose per-install token authentication. The design, in `server/src/auth/`:

| Concern | Implementation |
| :--- | :--- |
| Token | 32 random bytes (base64url) from `crypto.randomBytes`, created by `setup` or the first server start with `O_EXCL`, stored in `~/.agent-monitor/auth-token` (file 0600, directory 0700, ownership checked; `AGENT_MONITOR_HOME` overrides the directory). Group/other permissions are repaired on read. Never printed, logged or put in a URL. |
| CLI and scripts | `Authorization: Bearer <token>`, read from the file. |
| Dashboard | A single-use, 10-minute pairing code (about 49 bits; pairing locks for 15 minutes after 10 wrong codes) from `agent-monitor server` (interactive terminal) or `agent-monitor auth pair`. The exchange returns an HttpOnly, SameSite=Strict, `Path=/` cookie `agent_monitor_session_<port>`, plus a CSRF token returned only in that response. |
| Sessions | Stored as SHA-256 hashes in `auth_sessions` with the token's fingerprint. 7-day lifetime and 24-hour idle timeout. Rotating the token invalidates every session at the next request. |
| CSRF | Cookie-authenticated non-GET requests need `X-CSRF-Token`. Bearer requests do not, because they carry no ambient credential. |
| Origin / Host | `Host` must name this server (DNS rebinding, 421). Origins: only the server's own origin plus `allowedOrigins` / `AGENT_MONITOR_ALLOWED_ORIGINS`; other `localhost` ports and `null` are rejected. `Sec-Fetch-Site: cross-site` is rejected on API routes, and `same-site` only passes with an allowed `Origin`. |
| Binding | The CLI never binds beyond `127.0.0.1`. Binding to all interfaces needs an explicit `host` option in an embedding. |
| Rotation and recovery | `agent-monitor auth rotate` writes a new token atomically (temp file plus rename). Servers that read the file pick it up at the next request, without a restart. It is also the recovery path for a missing, corrupt or exposed token. `auth status` shows path, permissions and fingerprint only. |
| Public routes | `/health` (status, DB health, version) and static dashboard files. |

The design does not stop a same-user agent with shell access from reading the token file or the database. The default rules DENY the agent's file tools access to `.agent-monitor/**` and ASK for shell commands referencing it, which raises the bar. See SECURITY_ASSESSMENT.md, "Residual risks".

### 3.3 Duplicated pipelines

`ActionInterceptor.invoke` (about 500 lines) and `McpStdioProxy.interceptToolCall` / `interceptResourceRead` (about 580 and 600 lines) implement the same 14 stages separately. Every finding in this audit needed fixing in two or three places (containment of all target paths, post-approval auditing, incident escalation). That is the main source of divergence risk.

**Recommendation:** extract a transport-independent `EnforcementPipeline` in `agent` that takes `(canonicalAction, context, executor)` and returns a decision plus events. The interceptor and proxy would supply only normalization and execution. This is a pure refactor and needs characterization tests first. The 64 regression tests added in this audit cover both transports for the key invariants, which makes it feasible.

### 3.4 Tool baselines are process-local

Rug-pull detection keeps fingerprints in proxy memory (AM-22). The repository has columns and state transitions for `toolSchemaFingerprint`, `UNTRUSTED` and `retrustRequired` that no code path feeds or enforces. Either wire them up (a new migration for per-tool baselines; 008 is now used by policy revisions and auth sessions) or remove them, so the schema does not suggest a control that does not exist.

### 3.5 Version strings are duplicated

`"4.2.0"` is hard-coded in eight CLI source files. Read it from `package.json` once.

---

## 4. Strengths worth preserving

- **Fail-closed defaults in the right places:**
  - unknown JSON-RPC shapes get errors;
  - an invalid config refuses to start;
  - an expired approval denies;
  - the kill switch is read from SQLite on every action, not cached.
- **Deterministic, explainable policy:** additive specificity plus DENY > ASK > ALLOW, with no hidden scoring. `explain()` makes it inspectable.
- **Local-first, with few dependencies:** better-sqlite3, commander, picocolors and diff at runtime. No network calls except configured LLM providers and webhooks.
- **Test culture:** adversarial, fuzz, race and benchmark suites already existed. The audit raised the total from 243 to 314 tests, and v5.0.0 to 358, including multi-process tests that start real `server`, `mcp proxy` and CLI processes.

---

## 5. Changes made in this audit, by layer

| Layer | Change |
| :--- | :--- |
| core/policy | `command.ts` (shell segmentation, unwrapping including `eval`/`xargs`, dequoting); restrictive/permissive matching; `explain()`; rule cloning; new default rules |
| core/normalization | `targetPaths`, argv commands, all path-like keys, canonical-field precedence |
| core/text | `sanitizeForDisplay` |
| agent | path aliases, full containment of every target path, audited post-approval blocks, process-group timeouts |
| gateway | same containment and aliasing, audited post-approval blocks, cancellation, EOF and exit propagation |
| server | transactional chain assignment, redacted live bus and approvals, Host validation, body cap, idempotent ingestion, incidents module, migration-version fix, quick-check-only open |
| cli | fail-closed config, storage fallback, `--server-name`, safe notifications, `policy check --explain/--json`, read-only `health` DB lookup |
| scripts | `bench.ts` (`npm run bench`) |
| **v5.0.0** core | `policyVersion` on every evaluation; `config-io.ts` (composition, semantic hash, export format); user rules replace built-in rules with the same id |
| **v5.0.0** server | migration 008 (`policy_state`, single-active index, `auth_sessions`); revisioned, compare-and-set policy mutations; `PolicyStore` and `SyncedPolicyEngine`; `auth/token.ts`, `auth/api-auth.ts`; authenticated API with Origin, `Sec-Fetch-Site` and CSRF checks; approval revision check; `/policy/state`, `/auth/*` |
| **v5.0.0** agent, gateway | approvals bound to the evaluation's revision |
| **v5.0.0** cli | shared policy in `run`, `mcp proxy`, `server`; `policy import/export`, `--expect-revision`; `auth status/rotate/pair`; Bearer token in API clients; `policy check` and `health` show the active policy, revision and drift; `setup` creates the token |
| **v5.0.0** web | `lib/api.ts` (credentials, CSRF header), pairing prompt |
| **v5.0.0** repo | `.github/workflows/ci.yml`, `npm run typecheck`, `tsconfig.typecheck.json` |

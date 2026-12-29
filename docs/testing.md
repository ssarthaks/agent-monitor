# Testing Guide

Agent Monitor employs a comprehensive Vitest test suite testing deterministic risk scoring, additive policy specificity, SQLite atomic concurrency, SSE streaming, and CLI commands.

---

## 1. Running Tests

```bash
# Run all test suites
npm test

# Run tests in watch mode
npx vitest

# Run a specific test file
npx vitest run packages/core/test/policy-engine.test.ts
```

---

## 2. Test Suite Architecture (55 Test Files, 358 Tests)

| Test Suite | Location | Scope |
| :--- | :--- | :--- |
| **Policy Engine Tests** | `packages/core/test/policy-engine.test.ts` | Specificity calculation, rule precedence, root-level vs nested glob matching (`**/*.secret`). |
| **Risk Analyzer Tests** | `packages/core/test/risk-analyzer.test.ts` | Heuristic vector checks (`SEC_DOTENV`, `CMD_DESTRUCTIVE_RM`, `PATH_TRAVERSAL`). |
| **Normalization Tests** | `packages/core/test/normalization.test.ts` | Action canonicalization, path normalization, RFC 8089 URI conversions. |
| **Tool Fingerprinting Tests** | `packages/core/test/fingerprint.test.ts` | SHA-256 tool fingerprint calculation, schema change detection. |
| **Behavioral Correlation Tests** | `packages/core/test/behavior.test.ts` | Sequence tracking, sliding window bounds (`MAX_BEHAVIORAL_RECORDS`). |
| **Behavioral V2 Rules Tests** | `packages/core/test/behavior-v2.test.ts` | Multi-step sequences: `SEC_MUTATION_TO_READ`, `SEC_TRAVERSAL_TO_EXEC`, `SEC_DENIAL_TO_ALTERNATIVE`. |
| **Database Migrations Tests** | `packages/server/test/migrations.test.ts` | Sequential migration runner execution, rollback safety, corruption fail-closed. |
| **Policy Versions API Tests** | `packages/server/test/policy-versions.test.ts` | Policy version persistence, diff calculation, dynamic rule toggling, rollbacks. |
| **Incidents API Tests** | `packages/server/test/incidents.test.ts` | Incident case creation, severity filtering, status updates, correlated events. |
| **Session Risk Breakdown Tests** | `packages/server/test/session-risk.test.ts` | Session risk scoring, explainability factors, CWE breakdown. |
| **Audit Integrity Tests** | `packages/server/test/audit-integrity.test.ts` | SHA-256 hash chaining, sequential verification, tamper detection. |
| **Adversarial Audit Tests** | `packages/server/test/adversarial-audit.test.ts` | Sequence gaps, forged prevHash, canary secret persistence verification. |
| **Approval Repository Tests** | `packages/server/test/approval-repository.test.ts` | SQLite CRUD, atomic conditional update (`status = 'pending'`), expiry queries. |
| **Server & API Tests** | `packages/server/test/server.test.ts` | REST endpoints, SSE stream subscription, session creation. |
| **Approval API Tests** | `packages/server/test/approval-api.test.ts` | `/approvals/:id/approve` and `/deny` routes, HTTP 409 Conflict handling. |
| **Approval Integration Tests** | `packages/server/test/approval-integration.test.ts` | Single authoritative event emission, approve vs deny races, dynamic agentId derivation. |
| **Approval Hardening Tests** | `packages/agent/test/approval-hardening.test.ts` | Hash context mismatch, expiration enforcement, policy drift invalidation, kill switch races. |
| **Adversarial Filesystem Tests**| `packages/agent/test/adversarial-filesystem.test.ts` | Null bytes, Windows drive/UNC, URL encodings, symlink escapes, URI schemes. |
| **Fuzz Path Resolver Tests** | `packages/agent/test/fuzz-path-resolver.test.ts` | Randomized path fuzzing across separators, encodings, and Unicode variants. |
| **Tools & Guardrails Tests** | `packages/agent/test/tools.test.ts` | Path containment, symlink checks, diff generation, command execution timeouts. |
| **Interceptor Tests** | `packages/agent/test/interceptor.test.ts` | Core action interception, kill switch checks, event emission. |
| **Interceptor Policy Tests** | `packages/agent/test/interceptor-policy.test.ts` | Strict event sequencing across `ALLOW`, `DENY`, `ASK+approved`, `ASK+denied`, and `ASK+expired`. |
| **DeepSeek Mock Tests** | `packages/agent/test/deepseek-mock.test.ts` | Mocked agent prompt-and-tool loop execution. |
| **MCP Proxy Protocol Tests** | `packages/gateway/test/mcp-proxy.test.ts` | Stdio proxy interception, `tools/call`, `resources/read`, RFC 8089 fail-closed. |
| **Adversarial MCP Tests** | `packages/gateway/test/adversarial-mcp.test.ts` | Quarantine enforcement, rug-pull mutations, notification floods. |
| **Resource Exhaustion Tests** | `packages/gateway/test/resource-exhaustion.test.ts` | 10MB frames, 1MB arguments, 500KB result bounds, valid JSON guarantees. |
| **Fuzz JSON-RPC Tests** | `packages/gateway/test/fuzz-jsonrpc.test.ts` | Random byte streams, surrogate pair UTF-8, chunk fragmentation. |
| **MCP JSON-RPC Tests** | `packages/gateway/test/jsonrpc.test.ts` | Strict byte-buffer framing, oversized payload rejection, framing validation. |
| **MCP V4 Features Tests** | `packages/gateway/test/mcp-v4-features.test.ts` | Sticky quarantine enforcement, sliding rate limit, execution timeouts, secret leak inspection. |
| **CLI Commands Tests** | `packages/cli/test/cli-commands.test.ts` | `config init`, `--force` overwriting, config validation, kill/resume commands. |
| **CLI V4 Commands Tests** | `packages/cli/test/cli-v4.test.ts` | `policy versions/rollback/diff`, `incidents`, `mcp quarantine/trust`, `audit verify`, `--json`. |
| **Benchmarks Tests** | `packages/server/test/benchmarks.test.ts` | Policy evaluation, path normalization, SQLite hash chaining throughput. |
| **Compound Command Policy Tests** | `packages/core/test/policy-compound-commands.test.ts` | Shell command splitting, `sh -c` wrappers, substitutions; compound commands cannot ride an ALLOW prefix rule. |
| **Post-Approval Audit Tests** | `packages/agent/test/post-approval-audit.test.ts` | A policy change during a pending approval records `action.blocked` (post-approval revalidation). |
| **Process Timeout Tests** | `packages/agent/test/process-exec-timeout.test.ts` | `run_command` kills commands that ignore SIGTERM or leave background jobs holding the pipe. |
| **MCP Cancellation Tests** | `packages/gateway/test/mcp-cancellation.test.ts` | `notifications/cancelled` during approval denies the request and never executes it. |
| **MCP Uncorrelated Response Tests** | `packages/gateway/test/mcp-uncorrelated-responses.test.ts` | Late, duplicate and malformed downstream responses never reach the client; late results are redacted and audited. |
| **MCP Error Response Tests** | `packages/gateway/test/mcp-error-responses.test.ts` | Secrets in JSON-RPC errors are redacted, audited as `action.failed` and raise an incident; error size limit. |
| **MCP Normalization Hardening Tests** | `packages/gateway/test/mcp-normalization-hardening.test.ts` | `move_file` source containment, argv-style and compound commands evaluated in full. |
| **Server Hardening Tests** | `packages/server/test/server-hardening.test.ts` | Host header checks (DNS rebinding), redacted live delivery, idempotent ingestion, redacted approval params. |
| **Policy Store Tests** | `packages/server/test/policy-store.test.ts` | SQLite as the single policy source: fresh install, one-time import, fail-closed invalid config, drift without silent overwrite, revisions and compare-and-set, export/import round trip, upgrade from a 4.2 database. |
| **API Authentication Tests** | `packages/server/test/api-auth.test.ts` | Bearer token, pairing codes, HttpOnly/SameSite cookie, CSRF, Origin and `Sec-Fetch-Site` checks, token file permissions, rotation, event streams ending on rotation or logout, server identity proof, concurrent token creation. |
| **CLI API Client Tests** | `packages/cli/test/api-client.test.ts` | The CLI sends the token only to a server that proves it holds it (port squatter, relay, non-Agent-Monitor server). |
| **Multi-Process Policy Tests** | `packages/cli/test/multi-process-policy.test.ts` | Separate `server`, `mcp proxy` and CLI processes on one database: shared revision, CLI changes enforced by the running proxy, approvals invalidated by policy changes, `policy import`. |
| **MCP Proxy Startup Tests** | `packages/cli/test/mcp-proxy-startup.test.ts` | Refuses to start with an invalid config, falls back to per-user storage, exits with the downstream exit code. |
| **Notification Injection Tests** | `packages/cli/test/notify-injection.test.ts` | Untrusted text never enters AppleScript/PowerShell source or `notify-send` options. |


---

## 3. Concurrency & Race Verification

The integration test suite explicitly verifies SQLite atomic updates:

```typescript
// From packages/server/test/approval-integration.test.ts
const [resApprove, resDeny] = await Promise.all([
  fetch(`${serverUrl}/approvals/${id}/approve`, { method: 'POST', body: ... }),
  fetch(`${serverUrl}/approvals/${id}/deny`, { method: 'POST', body: ... }),
]);

// One request gets 200 OK, the other gets 409 Conflict
expect([resApprove.status, resDeny.status].sort()).toEqual([200, 409]);

// Database contains exactly ONE approval.resolved event
const resolvedEvents = repo.getEventsBySession(sessionId).filter(e => e.type === 'approval.resolved');
expect(resolvedEvents.length).toBe(1);
```

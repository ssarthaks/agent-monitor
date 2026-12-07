# Security Model & Universal Agent Control Boundary

Agent Monitor provides a **deterministic control plane, pre-execution risk analysis, MCP proxy interception, cryptographic audit integrity, and automated security operations** for autonomous AI coding agents.

---

## 1. Non-Negotiable Core Security Invariant

For every agent action or tool call that can cause filesystem, process, network, or external side effects:

```text
 1. INGRESS REQUEST & PAYLOAD BOUNDS (10MB JSON-RPC frame, 1MB arguments)
   ↓
 2. KILL SWITCH (Authoritative SQLite WAL Check)
   ↓
 3. SOURCE QUARANTINE (Sticky SQLite Containment)
   ↓
 4. RATE LIMITING (Sliding Window Flood Prevention)
   ↓
 5. ACTION NORMALIZATION (RFC 8089 URI Canonicalization)
   ↓
 6. WORKSPACE / GUARDRAIL VALIDATION (Unicode NFC, Null-Byte, Symlink, Drive/UNC)
   ↓
 7. RISK ASSESSMENT & SCHEMA MUTATION CHECK (0–100 CWE Heuristics)
   ↓
 8. DETERMINISTIC POLICY EVALUATION (Additive Specificity: DENY > ASK > ALLOW)
   ↓
 9. HUMAN APPROVAL IF ASK (Terminal / Web UI)
   ↓
10. POST-APPROVAL COMPREHENSIVE REVALIDATION
    - Action Context Hash Match (Tamper / Substitution Resistance)
    - Approval Expiration Check (Timeout Invalidation)
    - Active Policy Version Match (No Stale Approvals)
    - Post-Approval Kill Switch & Quarantine Re-Check
   ↓
11. CONTROLLED DOWNSTREAM EXECUTION (Bounded Timeouts & Idempotency)
   ↓
12. RESULT & EXFILTRATION INSPECTION (Deep Secret Redaction & 500KB Bound)
   ↓
13. SQLITE WAL PERSISTENCE WITH SHA-256 HASH CHAINING
   ↓
14. AUTOMATIC INCIDENT ESCALATION & DISPATCH
```

No tool, MCP call, or resource read can bypass any step in this chain.

---

## 2. Guardrails & Containment

### A. Workspace Path Normalization & Containment
All file-based actions (`file.read`, `file.write`, `file.list`, `resources/read`) are resolved against the designated `workspaceRoot`.
- **RFC 8089 URI Normalization**: Resource reads with `file://` URIs are normalized using standard Node.js `fileURLToPath()`. Any remote host, invalid IP host (`file://127.0.0.1/...`), UNC network share, or non-file scheme fails closed and is blocked outside the workspace.
- **Null Byte Injection Defense**: Traversal paths containing `\0` (raw or multi-pass URL-encoded) are immediately blocked.
- **Multi-Pass URL-Encoding Resolution**: Iteratively decodes up to 5 layers of nested URL encodings (e.g. `%252e%252e%252f`).
- **Unicode NFC Normalization**: Normalizes path strings to Unicode NFC to defeat visual spoofing and canonicalization bypasses.
- **Cross-Platform Drive & UNC Containment**: Windows drive letters (`C:\...`) and network UNC shares (`\\server\share`) are explicitly isolated and rejected on POSIX systems.

### B. Symlink Escape Verification
- For existing files and folders, `fs.realpathSync` resolves symbolic links to verify that targets remain strictly within the workspace root.
- If a symlink points to an external path (e.g. `/etc` or `~/.ssh`), it is blocked with `DENY`.
- Circular symlink loops are safely bounded without recursion traps.

### C. Child Process Environment Sanitization
- Executed commands do not inherit parent environment variables containing sensitive secrets, API keys, tokens, or credentials (`KEY`, `TOKEN`, `SECRET`, `AUTH`, `PASS`, `CREDENTIAL`).
- Only sanitized system variables (`PATH`, `HOME`, `SHELL`, `LANG`, `TMPDIR`, `TERM`) are forwarded.

---

## 3. Human Approval Security & Context Binding

### A. Action Context Hash Binding
When an approval request is generated for an action requiring human approval (`ASK`), an immutable SHA-256 context hash is computed:
```text
actionContextHash = SHA-256(canonicalizeJson({
  sessionId, actionKind, params, source, policyVersion, riskScore
}))
```
During post-approval revalidation prior to execution, the context hash is recomputed and strictly matched. Any modification to parameters, target files, or commands during the pending window aborts execution immediately.

### B. Approval Expiration Invalidation
Approvals are bound to a strict expiration timestamp (`expiresAt = Date.now() + timeoutMs`). Stale approvals cannot be executed after expiry.

### C. Policy Revision Invalidation
Every decision records the global policy revision it was made under (`policyVersion`), and the approval is bound to it. The revision lives in SQLite and changes with every policy change made by any process: CLI, dashboard or `policy import`. If it changes while an approval is pending:
- the API refuses to approve the request (HTTP 409) and resolves it as denied, so the agent stops waiting;
- the interceptor and the MCP proxy compare the revision again just before execution and block the action (`action.blocked`, tagged `post-approval-revalidation`). This also catches an approval written directly to the database.

The action must be requested again and is evaluated under the current policy.

### D. Local API Authentication

Every HTTP API route except `/health` and the static dashboard files requires authentication (since v5.0.0):

- **CLI and scripts** send `Authorization: Bearer <token>`. The per-install token (32 random bytes) is in `~/.agent-monitor/auth-token`: the file is mode 0600, the directory 0700, and `AGENT_MONITOR_HOME` overrides the directory. `agent-monitor setup` or the first server start creates it. It is never printed, logged, put in a URL or sent to the browser.
- **The dashboard** pairs once with a single-use pairing code, valid 10 minutes, from `agent-monitor server` on an interactive terminal or from `agent-monitor auth pair`. Pairing sets an HttpOnly, SameSite=Strict session cookie (`agent_monitor_session_<port>`) and returns a CSRF token. The dashboard sends that token as `X-CSRF-Token` on every state-changing request. Sessions last 7 days, or 24 hours idle.
- **Browser origin checks.**
  - `Host` must name this server, against DNS rebinding.
  - `Origin` must be the server's own origin, or be listed in `AGENT_MONITOR_ALLOWED_ORIGINS`. Other `localhost` ports and `Origin: null` are rejected.
  - Requests marked `Sec-Fetch-Site: cross-site` are rejected. So are `same-site` requests without an allowed `Origin`, for example an `<img>` pointing at an API URL from a page on another local port.
- **The CLI verifies the server before sending the token.** It sends a random nonce to `GET /auth/server-proof` and requires `HMAC(token, port + nonce)` for the port it connected to. A program squatting the port while Agent Monitor is stopped, or relaying to a real server on another port, cannot produce it, so it never receives the token.
- **Open event streams re-check their credentials** before every event and every 5 seconds, so rotation, sign-out and session expiry also end streams that are already open.
- The server binds to `127.0.0.1` only.
- **Rotation and recovery.** `agent-monitor auth rotate` writes a new token, which running servers use from their next request. It also signs out every dashboard session. Use it if the token may have been exposed, or if the file is missing or corrupt. `agent-monitor auth status` shows the path, permissions and fingerprint, never the token.

**Limitations: processes running as your OS user.** File permissions stop other OS users, not your own processes. Any program running as you can read the token file, open the SQLite database and approve requests or change the policy directly, or inspect Agent Monitor's memory. The default rules DENY an agent's file tools access to `.agent-monitor/**` and ASK before shell commands referencing it, but an agent that can run arbitrary code unattended is outside this boundary. For untrusted agents, use OS-level isolation (a separate user, container, VM or sandbox). Details: [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md#residual-risks-and-limitations).

---

## 4. Universal MCP Stdio Proxy Guardrails

### A. Strict Byte-Buffer JSON-RPC Framing
- Operates on pure Node.js byte buffers (`Buffer`), eliminating character-count vs. byte-length desynchronization attacks on multi-byte UTF-8 sequences.
- Bounded framing: non-numeric, negative, and oversized (`> 10MB`) Content-Length headers are rejected immediately.
- 1MB payload ceiling on incoming tool arguments.

### B. Sticky MCP Source Quarantine & Trust Lifecycle
- Any compromised, rogue, or mutating MCP server can be isolated into `QUARANTINED` status.
- Once quarantined, all incoming requests from that source are rejected fail-closed immediately.
- Quarantine status is persistent in SQLite across process restarts and proxy reconnections.

### C. Deep Result Inspection & Sensitive Secret Redaction
- Responses from downstream MCP tools and resources are inspected prior to returning to the agent.
- Automatically redacts API keys, AWS credentials, JWT tokens, and private SSH/TLS keys, replacing them with `[REDACTED:<type>]`.
- Oversized outputs exceeding 500KB are safely truncated with warning metadata.

---

## 5. Authoritative Local Circuit Breaker (Kill Switch)
- Maintained authoritatively in SQLite WAL storage.
- Checked both prior to policy evaluation and immediately post-approval to eliminate race conditions.
- When activated, all pending and incoming tool executions and resource reads are immediately rejected.

---

## 6. Cryptographic Hash Chaining & Audit Log Integrity
- Every event written to the SQLite `events` table includes `hash` and `prev_hash` columns.
- Deterministically computed using SHA-256 over recursive canonical JSON (`canonicalizeJson`).
- Strict sequence monotonicity: sequence must start at 1 with null `prev_hash` (genesis) and increment monotonically with zero gaps or duplicates.
- The `agent-monitor audit verify` command traverses the entire historical chain to cryptographically prove that zero records have been deleted, inserted, or altered.

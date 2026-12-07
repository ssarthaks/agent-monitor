# Roadmap

**5.0.0 is released.** From here, the priority is making Agent Monitor work well for real developers, not adding features. The release plan below is driven by user feedback and by what we learn in practice; every version below is a planning placeholder, not a promise. The detailed, prioritized backlog from the 2026-12-05 audit follows it. Finding IDs (`AM-xx`) refer to [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md); [TODO.md](../TODO.md) records the feature phases that shipped in 4.2.0.

**Order of priorities:** 1. real-world reliability · 2. integration compatibility · 3. security verification · 4. installation experience · 5. documentation · 6. community adoption.

---

## Post-launch release plan

### 5.0.1: critical fixes and installation (patch, as soon as needed)

Scope is decided by what early users hit. Expected candidates:

- [ ] Fix anything that breaks installation or first run, on any platform, as reported.
- [ ] Fix bugs reported against the MCP proxy with real clients (Claude Desktop, Cursor). No new behavior.
- [ ] Make the Ubuntu and macOS CI jobs a required check on `main`.
- [ ] Upgrade development dependencies with published advisories (Vitest/Vite, Next.js build tooling). They are not in the published runtime.
- [ ] Documentation corrections from user questions.

**Rule for patch releases:** no breaking changes, no new commands, no weakened defaults.

### 5.1.0: improvements from early feedback

Pick from this list according to what users report; leave the rest for later.

- [ ] **Windows downstream spawn** (AM-29): resolve `.cmd`/`.bat` shims without `shell: true`, `taskkill /T` on timeout, Windows CI running the proxy tests. Only then call Windows supported.
- [ ] **`setup` adds `--workspace`** when the workspace is known, and pins the CLI version with `setup --upgrade` to re-pin (AM-28). Scoping to the project is the most common manual step in the getting-started guide.
- [ ] **Persistent MCP tool baselines** (AM-22): detect tool changes between sessions, enforce `UNTRUSTED` by routing to ASK, re-baseline with `mcp trust`.
- [ ] **Guarded preset** (AM-24): ALLOW known-safe development commands, ASK for every other command.
- [ ] Redaction patterns for Google, npm and Hugging Face tokens (AM-25).
- [ ] Pairing rate limit that does not discard valid codes (AM-39); cached `/health` integrity check (AM-40).

### 5.2.0: integration reliability and developer experience

- [ ] Verify and document each MCP client with the real application (Claude Desktop, Cursor, Windsurf, Roo Code, VS Code, Claude Code), and record results in the compatibility matrix.
- [ ] Fold "doctor" checks into `agent-monitor health`: wrapped clients and versions, missing `--server-name` or `--workspace`, native module load check.
- [ ] Structured proxy logs (`--log-format json`) and dedicated tests for server-to-client MCP requests (`sampling`, `roots`, `elicitation`).
- [ ] `agent-monitor demo`: an offline scripted session showing ALLOW, DENY, ASK, redaction and `audit verify`.
- [ ] Version string read from `package.json` instead of hard-coded copies.

### 6.0.0: only if a breaking architectural change becomes necessary

Not planned. Candidates that could justify it, if real usage shows they are needed: a keyed or anchored audit chain that changes the ledger format (AM-23), per-user approver identity in the API, a versioned config and HTTP API contract, or an HTTP (Streamable HTTP) proxy mode for remote MCP servers if it cannot be added compatibly.

### How feedback becomes scope

- Bug reports and feature requests come in through [GitHub issues](https://github.com/ssarthaks/agent-monitor/issues/new/choose); security reports through [SECURITY.md](../SECURITY.md).
- Installation failures and integration bugs go to the next patch release.
- A feature request moves into a minor release when several users describe the same problem, or when it closes an open security finding.
- After each release, update [COMPATIBILITY_MATRIX.md](COMPATIBILITY_MATRIX.md) with what users have confirmed.

---

## Backlog from the 2026-12-05 audit

## Done in this audit

- [x] Notification command injection (AM-01). Compound-command, wrapper, quote-splicing, alias and symlink bypasses (AM-02 to AM-04).
- [x] Fail-closed invalid config (AM-05), process-group timeouts (AM-06), transactional audit chain (AM-07).
- [x] Redacted live bus and approvals (AM-08), Host validation and body cap (AM-09), display sanitization (AM-10).
- [x] Audited post-approval blocks (AM-11), incidents from every sink (AM-12), MCP cancellation (AM-13).
- [x] Default rules for shell secret access and self-protection (AM-14).
- [x] `~` patterns (AM-15), engine isolation (AM-16), proxy lifecycle and `--server-name` (AM-17), idempotent ingestion (AM-18), `health` fixes (AM-19).
- [x] `policy check --explain` and `--json`, built on `PolicyEngine.explain()`.
- [x] `npm run bench` with documented results; DB open 4× faster.
- [x] 64 new tests (243 → 314).

## Done in v5.0.0 (security release)

Version 5.0.0, because the release breaks the HTTP API contract and changes how the config file is applied. The feature phases TODO.md once labelled "v4.3.0"–"v5.0.0" shipped inside the published 4.2.0 package and are now called Phase 3–6.

- [x] **Policy source of truth (AM-21):** SQLite is authoritative; global revision with compare-and-set; every process reloads on change. Config file import/export with drift reporting; approvals bound to and re-checked against the revision.
- [x] **API authentication (AM-20):** per-install token, dashboard pairing → HttpOnly session plus CSRF token, own-origin CORS, `Sec-Fetch-Site` checks, `auth status/rotate/pair`.
- [x] **CI workflow (AM-30):** typecheck, tests and builds on Ubuntu and macOS (Node 20/22), Windows non-blocking. Green on the release pull request.
- [x] AM-31 (built-in rule override by id), AM-32 (approval bound to the evaluation's revision), AM-33 (single active policy version).
- [x] From the independent review of these changes: AM-34 (event streams end on rotation or logout), AM-35 (CLI verifies the server before sending the token), AM-36 to AM-38 (token file creation race, directory ownership, no paths in 401 responses).
- [x] 44 new tests (314 → 358), including multi-process tests.

---

## P0: production and team blockers

| # | Item | Finding | Effort | Acceptance criteria |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **CI**: ~~first run~~ (green on the 5.0.0 release PR); remaining: make the Ubuntu/macOS jobs a required check | AM-30 | S | Matrix green on a pull request |
| 2 | **Windows downstream spawn**: resolve `.cmd` and `.bat` shims explicitly (no `shell: true`); `taskkill /T /F` on timeout | AM-29 | M | Windows CI runs the proxy startup and timeout tests |
| 3 | **Persistent MCP tool baselines** (a new migration), enforce `UNTRUSTED` by routing that source's calls to ASK, re-baseline with `mcp trust` | AM-22 | M | Changing a tool's description between two proxy runs triggers ASK and an incident (test) |

## P1: security hardening and developer experience

| # | Item | Finding | Effort | Notes |
| :--- | :--- | :--- | :--- | :--- |
| 6 | Redaction patterns for Google (`AIza…`), npm (`npm_…`) and Hugging Face (`hf_…`) tokens; correct Anthropic label | AM-25 | S | Add a corpus test of real-format fake keys |
| 7 | **Guarded preset**: ALLOW known-safe development commands, ASK for every other `process.exec` | AM-24 | S | Do not change the global default without a major version |
| 8 | `agentId`-scoped ALLOW rules do not match when the context has no `agentId` | AM-26 | S | |
| 9 | Exact argv check in `isServerAlreadyWrapped` | AM-27 | S | |
| 10 | Pin the CLI version in `setup` and add `setup --upgrade` to re-pin | AM-28 | S | Trade-off documented in the assessment |
| 11 | **Fold "doctor" checks into `health`**, not a new command: config validity (with the fail-closed reason), which clients are wrapped and with which version, whether `--server-name` is present, storage location and why, Node and better-sqlite3 load check, workspace-is-home warning | — | M | `status` and `health` already exist; a separate `doctor` would duplicate them |
| 12 | **`agent-monitor demo`**: scripted local session in a temporary workspace showing ALLOW, DENY, ASK (auto-resolved), redaction, an incident and `audit verify`, then cleanup | — | M | The web demo exists; this is the offline equivalent for evaluators and conference demos |
| 13 | **"Config explain"**: covered by `policy check --explain`. Add `policy explain --rule <id>` (where a rule matches, its specificity and which rules it shadows) only if users ask for it | — | S | Avoids a duplicate command |
| 14 | Version string read once from `package.json` (eight hard-coded copies) | — | S | |
| 15 | ~~Declare `engines.node >= 20`~~ (done in 5.0.0) | — | S | |
| 15b | Pairing: a rate limit that does not discard valid codes, instead of the global lockout | AM-39 | S | |
| 15c | Cache the `/health` integrity check, or run the full check only from `agent-monitor health` | AM-40 | S | |
| 15a | Fix the 13 pre-existing type errors in older test files, then add tests to `npm run typecheck` | — | S | Sources are already type-checked in CI |
| 15b | Approver identity: name the operator in `resolvedBy` (per-user tokens or a name entered at pairing) | — | M | Needed before "attributable approvals" claims |

## P2: observability, assurance, scale

| # | Item | Effort | Notes |
| :--- | :--- | :--- | :--- |
| 16 | **Extract a shared `EnforcementPipeline`** from `ActionInterceptor` and `McpStdioProxy` | L | Pure refactor; removes the main source of divergence ([ARCHITECTURE_AUDIT.md §3.3](ARCHITECTURE_AUDIT.md#33-duplicated-pipelines)) |
| 17 | **Anchored audit**: signed or HMAC chain checkpoints; `audit verify --export-head` and `--expect-head` | M | Closes AM-23 for anyone who stores the head elsewhere |
| 18 | **Metrics**: local `/metrics` (Prometheus text) with decision counters by rule, approval latency, proxy overhead histogram, redaction counts | M | Opt-in; no network egress |
| 19 | **Structured proxy logs**: `--log-format json` on stderr | S | MCP clients capture stderr; JSON makes it searchable |
| 20 | Dedicated tests for server→client requests (`sampling`, `roots`, `elicitation`) through the proxy | S | Currently only reviewed |
| 21 | Benchmark regression tracking: store `npm run bench -- --json` baselines in CI and fail on more than 2× slowdowns | S | Builds on #1 |
| 22 | Long-running soak test: multi-hour proxy session, sampling RSS and ledger growth | M | |
| 23 | Remote MCP servers: an HTTP (Streamable HTTP) proxy mode | L | Currently skipped by `setup` |

## Commercial track

Only after P0. Candidates (signed policy bundles, attested evidence packs, authenticated routed approvals, MCP supply-chain registry, fleet reports) and their prerequisites are in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md#commercial-readiness-phase-5).

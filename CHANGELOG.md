# Changelog

All notable changes to Agent Monitor are recorded here. The `@agent-monitor/*` packages share one version number. This project follows [Semantic Versioning](https://semver.org/); a major version means a breaking change for at least one documented interface (CLI behavior, HTTP API or embedding API).

Finding IDs (`AM-xx`) refer to [docs/SECURITY_ASSESSMENT.md](docs/SECURITY_ASSESSMENT.md).

## [Unreleased]

## [5.0.1] - 2026-12-29

A security patch for `mcp proxy`. Everyone who uses the MCP proxy should upgrade. There are no breaking changes to the CLI, the HTTP API or the embedding API.

### Security fixes

- **MCP proxy:** a downstream response that matches no pending request is no longer forwarded to the client. Before, a tool result that arrived after the request timeout (30 s by default), a second response to the same request, or a response with a changed id type reached the client without redaction, inspection or an audit event. Late results of `tools/call` and `resources/read` are now redacted and recorded as `action.completed`, but not sent. (AM-41)
- **MCP proxy:** JSON-RPC errors from `tools/call` and `resources/read` are now inspected like results. Before, a secret in the message or data of an error reached the client unredacted, raised no incident and was missing from the audit log. (AM-42)

### Changed

- `mcp proxy` drops malformed frames from the server, such as a response without `"jsonrpc": "2.0"`, and logs a warning with the message id. The request then ends with a timeout error.
- An MCP action that ends in a JSON-RPC error is recorded as `action.failed` with the redacted error, instead of `action.completed` without a result. If a response has both a result and an error, only the error is passed on.

## [5.0.0] - 2026-12-06

A security-focused major release. It makes the database the single source of truth for policy, puts authentication in front of the local API, and fixes or mitigates 30 findings from an internal security audit and an independent review of the new code. Upgrading from 4.2: read [docs/upgrading-to-5.0.md](docs/upgrading-to-5.0.md).

### Breaking changes

- **The local HTTP API requires authentication.** Every route except `/health` and the dashboard's static files needs `Authorization: Bearer <token>` (token in `~/.agent-monitor/auth-token`) or a paired dashboard session. Cookie-authenticated requests that change data also need `X-CSRF-Token`. This includes event ingestion (`POST /sessions/:id/events`). (AM-20)
- **Browser origins are limited to the server's own origin.** Other `localhost` ports are no longer trusted; allow one explicitly with `AGENT_MONITOR_ALLOWED_ORIGINS`.
- **`agent-monitor.config.json` is imported automatically only when the database has no policy.** Later edits are reported as drift (`health`, `policy check`) and applied with `policy import`. In 4.2, `mcp proxy --no-server` re-read the file on every start. (AM-21)
- **`policy preset use` also imports the preset** as a new active policy version when a database exists. Undo with `policy rollback`.
- **A config rule with the id of a built-in rule replaces that rule** (4.2 evaluated both). (AM-31)
- **Approving a request made under an older policy revision returns HTTP 409**, and the request is resolved as denied. (AM-32)
- **`MonitorServer` authenticates by default** with a random per-process token (`getAuthToken()`) unless `auth: { token }` or `auth: { tokenSource }` is passed. To follow policy changes made by other processes, pass a `SyncedPolicyEngine` from `initializePolicy()`.
- **The CLI sends the API token only to a server that proves it holds the same token** (`GET /auth/server-proof`). A 5.0 CLI will not talk to a 4.2 server still running on the port. (AM-35)
- **An invalid policy file stops `mcp proxy`** with exit code 1 instead of falling back to the built-in defaults. (AM-05)
- `~/.agent-monitor` is set to mode 0700 when the token is created.

### Added

- **Shared policy state:** SQLite is the source of truth, with a global policy revision and compare-and-set updates. Every process (proxies, `run`, the server and dashboard) checks the revision before each decision and reloads on change. (AM-21)
- `agent-monitor policy import [file] [--dry-run] [--expect-revision <n>]` and `agent-monitor policy export [-o <file>|-] [--force]`, with drift reporting in `health` and `policy check`. `export` keeps a `.bak.<timestamp>` copy of the file it replaces.
- `--expect-revision <n>` on `policy enable | disable | rollback`.
- **API authentication:** per-install token (file mode 0600, directory 0700), single-use dashboard pairing codes (10 minutes), HttpOnly `SameSite=Strict` session cookie with CSRF token, own-origin CORS and `Sec-Fetch-Site` checks. (AM-20)
- `agent-monitor auth status | rotate | pair`. `rotate` also ends open dashboard sessions and event streams. (AM-34)
- Dashboard pairing screen.
- `policy check --explain` and `--json`, built on `PolicyEngine.explain()`: every matching rule in precedence order and why the winner won.
- Default rules: `ask-shell-env-access`, `ask-shell-ssh-access` and rules protecting Agent Monitor's own database and policy file from the agent. (AM-14)
- `engines.node >= 20` in every package, and repository links in the npm metadata.
- `npm run typecheck` and `npm run bench` (results in [docs/BENCHMARKS.md](docs/BENCHMARKS.md)).
- GitHub Actions CI: typecheck, tests and both builds on Ubuntu and macOS with Node 20 and 22, plus a non-blocking Windows job. (AM-30)
- Documentation: getting-started guide, troubleshooting for installation and authentication, upgrade guide, security assessment, architecture audit, compatibility matrix, production-readiness report, benchmarks, contributing guide and issue templates.

### Security fixes

- **Critical:** command injection through approval notifications. Agent-controlled text was interpolated into `osascript` and PowerShell commands; it is now passed through environment variables. (AM-01)
- **Policy bypasses:** compound commands (`npm run test && rm -rf ~`) no longer ride an ALLOW prefix rule; each simple command is evaluated and the most restrictive decision wins (AM-02). Wrappers (`bash -c`, `env`, `sudo`, `eval`, `xargs`, absolute paths, quote splicing) no longer evade DENY/ASK rules, and `sudo` no longer inherits ALLOW (AM-03). URL-encoded paths, symlinks and every path-like MCP argument are now checked (AM-04).
- **Runaway commands:** timed-out commands are killed with their whole process group, including children that ignore SIGTERM (POSIX). (AM-06)
- **Audit integrity:** a single transactional writer assigns sequence numbers and hashes, so concurrent writers no longer fork the chain (AM-07). Post-approval blocks are recorded (AM-11).
- **Secret exposure:** live event streams and stored approval parameters are redacted (AM-08).
- **Local API:** `Host` validation against DNS rebinding and a 10 MB body cap (AM-09); no file paths in 401 responses (AM-38).
- **Approval integrity:** control characters, ANSI escapes and bidi overrides are shown visibly in prompts (AM-10); approvals end when the MCP client cancels the request (AM-13); approvals are bound to the policy revision they were evaluated under (AM-32); at most one active policy version (AM-33).
- **Token handling:** no empty-token race on concurrent first start (AM-36); token directory ownership is checked (AM-37).
- Incidents are now created from `run` and `mcp proxy` sessions, not only from HTTP ingestion (AM-12).

### Fixed

- `~/…` patterns in user rules match the home directory (AM-15); disabling a rule no longer affects other engines in the process (AM-16).
- `mcp proxy`: no crash when started from `/` (per-user storage fallback), exits with the downstream server, handles client EOF, and `setup` writes `--server-name` so each server has its own source id (AM-17).
- Duplicate event POSTs are idempotent (AM-18).
- `health` reports the real migration version and finds global or fallback storage (AM-19).
- `audit verify` no longer claims more than an unkeyed hash chain can prove.
- Dashboard: the Timeline view showed its metric cards twice; stale version labels in the CLI banners, proxy log and approval dialog.
- `npm run build:web` clears the server's `public/` directory first, so old dashboard files are no longer published.

### Changed

- Database migration `008_v50_policy_revisions_and_api_auth`: policy revision state, a single-active-version constraint and dashboard sessions. Existing policies are kept as revision 1; nothing is deleted. The 4.2.0 CLI can still read a migrated database.
- `TODO.md` phase labels: the feature phases once labelled v4.3.0–v5.0.0 all shipped in 4.2.0 and are now called Phase 3–6.

### Known limitations

- **Linux** is tested only in CI. **Windows is not supported:** `npx`-based MCP servers are expected to fail to start through the proxy (AM-29).
- Claude Desktop, Cursor, Windsurf and Roo Code integration is tested against sample config files, not with the applications themselves.
- Any process running as the same OS user can read the API token and write the database; the audit chain is unkeyed (AM-20 residual, AM-23).
- MCP tool fingerprints are compared within a session only (AM-22). The default decision is `ALLOW` (AM-24).
- Open low-severity findings: AM-25 to AM-28, AM-39, AM-40.
- Development dependencies (Vitest, Next.js build tooling) have published advisories. They are not part of the published packages' runtime; upgrades are planned for 5.0.1.

## [4.2.0] - 2026-12-03

One-command MCP setup (`setup --auto`), policy presets (`dev`, `strict`, `soc2`), git rollback, SARIF export, headless CI mode with token and cost ceilings, repeated-action loop breaker, multi-provider runner, approval notifications and dashboard demo mode. [Release notes](https://github.com/ssarthaks/agent-monitor/releases/tag/v4.2.0).

## [4.1.1]

Patch release of the 4.1 line. [Compare](https://github.com/ssarthaks/agent-monitor/compare/v4.1.0...v4.1.1).

## [4.1.0] - 2026-09-04

Production hardening, resilience and adversarial security. [Release notes](https://github.com/ssarthaks/agent-monitor/releases/tag/v4.1.0).

## [0.3.0] - 2026-09-04

Universal agent control boundary and MCP stdio proxy. [Release notes](https://github.com/ssarthaks/agent-monitor/releases/tag/v0.3.0).

[Unreleased]: https://github.com/ssarthaks/agent-monitor/compare/v5.0.1...HEAD
[5.0.1]: https://github.com/ssarthaks/agent-monitor/compare/v5.0.0...v5.0.1
[5.0.0]: https://github.com/ssarthaks/agent-monitor/compare/v4.2.0...v5.0.0
[4.2.0]: https://github.com/ssarthaks/agent-monitor/compare/v4.1.1...v4.2.0
[4.1.1]: https://github.com/ssarthaks/agent-monitor/compare/v4.1.0...v4.1.1
[4.1.0]: https://github.com/ssarthaks/agent-monitor/compare/v0.3.0...v4.1.0
[0.3.0]: https://github.com/ssarthaks/agent-monitor/releases/tag/v0.3.0

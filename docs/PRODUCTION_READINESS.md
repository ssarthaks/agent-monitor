# Production Readiness Report

**Version assessed:** v5.0.0 (the audit changes plus the security release: shared policy state, API authentication, CI), starting from v4.2.0 (`ed28af1`).
**Date:** 2026-12-05.
**Evidence:** [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md), [ARCHITECTURE_AUDIT.md](ARCHITECTURE_AUDIT.md), [COMPATIBILITY_MATRIX.md](COMPATIBILITY_MATRIX.md), [BENCHMARKS.md](BENCHMARKS.md). Every "verified" statement below was run during the audit; the rest is labelled.

---

## Verdict

| Use case | Ready? | Conditions |
| :--- | :--- | :--- |
| Individual developer on macOS, using Agent Monitor as a **guardrail, approval gate and audit trail** for a cooperative agent (one following instructions, but able to make mistakes or be steered by prompt injection) | **Yes, with documented limits** | Keep the defaults or the `dev` preset, wrap MCP servers with `setup`, and read the limits in the security assessment. |
| Same, on Linux | **Likely**, CI-verified only | The full suite and both builds pass in CI on Ubuntu (Node 20 and 22); not yet used with a real MCP client on Linux. |
| Windows | **No** | `npx`-based MCP servers are expected to fail to start through the proxy, and the platform is untested (AM-29). |
| **Security boundary against a hostile agent** that has shell access as the same OS user | **No** | Same-user processes can read the API token file or write the database directly (AM-20 residual, AM-23). API authentication stops web pages and other OS users, not same-user code. Use OS-level isolation. |
| Team or regulated deployment (shared policy, attributable approvals, audit evidence) | **Not yet** | The single source of truth (AM-21) and API authentication (AM-20) are done. Still missing: anchored audit (AM-23), attributable approver identity (the token identifies the install, not a person), a CI run, and Windows support. |

Agent Monitor is not, and does not claim to be, a complete security solution. It reduces the likelihood and impact of unwanted agent actions and records what happened.

---

## Scorecard

| Area | Status | Verified evidence | Gaps |
| :--- | :--- | :--- | :--- |
| Policy enforcement correctness | 🟢 Good | Compound, wrapper, quote-splicing, alias and symlink bypasses fixed; 30+ engine tests; `policy check --json` matches enforcement | Pattern matching cannot see interpreter behavior; default ALLOW (AM-24) |
| Workspace containment | 🟢 Good | Every path argument contained; URL-decoding and realpath aliases; fuzz suite | — |
| Approvals | 🟢 Good | Context-hash binding, expiry, audited post-approval revalidation, cancellation-safe. Bound to the policy revision they were requested under: refused by the API and blocked by the interceptor or proxy after a policy change made by any process (multi-process test) | Approver identity is "user_browser" / "operator-cli", not a person |
| Approval UX safety | 🟢 Good | Notification command injection fixed and verified on macOS; prompts render control characters visibly | Windows verified by reading the code only |
| Kill switch, quarantine, rate limit | 🟢 Good | Existing tests; kill route now escalates incidents | Quarantine identity relies on `--server-name` (written by `setup`; manual wraps should add it) |
| Command execution limits | 🟢 Good (POSIX) | Process-group kill on timeout, including processes ignoring SIGTERM and background jobs | Windows kills the direct child only |
| Secret redaction | 🟨 Fair | Stored events, live SSE and approval params all redacted | Missing Google/npm/Hugging Face patterns (AM-25); pattern-based by nature |
| Audit ledger integrity | 🟨 Fair | Single transactional writer of sequence and hash; `audit verify` passes across processes | Unkeyed chain: rewrite or truncation by a DB writer is undetectable (AM-23) |
| Incidents | 🟢 Good | Escalation from every sink | — |
| Policy consistency across processes | 🟢 Good | SQLite is the single source of truth; revisioned, compare-and-set changes; every process reloads on revision change (~3 µs per decision); config import/export with drift reporting | No push notification: a process sees a change at its next decision (by design) |
| Local API and dashboard exposure | 🟢 Good | Per-install token (0600), paired HttpOnly SameSite=Strict session, CSRF token, own-origin-only CORS, `Sec-Fetch-Site` checks, Host validation, loopback binding, 10 MB body cap. Verified in a real browser | Same-user processes can read the token (documented residual); cookie not port-isolated (mitigated by Origin/CSRF checks) |
| MCP protocol fidelity | 🟢 Good | Batches, EOF, exit-code propagation, cancellation | Server→client requests have no dedicated test |
| Reliability and startup | 🟢 Good | Fails closed on invalid config; storage fallback when cwd is `/`; DB open 84 → 20 ms on a 38 MB ledger | — |
| Performance | 🟢 Good | ~0.33 ms p50 added per proxied allowed call; policy evaluation 9–38 µs | p99 ~1.7 ms from WAL checkpoints |
| Observability | 🟨 Fair | `health --json`, `status`, `audit verify`, dashboard, `policy check --explain` | No metrics endpoint; proxy logs are unstructured text on stderr |
| Test suite | 🟢 Good | 358 tests in 55 files, all passing (was 243 in 43), including multi-process policy tests | 13 pre-existing type errors in older test files (tests are not type-checked; sources are) |
| CI/CD | 🟢 Running | `.github/workflows/ci.yml`: typecheck, tests, package and dashboard builds on Ubuntu and macOS, Node 20 and 22, green on the 5.0.0 release pull request; Windows non-blocking | Make the Ubuntu/macOS jobs a required check on `main` |
| Release integrity | 🟨 Fair | — | `setup` writes an unpinned `npx -y @agent-monitor/cli` (AM-28); no SBOM or provenance |
| Documentation | 🟢 Good | Policies doc now documents matching semantics and limits; six audit documents | Earlier README claims corrected (tests, ASI04, benchmarks) |

---

## Validation performed

| Check | Command | Result |
| :--- | :--- | :--- |
| Unit, integration, adversarial, race, multi-process and benchmark tests | `npm test` (vitest) | **Passed**: 55 files, 358 tests |
| Typecheck: all package sources, `scripts/`, dashboard | `npm run typecheck` | **Passed** |
| Production build of every package | `npm run build` (`tsc --build` core, server, agent, gateway, cli) | **Passed**; new modules present in `dist/` |
| Production build of the dashboard | `npm run build:web` (Next.js static export copied into `packages/server/public`) | **Passed** |
| Fresh install, from the built `dist/` CLI with an empty `HOME` | `config init`, `setup`, `auth status`, `policy check`, `server`, `auth pair`, curl | **Passed**. Steps checked: token created as 0600 in a 0700 directory; config imported as revision 1; 401 without credentials, 200 with Bearer, 403 for a foreign origin; pairing → cookie → 403 without CSRF, 200 with it; the CLI sees the dashboard's change at revision 2; `export --force` → in sync; `auth rotate` → old token and old cookie 401, new token 200; token absent from server output. |
| Upgrade from v4.2.0 | Installation created by the `ed28af1` build (temporary worktree), then the new build | **Passed**. Migration 008 applied; the existing policy, including a rule disabled with the 4.2 CLI, kept at revision 1; an edited config file reported as drift and not applied; `policy import` and `rollback` work; the 4.2 CLI still reads the upgraded database. |
| Policy synchronization across processes | `multi-process-policy.test.ts`: real `server`, `mcp proxy` and CLI processes | **Passed** |
| Approval invalidation on policy change | Same file, plus `policy-store.test.ts` and `api-auth.test.ts` | **Passed**: via the API (409, resolved as denied) and via a direct database write (blocked by the proxy) |
| API authentication and browser-origin protections | `api-auth.test.ts` (16 tests) and headless Chrome with a throwaway profile | **Passed**: 13 browser checks (see SECURITY_ASSESSMENT.md, Verification) |
| New regression tests fail on the original code (AM-01 to AM-19) | Copied into a temporary worktree of `ed28af1` | **Confirmed** |
| Notification injection, real `osascript` | Payload run before and after the fix | Before: arbitrary command executed. After: inert, and the notification still displays. |
| Benchmarks | `npm run bench` | Recorded in [BENCHMARKS.md](BENCHMARKS.md) |
| CI workflow | `.github/workflows/ci.yml` on pull request #6 | **Passed** on Ubuntu and macOS, Node 20 and 22 ([run](https://github.com/ssarthaks/agent-monitor/actions/runs/47642579246)). The first two runs failed and were fixed: the dashboard typecheck needed core's declarations on a fresh checkout, and a throughput floor was too strict for shared runners. |
| Linux | CI only | Passed in CI; no manual run on a Linux machine |
| Windows | Non-blocking CI job | **Fails**: 12 of 358 tests (see COMPATIBILITY_MATRIX.md). Windows is not supported |
| Release checks (2026-12-06) | `npm pack` tarballs, clean install with an empty HOME | **Passed**: 51 CLI, API, auth, pairing and policy import/export smoke checks; `setup` wrap/restore against sample Claude Desktop and Cursor configs (12 checks); a real MCP session through the proxy with `@modelcontextprotocol/server-filesystem` (allow, `.env` deny, traversal deny); upgrade from data created by the published 4.2.0 and rollback to the 4.2.0 CLI |
| Real MCP clients (Claude Desktop, Cursor, …) | **Not run** | Proxy verified with real child processes and stdio, not with the client apps |

---

## Release blockers before calling it production-ready for teams

1. ~~CI~~: configured and green in v5.0.0. Remaining: make it a required check (S).
2. ~~Policy source of truth (AM-21)~~: done in v5.0.0 ([ARCHITECTURE_AUDIT.md §3.1](ARCHITECTURE_AUDIT.md#31-decision-1-policy-source-of-truth-implemented-in-v500)).
3. ~~Authenticate the API (AM-20)~~: done in v5.0.0 ([§3.2](ARCHITECTURE_AUDIT.md#32-decision-2-local-api-authentication-implemented-in-v500)).
4. **Windows:** resolve `.cmd` shims when spawning downstream servers, or mark Windows unsupported in `setup` (S–M).
5. **Persist MCP tool baselines across sessions** and enforce `UNTRUSTED` (AM-22) (M), or keep ASI04 marked Partial (done).

Non-blocking but recommended: redaction patterns (AM-25), a guarded preset (AM-24), anchored audit checkpoints (AM-23), and pinning in `setup` (AM-28).

---

## Commercial readiness (Phase 5)

### Principle

Security fixes, bypass protections and fail-closed behavior must stay in the free, MIT-licensed core. Charging for safety would undermine the trust the product depends on. A paid edition should sell **coordination, evidence and assurance** for teams, delivered as local or self-hosted software. No hosted cloud platform is needed.

### Features that would justify a paid edition

| Candidate | Why teams pay | Builds on | Effort |
| :--- | :--- | :--- | :--- |
| **Signed policy bundles and layered policy** (org rules locked, developer overrides allowed within limits) | Central security teams need a guarantee that every laptop enforces the org baseline | Decision 1, option C; `explain()` already reports which rule decided | M |
| **Attested audit evidence packs**: signed chain checkpoints, export with chain proofs, verification CLI | SOC 2 / ISO 27001 evidence of AI-agent controls; tamper evidence that survives a DB rewrite | AM-23 fix; existing SARIF export | M |
| **Authenticated, routed approvals**: interactive Slack/Teams approve or deny with approver identity in the ledger, two-person rule for overrides | Approvals become attributable, which auditors require | Webhooks exist (one-way); API auth (AM-20) | M–L |
| **MCP supply-chain registry**: allowlisted server packages and versions, pinned tool-schema baselines shared through a git repo, cross-machine rug-pull alerts | MCP supply chain is the fastest-growing agent risk | AM-22 persistence | M |
| **Fleet report**: merge evidence packs from many machines into one report (CLI, offline) | Visibility without a SaaS | Evidence packs | S–M |
| **Support, signed releases, SBOM, long-term support branch** | Procurement requirements | AM-28 | S |

### Not ready to sell today, because

- the remaining team blockers (Windows, anchored audit) are prerequisites for any team feature;
- the config and API contracts are not versioned, so paid features would sit on shifting interfaces. Add a `version` to `agent-monitor.config.json` and to the HTTP API first;
- licensing: the core is MIT. Paid features need a separate package (for example `@agent-monitor/pro`) under a commercial or source-available license, decided before any paid code is written;
- market demand for these features is a hypothesis, not something this audit can verify. Validate with design partners before building.

# Security Assessment

**Scope:** Agent Monitor v4.2.0 (`main` at `ed28af1`) plus the v5.0.0 security release: core policy engine and normalizer, `ActionInterceptor` and tools, MCP stdio proxy, server and SQLite ledger, CLI (`run`, `mcp proxy`, `server`, `setup`, `policy`, `auth`, notifications), the local HTTP/SSE API and the dashboard's authentication.
**Method:** Code review of every enforcement path, followed by executable proof-of-concept probes for each suspected issue. Each fixed finding has a regression test. Findings AM-01 to AM-19 were also confirmed to fail on `ed28af1`.
**Date:** 2026-12-05 (updated for the v5.0.0 changes: AM-20, AM-21, AM-30 to AM-40; AM-34 to AM-40 come from an independent review of the v5.0.0 changes before release; AM-41 and AM-42 were found after it and fixed in v5.0.1 on 2026-12-29)

This is an engineering assessment, not a third-party audit or a certification. Agent Monitor reduces risk from AI agent actions. It does **not** make an agent safe to run with untrusted instructions on a machine holding valuable secrets. Read [Residual risks and limitations](#residual-risks-and-limitations) before relying on it.

Related documents: [threat-model.md](threat-model.md) (STRIDE model and trust boundaries), [security.md](security.md) (control descriptions), [ARCHITECTURE_AUDIT.md](ARCHITECTURE_AUDIT.md) (structural findings), [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md).

---

## Summary

| Severity | Found | Fixed | Mitigated, residual risk documented | Open |
| :--- | ---: | ---: | ---: | ---: |
| Critical | 1 | 1 | 0 | 0 |
| High | 6 | 5 | 1 (AM-20) | 0 |
| Medium | 17 | 14 | 0 | 3 |
| Low | 17 | 10 | 0 | 7 |
| Info | 1 | 1 | 0 | 0 |

The most serious problem was **AM-01**: any agent could execute arbitrary code on the operator's Mac by requesting an action that needed approval, before any human saw the request. Desktop notifications built AppleScript (and PowerShell, on Windows) by string interpolation of the agent's command. This has been fixed and verified on macOS.

The second theme was **policy bypass through rephrasing**:
- compound commands (`npm run test && rm -rf ~` was allowed);
- shell wrappers (`bash -c`, `eval`, `VAR=`, `sudo`);
- quote splicing;
- URL-encoded paths and symlinks (`%2Eenv` returned `.env` contents);
- MCP argument shapes the normalizer did not look at.

Matching now works asymmetrically. DENY and ASK rules see every representation of an action. ALLOW rules match only the literal form and must cover every path alias.

The v5.0.0 release closes the two architectural findings that the first pass left open:
- **AM-21, policy source of truth.** The active policy in SQLite is now the only policy enforced. Every process (`mcp proxy`, `run`, `server`, dashboard) evaluates against it and reloads when its revision changes. Approvals are bound to the revision they were requested under and re-checked before execution.
- **AM-20, local API authentication.** Every API route except `/health` and the static dashboard needs a per-install token (CLI) or a paired session cookie (dashboard). State-changing requests also need a CSRF token. Browser origins are limited to the server's own origin.

Neither change protects against code running as the same OS user; see [Residual risks](#residual-risks-and-limitations).

---

## Severity scale

- **Critical**: an agent, or content it processes, can run code or exfiltrate secrets without any human decision.
- **High**: a configured security control can be bypassed, or fails open.
- **Medium**: weakens evidence, visibility or a secondary control, or needs an unusual precondition.
- **Low**: defense-in-depth, robustness or a narrow edge case.

---

## Fixed findings

| ID | Severity | Finding | Fix | Regression test |
| :--- | :--- | :--- | :--- | :--- |
| AM-01 | Critical | **Command injection through approval notifications.** `sendDesktopNotification` interpolated agent text into `osascript -e "display notification \"…\""` and into a PowerShell `-Command` string. The payload `git push origin main\" & (do shell script …) --` created a file on macOS as soon as approval was requested. | Untrusted text travels only as data: AppleScript `on run argv`, the PowerShell script reads environment variables, `notify-send --`. All text goes through `sanitizeForDisplay`. Slack/Discord payloads escape markup and disable mentions. | `packages/cli/test/notify-injection.test.ts` |
| AM-02 | High | **Compound commands rode ALLOW prefix rules.** `npm run test && rm -rf ~` matched `allow-npm-run` (`npm run *`) and was allowed. | A quote-aware splitter (`policy/command.ts`) evaluates every simple command and the most restrictive decision wins. Command or process substitution escalates ALLOW to ASK. | `packages/core/test/policy-compound-commands.test.ts` |
| AM-03 | High | **Wrappers evaded DENY/ASK, and `sudo` inherited ALLOW.** `bash -c 'rm -rf /'`, `FOO=1 git push`, `/usr/bin/git push`, `eval '…'`, `xargs rm -rf` and `r''m -rf ~` escaped their rules. `sudo npm test` matched `allow-npm-test`. | Restrictive-any / permissive-all matching (`RuleMatchMode`). DENY/ASK rules match unwrapped, dequoted and basename forms. ALLOW rules match only the literal command, and prefix globs respect token boundaries. | same file |
| AM-04 | High | **Path aliases evaded path rules.** `%2Eenv` and a symlink pointing to `.env` returned the file's contents. The MCP proxy evaluated argv-style commands as the bare binary, never checked `move_file.source`, and always denied `read_multiple_files`. | `extractTargetPaths` covers every path-like argument, each one is contained, and `computePolicyPathAliases` supplies the raw, decoded, absolute and realpath forms. DENY matches any alias; ALLOW must match all of them. | `packages/gateway/test/mcp-normalization-hardening.test.ts` |
| AM-05 | High | **An invalid policy config failed open.** `mcp proxy` logged a warning and continued with the built-in defaults, discarding the user's stricter rules. | It now refuses to start and exits with code 1. | `packages/cli/test/mcp-proxy-startup.test.ts` |
| AM-06 | High | **Command timeouts did not terminate.** A child that ignored SIGTERM, or a background job holding the pipe open, hung `run_command` indefinitely. | The child runs in its own process group. On timeout the whole group gets SIGTERM, then SIGKILL after 1 s. Groups still running when Agent Monitor exits are reaped. | `packages/agent/test/process-exec-timeout.test.ts` |
| AM-07 | Medium | **The audit chain forked across writers.** When an approval was resolved by the dashboard or terminal while the interceptor was writing, both writers got the same sequence number, and `audit verify` then reported tampering ("Sequence monotonicity violation"). | `insertEvent` assigns sequence, `prevHash` and hash from the database inside a `BEGIN IMMEDIATE` transaction and ignores caller-supplied values. | `packages/server/test/server-hardening.test.ts` |
| AM-08 | Medium | **Secrets reached live subscribers.** The SSE bus published the raw event rather than the redacted copy that had been stored, and approval parameters were stored unredacted. | Every route publishes the stored (redacted) event, and approval parameters are redacted before storage. | same file |
| AM-09 | Medium | **DNS rebinding against the local API.** The API had no `Host` validation; it includes approve, resume and kill endpoints. | Requests with a non-loopback `Host` (other than the bound host) get 421. The request body is capped at 10 MB and buffering stops when the cap is exceeded. | same file |
| AM-10 | Medium | **Approval prompt spoofing.** ANSI escapes, `\r` and bidi overrides in a command could make the terminal prompt show a different command from the one that would run. | `sanitizeForDisplay` renders control and invisible characters visibly in the prompt, notifications and webhooks. | `notify-injection.test.ts` |
| AM-11 | Medium | **Post-approval blocks were not audited.** Failures on expiry, policy-version change, context-hash mismatch or quarantine threw an exception but recorded no event. | Each such failure emits `action.blocked`, tagged `post-approval-revalidation`, in both the interceptor and the proxy. | `packages/agent/test/post-approval-audit.test.ts` |
| AM-12 | Medium | **Incidents were never created from real sessions.** Auto-escalation ran only on the HTTP ingestion route, so `run` and `mcp proxy` never created incidents. The native runtime's leak flag (`SECRET_LEAK_REDACTED`) was also not recognized. | Escalation moved to `server/src/incidents.ts` and is called by every sink and by the kill route. | `server-hardening.test.ts` |
| AM-13 | Medium | **An approved action could run after the client gave up.** A pending approval survived `notifications/cancelled`, for example after the client's request timeout. | The proxy denies the approval (`resolvedBy: client-cancelled`), records `action.blocked` and suppresses the response, as the MCP spec requires. | `packages/gateway/test/mcp-cancellation.test.ts` |
| AM-14 | Medium | **Defaults contradicted the README.** File tools were denied `.env`, but `cat .env` through the shell was allowed. The agent could also read or modify the audit database and the policy file through its own file tools. | New default rules: `ask-shell-env-access`, `ask-shell-ssh-access`, `deny-monitor-state`, `ask-shell-monitor-state`, `ask-policy-config-write`, `ask-policy-config-delete`. These rules only add restrictions. | `policy-compound-commands.test.ts` |
| AM-15 | Low | **Home-directory patterns were broken.** User rules with `~/…` never matched the real home directory, while a hard-coded hack made any `~` pattern match any path containing `.ssh`. | `~` expands to `os.homedir()`. In DENY/ASK rules, `~/<dir>/**` also matches any `/<dir>/` path segment. | same file |
| AM-16 | Low | **`disableRule` mutated shared defaults**, so disabling a rule in one engine disabled it in every engine in the process. | Rules are cloned per engine. | same file |
| AM-17 | Low | **Fragile MCP proxy lifecycle.** The proxy crashed when started with cwd `/` (`mkdir /.agent-monitor`), outlived a dead downstream server, ignored client EOF, and every `npx` server shared the source id `mcp:npx`, so quarantining one quarantined all of them. | Falls back to per-user storage (mode 0700), propagates the downstream exit code, shuts down on EOF, and `setup` passes `--server-name` (older wraps are upgraded in place). | `mcp-proxy-startup.test.ts`, `setup.test.ts` |
| AM-18 | Low | **Duplicate event POSTs failed.** A repeated POST from `run` hit a primary-key conflict, so the dashboard missed the live update. | Ingestion is idempotent: it returns 200 with `duplicate: true` and republishes the stored copy. | `server-hardening.test.ts` |
| AM-19 | Low | **`health` misreported.** It always showed migration version 0 and looked only in `<workspace>/.agent-monitor`, ignoring global or fallback storage. | Fixed. The lookup is read-only and creates no directories. | `migrations.test.ts`, `storage.test.ts` |
| AM-20 | High (architectural) | **Unauthenticated local API.** Any local process, any other OS user who could reach the loopback port, and any page served from a `localhost` origin on any port could approve, resume, kill or change policy. | **Mitigated (v5.0.0).** A per-install token (32 random bytes) lives in `~/.agent-monitor/auth-token` (file 0600, directory 0700). Every API route except `/health` and the static dashboard needs it as a Bearer token, or a dashboard session. The dashboard pairs with a single-use, 10-minute code and receives an HttpOnly, SameSite=Strict cookie named per port. State-changing cookie requests need an `X-CSRF-Token` that is returned only at pairing. Only the server's own origin and explicitly configured origins are accepted; `Origin: null` is rejected, as are `Sec-Fetch-Site: cross-site` requests and same-site requests without an allowed Origin. Sessions are stored hashed and bound to the token, so `auth rotate` revokes them all. **Residual:** same-user processes can read the token file (see Residual risks). | `packages/server/test/api-auth.test.ts`; real-browser check in [Verification](#verification) |
| AM-21 | Medium | **Policy source of truth was ambiguous.** `MonitorServer` replaced the passed engine's rules with the database's active version, while `run` and `mcp proxy` loaded `agent-monitor.config.json`. `PolicyEngine.setVersion` was never called in production, so the post-approval "policy version changed" check only worked within one process: a policy change made in the dashboard did not reach a running proxy, and a stale approval could still execute there. | SQLite is the single source of truth. A global `policy_state.revision` is incremented in the same `BEGIN IMMEDIATE` transaction as every activation, with optional compare-and-set (`expectedRevision`, HTTP 409 on conflict). Every process evaluates through `SyncedPolicyEngine`, which reloads when the revision changes (one indexed read, about 2.5 µs per decision). The config file is imported only when no policy exists, and drift is reported but never applied silently. Approvals record the revision; the API refuses to approve a request from an older revision (resolving it as denied), and the interceptor and proxy re-check before execution. | `packages/server/test/policy-store.test.ts`, `packages/cli/test/multi-process-policy.test.ts` |
| AM-30 | Info | **No CI.** No workflow ran tests on pull requests. | `.github/workflows/ci.yml` runs typecheck, tests and both production builds on Ubuntu and macOS with Node 20 and 22, plus a non-blocking Windows job. First green run on the 5.0.0 release pull request ([run](https://github.com/ssarthaks/agent-monitor/actions/runs/47642579246)); the Windows job fails as documented in AM-29. | — |
| AM-31 | Low | **A user rule could not replace a built-in rule with the same id.** `PolicyEngine` appended every built-in rule after the user's, so `{"id": "ask-git-push", "enabled": false, …}` in the config left the original enabled. Found while testing export: `policy export` followed by `policy import` would have silently re-enabled a rule the operator had disabled. | A user rule with a built-in id now replaces that rule, in both `PolicyEngine` and the stored-policy composition (`composeStoredRules`). | `policy-store.test.ts` (export/import round trip) |
| AM-32 | Medium | **Approval bound to a revision read after evaluation.** The interceptor and proxy read `getVersion()` when creating the approval, not the revision the ASK decision was made under. A policy change in between would bind the approval to the newer revision, and the post-approval check would pass. | `PolicyEvaluation.policyVersion` records the revision used for each decision, and approvals bind to it. | `policy-store.test.ts`, `multi-process-policy.test.ts` |
| AM-34 | Medium | **Open event streams outlived their credentials** (found in review of the v5.0.0 changes, never released). `/events/stream` checked authentication once, when the stream opened. After `auth rotate`, logout or session expiry, a stream that was already open kept delivering events, including action parameters. | The stream re-authenticates before every event and every 5 seconds, and ends with an `auth.revoked` event when that fails. | `api-auth.test.ts` (rotation and logout, cookie and Bearer streams; both tests fail without the fix) |
| AM-35 | Medium | **The CLI sent the token to whatever listened on the API port** (review of v5.0.0, never released). Another OS user could bind port 4040 while Agent Monitor was not running and collect the token the next time `auth pair`, `kill`, `tools`, `security` or `run` contacted it. | Before each request that carries the token, the CLI sends a random nonce to `GET /auth/server-proof` and requires `HMAC(token, port + nonce)` for the port it connected to. A squatter cannot compute it, and relaying the challenge to a real server on another port yields a proof for the wrong port. Otherwise the CLI refuses to send the token. | `cli/test/api-client.test.ts` (squatter, relay, non-Agent-Monitor server) |
| AM-36 | Low | **Concurrent first starts could fail on an empty token file** (review of v5.0.0). The process that lost the `O_EXCL` race could read the file before the winner had written it. | The token is written to a private temp file and `link()`ed into place, so the file is never visible while empty. | `api-auth.test.ts` (6 concurrent processes get the same token) |
| AM-37 | Low | **Token directory ownership not checked on creation** (review of v5.0.0). If another user pre-created `AGENT_MONITOR_HOME` (under a shared parent), recursive `mkdir` succeeded silently. That user could not read the 0600 file but could delete it. | Ownership is verified after `mkdir` too; a directory owned by another user is refused. | Code review |
| AM-38 | Low | **401 responses revealed the token file path** (review of v5.0.0), and with it the home directory and user name, to unauthenticated callers when the file was missing. | Unauthenticated responses use a generic message; `agent-monitor auth status` shows the details locally. | `api-auth.test.ts` |
| AM-33 | Low | **More than one active policy version was possible.** Activation cleared and set `is_active` without a schema constraint, so concurrent activations from two processes could leave two active rows. | Migration 008 keeps the newest active row and adds a partial unique index allowing at most one active version. | `policy-store.test.ts` (upgrade test) |
| AM-41 | Medium | **Responses that matched no pending request skipped inspection** (present in v5.0.0, fixed in v5.0.1). The proxy forwarded them unchanged, so a server that answered after the request timeout, answered twice or returned the id as another type could deliver a result with no redaction, size limit or audit event. | Such responses are never forwarded. Late results are inspected and recorded as `action.completed` (context is kept for the last 100 timed-out requests). Malformed frames are dropped. Requests and notifications from the server still pass. | `mcp-uncorrelated-responses.test.ts` |
| AM-42 | Medium | **JSON-RPC errors skipped inspection** (present in v5.0.0, fixed in v5.0.1). Only `result` was inspected. A secret in the message or data of an `error` reached the client unredacted, raised no incident, and the action was recorded as completed without the error. | Errors of `tools/call` and `resources/read` are redacted and limited in size, recorded as `action.failed`, and raise an incident when they contain a secret. | `mcp-error-responses.test.ts` |

---

## Open findings

| ID | Severity | Finding | Recommendation |
| :--- | :--- | :--- | :--- |
| AM-22 | Medium | **Rug-pull detection works only within a session.** Tool-schema fingerprints are compared inside one proxy process. The proxy never persists `toolSchemaFingerprint`, and the repository's `UNTRUSTED` / `retrustRequired` state is never enforced. A server that changes its tools between sessions is not detected. | Persist per-source tool baselines (a new migration), enforce `UNTRUSTED` by routing calls from that source to ASK, and add `mcp trust` to re-baseline. The README's OWASP ASI04 row is now marked Partial. |
| AM-23 | Medium | **The hash chain is unkeyed SHA-256.** It detects accidental corruption and naive edits, but anyone with write access to the database can recompute the entire chain or truncate its tail undetected. | Export or anchor the chain head periodically (`audit verify --export-head`, or a signed checkpoint), or HMAC events with a key the agent cannot read. Document the chain as tamper-evident against casual modification only. |
| AM-24 | Medium | **Default decision is ALLOW.** Commands no rule matches run unattended: `python -c …`, `node -e …`, `find ~ -delete`, `git -C . push`. The `soc2` preset also defaults to ALLOW; only `strict` defaults to DENY. | Offer a "guarded" preset with ALLOW for known-safe development commands and ASK for every other `process.exec`. Changing the global default is a breaking behavior change and needs a product decision. |
| AM-25 | Low | **Redaction coverage gaps.** Google API keys (`AIza…`), npm tokens (`npm_…`) and Hugging Face tokens (`hf_…`) are not redacted, and Anthropic keys are labelled `OPENAI`. | Add the patterns and labels, with tests. |
| AM-26 | Low | **`agentId`-scoped ALLOW rules apply to every agent** when the evaluation context has no `agentId`. | Treat a missing `agentId` as "does not match" for ALLOW rules (restrictive for DENY/ASK). |
| AM-27 | Low | **`isServerAlreadyWrapped` uses substring checks**, so a server whose arguments merely mention `agent-monitor` is treated as already wrapped and left unprotected. | Check the exact `mcp proxy` argv shape. |
| AM-28 | Low | **`setup` writes an unpinned `npx -y @agent-monitor/cli`**, so every client launch may fetch a newer published version. | Trade-off: pinning protects against a compromised future release but freezes users on old security fixes. Recommended: pin to the installed version and have `setup --upgrade` re-pin. |
| AM-39 | Low | **Pairing lockout is global.** Ten wrong pairing codes from any client lock pairing for 15 minutes and discard outstanding codes. A local process (or the LAN, if bound to `0.0.0.0`) can therefore keep pairing unavailable. Browsers cannot, because the Origin check rejects them first. Existing sessions and the CLI are unaffected. | The 10-character code (about 49.5 bits) makes online guessing infeasible even with a much higher limit. Replace the global lockout with a rate limit that does not discard valid codes. |
| AM-40 | Low | **`/health` runs `PRAGMA integrity_check` and `quick_check` on every request**, unauthenticated and without the `Sec-Fetch-Site` check (pre-existing). Repeated requests, including cross-site `<img>` loads, can cost CPU on large databases. | Cache the integrity result for a short period, or run the full check only from `agent-monitor health`. |
| AM-29 | Low | **Windows is unverified.** The notification fix was verified by reading the code only. The proxy spawns the downstream command without a shell, so `npx`-based servers (`npx.cmd`) are expected to fail to start on Windows. | Test on Windows CI. Resolve `.cmd` shims explicitly instead of enabling `shell: true`. |

---

## Residual risks and limitations

These are inherent to the design and are not expected to be "fixed":

1. **Command rules are pattern matching over shell text, not a sandbox.** They cannot know what an interpreter, a script file or a variable expansion will do. The asymmetric matching makes rephrasing *harder*, not impossible. The probe set used for this assessment, with today's results:
   - correctly caught: `eval`, `xargs`, quote splicing, wrappers, compound commands, `$HOME/.ssh`;
   - still allowed by the default ALLOW: `python -c`, `find -delete`, `git -C . push`.
2. **Agent Monitor governs only the actions routed through it**: the native runtime's tools and wrapped MCP servers. A client's built-in tools (for example an IDE agent's own terminal or file editing) do not pass through the MCP proxy.
3. **Human approval is only as good as the approver.** Agent text is now rendered verbatim and safely, but long or obfuscated commands still demand attention. The risk score and the per-command breakdown are aids, not guarantees.
4. **Same-user processes and database write access** (AM-20, AM-23) are outside what a local, unprivileged tool can fully defend against. API authentication protects against web pages, DNS rebinding and other OS users. It does **not** protect against code running as the same OS user, which can:
   - read `~/.agent-monitor/auth-token` (file permissions only stop other users);
   - open the SQLite database directly to approve requests, change the policy or rewrite events (the post-approval revision check then still applies, but a direct writer can also bump or reset it);
   - attach a debugger to, or read the memory of, a running Agent Monitor process.

   The default rules make an agent's own tools DENY file access to `.agent-monitor/**` (which includes the token file) and ASK before shell commands that reference it. But an agent that can run arbitrary code unattended is outside this boundary. Use OS-level isolation for untrusted agents: a separate OS user, a container or VM, or the macOS sandbox.
5. **Cookies are not isolated by port.** The session cookie name includes the port, and SameSite=Strict does not block another `localhost` port, because browsers treat it as same-site. A malicious server on another local port can therefore receive the cookie only for requests the browser sends to *that* server. It still cannot use the cookie against Agent Monitor: browser requests from its pages are rejected by the Origin and `Sec-Fetch-Site` checks, and changes also need the CSRF token, which is never sent automatically. A non-browser local process does not need the cookie anyway (item 4).
6. **The pairing code is shown on the terminal** that runs `agent-monitor server` or `run` (interactive terminals only) or `auth pair`. It is single use, valid for 10 minutes, and pairing locks for 15 minutes after 10 wrong codes (which a local process can trigger on purpose; see AM-39). Anyone who can read that terminal can pair a browser in that window.
7. **The CSRF token is kept in the dashboard origin's `localStorage`.** Script running in the dashboard origin (XSS in the dashboard) could read it. The dashboard renders agent data as text through React, and no XSS is known, but this is the trade-off of a cookie-plus-header design without server-rendered pages.
8. **Redaction is pattern-based.** Unknown secret formats, encoded secrets and secrets split across outputs pass through.

---

## Verification

- Full suite: `npm test`, 55 files and 358 tests, all passing (baseline at `ed28af1`: 43 files and 243 tests).
- Independent review: a separate review pass over the v5.0.0 security changes reported AM-34 to AM-40, reproducing the confirmed ones with probes. AM-34 to AM-38 are fixed with regression tests; AM-39 and AM-40 are open.
- The AM-01 to AM-19 regression tests were run against an unmodified checkout of `ed28af1` in a temporary worktree, and every one failed there.
- AM-20, in a real browser: headless Chrome (throwaway profile) against the built `server` and dashboard. Checks (all passed):
  - an unpaired dashboard shows the pairing prompt and gets 401;
  - after pairing, the cookie is HttpOnly and SameSite=Strict, invisible to `document.cookie`, and the token appears nowhere in page storage or HTML;
  - a mutation without the CSRF header returns 403; with it, 200;
  - the live SSE stream authenticates with the cookie;
  - a page on another `localhost` port can neither read the API, nor change the policy, nor load an API URL as an image.
- AM-21: separate `server`, `mcp proxy` and one-shot CLI processes sharing one database (`multi-process-policy.test.ts`):
  - a `policy disable` in one process changes the proxy's next decision and is visible through the API;
  - a pending approval cannot be approved after a policy change, whether through the API or by writing the approval straight to the database;
  - editing the config file changes nothing until `policy import`.
- Upgrade: a v4.2.0 installation created with the `ed28af1` build was upgraded with the new build. Checks:
  - the active policy, including a rule disabled with the 4.2 CLI, was kept at revision 1;
  - an edited config file was reported as drift and not applied;
  - `policy import` and `policy rollback` then worked;
  - the v4.2.0 CLI could still read the upgraded database.
- AM-01 was reproduced on macOS 27.2 with a real `osascript` (a marker file was created) and re-run after the fix (no file). The argv-based notification still displays correctly.
- Probes for AM-02/03/04/14 were run through `PolicyEngine` and `agent-monitor policy check --json`. Their outputs are recorded in the tests.

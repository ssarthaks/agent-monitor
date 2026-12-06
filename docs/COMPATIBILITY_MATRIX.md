# Compatibility Matrix

Status for v5.0.0 (released 2026-12-06; assessed 2026-12-05, release checks 2026-12-06). Every row says *how* its status is known:

- ✅ **Tested**: covered by an automated test in this repository, or exercised end-to-end during the audit.
- 🟢 **Implemented**: code path exists and was reviewed, but not run against the real product in this audit.
- 🟨 **Partial / manual**: works with manual configuration or with known gaps.
- ❌ **Not supported** or expected to fail.
- ❔ **Unverified**.

Before relying on a 🟢 or ❔ row, run `agent-monitor setup --dry-run --validate`. It starts each wrapped server and checks that it answers `initialize`.

---

## MCP clients

| Client | Auto-setup (`setup`) | Config file `setup` edits | Manual wrapping | Status | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Claude Desktop | `--claude` | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows `%APPDATA%\Claude\claude_desktop_config.json`; Linux `~/.config/Claude/claude_desktop_config.json` | ✅ | 🟢 | Paths and the `mcpServers` format were reviewed; wrap, unwrap and restore are covered by `setup.test.ts` against fixture files. Not launched against the real app in this audit. |
| Cursor | `--cursor` | `~/.cursor/mcp.json`, then workspace `.cursor/mcp.json` (an additional `globalStorage/cursor.mcp/mcp.json` candidate is checked first) | ✅ | 🟢 | `~/.cursor/mcp.json` and the workspace file are Cursor's documented locations. The `globalStorage` candidate is unverified. |
| Windsurf | `--windsurf` | `~/.codeium/windsurf/mcp_config.json` | ✅ | 🟢 | |
| Roo Code (VS Code extension) | `--roo` | VS Code `globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json`, then workspace `.roo/mcp.json` | ✅ | 🟢 | Workspace detection is covered by `setup.test.ts`. |
| VS Code built-in MCP (`.vscode/mcp.json`, `servers` key) | ❌ | — | 🟨 | 🟨 | `setup` does not read the `servers` key. Wrap manually: set `"command": "npx"` and `"args": ["-y", "@agent-monitor/cli", "mcp", "proxy", "--server-name", "<name>", "--", <original command and args>]`. |
| Claude Code (`.mcp.json`, `claude mcp add`) | ❌ | — | 🟨 | 🟨 | Same manual wrapping. Claude Code's built-in Bash/Edit tools do **not** pass through the proxy. Only MCP servers are governed. |
| Cline, Continue, Zed, other stdio MCP clients | ❌ | — | 🟨 | ❔ | Any client that launches a stdio command can launch the proxy. |
| Remote MCP servers (Streamable HTTP / SSE `url` entries) | skipped | — | ❌ | ❌ | `setup` leaves `url` entries untouched and reports them as "remote server, not wrapped". There is no HTTP proxy mode. |

**Built-in tools are not governed.** For IDE agents (Cursor, Windsurf, Claude Code, Roo), the agent's own terminal and file-editing tools run inside the client, not through MCP, so Agent Monitor never sees them. Only `agent-monitor run` (native runtime) governs every tool.

## MCP protocol coverage (stdio proxy)

| Feature | Handling | Status |
| :--- | :--- | :--- |
| Newline-delimited JSON-RPC framing, 10 MB frame cap | Byte-buffer parser | ✅ `jsonrpc.test.ts`, `fuzz-jsonrpc.test.ts` |
| JSON-RPC batches (client→server and server→client) | Each item handled; empty batch rejected | ✅ |
| `tools/call` | Full pipeline: kill switch, quarantine, rate limit, normalization, containment of every path argument, risk, policy, approval, revalidation, execution, redaction, audit | ✅ `mcp-proxy.test.ts`, `mcp-normalization-hardening.test.ts` |
| `resources/read` | Same pipeline for `file://` and other URIs | ✅ `mcp-v4-features.test.ts` |
| `tools/list` | Forwarded; tool schemas fingerprinted for in-session rug-pull detection | ✅ in-session; baselines are not persisted across sessions (AM-22) |
| `notifications/cancelled` (client→server) | Denies a pending approval for that request, suppresses the response, forwards the notification | ✅ `mcp-cancellation.test.ts` |
| Client EOF | Ends the downstream's stdin, force-stops after 2 s | ✅ `mcp-proxy-startup.test.ts` |
| Downstream exit | Proxy exits with the downstream's exit code | ✅ same |
| `prompts/*`, `resources/list`, `completion/*`, `logging/*`, `ping` | Forwarded unchanged. Prompt content is not inspected. | 🟢 |
| Server→client requests (`sampling/createMessage`, `roots/list`, `elicitation/create`) | Forwarded to the client, and the client's responses forwarded back, unchanged | 🟢 not covered by a dedicated test |
| Protocol version negotiation | Transparent: the proxy does not alter `initialize` | 🟢 |

## Platforms

| Platform | Status | Evidence and known gaps |
| :--- | :--- | :--- |
| macOS (arm64) | ✅ | Full test suite (55 files, 358 tests), typecheck, both production builds and benchmarks run on macOS 27.2 / Node 24.12. Also verified there: the AppleScript notification fix with a real `osascript`, and the v5.0.0 dashboard pairing in headless Chrome. |
| Linux | ❔ | All code paths are POSIX (process groups, `notify-send --`, file modes 0600/0700). The new CI workflow runs Ubuntu with Node 20 and 22, but **it has not run yet**. Linux stays unverified until a green run. |
| Windows | ❔ / ❌ for npx servers | The notification fix (PowerShell reads environment variables) was verified by reading the code only. On timeout, `run_command` kills only the direct child (`cmd.exe`): Windows has no POSIX process groups and `taskkill /T` is not used, so grandchildren may survive. The proxy spawns the downstream command without a shell, so `npx`-based servers (`npx.cmd`) are **expected to fail to start** (AM-29). The API token file relies on POSIX modes: on Windows, `chmod` is a no-op and the file inherits the directory's ACL. The CI workflow has a non-blocking Windows job that has not run yet. |

## Runtime

| Component | Requirement | Notes |
| :--- | :--- | :--- |
| Node.js | Tested on 24.12. `@types/node` targets 20. | `engines.node >= 20` is declared in every package. CI is configured for 20 and 22 (not yet run). |
| better-sqlite3 | Native module; needs a prebuilt binary or build tools | npm 11 may block install scripts; `npm rebuild better-sqlite3` fixes a missing binary. |
| API token | `~/.agent-monitor/auth-token` (file 0600, directory 0700) | Shared by every workspace for one OS user. Override the directory with `AGENT_MONITOR_HOME`, which must then be the same for the server and the CLI. |
| Storage | `<workspace>/.agent-monitor/` (mode 0700) | Falls back to `~/.agent-monitor/workspaces/<hash>/` when the workspace is `/` or not writable (typical when an MCP client starts servers with cwd `/`), or when `AGENT_MONITOR_GLOBAL_STORAGE=1`. |

## Native runtime (`agent-monitor run`) providers

| Provider | Status |
| :--- | :--- |
| DeepSeek, OpenAI, Anthropic, Gemini, OpenRouter, Ollama | 🟢 implemented in `packages/agent/src/llm/client.ts`. Not exercised against live APIs in this audit; no API keys were used. |

## SDK / custom runtimes

| Integration | Status | Notes |
| :--- | :--- | :--- |
| `ActionInterceptor` from `@agent-monitor/agent` | ✅ | Register `ToolDefinition`s and call `invoke`. All stages apply, including `targetPaths` aliases. |
| `PolicyEngine.evaluate` / `explain` from `@agent-monitor/core` | ✅ | Pure; no I/O. Callers that bypass `ActionInterceptor` must supply `targetPaths` themselves to get alias-aware path matching. |
| HTTP ingestion (`POST /sessions/:id/events`) | ✅ | Idempotent by event id. Events are redacted and re-chained by the server, and caller-supplied `sequence` and `hash` values are ignored. **Since v5.0.0 it needs `Authorization: Bearer <token>`.** |
| Local HTTP API (any route except `/health`) | ✅ | **Breaking in v5.0.0:** needs the Bearer token or a paired dashboard session. Browser callers must be the server's own origin or listed in `AGENT_MONITOR_ALLOWED_ORIGINS`. See [security.md](security.md#d-local-api-authentication). |
| `MonitorServer` embedding | ✅ | Without `auth`, a random token valid only for that process is used (`getAuthToken()`). A plain `PolicyEngine` passed in is kept in step with changes made through that server. Pass a `SyncedPolicyEngine` (from `initializePolicy`) to follow changes made by other processes. |

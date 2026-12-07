# Troubleshooting Guide

Common problems and how to fix them. Start with `agent-monitor health`: it checks the database, the policy file, the API token and the server, and most of its warnings say what to run next.

If nothing here helps, [open a bug report](https://github.com/ssarthaks/agent-monitor/issues/new/choose) with the output of `agent-monitor --version`, `node --version` and `agent-monitor health --json` (remove anything private first).

- [Installation](#installation)
- [Dashboard and API authentication](#dashboard-and-api-authentication)
- [Policies](#policies)
- [MCP clients and the proxy](#mcp-clients-and-the-proxy)
- [Runtime](#runtime)

---

## Installation

### `agent-monitor: command not found`

npm's global `bin` directory is not on your `PATH`. Find it with `npm prefix -g` (the binary is in its `bin/` subdirectory) and add that directory to `PATH`, or run commands with `npx @agent-monitor/cli <command>`.

### `npm warn EBADENGINE` or syntax errors on start

Agent Monitor needs Node.js 20 or newer. Check with `node --version` and upgrade Node.

### `Could not locate the bindings file` or `NODE_MODULE_VERSION` mismatch (better-sqlite3)

`better-sqlite3` is a native module, built for one Node.js version. This error means its binary is missing (the install step did not run or failed) or was built for a different Node version (you switched Node versions after installing).

1. Reinstall with the Node version you use now: `npm install -g @agent-monitor/cli`.
2. If npm warned that install scripts were not run, allow `better-sqlite3`'s install script using the command npm suggests (npm 11: `npm install-scripts approve better-sqlite3`), then reinstall.
3. If no prebuilt binary exists for your platform, npm compiles one. Install a C++ toolchain first: Xcode Command Line Tools (`xcode-select --install`) on macOS, `build-essential` and `python3` on Debian/Ubuntu.

### `npx @agent-monitor/cli` runs an older version

npx can reuse a cached copy. Ask for the version explicitly: `npx @agent-monitor/cli@latest --version`.

---

## Dashboard and API authentication

Since 5.0.0 the local API requires credentials. The CLI handles this itself; browsers pair once; scripts send a Bearer token. Background: [security.md](security.md#d-local-api-authentication).

### The dashboard asks for a pairing code

Expected on the first visit from each browser. Run `agent-monitor auth pair` and enter the code. Codes are single use and expire after 10 minutes. A paired browser stays signed in for 7 days, until you sign out, or until the token is rotated.

### "Invalid or expired pairing code"

Get a new one with `agent-monitor auth pair`. The code must come from the server you are looking at: if you run the dashboard on another port, pass it, as in `agent-monitor auth pair --port 4050`.

### "Too many failed pairing attempts" (HTTP 429)

After 10 failed attempts within 15 minutes, the server refuses pairing for 15 minutes and discards outstanding codes. Wait, or restart the process that serves the dashboard, then run `agent-monitor auth pair` again.

### `auth pair`: "No Agent Monitor server is reachable"

Nothing is listening on that port. Start a server with `agent-monitor server`, or check which port your proxy uses (it prints `Monitor Server running at ...` to the MCP client's log).

### CLI commands fail with 401, or refuse to talk to the server

The CLI and the server must use the same API token, `~/.agent-monitor/auth-token`.

- Run `agent-monitor auth status`. It shows the token file, its permissions and a fingerprint (never the token).
- If `AGENT_MONITOR_HOME` is set, it must be the same for the server, the proxies and the CLI.
- The 5.0 CLI only sends the token to a server that proves it holds the same token. A 4.2.0 server that is still running cannot do that: stop it and start the 5.0 one.
- The token file is missing or corrupt: `agent-monitor auth rotate` creates a new one. This signs out paired dashboards, and running servers pick up the new token.

### My script gets 401 from the API

Send the token as a Bearer header, and keep it out of logs:

```bash
curl -H "Authorization: Bearer $(cat ~/.agent-monitor/auth-token)" http://127.0.0.1:4040/sessions
```

`/health` and the dashboard's static files are the only routes that work without credentials.

### 403 "Origin not allowed" or "Missing or invalid CSRF token"

Browser requests are accepted only from the server's own origin. If you develop the dashboard on another port, allow it explicitly: `AGENT_MONITOR_ALLOWED_ORIGINS=http://localhost:3000 agent-monitor server`. Browser requests that change data also need the `X-CSRF-Token` header that the dashboard receives when it pairs.

### "refusing to store the API token there" / "owned by another user"

The token file or `~/.agent-monitor` belongs to another OS user (for example after running Agent Monitor with `sudo`). Fix the owner (`sudo chown -R "$USER" ~/.agent-monitor`), or point `AGENT_MONITOR_HOME` at a directory you own.

---

## Policies

### I edited `agent-monitor.config.json` and nothing changed

Expected since 5.0.0. The active policy lives in the database; the file is imported automatically only when the database has no policy yet. `agent-monitor health` reports `Policy File: differs`. Apply the file with:

```bash
agent-monitor policy import --dry-run   # preview
agent-monitor policy import
```

Or keep the active policy and update the file: `agent-monitor policy export --force` (a backup of the old file is kept).

### `policy export` refuses to overwrite the file

The file differs from the active policy, so overwriting it would lose edits. Check with `agent-monitor policy import --dry-run`, then choose `policy import` (the file wins) or `policy export --force` (the database wins).

### Approving a request fails with HTTP 409

The policy changed after the request was made. Requests are bound to the policy revision they were made under, so the old request is resolved as denied. The agent has to request the action again.

### `policy check` and the proxy disagree

They may be using different databases. Every command prints or accepts the database it uses (`--db`, `--workspace`). Run `agent-monitor policy check` from the same directory the proxy uses as its workspace; see the next section.

---

## MCP clients and the proxy

### The dashboard does not show my MCP client's activity

The dashboard shows one database: the one belonging to the process that serves it.

- MCP clients usually start servers from `/` or your home directory. Without `--workspace`, the proxy stores data in `~/.agent-monitor/workspaces/<hash>/`, not in your project. Add `"--workspace", "/path/to/project"` before the `--` in each wrapped entry ([getting-started.md](getting-started.md#recommended-scope-each-server-to-your-project)).
- The first proxy to start serves the dashboard on port 4040. If you also start `agent-monitor server`, whichever process starts first gets the port. Proxies started later log `Background HTTP server port busy ... Continuing in headless proxy mode` and keep enforcing and recording; their data appears in the dashboard only if they use the same database.

### A wrapped MCP server does not start

1. Run `agent-monitor setup --auto --dry-run --validate`. It starts each server and checks the MCP `initialize` handshake.
2. Check the MCP client's log. The proxy writes `[Agent Monitor] ...` lines to stderr, which clients capture.
3. Run the original command (everything after `--`) on its own to confirm the server itself works.
4. On Windows, `npx`-based servers are expected to fail through the proxy ([AM-29](SECURITY_ASSESSMENT.md#open-findings)). Windows is not supported yet.

### Undo `setup`

`agent-monitor setup --auto --restore` restores each client config from its backup. Backups are also kept next to each config file as `<file>.bak.<timestamp>`.

### "workspace root is '/', so workspace containment covers the entire filesystem"

The proxy was started without `--workspace` from `/`. Add `--workspace /path/to/project` to the wrapped entry so file access outside the project is denied.

---

## Runtime

### Missing provider API key (`agent-monitor run`)

`agent-monitor run` needs an API key for the selected provider. Pass `--api-key`, or export the provider's environment variable (for example `DEEPSEEK_API_KEY`). `policy check`, `server`, `setup` and `mcp proxy` need no API key.

### Port already in use (`EADDRINUSE`)

```text
Error: listen EADDRINUSE: address already in use 127.0.0.1:4040
```

Another Agent Monitor process (often a proxy started by your MCP client) or another program is using port 4040. Find it with `lsof -i :4040`. Use the dashboard it already serves, or choose another port:

```bash
agent-monitor server --port 4050
agent-monitor run --task "..." --port 4050
```

### Approval prompt closes immediately or is auto-denied

Standard input is not an interactive terminal (for example in a task runner or a pipe), so the terminal prompt cannot be answered. Run in an interactive terminal, or approve in the dashboard. In CI, `agent-monitor run --headless` denies every approval gate on purpose.

### `SqliteError: database is locked` (`SQLITE_BUSY`)

Agent Monitor uses SQLite WAL mode, so its own processes can share the database. This error usually means an external tool (for example DB Browser for SQLite) holds a write transaction on `.agent-monitor/data.db`. Close it.

### Path outside the workspace denied (`deny-outside-workspace`)

```text
Security Violation: Action 'file.read' was blocked by policy: File operations outside the designated workspace root are prohibited.
```

The agent tried to access a path that resolves outside the workspace (for example `/etc/hosts` or `../../secret.txt`). Keep files inside the workspace, or pass `--workspace /path/to/project` to set the boundary you want.

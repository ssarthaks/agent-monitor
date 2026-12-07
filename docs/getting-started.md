# Getting Started with Agent Monitor

This guide takes you from installation to a monitored MCP client in about ten minutes. You do not need to read the source code.

**What you get:** every tool call that an AI agent makes through a wrapped MCP server is checked against a local policy before it runs. The result is `ALLOW` (runs), `ASK` (waits for your approval) or `DENY` (blocked), and every decision is recorded in a local, hash-chained audit log that you can browse in a dashboard.

**What you do not get:** Agent Monitor is not a sandbox. It only sees actions that are routed through it. See [What Agent Monitor does not cover](#what-agent-monitor-does-not-cover).

---

## 1. Prerequisites

| Requirement | Notes |
| :--- | :--- |
| **Node.js 20 or newer** | Check with `node --version`. |
| **npm** (ships with Node) | `npx` is used by MCP client configs. |
| **macOS** | Verified. |
| **Linux** | Expected to work; see the [compatibility matrix](COMPATIBILITY_MATRIX.md) for the current verification status. |
| **Windows** | **Not supported yet.** `npx`-based MCP servers are expected to fail to start through the proxy ([AM-29](SECURITY_ASSESSMENT.md#open-findings)). |

Agent Monitor stores data in SQLite through `better-sqlite3`, a native module. npm normally downloads a prebuilt binary. If none exists for your platform, it compiles one, which needs a C++ toolchain (Xcode Command Line Tools on macOS, `build-essential` and `python3` on Debian/Ubuntu).

---

## 2. Install

```bash
npm install -g @agent-monitor/cli
agent-monitor --version        # 5.0.0
```

You can also run any command without installing, with `npx @agent-monitor/cli <command>`.

> MCP client configs written by `agent-monitor setup` start the proxy with `npx -y @agent-monitor/cli`, so the client always runs the latest published version, whatever is installed globally.

---

## 3. Try the policy engine (no agent needed)

Run these from any project directory. They only evaluate; nothing is executed.

```bash
agent-monitor policy check --command "git push origin main"            # ASK
agent-monitor policy check --action file.read --path ".env"            # DENY
agent-monitor policy check --action file.read --path ".env.sample"     # ALLOW
agent-monitor policy check --command "echo hi && cat .env" --explain   # ASK: each part of a compound command is checked
```

`--explain` shows every rule that matched and why the winning rule won. `--json` gives the same trace as machine-readable output.

---

## 4. Connect your MCP clients

### Option A: automatic setup (Claude Desktop, Cursor, Windsurf, Roo Code)

```bash
agent-monitor setup --auto --dry-run     # preview: which servers would be wrapped
agent-monitor setup --auto               # wrap them (a .bak.<timestamp> backup is written first)
```

Use `--claude`, `--cursor`, `--windsurf` or `--roo` to target one client, and `--validate` to start each wrapped server and check that it answers the MCP `initialize` handshake. **Restart the MCP client afterwards.** To undo: `agent-monitor setup --auto --restore`.

`setup` wraps each stdio server like this, keeping its environment variables:

```text
before:  npx -y @modelcontextprotocol/server-filesystem /path/to/project
after:   npx -y @agent-monitor/cli mcp proxy --server-name filesystem -- npx -y @modelcontextprotocol/server-filesystem /path/to/project
```

Remote MCP servers (entries with a `url`) are left untouched: there is no HTTP proxy mode yet.

### Recommended: scope each server to your project

MCP clients usually start servers from `/` or your home directory. Without `--workspace`, the proxy:

- treats the whole filesystem (or home directory) as the workspace, so path containment protects nothing outside it;
- stores its data and policy in per-user storage, `~/.agent-monitor/workspaces/<hash>/`, instead of your project's `.agent-monitor/`.

Add `"--workspace", "/path/to/project"` before the `--` in each wrapped entry. Your project's `agent-monitor.config.json` and `.agent-monitor/data.db` are then the ones that apply, and `agent-monitor` commands run from the project directory manage the same policy.

### Option B: Claude Desktop, by hand

Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": [
        "-y", "@agent-monitor/cli", "mcp", "proxy",
        "--server-name", "filesystem",
        "--workspace", "/path/to/project",
        "--",
        "npx", "-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"
      ]
    }
  }
}
```

### Option C: Cursor, by hand

Edit `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` in a project. The format is the same `mcpServers` object as above:

```json
{
  "mcpServers": {
    "git": {
      "command": "npx",
      "args": [
        "-y", "@agent-monitor/cli", "mcp", "proxy",
        "--server-name", "git",
        "--workspace", "/path/to/project",
        "--",
        "uvx", "mcp-server-git", "--repository", "/path/to/project"
      ]
    }
  }
}
```

Only MCP servers are governed. Cursor's own terminal and file-editing tools do not go through MCP, so Agent Monitor does not see them.

### Option D: any other stdio MCP server or client

Put `agent-monitor mcp proxy [options] --` in front of the command that starts the server:

```bash
agent-monitor mcp proxy --server-name my-server --workspace /path/to/project -- node ./my-mcp-server.js
```

Any MCP client that launches a stdio command can launch this instead. The proxy speaks MCP on stdin/stdout, so try it from a terminal only if you are piping JSON-RPC messages in. VS Code's `.vscode/mcp.json` uses a `servers` key that `setup` does not read; wrap those entries by hand in the same way. The [compatibility matrix](COMPATIBILITY_MATRIX.md) lists what is verified for each client.

---

## 5. Open the dashboard and pair it

The dashboard runs on `http://localhost:4040`. It is served by whichever Agent Monitor process starts first:

- **an MCP client is running wrapped servers:** the first proxy already serves the dashboard. Do not start another server;
- **otherwise:** run `agent-monitor server` from your project directory. It shows that directory's `.agent-monitor/data.db`.

The first visit asks for a **pairing code**. `agent-monitor server` prints one when it runs in an interactive terminal. You can always get one with:

```bash
agent-monitor auth pair
```

Codes are single use and expire after 10 minutes. Pairing gives the browser an HttpOnly session; the API token itself never reaches the browser.

In the dashboard you can follow actions live, approve or deny `ASK` requests, inspect diffs and command output, triage incidents, quarantine MCP sources and manage policy versions.

---

## 6. Approve an action

When a call matches an `ASK` rule, the agent waits. Approve or deny it in the dashboard's approval dialog. Approvals are bound to the exact action and to the policy revision it was requested under: if the policy changes before you decide, the request can no longer be approved, and the agent must ask again.

---

## 7. Customize the policy

```bash
agent-monitor config init                  # writes agent-monitor.config.json with starter rules
agent-monitor policy preset list           # dev | strict | soc2
agent-monitor policy preset use dev        # writes the file and imports it
```

The **active policy lives in the Agent Monitor database** and every process (proxies, `run`, the dashboard) enforces it. `agent-monitor.config.json` is imported automatically only when the database has no policy yet. After that, editing the file changes nothing until you import it:

```bash
agent-monitor health                       # "Policy File: matches / differs from agent-monitor.config.json"
agent-monitor policy import --dry-run      # preview the change
agent-monitor policy import                # apply the file as a new policy version
agent-monitor policy export --force        # or: write the active policy back to the file (a backup is kept)
agent-monitor policy versions              # history
agent-monitor policy rollback <version>    # restore an earlier version
```

Running proxies pick up a policy change at their next decision. Rule syntax and matching are described in [policies.md](policies.md) and [configuration.md](configuration.md).

---

## 8. Everyday commands

```bash
agent-monitor status                       # storage, configuration, versions
agent-monitor health                       # database integrity, policy drift, API token, server
agent-monitor sessions                     # recorded sessions
agent-monitor events --limit 20            # recent events
agent-monitor audit verify                 # check the hash chain of the audit log
agent-monitor kill --session <id>          # stop a session immediately (resume with: agent-monitor resume --session <id>)
agent-monitor mcp list                     # MCP sources; quarantine with: agent-monitor mcp quarantine <id>
```

Most commands accept `--json`. The full reference is in [cli.md](cli.md).

---

## 9. Optional: the built-in agent runner

`agent-monitor run --task "..."` runs a reference coding agent in which **every** tool call (file reads and writes, shell commands) goes through the policy. It needs an API key for one of the supported providers (`--provider openai | anthropic | gemini | deepseek | ollama | openrouter`). The provider integrations are implemented but have not been tested against the live APIs for this release. See [agent-runtime.md](agent-runtime.md).

---

## What Agent Monitor does not cover

- **Actions that do not pass through it.** An IDE agent's built-in terminal and editor tools are not intercepted. Only wrapped MCP servers, `agent-monitor run` and code that uses the SDK interceptor are governed.
- **What a command will do.** Command rules match the command text. They cannot see what `python -c "..."` or a script will do, and the default decision for unmatched actions is `ALLOW`. Use the `strict` preset for untrusted agents.
- **Same-user processes.** The local API needs a token and browsers must pair, which protects against web pages and other OS users. Any program running as your OS user can still read the token file or write the database. Use OS-level isolation (a separate user, container or VM) for agents you do not trust.

Details: [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md) and [threat-model.md](threat-model.md).

---

## Next steps

- Problems? [troubleshooting.md](troubleshooting.md)
- Upgrading from 4.2? [upgrading-to-5.0.md](upgrading-to-5.0.md)
- Found a bug or have an idea? [Open an issue](https://github.com/ssarthaks/agent-monitor/issues/new/choose). Security vulnerabilities: [SECURITY.md](../SECURITY.md).

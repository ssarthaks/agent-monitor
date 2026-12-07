# Configuration Guide (`agent-monitor.config.json`)

Agent Monitor is configured via an optional `agent-monitor.config.json` file in your workspace root, or specified via the `--config <path>` CLI option.

---

## 1. Quick Bootstrap

Generate a valid starter configuration file:

```bash
agent-monitor config init
```

Validate an existing configuration:

```bash
agent-monitor config validate
```

---

## 2. Configuration Schema

```json
{
  "$schema": "https://raw.githubusercontent.com/agentsentry/agent-monitor/main/schema.json",
  "policy": {
    "default": "ALLOW",
    "timeoutMs": 300000
  },
  "approval": {
    "timeoutMs": 300000
  },
  "rules": [
    {
      "id": "protect-environment-files",
      "name": "Protect Environment Files",
      "action": "file.*",
      "path": "**/.env*",
      "decision": "DENY",
      "reason": "Prevent AI agents from reading or modifying environment secrets."
    },
    {
      "id": "gate-git-push",
      "name": "Gate Remote Git Push",
      "action": "process.exec",
      "command": "git push *",
      "decision": "ASK",
      "reason": "Pushing code to remote repositories requires explicit human approval."
    }
  ]
}
```

---

## 3. Property Reference

### Top-Level Properties

| Property             | Type           | Default   | Description                                                                              |
| :------------------- | :------------- | :-------- | :--------------------------------------------------------------------------------------- |
| `policy.default`     | `string`       | `"ALLOW"` | Default policy decision (`"ALLOW"`, `"DENY"`, or `"ASK"`) when no specific rule matches. |
| `policy.timeoutMs`   | `number`       | `300000`  | Human approval timeout in milliseconds (5 minutes). Alias for `approval.timeoutMs`.      |
| `approval.timeoutMs` | `number`       | `300000`  | Human approval timeout in milliseconds.                                                  |
| `rules`              | `PolicyRule[]` | `[]`      | Array of custom policy rules evaluated before built-in defaults.                         |

---

### `PolicyRule` Properties

| Property       | Type     | Required | Description                                                                 | Example                                    |
| :------------- | :------- | :------- | :-------------------------------------------------------------------------- | :----------------------------------------- |
| `id`           | `string` | **Yes**  | Unique identifier for the policy rule.                                      | `"deny-keys"`                              |
| `name`         | `string` | No       | Human-readable name displayed in logs and DevTools.                         | `"Protect Secret Keys"`                    |
| `decision`     | `string` | **Yes**  | Policy decision: `"ALLOW"`, `"DENY"`, or `"ASK"`.                           | `"DENY"`                                   |
| `action`       | `string` | No\*     | Target action pattern (`"file.read"`, `"file.*"`, `"process.exec"`, `"*"`). | `"file.write"`                             |
| `path`         | `string` | No\*     | Glob pattern for file actions (supports `**`, `*`, `?`, `~`).               | `"**/*.secret"`                            |
| `command`      | `string` | No\*     | Command pattern for `process.exec` (supports prefixes and wildcards).       | `"npm publish *"`                          |
| `reason`       | `string` | No       | Explanation shown to the user in approval prompts and blocked events.       | `"Publishing packages requires sign-off."` |
| `agentId`      | `string` | No       | Restrict rule matching to a specific agent identifier.                      | `"deepseek-coding-agent"`                  |
| `maxRiskScore` | `number` | No       | Maximum allowed risk score (0–100) before rule match is rejected.           | `50`                                       |

_\*Note: At least one of `action`, `path`, or `command` must be specified._

---

## 4. The Config File and the Active Policy

Since v5.0.0 the **active policy lives in the Agent Monitor database** (SQLite). Every process enforces it: `mcp proxy`, `run`, `server` and the dashboard. `agent-monitor.config.json` is the import/export format:

| Situation | What happens |
| :--- | :--- |
| First start in a workspace (no policy in the database yet) | The config file is imported as policy version 1 (revision 1). If it is invalid, the process refuses to start. Without a file, the built-in defaults are activated. |
| Later starts | The active policy in the database is enforced. If the file differs, a note is printed (`differs`, or `invalid-config`) and **nothing is applied**. |
| You edited the file and want to apply it | `agent-monitor policy import` (add `--dry-run` to preview). It creates a new, reversible policy version, and running processes apply it on their next decision. |
| You changed the policy in the dashboard or CLI and want the file to match | `agent-monitor policy export`. A file that differs from the active policy is only replaced with `--force`, after a `.bak.<timestamp>` copy; keys other than `policy`, `approval` and `rules` are kept. |
| Check the current state | `agent-monitor health` (active version, revision, file in sync or not) or `agent-monitor policy check` (shows which policy it simulated). |

A rule in the config file with the id of a built-in rule replaces that built-in rule. For example, `{"id": "ask-npm-install", "action": "process.exec", "command": "npm install *", "decision": "ASK", "enabled": false}` disables it. `policy export` writes disabled or modified built-in rules this way.

## 5. Configuration Precedence

Settings are resolved in the following priority order (highest to lowest):

1. **CLI Flags**: Arguments passed directly to the command (e.g. `--port 5050`, `--config ./custom.json`).
2. **Environment Variables**: System variables (e.g. `AGENT_MONITOR_PORT`, `DEEPSEEK_API_KEY`, `DEEPSEEK_MODEL`).
3. **Active policy in the database** for rules, default decision and approval timeout. It is seeded from `agent-monitor.config.json` on first start (see section 4).
4. **Built-in Defaults**: Default port `4040`, timeout `300000ms`, default decision `ALLOW`.

---

## 6. Supported Environment Variables

| Variable             | Default         | Purpose                                                          |
| :------------------- | :-------------- | :--------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`   | _(None)_        | Required for running the reference DeepSeek coding agent.        |
| `DEEPSEEK_MODEL`     | `deepseek-chat` | Model used for agent reasoning.                                  |
| `AGENT_MONITOR_PORT` | `4040`          | Default port for Monitor Server REST API and DevTools dashboard. |
| `AGENT_MONITOR_GLOBAL_STORAGE` | _(unset)_ | `true`/`1` stores the database under `~/.agent-monitor/workspaces/<hash>/` instead of `<workspace>/.agent-monitor/`. Used automatically when the workspace is `/` or not writable. |
| `AGENT_MONITOR_DB_FULL_INTEGRITY_CHECK` | _(unset)_ | `true`/`1` runs SQLite `PRAGMA integrity_check` on every database open. By default only `quick_check` runs at open; the full check always runs in `agent-monitor health`. |
| `PORT`               | `3000`          | Fallback dashboard port.                                         |
| `AGENT_MONITOR_HOME` | `~/.agent-monitor` | Directory of the per-install API token (`auth-token`). The server and the CLI must use the same value. |
| `AGENT_MONITOR_ALLOWED_ORIGINS` | _(unset)_ | Comma-separated extra browser origins allowed to call the API, e.g. `http://localhost:3000` for the dashboard dev server. The server's own origin is always allowed. |

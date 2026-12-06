# Upgrading to 5.0.0 (security release)

5.0.0 makes two changes to how Agent Monitor runs:

- **one shared policy**: the active policy in the Agent Monitor database is enforced by every process;
- **an authenticated local API**.

Most CLI-only users need to do nothing. Read [Breaking changes](#breaking-changes) if you call the HTTP API from scripts, develop the dashboard, or relied on edits to `agent-monitor.config.json` being picked up on restart.

## Upgrade steps

1. **Install 5.0.0** and, if you use MCP clients, re-run `agent-monitor setup` (or `setup --auto`). This also creates the API token in `~/.agent-monitor/auth-token`. The first server start creates it too.
2. **Start Agent Monitor once** (`agent-monitor server`, `run` or an MCP client). The database is migrated automatically (migration 008):
   - your existing active policy is **kept** as revision 1;
   - if the database somehow had more than one active policy version, the newest is kept;
   - nothing is deleted.
3. **Check whether your config file and the active policy agree:**
   ```bash
   agent-monitor health          # "Policy File: matches / differs from agent-monitor.config.json"
   ```
   If they differ, decide which one is right. Neither is changed for you:
   - the file is right: `agent-monitor policy import --dry-run`, then `agent-monitor policy import`;
   - the active policy (for example, rules toggled in the dashboard) is right: `agent-monitor policy export --force`. A `.bak.<timestamp>` copy of the old file is kept.
4. **Pair the dashboard.** Open `http://localhost:4040`. On the first visit it asks for a pairing code, which `agent-monitor server` prints on an interactive terminal, or which you get with `agent-monitor auth pair`.
5. **Scripts calling the API:** add `Authorization: Bearer $(cat ~/.agent-monitor/auth-token)`, and do not log the header.

Rolling back to 4.2.0: the 4.2.0 CLI can still read a database migrated by 5.0.0 (verified). It ignores the new tables, and its API is unauthenticated again.

## Breaking changes

| Change | Who is affected | What to do |
| :--- | :--- | :--- |
| Every HTTP API route except `/health` and the dashboard's static files requires a Bearer token or a paired dashboard session. Cookie-authenticated changes also need `X-CSRF-Token`. | Scripts and integrations calling the API, including `POST /sessions/:id/events` ingestion | Send the token as a Bearer header. The `agent-monitor` CLI does this itself. |
| Browser origins are limited to the server's own origin. Other `localhost` ports are no longer trusted. | Dashboard development on `localhost:3000`, custom browser tools | Set `AGENT_MONITOR_ALLOWED_ORIGINS=http://localhost:3000` (comma-separated). |
| `agent-monitor.config.json` is imported automatically only when the database has no policy. Later edits are reported, not applied. | Users of `mcp proxy --no-server`, which in 4.2.0 re-read the file on every start. With the server enabled, 4.2.0 already enforced the database policy. | `agent-monitor policy import` after editing the file. |
| `policy preset use` writes the file **and** imports it as a new active version, when a database exists. | Anyone expecting `preset use` to only write a file | Undo with `agent-monitor policy rollback <previous version>` (the command prints it). |
| A config rule with the id of a built-in rule replaces that rule (4.2.0 evaluated both). | Configs that reused built-in ids | Rename the rule if you meant to add a rule rather than replace one. |
| Approving a request made under an older policy revision returns HTTP 409, and the request is resolved as denied. | Dashboard users and API clients approving long-pending requests after a policy change | The agent must request the action again. |
| `MonitorServer` (embedding API) authenticates by default with a random, per-process token (`server.getAuthToken()`), unless `auth: { token }` or `auth: { tokenSource }` is passed. A plain `PolicyEngine` passed in is mirrored from the database; pass a `SyncedPolicyEngine` from `initializePolicy()` to follow other processes. | Code embedding `@agent-monitor/server` | Pass `auth` explicitly, and use `initializePolicy`. |
| The CLI sends the API token only to a server that proves it holds the same token (`GET /auth/server-proof`). It refuses to talk to a 4.2.0 server, or to anything else on the port. | Mixed installs: a 5.0.0 CLI with a 4.2.0 server still running | Restart the server with 5.0.0. `kill` and `resume` fall back to updating the database directly, as when no server runs. |
| Open dashboard event streams end when the token is rotated, the dashboard signs out or the session expires. | Long-running SSE consumers | Reconnect with valid credentials. |
| `~/.agent-monitor` is set to mode 0700 when the token is created. | Nobody, normally; other OS users can no longer list it | — |

## New commands

- `agent-monitor policy import [file] [--dry-run] [--expect-revision <n>]`
- `agent-monitor policy export [-o <file>|-] [--force]`
- `--expect-revision <n>` on `policy enable | disable | rollback`
- `agent-monitor auth status | rotate | pair`

## What 5.0.0 does not protect against

Programs running as your OS user can read the token file and the database. See [security.md](security.md#d-local-api-authentication) and [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md#residual-risks-and-limitations).

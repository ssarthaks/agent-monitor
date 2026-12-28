# `@agent-monitor/cli`

The `agent-monitor` command. Agent Monitor gives developers visibility and control over autonomous coding agents, with local-first policy enforcement, approval gates, and auditable activity.

Documentation: [getting started](https://github.com/ssarthaks/agent-monitor/blob/main/docs/getting-started.md) · [CLI reference](https://github.com/ssarthaks/agent-monitor/blob/main/docs/cli.md) · [troubleshooting](https://github.com/ssarthaks/agent-monitor/blob/main/docs/troubleshooting.md) · [upgrading from 4.2](https://github.com/ssarthaks/agent-monitor/blob/main/docs/upgrading-to-5.0.md)

---

## Quick start

Requires Node.js 20 or newer. macOS is tested; Linux is tested in CI; Windows is not supported yet.

```bash
npm install -g @agent-monitor/cli
agent-monitor policy check --command "git push origin main"   # ASK: try the policy, nothing runs
agent-monitor setup --auto --dry-run                         # preview wrapping your MCP clients' servers
agent-monitor setup --auto                                   # wrap them (backups are kept; undo with --restore)
agent-monitor auth pair                                      # pairing code for the dashboard at http://localhost:4040
```

---

## Commands

```bash
# 1. Run agent task with real-time policy monitoring
agent-monitor run --task "Inspect repository and run tests"

# 2. Simulate policy evaluation (Dry Run)
agent-monitor policy check --command "git push origin main"

# 3. Policy versioning & instant rollback
agent-monitor policy versions
agent-monitor policy diff 1 2
agent-monitor policy rollback 1
agent-monitor policy disable ask-npm-install

# 4. Security incidents case management
agent-monitor incidents list --status OPEN --severity CRITICAL
agent-monitor incidents show <incident-id>
agent-monitor incidents update <incident-id> --status CONTAINED
agent-monitor incidents events <incident-id>

# 5. MCP source quarantine & trust lifecycle
agent-monitor mcp list
agent-monitor mcp quarantine <source-id> --reason "Schema mutation"
agent-monitor mcp trust <source-id>

# 6. Cryptographic audit log verification
agent-monitor audit verify

# 7. Raw event log queries
agent-monitor events --type action.blocked --limit 20

# 8. Machine-readable JSON output for CI / SIEM
agent-monitor incidents list --json
agent-monitor audit verify --json

# 9. Bootstrap configuration file, and sync it with the active policy in the database
agent-monitor config init
agent-monitor policy import --dry-run
agent-monitor policy import
agent-monitor policy export --force

# 10. Start standalone Monitor Server & Web Dashboard
agent-monitor server

# 11. Run transparent MCP stdio proxy with deterministic controls
agent-monitor mcp proxy -- npx -y @modelcontextprotocol/server-filesystem /tmp

# 12. Authoritative Kill Switch circuit breaker
agent-monitor kill --session <session-id> --reason "Operator manual abort"
agent-monitor resume --session <session-id>

# 13. Inspect external tool fingerprints and mutation status
agent-monitor tools --session <session-id>

# 14. Inspect behavioral data flows and security sequence violations
agent-monitor security flows --session <session-id>

# 15. Local API token and dashboard pairing
agent-monitor auth status
agent-monitor auth pair
agent-monitor auth rotate
```

---

## Installation

```bash
npm install -g @agent-monitor/cli
```

---

Built & maintained by [Sarthak Sharma](https://www.sarthaksharma.com.np) · [Agent Monitor case study](https://www.sarthaksharma.com.np/projects/agent-monitor)

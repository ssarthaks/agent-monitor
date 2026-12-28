<p align="center">
  <a href="https://agent-monitor.sarthaksharma.com.np/">
    <img src="landing/og-image.png" alt="Agent Monitor: local-first policy enforcement, approval gates and audit trail for AI coding agents" width="100%" />
  </a>
</p>

# Agent Monitor

**Agent Monitor gives developers visibility and control over autonomous coding agents, with local-first policy enforcement, approval gates, and auditable activity.**

[![npm](https://img.shields.io/npm/v/@agent-monitor/cli.svg?label=npm)](https://www.npmjs.com/package/@agent-monitor/cli)
[![CI](https://github.com/ssarthaks/agent-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/ssarthaks/agent-monitor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-blue.svg)](docs/getting-started.md#1-prerequisites)

[Getting started](docs/getting-started.md) · [Documentation](#documentation) · [Changelog](CHANGELOG.md) · [Website](https://agent-monitor.sarthaksharma.com.np/) · [Security policy](SECURITY.md)

```bash
npm install -g @agent-monitor/cli
agent-monitor setup --auto        # route the MCP servers of Claude Desktop, Cursor, Windsurf and Roo Code through Agent Monitor
agent-monitor auth pair           # pairing code for the dashboard at http://localhost:4040
```

---

## The problem

Coding agents now run shell commands, edit files and call tools through MCP servers on your machine, often many actions per minute. The usual safeguards live inside the model's context: system prompts and the agent's own judgment. A prompt injection in a README, an issue or a tool result can steer the agent, and a confused agent can run `git push --force`, read `~/.aws/credentials` or `curl` your `.env` somewhere. Afterwards it is hard to tell exactly what happened.

## What Agent Monitor does

Agent Monitor sits between the agent and the tools it calls. Every tool call that is routed through it is checked against a **policy you control, outside the model**, before it runs:

- **`ALLOW`**: safe actions (reading project files, running tests) run immediately;
- **`ASK`**: risky actions (`git push`, installing packages, network calls) wait until you approve or deny them in the dashboard;
- **`DENY`**: dangerous actions (reading `.env` or SSH keys, leaving the project directory) are blocked.

Every decision, approval and result is recorded in a local SQLite database as a **hash-chained audit log** that you can browse, verify and export. Nothing is sent to a cloud service.

## Why developers use it

- **See what your agent actually did**: a live timeline of commands, file reads and writes, diffs and tool output.
- **Stay in control of the risky parts** without approving every keystroke: approval gates only where your policy says so.
- **Deterministic rules, not another model**: the same action always gets the same decision, and `policy check --explain` tells you why.
- **Works with the tools you already use**: one command wraps the MCP servers configured in Claude Desktop, Cursor, Windsurf and Roo Code.
- **Local-first**: the policy engine, database and dashboard run on your machine.

---

## Main capabilities

| Capability | What it does |
| :--- | :--- |
| **MCP security proxy** | Wraps any stdio MCP server. Checks every `tools/call` and `resources/read`, contains file paths to the workspace, redacts secrets in results, and records everything. |
| **Policy engine** | Rules match actions, commands and paths with specificity-based precedence. Compound shell commands (`a && b`, pipes, `sh -c`, `sudo`) are split and each part is checked. Presets: `dev`, `strict`, `soc2`. |
| **One shared policy** *(new in 5.0)* | The active policy lives in the database and every Agent Monitor process enforces it; a change applies everywhere at the next decision. Versioned, with diff and rollback. |
| **Approval gates** | `ASK` actions pause until you decide in the dashboard or terminal. Approvals are bound to the exact action, expire, and are invalidated if the policy changes. |
| **Authenticated local API** *(new in 5.0)* | Per-install API token for the CLI; the dashboard pairs once with a short-lived code. Requests from other browser origins are rejected. |
| **Kill switch and quarantine** | Stop a session instantly (`agent-monitor kill`) or quarantine a misbehaving MCP server (`agent-monitor mcp quarantine`). |
| **Audit log** | SHA-256 hash-chained events, verified with `agent-monitor audit verify`; export as JSON or SARIF 2.1.0. |
| **Incidents** | Blocked and high-risk activity creates incidents with severity and a triage workflow. |
| **Dashboard** | Timeline, approvals, diffs, incidents, MCP sources and policy versions at `http://localhost:4040`. |

## Dashboard

<p align="center">
  <img src="docs/images/dashboard-injection.png" alt="Agent Monitor dashboard: a read of ~/.aws/credentials blocked by policy, with risk score and activity stream" width="49%" />
  <img src="docs/images/dashboard-approval.png" alt="Agent Monitor approval dialog for git push origin, with the matched policy rule and Deny / Allow once buttons" width="49%" />
</p>
<p align="center"><sub>Screenshots of the dashboard's built-in demo scenarios: a blocked credential read (left) and an approval gate (right).</sub></p>

---

## How it works

```text
  AI agent / MCP client                      Agent Monitor (local)                          Your machine
  (Claude Desktop, Cursor, …)
          │  tools/call                ┌──────────────────────────────────────┐
          └──────────────────────────► │ kill switch · quarantine · rate limit │
                                       │ normalize + contain paths             │
                                       │ risk score + policy  ──► ALLOW / ASK / DENY
                                       │ ASK: wait for your approval           │
                                       └───────────────┬──────────────────────┘
                                                       │ allowed
                                                       ▼
                                          MCP server / command / file ─────────► result
                                                       │
                                     redact secrets ◄──┘
                                                       │
                         SQLite (WAL): policy · approvals · hash-chained audit log
                                                       │
                                   dashboard + API (token / paired browser session)
```

There are three ways actions reach Agent Monitor:

1. **MCP proxy** (`agent-monitor mcp proxy -- <server command>`), usually set up by `agent-monitor setup`.
2. **Built-in agent runner** (`agent-monitor run --task "..."`), where every tool call of a reference coding agent is governed.
3. **SDK**: `ActionInterceptor` from [`@agent-monitor/agent`](packages/agent/README.md) for your own agent runtime.

More detail: [architecture.md](docs/architecture.md).

---

## Installation

**Prerequisites:** Node.js 20 or newer, and macOS or Linux (see [platform status](#supported-integrations-and-platforms)).

```bash
npm install -g @agent-monitor/cli
agent-monitor --version
```

Or run commands without installing: `npx @agent-monitor/cli <command>`.

To build from source instead:

```bash
git clone https://github.com/ssarthaks/agent-monitor.git
cd agent-monitor
npm install
npm run build && npm run build:web
node packages/cli/dist/index.js --help
```

Upgrading from 4.2? Read [Upgrading to 5.0](docs/upgrading-to-5.0.md): the local API now requires authentication and the policy file is no longer re-read on every start.

## Quick start

**1. Try the policy engine.** Nothing is executed:

```bash
agent-monitor policy check --command "git push origin main"        # ASK
agent-monitor policy check --action file.read --path ".env"        # DENY
agent-monitor policy check --command "npm test"                    # ALLOW
```

**2. Route your MCP clients through Agent Monitor**, then restart them:

```bash
agent-monitor setup --auto --dry-run   # preview
agent-monitor setup --auto             # a backup of each config is written first; undo with --restore
```

Or wrap a server by hand, for example in `claude_desktop_config.json` or `.cursor/mcp.json`:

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

`--workspace` scopes file access, storage and policy to your project; we recommend adding it to entries written by `setup` as well.

**3. Open the dashboard** at `http://localhost:4040` and pair it with the code from `agent-monitor auth pair`. If no MCP client is running, start a server first with `agent-monitor server`.

**4. Tune the policy:**

```bash
agent-monitor policy preset use dev    # or strict, soc2
agent-monitor policy versions
agent-monitor policy rollback <version>
```

The full walkthrough, including Cursor and custom MCP servers, is in **[docs/getting-started.md](docs/getting-started.md)**. If something goes wrong, see [troubleshooting](docs/troubleshooting.md).

---

## Supported integrations and platforms

Status for 5.0.0. "Tested" means covered by automated tests or run end-to-end for this release; details in the [compatibility matrix](docs/COMPATIBILITY_MATRIX.md).

| Integration | How | Status |
| :--- | :--- | :--- |
| Any stdio MCP server | `agent-monitor mcp proxy -- <command>` | ✅ Tested, including end-to-end with `@modelcontextprotocol/server-filesystem` |
| Claude Desktop | `setup --claude` or manual config | 🟢 Config wrapping, restore and backups tested against sample configs; not yet tested with the Claude Desktop app |
| Cursor | `setup --cursor` or manual config | 🟢 Same as Claude Desktop; Cursor's built-in terminal and editor tools are not intercepted |
| Windsurf, Roo Code | `setup --windsurf`, `setup --roo` | 🟢 Implemented and reviewed; not tested with the apps |
| VS Code (`.vscode/mcp.json`), Claude Code, other stdio clients | Manual wrapping | 🟨 Should work; unverified |
| Remote MCP servers (HTTP / SSE) | — | ❌ Not supported yet |
| Built-in runner: OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Ollama | `agent-monitor run --provider …` | 🟢 Implemented; not tested against the live APIs for this release |
| Custom runtimes (`ActionInterceptor`, `PolicyEngine`) | npm packages | ✅ Tested |

| Platform | Status |
| :--- | :--- |
| macOS (Apple silicon) | ✅ Tested: full test suite, builds, clean install, upgrade from 4.2.0 |
| Linux | 🟨 Tested in CI (Ubuntu, Node 20 and 22) only; not yet used on a real machine |
| Windows | ❌ Not supported yet: `npx`-based MCP servers are expected to fail to start through the proxy |

Found something that works (or does not) on a client or platform we have not verified? Please [tell us](https://github.com/ssarthaks/agent-monitor/issues/new/choose).

---

## Security model and limitations

Agent Monitor **reduces the risk** of unwanted agent actions and **records what happened**. It is not a sandbox, and it does not make an agent safe on its own.

- **It only governs what is routed through it**: wrapped MCP servers, the built-in runner and SDK integrations. An IDE agent's built-in terminal and file-editing tools are not intercepted.
- **Command rules match command text.** They cannot know what an interpreter or script will do (`python -c "..."`), and the default decision for unmatched actions is `ALLOW`. Use the `strict` preset for untrusted agents.
- **Same-user processes are trusted.** The API token and pairing protect against web pages and other OS users. Any program running as your OS user can read the token file or write the database directly, and the audit chain is not keyed, so such a program could rewrite it undetected. Use OS-level isolation (separate user, container or VM) for agents you do not trust.
- **Tool fingerprints are compared within a session only**: a tool whose description changes between sessions is not yet flagged.

Open findings, residual risks and how each fix was verified: [SECURITY_ASSESSMENT.md](docs/SECURITY_ASSESSMENT.md).

<details>
<summary><strong>Mapping to the OWASP Top 10 for Agentic Applications (2026)</strong></summary>

Our own mapping to the [OWASP Top 10 for Agentic Applications (2026)](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/), not an OWASP certification.

| Risk | Agent Monitor control | Coverage |
| :--- | :--- | :--- |
| **ASI01** Agent Goal Hijack | Risk engine and policy (`DENY > ASK > ALLOW`) decide every routed action outside the model's context | ✅ Covered for routed actions |
| **ASI02** Tool Misuse & Exploitation | Risk engine and policy deny or gate destructive and out-of-policy calls | ✅ Covered for routed actions |
| **ASI03** Identity & Privilege Abuse | Command canonicalization strips `sudo`/`doas`/`env`/`sh -c` wrappers; secret redaction | ✅ Covered for routed actions |
| **ASI04** Agentic Supply Chain (MCP rug-pulls) | Sticky source quarantine and SHA-256 tool-schema fingerprinting. Fingerprints are compared within a session only ([AM-22](docs/SECURITY_ASSESSMENT.md#open-findings)) | 🟨 Partial |
| **ASI05** Unexpected Code Execution | Path containment, TOCTOU recheck, bounded execution. Command rules cannot see what an interpreter will run, and the default is `ALLOW`; use the `strict` preset or OS isolation | 🟨 Partial |
| **ASI06** Memory & Context Poisoning | Memory is not inspected; resulting actions are still evaluated | ⬜ Out of scope |
| **ASI07** Insecure Inter-Agent Communication | Agent-to-agent messages are not proxied; each agent's tool calls are governed | ⬜ Out of scope |
| **ASI08** Cascading Failures | Kill switch, rate limiter, repeated-action loop breaker | ✅ Covered |
| **ASI09** Human-Agent Trust Exploitation | Approvals show the real action and risk, bound to a context hash and policy revision | 🟨 Partial |
| **ASI10** Rogue Agents | Kill switch, rate limiter, hash-chained audit log (unkeyed; see limitations above) | 🟨 Partial |

</details>

**Report vulnerabilities privately**, as described in [SECURITY.md](SECURITY.md). Please do not open public issues for security bugs.

---

## Documentation

| Start here | |
| :--- | :--- |
| [Getting started](docs/getting-started.md) | Install, connect Claude Desktop / Cursor / any MCP server, pair the dashboard |
| [Troubleshooting](docs/troubleshooting.md) | Installation, authentication, policy and proxy problems |
| [Upgrading to 5.0](docs/upgrading-to-5.0.md) | Breaking changes and upgrade steps from 4.2 |
| [CLI reference](docs/cli.md) | Every command and option |

| Reference | |
| :--- | :--- |
| [Policies](docs/policies.md) · [Configuration](docs/configuration.md) | Rule syntax, matching and precedence; config file and environment variables |
| [Dashboard](docs/dashboard.md) · [Events](docs/events.md) | Dashboard views; event schema and hash chaining |
| [Architecture](docs/architecture.md) · [Security model](docs/security.md) · [Threat model](docs/threat-model.md) | How it works and what it defends against |
| [Operations](docs/operations.md) · [Recovery](docs/recovery.md) · [Incident response](docs/incident-response.md) | Running it day to day and when things go wrong |
| [Security assessment](docs/SECURITY_ASSESSMENT.md) · [Compatibility](docs/COMPATIBILITY_MATRIX.md) · [Production readiness](docs/PRODUCTION_READINESS.md) · [Benchmarks](docs/BENCHMARKS.md) | Evidence: findings, verification status, measurements |

Performance, measured with `npm run bench` on an Apple M4 ([details](docs/BENCHMARKS.md)): about 0.33 ms p50 added to an allowed, audited MCP `tools/call`; 9–38 µs per policy evaluation.

---

## Packages

| Package | Contents |
| :--- | :--- |
| [`@agent-monitor/cli`](packages/cli/README.md) | The `agent-monitor` command |
| [`@agent-monitor/core`](packages/core/README.md) | Policy engine, risk engine, event types, audit hashing, secret redaction |
| [`@agent-monitor/server`](packages/server/README.md) | SQLite storage and migrations, policy store, authenticated REST/SSE API, dashboard hosting |
| [`@agent-monitor/agent`](packages/agent/README.md) | `ActionInterceptor`, safe tools, approvals, path containment, reference agent |
| [`@agent-monitor/gateway`](packages/gateway/README.md) | MCP stdio proxy |
| [`apps/web`](apps/web/README.md) | Next.js dashboard (bundled into `@agent-monitor/server`) |

---

## Roadmap

5.0.0 is a security-focused release. Next, we are prioritizing real-world reliability and integration compatibility over new features:

- **5.0.x**: fixes for installation and integration problems reported by early users; a first green CI run on Linux.
- **5.1**: changes driven by your feedback; candidates include Windows support for `npx`-based servers, persistent MCP tool baselines and pinned versions in `setup`.
- **5.2**: integration reliability and developer experience, such as clearer `health` diagnostics and structured proxy logs.

These are plans, not promises. The full, prioritized list is in [docs/ROADMAP.md](docs/ROADMAP.md).

## Feedback and contributing

Agent Monitor is early, and real-world reports are the most useful contribution right now:

- **Bug or installation problem?** [Open a bug report](https://github.com/ssarthaks/agent-monitor/issues/new?template=bug_report.yml).
- **Idea or missing integration?** [Open a feature request](https://github.com/ssarthaks/agent-monitor/issues/new?template=feature_request.yml).
- **Want to contribute code or docs?** Read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

---

Built & maintained by [Sarthak Sharma](https://www.sarthaksharma.com.np) · [Agent Monitor case study](https://www.sarthaksharma.com.np/projects/agent-monitor)

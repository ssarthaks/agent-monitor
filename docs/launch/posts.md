# Launch Posts (drafts)

All numbers and outputs here match v4.2.0: 14 stages, 243/243 tests, `localhost:4040`. Update them if those change before posting.

---

## Show HN

**Title** (72/80 chars):

```
Show HN: Agent Monitor – Local-first runtime control plane and MCP proxy
```

**URL:** `https://github.com/ssarthaks/agent-monitor`

**First comment** (post right after submitting):

```
Hi HN — I built Agent Monitor because the main safety control for coding agents today is a paragraph in the system prompt, and that paragraph is input to the same model an attacker is trying to steer.

Agent Monitor treats every agent action as an untrusted syscall. It sits between the agent (or an MCP client like Claude Desktop/Cursor) and the host, and runs each shell command, file operation and MCP tools/call through a fixed 14-stage pipeline: payload bounds, a SQLite-backed kill switch, MCP source quarantine, rate limiting, command canonicalization (strips sudo/env/sh -c wrappers), RFC 8089 path containment, a deterministic risk score, policy evaluation (DENY > ASK > ALLOW by specificity), human approval, a TOCTOU re-check, bounded execution, secret redaction, SHA-256 audit chaining and incident events over SSE. There's no LLM in the decision path.

Some things that might be interesting:

- MCP rug-pulls: each tool's name + description + input schema is SHA-256 fingerprinted (canonical JSON). If it changes at runtime, the next call needs human approval, and you can quarantine the source permanently.
- `sudo env bash -c "rm -rf /"` is canonicalized before matching, so it hits the same DENY as `rm -rf /`.
- `%252e%252e%252fetc%252fpasswd` is decoded repeatedly and denied as a workspace escape.
- Editing a past event in the SQLite file makes `agent-monitor audit verify` fail with exit code 3.

Try it: `npx @agent-monitor/cli setup --auto` wraps the MCP servers you already have (`--dry-run` to preview, `--restore` to undo). `npx @agent-monitor/cli server` opens the dashboard at localhost:4040.

Limits, so nobody is surprised: it's a policy gate, not a kernel sandbox (allowed commands run as your user), it only governs actions routed through it, and it doesn't inspect model memory or agent-to-agent traffic. The README maps it against the OWASP Top 10 for Agentic Applications, including the parts it doesn't cover.

MIT licensed, everything local (SQLite WAL, no cloud). I'd especially like to hear about bypasses — SECURITY.md has a private reporting channel.
```

---

## X / Twitter thread

**1/**
System prompts aren't a security boundary.

"Never read .env, never push without asking" is just more input to the model an attacker is steering.

So I built Agent Monitor: every AI agent action is treated as an untrusted syscall. 🧵
https://agent-monitor.sarthaksharma.com.np

**2/**
It sits between your agent / MCP client (Claude Desktop, Cursor, Windsurf, Roo Code) and the host.

Every shell command, file op and MCP tools/call passes a 14-stage fail-closed pipeline. No LLM in the decision path: DENY > ASK > ALLOW, by rule specificity.

**3/**
Wrapper tricks don't work:

`sudo env bash -c "rm -rf /"`
→ canonicalized → ⛔ DENY, risk 100/100

Neither does encoding:

`%252e%252e%252fetc%252fpasswd`
→ ⛔ DENY, outside workspace

**4/**
MCP rug-pulls: every tool's name + description + schema is SHA-256 fingerprinted.

If a server changes a tool after you trusted it, the next call needs human approval, and you can quarantine the source permanently.

**5/**
Every event is hash-chained in local SQLite. Edit one row and:

`agent-monitor audit verify`
❌ TAMPER DETECTED at sequence #4
exit code 3 → your CI fails.

**6/**
30-second setup:

`npx @agent-monitor/cli setup --auto`

Wraps the MCP servers you already use (`--dry-run` to preview, `--restore` to undo). Dashboard at localhost:4040.

MIT, local-first, 243/243 tests.
https://github.com/ssarthaks/agent-monitor

**7/**
Deep-dive: why system prompts aren't a security boundary, and how blocking rug-pulls and path traversal at the syscall layer works →
<link to published blog post>

---

## LinkedIn

```
Prompt engineering is not a security boundary.

When an autonomous coding agent can run shell commands and call MCP servers on a developer laptop, "please don't read .env" in a system prompt is input, not enforcement. Indirect prompt injection, poisoned packages and MCP tool descriptions that change after you approved them all arrive through the same channel.

I've released Agent Monitor (open source, MIT): a local-first runtime control plane and MCP security proxy that treats every agent action as an untrusted syscall.

• 14-stage fail-closed pipeline, with deterministic DENY > ASK > ALLOW decisions and no LLM in the decision path
• MCP rug-pull detection via SHA-256 tool-schema fingerprints, plus sticky source quarantine
• Workspace path containment (RFC 8089 URIs, multi-pass decoding, symlinks)
• Human approval gates bound to a context hash, re-checked right before execution
• Secret redaction, and a tamper-evident SHA-256 audit log in local SQLite with SARIF export
• Mapped against the OWASP Top 10 for Agentic Applications (2026), including what it doesn't cover

For engineering and security leads evaluating agent tooling, the OWASP mapping and threat model are in the README.

Try it in 30 seconds: npx @agent-monitor/cli setup --auto

https://agent-monitor.sarthaksharma.com.np

#AIsecurity #MCP #DevSecOps #AIagents #OpenSource
```

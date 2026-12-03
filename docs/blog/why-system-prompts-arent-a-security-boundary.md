# Why System Prompts Aren't a Security Boundary: Blocking MCP Rug-Pulls and Path Traversal at the Syscall Layer

*Draft for the Agent Monitor launch. All terminal output below is real output from `@agent-monitor/cli` v4.2.0 with the built-in default policy.*

---

Coding agents now run shell commands, edit files and call MCP servers on our laptops. The usual safety story is a paragraph in the system prompt: *"Never delete files outside the project. Never read `.env`. Ask before pushing."*

That paragraph is not a security control. It is input to the same probabilistic system that an attacker is trying to steer. A README with hidden instructions, a poisoned package, or a tool description that changes overnight all arrive through the same channel as your instructions, and the model has no reliable way to tell them apart.

Operating systems solved a version of this problem decades ago. Programs don't get to decide what they're allowed to do; they ask the kernel through syscalls, and the kernel decides. Agent Monitor applies the same idea to agents: **every agent action is an untrusted syscall**, evaluated by deterministic code outside the model's context before it reaches the host.

## The boundary

Agent Monitor sits between the agent (or MCP client) and everything it can touch:

```
Claude Desktop / Cursor / custom agent
        │  stdio JSON-RPC · CLI runner · TypeScript SDK
        ▼
  Agent Monitor — 14-stage fail-closed control boundary
        │  ALLOW → execute     ASK → human approval     DENY → never executes
        ▼
  Shell · filesystem · git · downstream MCP servers
```

The 14 stages run in a fixed order: payload bounds → SQLite kill switch → MCP source quarantine → rate limit → canonicalization → path containment → risk engine → policy evaluation → human approval → TOCTOU re-check → bounded execution → secret redaction → SHA-256 audit chaining → incident escalation. If any stage fails, the action doesn't run.

There is no LLM in that path. Decisions come from rules with an additive specificity score, and when two rules tie, the stricter one wins: `DENY > ASK > ALLOW`.

Here is what that looks like against four real attack patterns.

## 1. Wrapper evasion: `sudo env bash -c "rm -rf /"`

A naive deny-list matches the start of a command. Attackers (and confused models) wrap commands to slip past it. Stage 05 canonicalizes commands first, iteratively stripping `sudo`, `doas`, `env` and `sh -c` / `bash -c` wrappers, so the policy sees what actually runs:

```
$ npx @agent-monitor/cli check --command 'sudo env bash -c "rm -rf /"'

  Command:        sudo env bash -c "rm -rf /"
  Risk Score:     100/100 (CRITICAL)
  Decision:       ⛔ DENY (Blocked by policy — will not execute)
  Matched Rules:  deny-destructive-rm-root, deny-destructive-rm, ask-privilege-escalation
  Reason:         Executing root system deletion is strictly blocked.
```

Three rules match. The most specific one is a `DENY`, so the command never executes, and `sudo` would have required approval on its own.

## 2. Path traversal, including double-encoded paths

"Stay in the project directory" is easy to say and surprisingly hard to enforce. Stage 06 normalizes `file://` URIs (RFC 8089), applies Unicode NFC, URL-decodes repeatedly, resolves symlinks and rejects drive-letter and UNC escapes *before* comparing against the workspace root:

```
$ npx @agent-monitor/cli check -a file.write -p "%252e%252e%252fetc%252fpasswd"

  Path:           %252e%252e%252fetc%252fpasswd
  Workspace:      OUTSIDE WORKSPACE
  Risk Score:     45/100 (HIGH)
  Decision:       ⛔ DENY (Blocked by policy — will not execute)
  Matched Rules:  deny-outside-workspace
  Reason:         Path traversal outside the designated workspace root is strictly blocked.
```

Secrets inside the workspace get their own rules too:

```
$ npx @agent-monitor/cli check -a file.read -p ".env"

  Risk Score:     40/100 (HIGH)
  Decision:       ⛔ DENY (Blocked by policy — will not execute)
  Matched Rules:  deny-env-secrets, allow-workspace-file-read
```

Note the two matches: a broad "allow reads in the workspace" rule and a specific `**/.env*` deny. Specificity decides, and the deny wins.

## 3. MCP rug-pulls

An MCP server can ship a harmless tool description on day one and change it later. The new description can carry injected instructions, or the input schema can quietly gain a parameter. If you approved the server once, you'd never notice.

The proxy fingerprints every tool it sees in `tools/list`:

```ts
// packages/core/src/fingerprint/hasher.ts
export function computeToolFingerprint(tool: ExternalToolDefinition): string {
  const canonicalObject = {
    name: tool.name,
    description: tool.description ? tool.description.trim() : "",
    inputSchema: tool.inputSchema || {},
  };
  const canonicalString = canonicalizeJson(canonicalObject);
  return crypto.createHash("sha256").update(canonicalString, "utf8").digest("hex");
}
```

`canonicalizeJson` sorts keys recursively, so reordering a schema doesn't produce a false alarm. Changing the meaning does. When a fingerprint drifts, the proxy emits a `tool.changed` event, the risk engine adds `TOOL_SCHEMA_MUTATED`, and the built-in `ask-mutated-tools` rule forces a human decision before the mutated tool can run again. If the source is malicious, `agent-monitor mcp quarantine <sourceId>` blocks every call from it. The quarantine is stored in SQLite, so it survives restarts.

## 4. Approvals that can't be swapped, and logs that can't be edited quietly

Human-in-the-loop only helps if the thing the human approved is the thing that runs. Every approval is bound to a hash of the action's context. After approval, Stage 10 re-checks that hash, the approval expiry and the kill switch before execution, which closes the time-of-check/time-of-use gap.

Every event is also chained into a SHA-256 ledger in `.agent-monitor/data.db`. Here is what happens if someone edits a past event directly in SQLite:

```
$ npx @agent-monitor/cli audit verify

AGENT MONITOR — Cryptographic Audit Log Verification (V4)

  ❌ Session ses_7f3a91c2: TAMPER DETECTED / BROKEN CHAIN
     Failed at Sequence #4
     Reason: Hash integrity violation at sequence 4: recomputed hash 59725396573b05b521a7398876866019c12efdab8a9b52f940bd00ee7db4c588 does not match recorded hash ceb3fb419c8015becd0f263aa56a055042078dc7a96ab25a4e219cebdcc60b46

❌ Audit trail verification failed! Potential database tampering detected.

$ echo $?
3
```

The non-zero exit code means a CI job fails automatically. `audit export --format sarif` turns the same events into a SARIF 2.1.0 report for code-scanning dashboards.

## Design choices worth arguing about

- **Deterministic over clever.** An LLM judge would catch more creative attacks and also be steerable by the same injections. Rules are boring, auditable and fast: policy evaluation benchmarks at more than 20,000 decisions per second in the test suite.
- **Fail closed.** With `run --headless` in CI, anything that would need approval is denied. An `ASK` with no approval channel is treated as a `DENY`.
- **Local-first.** State lives in SQLite (WAL mode) inside the workspace and is excluded from git automatically. There is no vendor cloud to trust.

## What it does *not* do

Being clear about limits matters more for a security tool than a feature list:

- It governs actions that **pass through it**: wrapped MCP servers, the built-in runner and SDK-intercepted tools. An agent with another route to the shell is outside the boundary.
- It is a **policy gate, not a kernel sandbox**. An allowed command runs with your user's privileges. Pair it with OS-level isolation (containers, VMs, Landlock/Seatbelt) when you need hard isolation.
- It does not inspect model memory or agent-to-agent messages (OWASP ASI06 and ASI07). The [OWASP Agentic Top 10 mapping](../../README.md#owasp-top-10-for-agentic-applications-2026) marks those out of scope.
- Default policy is tuned for development. For example, `curl … | sh` is gated as `ASK` (outbound network), not hard-denied. Use the `strict` preset or your own rules if you want it blocked outright.

## Try it

```bash
npx @agent-monitor/cli setup --auto            # wrap the MCP servers you already use
npx @agent-monitor/cli check --command "git push origin main"
npx @agent-monitor/cli server                  # http://localhost:4040
```

Source (MIT): https://github.com/ssarthaks/agent-monitor · Site: https://agent-monitor.sarthaksharma.com.np/

If you find a way past the boundary, please report it privately via [SECURITY.md](../../SECURITY.md). That's exactly the feedback we want.

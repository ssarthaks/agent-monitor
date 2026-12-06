# Agent Monitor — Product Roadmap & Execution Plan

> **This file records feature phases that are already shipped.** All six phases below were released together in the published **4.2.0** package. They were originally planned under the working labels v4.2.0–v5.0.0; those labels were never package versions and are replaced here by phase numbers, so they do not collide with the **5.0.0 security release** ([CHANGELOG.md](CHANGELOG.md)). The current plan is in [docs/ROADMAP.md](docs/ROADMAP.md).

This document tracks upcoming releases, technical phases, and step-by-step implementation tasks for **Agent Monitor** to maximize developer adoption, streamline onboarding, and provide fail-safe operational guardrails.

---

## 🎯 Release Overview

| Phase | Focus Area | Status | Primary Milestone |
| :--- | :--- | :--- | :--- |
| **Phase 1** | Zero-Friction Onboarding & Presets | ✅ Shipped in 4.2.0 | One-command setup (`--claude`, `--cursor`) & policy packs |
| **Phase 2** | Hosted Live Playground | ✅ Shipped in 4.2.0 | Interactive `/demo` on `agent-monitor.sarthaksharma.com.np` |
| **Phase 3** | FinOps & Doom-Loop Circuit Breaker | ✅ Shipped in 4.2.0 | Runaway agent prevention & token cost ceilings |
| **Phase 4** | Universal Multi-Model Support | ✅ Shipped in 4.2.0 | Anthropic, OpenAI, Gemini, DeepSeek, and Ollama providers |
| **Phase 5** | Out-of-Band Developer Notifications | ✅ Shipped in 4.2.0 | OS desktop alerts, browser alerts, & Slack/Discord webhooks |
| **Phase 6** | Git Time Machine & CI/CD Hardening | ✅ Shipped in 4.2.0 | 1-click workspace snapshot rollback & GitHub Action SARIF |

---

## Phase 1: Zero-Friction Onboarding & Policy Presets (shipped in 4.2.0)

**Goal:** Allow developers to integrate Agent Monitor into their existing workflow (Cursor, Claude Desktop) in under 30 seconds without manually editing JSON files.

- [x] **1.1 CLI Auto-Setup Command (`agent-monitor setup`)**
  - [x] Implement client config discovery in `packages/cli/src/commands/setup.ts`:
    - macOS / Linux / Windows paths for Claude Desktop (`claude_desktop_config.json`).
    - Cursor MCP config paths (`~/.cursor/mcp.json` or workspace `.cursor/mcp.json`).
    - Windsurf & Roo Code config paths.
  - [x] Create atomic backup mechanism (`.json.bak.<timestamp>`).
  - [x] Implement non-destructive MCP wrapper logic:
    - Parse existing `mcpServers` entries.
    - Wrap target execution command with `agent-monitor mcp proxy -- <original-command>`.
    - Preserve existing environment variables, working directories, and custom flags.
  - [x] Add CLI flags: `--claude`, `--cursor`, `--windsurf`, `--roo`, and `--auto` (auto-detect all installed).
  - [x] Add validation check (`agent-monitor setup --dry-run --validate`): boot each MCP server and verify it responds to the `initialize` JSON-RPC call.

- [x] **1.2 Curated Security Policy Presets (`agent-monitor policy preset`)**
  - [x] Create preset definitions in `packages/core/src/policy/presets.ts`:
    - `preset:dev` (Default developer mode: allows non-destructive tests, reads, git diff/commit; gates `git push`, npm publish, `rm -rf`, network exfiltration).
    - `preset:strict` (Zero-trust / air-gapped: read-only filesystem, zero process execution, zero network access).
    - `preset:soc2` (Enterprise compliance: strict secret redaction, `.env` file lockdown, mandatory audit chaining verification).
  - [x] Add CLI commands in `packages/cli`:
    - `agent-monitor policy preset list`: display available presets and descriptions.
    - `agent-monitor policy preset use <name>`: generate or merge preset into `agent-monitor.config.json`.
    - `agent-monitor policy preset show <name>`: inspect detailed rule breakdown.

---

## Phase 2: Hosted Live Demo Playground (shipped in 4.2.0)

**Goal:** Allow visitors on `https://agent-monitor.sarthaksharma.com.np/` to experience the full Web DevTools control plane without installing or cloning anything locally.

- [x] **2.1 Standalone Interactive Client-Side Demo Mode**
  - [x] Add a `demoMode` prop / query param (`?demo=true`) and fallback to `apps/web/src/app/page.tsx`.
  - [x] Create mock scenario data in `apps/web/src/demo/scenarios.ts`:
    - **Scenario A:** Prompt Injection Traversal (Agent attempts `cat ~/.aws/credentials` & `curl` exfiltration; flagged and blocked).
    - **Scenario B:** Deep Secret Redaction (Agent tool returns leaked tokens; masked as `[REDACTED:API_KEY]`).
    - **Scenario C:** Human-in-the-Loop Approval (Action paused on `git push origin release/v2.4`; visitor can click Approve/Deny and observe state update).
  - [x] Implement simulated EventSource / SSE mock generator in `apps/web/src/hooks/useSessionStream.ts` when running in demo mode.
  - [x] Add scenario switcher bar in the UI header to easily jump between scenarios.

- [x] **2.2 Hosted Deployment Integration**
  - [x] Configure `apps/web` client-side demo fallback and interactive scenario switcher.
  - [x] Update `landing/index.html` with announcement of v4.2.0, auto-setup instructions, and presets.

---

## Phase 3: Runaway Agent & FinOps Guardrails (shipped in 4.2.0)

**Goal:** Prevent autonomous coding agents from entering expensive doom loops (repeating identical failing edits/commands) or burning unexpected token budgets.

- [x] **3.1 Repetitive Action & Doom-Loop Breaker**
  - [x] Implement `computeActionSignature` and `REPETITIVE_ACTION_LOOP_RULE` in `packages/core/src/behavior/repetition.ts`.
  - [x] Add rolling action tracking in `BehavioralEngine` (`recentActions` buffer).
  - [x] Integrate doom-loop heuristic into `ActionInterceptor` and `McpStdioProxy` to automatically escalate `ALLOW` to `ASK` upon 3 consecutive identical operations.
  - [x] Verified with unit tests in `packages/core/test/repetition-loop.test.ts` and `packages/agent/test/interceptor-doom-loop.test.ts`.

- [x] **3.2 Token & Cost Ceiling Enforcer**
  - [x] Add usage tracking schema to `AgentSession` in `packages/core/src/events/types.ts` (`promptTokens`, `completionTokens`, `estimatedCostUsd`).
  - [x] Add CLI budget limit flags in `packages/cli`:
    - `--max-cost <usd>` (e.g., `--max-cost 2.50`)
    - `--max-tokens <count>` (e.g., `--max-tokens 150000`)
  - [x] Trip local Kill Switch circuit breaker cleanly if budget ceiling is exceeded during a run (`AutonomousCodingAgent`).
  - [x] Display real-time token count and cost estimate in Web Dashboard MetricCards and Header live usage badges.

---

## Phase 4: Universal Multi-Model Support (shipped in 4.2.0)

**Goal:** Allow users to run `agent-monitor run` with any major LLM provider, not just DeepSeek.

- [x] **4.1 Universal LLM Adapter Layer**
  - [x] Implement provider-agnostic client in `packages/agent/src/llm/`:
    - `packages/agent/src/llm/types.ts` (`LlmProviderName`, `LlmMessage`, `LlmToolDefinition`, `LlmResponse`, `TokenUsage`).
    - `packages/agent/src/llm/client.ts` (`UniversalLlmClient`, `resolveApiKey`, `getDefaultModel`, `getDefaultBaseUrl`).
    - `packages/agent/src/llm/agent.ts` (`AutonomousCodingAgent`, `estimateCostUsd`).
  - [x] Implement provider support in `UniversalLlmClient` (native Anthropic Messages API; OpenAI-compatible chat completions for the others):
    - OpenAI (GPT-4o, o3-mini, and custom OpenAI-compatible endpoints).
    - Anthropic (Claude 3.7 Sonnet, Claude 3.5 Sonnet / Haiku native messages API).
    - Gemini (Gemini 2.5 Pro / Flash).
    - Ollama (Local models: Qwen 2.5 Coder, Llama 3.3, DeepSeek R1).
    - DeepSeek & OpenRouter.
  - [x] Wire CLI flags in `packages/cli/src/commands/run.ts` and `packages/cli/src/index.ts`:
    - `--provider <openai|anthropic|gemini|deepseek|ollama|openrouter>`
    - `--model <model-name>`
    - `--base-url <custom-endpoint-url>`
    - `--api-key <custom-key>`
  - [x] Auto-detect available API keys from environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`).

---

## Phase 5: Out-of-Band & Developer Notifications (shipped in 4.2.0)

**Goal:** Ensure developers never miss an approval gate while an autonomous agent runs in the background.

- [x] **5.1 OS Desktop Notifications & Web Notifications**
  - [x] Implement system notifications in `packages/cli/src/notify.ts` when an action transitions to `waiting_approval`:
    - macOS: native Notification Center alerts via `osascript`.
    - Linux: `notify-send` integration.
    - Windows: PowerShell toast notifications.
  - [x] Notification payload: Action kind, target command/file, risk score, and reason.
  - [x] Add Web Notifications API in `apps/web/src/hooks/useSessionStream.ts` for in-browser notifications when tab is backgrounded.

- [x] **5.2 Out-of-Band Webhooks (Slack & Discord)**
  - [x] Add `sendWebhookAlert` in `packages/cli/src/notify.ts`:
    - Formats rich Slack-compatible blocks (`type: header`, `type: section`).
    - Formats rich Discord-compatible embeds with risk score, command preview, and session ID.
  - [x] Trigger webhook notification automatically if `AGENT_MONITOR_WEBHOOK_URL` is set in environment or config.

---

## Phase 6: Git Time Machine & CI/CD Hardening (shipped in 4.2.0)

**Goal:** Provide full peace of mind with instant workspace rollback and enterprise CI/CD integration.

- [x] **6.1 Git Workspace Snapshots & 1-Click Rollback**
  - [x] Implement pre-session git reference checkpointing in `packages/cli/src/git-snapshot.ts`:
    - Automatically create a hidden lightweight git checkpoint (`refs/agent-monitor/snapshots/<sessionId>`).
    - Captures dirty working tree and untracked files via `git stash create` and `git update-ref` without modifying branch or HEAD.
    - Persists snapshot history in `.agent-monitor/snapshots.json`.
  - [x] Implement rollback mechanism in `packages/cli/src/commands/rollback.ts`:
    - CLI command: `agent-monitor rollback [sessionId] [--dry-run] [--force] [--list]`
    - Cleanly revert working directory to pre-session state while cleaning newly created agent artifacts.
    - Full dry-run preview and interactive confirmation gate.

- [x] **6.2 Headless CI/CD Mode & SARIF Export**
  - [x] Add `--headless` mode to `agent-monitor run`:
    - Treat all `ASK` decisions as `DENY` (fail-closed) when running in non-interactive CI pipelines.
    - Automatically sets process exit code to 1 on blocked actions or runtime errors for CI gating.
  - [x] Implement SARIF (Static Analysis Results Interchange Format) exporter in `packages/core/src/audit/sarif.ts`:
    - OASIS SARIF v2.1.0 standard compliant JSON.
    - Translates blocked actions, policy violations, security incidents, and behavioral doom loops into standardized SARIF results.
  - [x] Wire CLI command:
    - `agent-monitor audit export --format sarif --out results.sarif`
    - Ready for GitHub Code Scanning / Advanced Security and CI/CD security quality gates.

---

## 📌 Implementation Checklist & Priority Sequence

```text
[COMPLETED] Phase 1: Zero-Friction Setup & Policy Presets (shipped in 4.2.0)
  ├── 1.1 CLI Auto-Setup Command (--claude, --cursor, --windsurf, --roo, --auto)
  └── 1.2 Curated Security Policy Presets (dev, strict, soc2)

[COMPLETED] Phase 2: Hosted Live Demo Playground (shipped in 4.2.0)
  ├── 2.1 Web Dashboard Demo Mode & Simulated SSE Engine
  └── 2.2 Hosted Deployment Integration (/demo on production domain)

[COMPLETED] Phase 3: Runaway Agent & FinOps Guardrails (shipped in 4.2.0)
  ├── 3.1 Doom-Loop & Repetitive Action Detection
  └── 3.2 Token Budget Limits (--max-cost, --max-tokens)

[COMPLETED] Phase 4: Universal Multi-Model Support (shipped in 4.2.0)
  ├── 4.1 Provider-Agnostic LLM Interface (UniversalLlmClient)
  └── 4.2 OpenAI / Anthropic / Gemini / DeepSeek / Ollama Adapters

[COMPLETED] Phase 5: Out-of-Band & Developer Notifications (shipped in 4.2.0)
  ├── 5.1 Desktop Notifications (macOS / Linux / Windows) & Web Notifications API
  └── 5.2 Slack & Discord Webhook Alerts

[COMPLETED] Phase 6: Git Time Machine & CI/CD Hardening (shipped in 4.2.0)
  ├── 6.1 Git Time Machine Snapshots & 1-Click Rollback (agent-monitor rollback)
  └── 6.2 Headless CI/CD Fail-Closed Mode & OASIS SARIF Export (--format sarif)
```

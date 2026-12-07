#!/usr/bin/env node
import { Command } from "commander";
import { runAgentCommand } from "./commands/run.js";
import { runServerCommand } from "./commands/server.js";
import { runPolicyCheckCommand } from "./commands/check.js";
import {
  runConfigInitCommand,
  runConfigValidateCommand,
} from "./commands/config.js";
import { runSessionsCommand } from "./commands/sessions.js";
import { runStatusCommand } from "./commands/status.js";
import { runMcpProxyCommand } from "./commands/mcp.js";
import { runKillCommand, runResumeCommand } from "./commands/kill.js";
import { runToolsCommand } from "./commands/tools.js";
import { runSecurityFlowsCommand } from "./commands/security.js";
import {
  runPolicyVersionsCommand,
  runPolicyRollbackCommand,
  runPolicyToggleRuleCommand,
  runPolicyDiffCommand,
  runPolicyHistoryCommand,
  runPolicyValidateCommand,
  runPolicyPresetListCommand,
  runPolicyPresetShowCommand,
  runPolicyPresetUseCommand,
  runPolicyImportCommand,
  runPolicyExportCommand,
} from "./commands/policy-v4.js";
import {
  runAuthStatusCommand,
  runAuthRotateCommand,
  runAuthPairCommand,
} from "./commands/auth.js";
import {
  runIncidentsListCommand,
  runIncidentShowCommand,
  runIncidentUpdateCommand,
  runIncidentEventsCommand,
} from "./commands/incidents.js";
import {
  runMcpListSourcesCommand,
  runMcpShowSourceCommand,
  runMcpQuarantineCommand,
  runMcpTrustCommand,
} from "./commands/mcp-sources.js";
import {
  runAuditVerifyCommand,
  runAuditExportCommand,
} from "./commands/audit.js";
import { runEventsCommand } from "./commands/events.js";
import { runHealthCommand } from "./commands/health.js";
import { runSetupCommand } from "./commands/setup.js";
import { runRollbackCommand } from "./commands/rollback.js";

const program = new Command();

program
  .name("agent-monitor")
  .description(
    "Agent Monitor — Production Control Plane & Security Operations for AI Agents (v5.0.0)",
  )
  .version("5.0.0");

// 1. Run Agent Task with Policy Monitoring
program
  .command("run")
  .description(
    "Run an autonomous coding agent with real-time activity monitoring, policy enforcement, and human approvals",
  )
  .requiredOption(
    "-t, --task <task>",
    "The task or prompt for the agent to execute",
  )
  .option(
    "-w, --workspace <path>",
    "Workspace directory path (defaults to current working directory)",
  )
  .option(
    "-p, --port <port>",
    "Monitor Server API port",
    (val) => parseInt(val, 10),
    4040,
  )
  .option(
    "--web-port <port>",
    "Custom external dashboard web port (defaults to server port)",
    (val) => parseInt(val, 10),
  )
  .option(
    "--provider <provider>",
    "LLM Provider (openai, anthropic, gemini, deepseek, ollama, openrouter)",
  )
  .option("--model <model>", "Target LLM model name")
  .option("--base-url <url>", "Custom OpenAI-compatible API base URL")
  .option("--api-key <key>", "API key for the selected provider")
  .option(
    "--max-tokens <tokens>",
    "Maximum cumulative token ceiling for the session (FinOps limit)",
    (val) => parseInt(val, 10),
  )
  .option(
    "--max-cost <dollars>",
    "Maximum cumulative USD cost limit for the session (FinOps limit)",
    (val) => parseFloat(val),
  )
  .option("--db <path>", "Custom SQLite database file path")
  .option("-c, --config <path>", "Path to agent-monitor.config.json")
  .option(
    "--keep-alive",
    "Keep the monitor server running after the agent task finishes",
  )
  .option(
    "--headless",
    "Run in non-interactive CI/CD mode (fail-closed on approval gates)",
  )
  .action(async (options) => {
    try {
      await runAgentCommand({
        task: options.task,
        workspace: options.workspace,
        port: options.port,
        webPort: options.webPort,
        provider: options.provider,
        model: options.model,
        baseUrl: options.baseUrl,
        apiKey: options.apiKey,
        maxTokens: options.maxTokens,
        maxCost: options.maxCost,
        db: options.db,
        config: options.config,
        keepAlive: options.keepAlive,
        headless: options.headless,
      });
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 2. Standalone Background Server & Web DevTools
program
  .command("server")
  .description(
    "Start the standalone Monitor Server to serve SQLite session history, embedded DevTools UI, and live SSE",
  )
  .option(
    "-p, --port <port>",
    "Monitor Server API port",
    (val) => parseInt(val, 10),
    4040,
  )
  .option("-w, --workspace <path>", "Workspace directory path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("-c, --config <path>", "Policy file imported when the database has no policy yet")
  .action(async (options) => {
    try {
      await runServerCommand({
        port: options.port,
        workspace: options.workspace,
        db: options.db,
        config: options.config,
      });
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 3. Policy Commands (`agent-monitor policy check`)
const policyCmd = program
  .command("policy")
  .description("Inspect, test, and simulate deterministic security policies");

policyCmd
  .command("check")
  .description(
    "Simulate policy evaluation on a target action/command without executing it (Dry Run)",
  )
  .option(
    "-a, --action <action>",
    "Action kind (e.g. process.exec, file.read, file.write)",
    "process.exec",
  )
  .option(
    "-c, --command <command>",
    'Target command to evaluate (e.g. "git push origin main", "npm test")',
  )
  .option(
    "-p, --path <path>",
    'Target file path to evaluate (e.g. ".env", "src/index.ts")',
  )
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--config <path>", "Preview this policy file instead of the active policy")
  .option("--db <path>", "Custom SQLite database file path")
  .option("--explain", "Show every matching rule in precedence order and why the winner was chosen")
  .option("--json", "Output the full evaluation trace as machine-readable JSON")
  .action(async (options) => {
    try {
      await runPolicyCheckCommand({
        action: options.action,
        command: options.command,
        path: options.path,
        workspace: options.workspace,
        config: options.config,
        explain: options.explain,
        json: options.json,
      });
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("versions")
  .description("List all recorded policy versions and show active version")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runPolicyVersionsCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("rollback <versionId>")
  .description("Rollback active security policy to a historical version")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--expect-revision <n>", "Fail unless the active policy is still at this revision")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (versionId, options) => {
    try {
      await runPolicyRollbackCommand(versionId, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("enable <ruleId>")
  .description("Enable a policy rule by ID")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--expect-revision <n>", "Fail unless the active policy is still at this revision")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (ruleId, options) => {
    try {
      await runPolicyToggleRuleCommand(ruleId, true, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("disable <ruleId>")
  .description("Disable a policy rule by ID without deleting it")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--expect-revision <n>", "Fail unless the active policy is still at this revision")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (ruleId, options) => {
    try {
      await runPolicyToggleRuleCommand(ruleId, false, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("diff <versionA> <versionB>")
  .description("Compute visual or JSON diff between two policy versions")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (versionA, versionB, options) => {
    try {
      await runPolicyDiffCommand(versionA, versionB, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("history")
  .description("Show policy audit and mutation history log")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runPolicyHistoryCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("validate <file>")
  .description(
    "Validate policy rules against safety schema, rule bounds, and consistency",
  )
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (file, options) => {
    try {
      await runPolicyValidateCommand(file, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

const presetCmd = policyCmd
  .command("preset")
  .description("List, inspect, and apply curated security policy presets");

presetCmd
  .command("list")
  .description("List all available curated policy presets")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runPolicyPresetListCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

presetCmd
  .command("show <presetName>")
  .description("Show the detailed rules and configuration of a preset")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (presetName, options) => {
    try {
      await runPolicyPresetShowCommand(presetName, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("import [file]")
  .description(
    "Apply agent-monitor.config.json (or [file]) as the new active policy in the database",
  )
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--dry-run", "Show what would change without importing")
  .option("--expect-revision <n>", "Fail unless the active policy is still at this revision")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (file, options) => {
    try {
      await runPolicyImportCommand({ ...options, file });
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

policyCmd
  .command("export")
  .description("Write the active policy from the database to agent-monitor.config.json")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("-o, --output <path>", "Target file, or - for stdout")
  .option("-f, --force", "Overwrite a file that differs from the active policy (a backup is kept)")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runPolicyExportCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

presetCmd
  .command("use <presetName>")
  .description("Apply a curated policy preset (writes agent-monitor.config.json and imports it)")
  .option("-w, --workspace <path>", "Workspace root path", process.cwd())
  .option("-f, --force", "Overwrite existing configuration without confirmation")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (presetName, options) => {
    try {
      await runPolicyPresetUseCommand(presetName, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// Direct alias: `agent-monitor check ...`
program
  .command("check")
  .description("Alias for policy check (Dry Run simulation)")
  .option("-a, --action <action>", "Action kind", "process.exec")
  .option("-c, --command <command>", "Target command")
  .option("-p, --path <path>", "Target file path")
  .option("-w, --workspace <path>", "Workspace root", process.cwd())
  .option("--config <path>", "Preview this policy file instead of the active policy")
  .option("--db <path>", "Custom SQLite database file path")
  .option("--explain", "Show every matching rule in precedence order and why the winner was chosen")
  .option("--json", "Output the full evaluation trace as machine-readable JSON")
  .action(async (options) => {
    try {
      await runPolicyCheckCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 4. One-Command Setup for AI Coding Agents (`agent-monitor setup`)
program
  .command("setup")
  .description(
    "Auto-configure and wrap MCP servers for Claude Desktop, Cursor, Windsurf, or Roo Code",
  )
  .option("--claude", "Target Claude Desktop configuration")
  .option("--cursor", "Target Cursor IDE configuration")
  .option("--windsurf", "Target Windsurf IDE configuration")
  .option("--roo", "Target Roo Code configuration")
  .option("--auto", "Auto-detect and wrap all installed MCP clients")
  .option("--dry-run", "Preview changes without modifying configuration files")
  .option(
    "--validate",
    "Boot each MCP server and verify it answers the JSON-RPC initialize handshake",
  )
  .option("--restore", "Restore original raw MCP configurations from backup")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--json", "Output pure machine-readable JSON")
  .action(async (options) => {
    try {
      await runSetupCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 5. Configuration Commands (`agent-monitor config init` / `validate`)
const configCmd = program
  .command("config")
  .description("Manage and bootstrap Agent Monitor configuration files");

configCmd
  .command("init")
  .description(
    "Generate a starter agent-monitor.config.json file in the current directory",
  )
  .option("-w, --workspace <path>", "Target workspace directory", process.cwd())
  .option("-f, --force", "Overwrite existing configuration file if present")
  .action(async (options) => {
    try {
      await runConfigInitCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

configCmd
  .command("validate [path]")
  .description(
    "Validate syntax and policy rules of an agent-monitor.config.json file",
  )
  .option("-w, --workspace <path>", "Target workspace directory", process.cwd())
  .action(async (configPath, options) => {
    try {
      await runConfigValidateCommand(configPath, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 5. Session History Command (`agent-monitor sessions`)
program
  .command("sessions")
  .description("List recorded agent sessions from SQLite storage")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option(
    "-n, --limit <count>",
    "Number of sessions to show",
    (val) => parseInt(val, 10),
    20,
  )
  .action(async (options) => {
    try {
      await runSessionsCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 6. System Status Command (`agent-monitor status`)
program
  .command("status")
  .description(
    "Show system status, SQLite storage size, and active configuration",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option(
    "-p, --port <port>",
    "Monitor Server port to probe",
    (val) => parseInt(val, 10),
    4040,
  )
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runStatusCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 6b. Health Diagnostics Command (`agent-monitor health`)
program
  .command("health")
  .description(
    "Run comprehensive system, database integrity, and server health diagnostics",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option(
    "-p, --port <port>",
    "Monitor Server port to probe",
    (val) => parseInt(val, 10),
    4040,
  )
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runHealthCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 7. MCP Transparent Proxy Command (`agent-monitor mcp proxy -- <command>`)
const mcpCmd = program
  .command("mcp")
  .description(
    "Transparent Model Context Protocol (MCP) gateway & security controls",
  );

mcpCmd
  .command("proxy")
  .description(
    "Wrap an external MCP server process over stdio with deterministic policy enforcement and tool fingerprinting",
  )
  .argument(
    "<command...>",
    "Downstream command to execute (e.g. npx -y @modelcontextprotocol/server-filesystem /tmp)",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("-s, --session <id>", "Session ID to associate or resume")
  .option(
    "--server-name <name>",
    "Descriptive name for the downstream MCP server",
  )
  .option(
    "-p, --port <port>",
    "Monitor Server port",
    (val) => parseInt(val, 10),
    4040,
  )
  .option("--db <path>", "Custom SQLite database file path")
  .option("-c, --config <path>", "Path to agent-monitor.config.json")
  .option(
    "--no-server",
    "Disable background HTTP/SSE server for this proxy session",
  )
  .action(async (command, options) => {
    try {
      await runMcpProxyCommand({
        command,
        workspace: options.workspace,
        session: options.session,
        serverName: options.serverName,
        port: options.port,
        db: options.db,
        config: options.config,
        server: options.server,
      });
    } catch (err: any) {
      process.stderr.write(`\n❌ MCP Proxy Error: ${err.message}\n`);
      process.exit(1);
    }
  });

mcpCmd
  .command("list")
  .description(
    "List registered downstream MCP server sources and health status",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runMcpListSourcesCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

mcpCmd
  .command("show <sourceId>")
  .description("Show detailed runtime and quarantine status for an MCP source")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (sourceId, options) => {
    try {
      await runMcpShowSourceCommand(sourceId, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

mcpCmd
  .command("quarantine <sourceId>")
  .description("Quarantine an untrusted or compromised MCP source immediately")
  .requiredOption(
    "-r, --reason <reason>",
    "Reason for quarantining this MCP source",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (sourceId, options) => {
    try {
      await runMcpQuarantineCommand(sourceId, options.reason, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

mcpCmd
  .command("trust <sourceId>")
  .description("Trust and lift quarantine on an MCP source")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (sourceId, options) => {
    try {
      await runMcpTrustCommand(sourceId, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 8. Kill Switch Commands (`agent-monitor kill` / `resume`)
program
  .command("kill")
  .description(
    "Activate the authoritative local circuit breaker / kill switch for an agent session",
  )
  .option(
    "-s, --session <id>",
    "Target session ID (defaults to active session)",
  )
  .option(
    "-r, --reason <reason>",
    "Reason for killing the session",
    "Operator activated kill switch via CLI",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option(
    "-p, --port <port>",
    "Monitor Server port to notify",
    (val) => parseInt(val, 10),
    4040,
  )
  .action(async (options) => {
    try {
      await runKillCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

program
  .command("resume")
  .description(
    "Deactivate the kill switch and resume execution for an agent session",
  )
  .option(
    "-s, --session <id>",
    "Target session ID (defaults to active session)",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option(
    "-p, --port <port>",
    "Monitor Server port to notify",
    (val) => parseInt(val, 10),
    4040,
  )
  .action(async (options) => {
    try {
      await runResumeCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 9. External Tool Inspection (`agent-monitor tools`)
program
  .command("tools")
  .description(
    "Inspect external tool fingerprints, baseline integrity, and mutation status (rug-pull detection)",
  )
  .option("-s, --session <id>", "Target session ID")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option(
    "-p, --port <port>",
    "Monitor Server port to query",
    (val) => parseInt(val, 10),
    4040,
  )
  .action(async (options) => {
    try {
      await runToolsCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 10. Behavioral Data Flow Inspection (`agent-monitor security flows`)
const secCmd = program
  .command("security")
  .description(
    "Inspect security data flows and behavioral sequence violations",
  );

secCmd
  .command("flows")
  .description(
    "Inspect detected behavioral data-flow sequences and multi-step exfiltration attempts",
  )
  .option("-s, --session <id>", "Target session ID")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option(
    "-p, --port <port>",
    "Monitor Server port to query",
    (val) => parseInt(val, 10),
    4040,
  )
  .action(async (options) => {
    try {
      await runSecurityFlowsCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 11. Incidents Command (`agent-monitor incidents`)
const incCmd = program
  .command("incidents")
  .description("Manage and investigate security incidents");

incCmd
  .command("list", { isDefault: true })
  .description("List security incidents recorded by the control plane")
  .option("-s, --session <id>", "Filter by session ID")
  .option(
    "--status <status>",
    "Filter by status (OPEN, INVESTIGATING, CONTAINED, RESOLVED, FALSE_POSITIVE)",
  )
  .option(
    "--severity <severity>",
    "Filter by severity (CRITICAL, HIGH, MEDIUM, LOW)",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runIncidentsListCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

incCmd
  .command("show <id>")
  .description("Show detailed security incident information")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (id, options) => {
    try {
      await runIncidentShowCommand(id, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

incCmd
  .command("update <id>")
  .description("Update security incident status or resolution notes")
  .option(
    "--status <status>",
    "New status (OPEN, INVESTIGATING, CONTAINED, RESOLVED, FALSE_POSITIVE)",
  )
  .option("--severity <severity>", "New severity (CRITICAL, HIGH, MEDIUM, LOW)")
  .option("--notes <notes>", "Resolution notes or comments")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (id, options) => {
    try {
      await runIncidentUpdateCommand(id, options, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

incCmd
  .command("events <id>")
  .description("List audit events tied to a security incident")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (id, options) => {
    try {
      await runIncidentEventsCommand(id, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 12. Audit Trail Integrity Command (`agent-monitor audit verify`)
const auditCmd = program
  .command("audit")
  .description("Verify cryptographic integrity of the SQLite audit log");

auditCmd
  .command("verify")
  .description("Verify SHA-256 hash chaining of audit events across sessions")
  .option(
    "-s, --session <id>",
    "Target session ID (verifies all sessions if omitted)",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runAuditVerifyCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

auditCmd
  .command("export")
  .description(
    "Export deterministic, canonical cryptographically-chained event ledger or SARIF report",
  )
  .option("-s, --session <id>", "Filter export by session ID")
  .option("-o, --output <path>", "Write exported ledger to a file path")
  .option("--out <path>", "Alias for --output")
  .option(
    "-f, --format <format>",
    "Export format (ledger, sarif, json)",
    "ledger",
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runAuditExportCommand({
        ...options,
        output: options.output ?? options.out,
      });
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 13. Events Stream Command (`agent-monitor events`)
program
  .command("events")
  .description("Inspect chronological event log stream with filtering")
  .option("-s, --session <id>", "Filter by session ID")
  .option(
    "-t, --type <type>",
    "Filter by event type (e.g. action.blocked, incident.created)",
  )
  .option(
    "-n, --limit <count>",
    "Maximum number of events to show",
    (val) => parseInt(val, 10),
    50,
  )
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--db <path>", "Custom SQLite database file path")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runEventsCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// 14. Git Time Machine Workspace Rollback (`agent-monitor rollback`)
program
  .command("rollback [sessionId]")
  .description(
    "Roll back working directory to the pre-session git snapshot (Git Time Machine)",
  )
  .option("-w, --workspace <path>", "Workspace directory path", process.cwd())
  .option(
    "--dry-run",
    "Preview files that will be restored or removed without changing disk state",
  )
  .option(
    "-f, --force",
    "Skip confirmation prompt and clean newly created untracked agent files",
  )
  .option("--list", "List all available session snapshots")
  .action(async (sessionId, options) => {
    try {
      await runRollbackCommand(sessionId, options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

// API authentication
const authCmd = program
  .command("auth")
  .description("Manage the local API token and dashboard pairing");

authCmd
  .command("status")
  .description("Show the API token file location, permissions and fingerprint (never the token)")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runAuthStatusCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

authCmd
  .command("rotate")
  .description("Generate a new API token (also recovers a missing or corrupt token); signs out dashboards")
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runAuthRotateCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

authCmd
  .command("pair")
  .description("Get a single-use pairing code for the dashboard from the running server")
  .option("-p, --port <port>", "Monitor Server API port", (val) => parseInt(val, 10))
  .option("--json", "Output pure machine-readable JSON format")
  .action(async (options) => {
    try {
      await runAuthPairCommand(options);
    } catch (err: any) {
      console.error(`\n❌ Error: ${err.message}`);
      process.exit(1);
    }
  });

program.parse(process.argv);

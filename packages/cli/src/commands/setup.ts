import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import pc from "picocolors";
import { ensureAuthToken } from "@agent-monitor/server";

export type SupportedClient = "claude" | "cursor" | "windsurf" | "roo";

export interface SetupCommandOptions {
  claude?: boolean;
  cursor?: boolean;
  windsurf?: boolean;
  roo?: boolean;
  auto?: boolean;
  dryRun?: boolean;
  validate?: boolean;
  restore?: boolean;
  workspace?: string;
  json?: boolean;
}

export interface ClientConfigTarget {
  client: SupportedClient;
  displayName: string;
  configPath: string;
  exists: boolean;
}

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: any;
}

export interface McpClientConfigFile {
  mcpServers?: Record<string, McpServerConfig>;
  [key: string]: any;
}

export interface McpProbeResult {
  ok: boolean;
  durationMs: number;
  serverInfo?: { name?: string; version?: string };
  error?: string;
}

export interface ServerWrapResult {
  serverName: string;
  action: "wrapped" | "already_wrapped" | "skipped";
  originalCommand: string;
  newCommand?: string;
  newArgs?: string[];
  validation?: McpProbeResult;
}

export interface ClientSetupResult {
  client: SupportedClient;
  displayName: string;
  configPath: string;
  status: "configured" | "skipped_no_config" | "no_servers" | "restored" | "already_up_to_date";
  backupPath?: string;
  servers: ServerWrapResult[];
}

/**
 * Returns candidate paths for supported AI coding agent / MCP client configurations.
 */
export function getCandidateConfigPaths(workspaceRoot = process.cwd()): ClientConfigTarget[] {
  const home = os.homedir();
  const platform = process.platform;

  const targets: ClientConfigTarget[] = [];

  // 1. Claude Desktop
  let claudePath = "";
  if (platform === "darwin") {
    claudePath = path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  } else if (platform === "win32") {
    claudePath = path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  } else {
    claudePath = path.join(home, ".config", "Claude", "claude_desktop_config.json");
  }
  targets.push({
    client: "claude",
    displayName: "Claude Desktop",
    configPath: claudePath,
    exists: fs.existsSync(claudePath),
  });

  // 2. Cursor (Check global first, then ~/.cursor, then workspace)
  let cursorPath = "";
  if (platform === "darwin") {
    cursorPath = path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "cursor.mcp", "mcp.json");
  } else if (platform === "win32") {
    cursorPath = path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Cursor", "User", "globalStorage", "cursor.mcp", "mcp.json");
  } else {
    cursorPath = path.join(home, ".config", "Cursor", "User", "globalStorage", "cursor.mcp", "mcp.json");
  }

  // Fallbacks for Cursor: ~/.cursor/mcp.json or workspace .cursor/mcp.json
  if (!fs.existsSync(cursorPath)) {
    const homeCursor = path.join(home, ".cursor", "mcp.json");
    const workspaceCursor = path.join(workspaceRoot, ".cursor", "mcp.json");
    if (fs.existsSync(homeCursor)) {
      cursorPath = homeCursor;
    } else if (fs.existsSync(workspaceCursor)) {
      cursorPath = workspaceCursor;
    }
  }

  targets.push({
    client: "cursor",
    displayName: "Cursor IDE",
    configPath: cursorPath,
    exists: fs.existsSync(cursorPath),
  });

  // 3. Windsurf
  const windsurfPath = path.join(home, ".codeium", "windsurf", "mcp_config.json");
  targets.push({
    client: "windsurf",
    displayName: "Windsurf IDE",
    configPath: windsurfPath,
    exists: fs.existsSync(windsurfPath),
  });

  // 4. Roo Code (VS Code extension global settings, then workspace .roo/mcp.json)
  const vscodeUserDir =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Code", "User")
      : platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Code", "User")
        : path.join(home, ".config", "Code", "User");
  let rooPath = path.join(vscodeUserDir, "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json");
  const workspaceRoo = path.join(workspaceRoot, ".roo", "mcp.json");
  if (!fs.existsSync(rooPath) && fs.existsSync(workspaceRoo)) {
    rooPath = workspaceRoo;
  }
  targets.push({
    client: "roo",
    displayName: "Roo Code",
    configPath: rooPath,
    exists: fs.existsSync(rooPath),
  });

  return targets;
}

/**
 * Checks if a given MCP server config is already intercepted by Agent Monitor.
 */
export function isServerAlreadyWrapped(server: McpServerConfig): boolean {
  if (server.command === "agent-monitor" || server.command === "agent-monitor-cli") {
    return true;
  }
  if (server.command === "npx" && Array.isArray(server.args)) {
    const argsStr = server.args.join(" ");
    if (argsStr.includes("@agent-monitor/cli") || argsStr.includes("agent-monitor")) {
      return true;
    }
  }
  return false;
}

/**
 * Wraps an MCP server entry so it runs through `agent-monitor mcp proxy -- <original>`.
 */
export function wrapServerConfig(server: McpServerConfig, serverName?: string): McpServerConfig {
  const originalCommand = server.command;
  const originalArgs = server.args || [];
  // A stable, per-entry name gives each server its own source identity for
  // quarantine, trust and tool fingerprints (otherwise every npx server is "mcp:npx").
  const nameArgs = serverName ? ["--server-name", serverName] : [];

  return {
    ...server,
    command: "npx",
    args: ["-y", "@agent-monitor/cli", "mcp", "proxy", ...nameArgs, "--", originalCommand, ...originalArgs],
  };
}

/**
 * True for entries wrapped by an older `setup` that did not pass `--server-name`.
 */
export function isWrappedWithoutServerName(server: McpServerConfig): boolean {
  if (!isServerAlreadyWrapped(server) || !Array.isArray(server.args)) return false;
  const sep = server.args.indexOf("--");
  const proxyArgs = sep === -1 ? server.args : server.args.slice(0, sep);
  return proxyArgs.includes("proxy") && !proxyArgs.includes("--server-name");
}

/**
 * Unwraps an MCP server entry back to its raw original command.
 */
export function unwrapServerConfig(server: McpServerConfig): McpServerConfig {
  if (!isServerAlreadyWrapped(server)) {
    return server;
  }

  if (server.command === "npx" && Array.isArray(server.args)) {
    const proxyIdx = server.args.indexOf("--");
    if (proxyIdx !== -1 && proxyIdx + 1 < server.args.length) {
      const origCmd = server.args[proxyIdx + 1];
      const origArgs = server.args.slice(proxyIdx + 2);
      return {
        ...server,
        command: origCmd,
        args: origArgs,
      };
    }
  }

  return server;
}

/**
 * Executes setup or restore for a single client target.
 */
export function processClientConfig(
  target: ClientConfigTarget,
  options: { dryRun?: boolean; restore?: boolean } = {},
): ClientSetupResult {
  if (!target.exists) {
    return {
      client: target.client,
      displayName: target.displayName,
      configPath: target.configPath,
      status: "skipped_no_config",
      servers: [],
    };
  }

  const raw = fs.readFileSync(target.configPath, "utf8");
  let parsed: McpClientConfigFile;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`Failed to parse ${target.configPath}: ${err.message}`);
  }

  const servers = parsed.mcpServers || {};
  const serverNames = Object.keys(servers);

  if (serverNames.length === 0) {
    return {
      client: target.client,
      displayName: target.displayName,
      configPath: target.configPath,
      status: "no_servers",
      servers: [],
    };
  }

  // RESTORE MODE
  if (options.restore) {
    const serverResults: ServerWrapResult[] = [];
    const restoredServers: Record<string, McpServerConfig> = {};

    for (const name of serverNames) {
      const current = servers[name];
      if (isServerAlreadyWrapped(current)) {
        const unwrapped = unwrapServerConfig(current);
        restoredServers[name] = unwrapped;
        serverResults.push({
          serverName: name,
          action: "wrapped",
          originalCommand: current.command,
          newCommand: unwrapped.command,
          newArgs: unwrapped.args,
        });
      } else {
        restoredServers[name] = current;
        serverResults.push({
          serverName: name,
          action: "skipped",
          originalCommand: current.command,
        });
      }
    }

    if (!options.dryRun) {
      const backupPath = `${target.configPath}.unwrapped.bak.${Date.now()}`;
      fs.writeFileSync(backupPath, raw, "utf8");
      parsed.mcpServers = restoredServers;
      fs.writeFileSync(target.configPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
      return {
        client: target.client,
        displayName: target.displayName,
        configPath: target.configPath,
        status: "restored",
        backupPath,
        servers: serverResults,
      };
    }

    return {
      client: target.client,
      displayName: target.displayName,
      configPath: target.configPath,
      status: "restored",
      servers: serverResults,
    };
  }

  // WRAP MODE
  const serverResults: ServerWrapResult[] = [];
  const updatedServers: Record<string, McpServerConfig> = {};
  let anyModified = false;

  for (const name of serverNames) {
    const current = servers[name];
    if (typeof current.command !== "string" || current.command.length === 0) {
      // Remote (url/SSE) servers have no local process to wrap.
      updatedServers[name] = current;
      serverResults.push({
        serverName: name,
        action: "skipped",
        originalCommand: "",
      });
    } else if (isWrappedWithoutServerName(current) && current.command === "npx") {
      // Upgrade in place: re-wrap the original command with a distinct server name.
      const wrapped = wrapServerConfig(unwrapServerConfig(current), name);
      updatedServers[name] = wrapped;
      anyModified = true;
      serverResults.push({
        serverName: name,
        action: "wrapped",
        originalCommand: current.command,
        newCommand: wrapped.command,
        newArgs: wrapped.args,
      });
    } else if (isServerAlreadyWrapped(current)) {
      updatedServers[name] = current;
      serverResults.push({
        serverName: name,
        action: "already_wrapped",
        originalCommand: current.command,
      });
    } else {
      const wrapped = wrapServerConfig(current, name);
      updatedServers[name] = wrapped;
      anyModified = true;
      serverResults.push({
        serverName: name,
        action: "wrapped",
        originalCommand: current.command,
        newCommand: wrapped.command,
        newArgs: wrapped.args,
      });
    }
  }

  if (!anyModified) {
    return {
      client: target.client,
      displayName: target.displayName,
      configPath: target.configPath,
      status: "already_up_to_date",
      servers: serverResults,
    };
  }

  let backupPath: string | undefined;
  if (!options.dryRun) {
    backupPath = `${target.configPath}.bak.${Date.now()}`;
    fs.writeFileSync(backupPath, raw, "utf8");
    parsed.mcpServers = updatedServers;
    fs.writeFileSync(target.configPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  }

  return {
    client: target.client,
    displayName: target.displayName,
    configPath: target.configPath,
    status: "configured",
    backupPath,
    servers: serverResults,
  };
}

/**
 * Boots an MCP server over stdio and checks that it answers a JSON-RPC
 * `initialize` request. The child process is always terminated afterwards.
 */
export function probeMcpServer(
  server: McpServerConfig,
  timeoutMs = 10000,
): Promise<McpProbeResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let stdoutBuffer = "";
    let stderrTail = "";

    const child = spawn(server.command, server.args || [], {
      cwd: typeof server.cwd === "string" ? server.cwd : undefined,
      env: { ...process.env, ...(server.env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
    });

    const finish = (result: Omit<McpProbeResult, "durationMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners("data");
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      resolve({ ...result, durationMs: Date.now() - startedAt });
    };

    const timer = setTimeout(
      () => finish({ ok: false, error: `No initialize response within ${timeoutMs}ms` }),
      timeoutMs,
    );

    child.on("error", (err) => finish({ ok: false, error: err.message }));
    child.on("exit", (code, signal) => {
      const detail = stderrTail.trim().split("\n").pop();
      finish({
        ok: false,
        error: `Server exited before responding (${signal ? `signal ${signal}` : `code ${code}`})${detail ? `: ${detail}` : ""}`,
      });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      let newlineIdx: number;
      while ((newlineIdx = stdoutBuffer.indexOf("\n")) !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (!line) continue;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // Ignore non-JSON log output on stdout
        }
        if (message?.id !== 1) continue;
        if (message.error) {
          finish({ ok: false, error: `initialize failed: ${message.error.message || "unknown error"}` });
        } else {
          finish({ ok: true, serverInfo: message.result?.serverInfo });
        }
        return;
      }
    });

    child.stdin?.on("error", () => {
      // Server closed stdin early; the exit handler reports the failure.
    });
    child.stdin?.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "agent-monitor-setup", version: "1.0.0" },
        },
      }) + "\n",
    );
  });
}

/**
 * Probes every local (command-based) MCP server in a client config file,
 * using the original command for servers that are already wrapped.
 */
async function validateClientServers(
  target: ClientConfigTarget,
): Promise<Map<string, McpProbeResult>> {
  const results = new Map<string, McpProbeResult>();
  if (!target.exists) return results;

  let parsed: McpClientConfigFile;
  try {
    parsed = JSON.parse(fs.readFileSync(target.configPath, "utf8"));
  } catch {
    return results; // processClientConfig reports the parse error
  }

  const entries = Object.entries(parsed.mcpServers || {}).filter(
    ([, server]) => typeof server.command === "string" && server.command.length > 0,
  );
  const probes = await Promise.all(
    entries.map(([, server]) => probeMcpServer(unwrapServerConfig(server))),
  );
  entries.forEach(([name], i) => results.set(name, probes[i]));
  return results;
}

/**
 * CLI command entry point for `agent-monitor setup`.
 */
export async function runSetupCommand(options: SetupCommandOptions = {}): Promise<void> {
  const workspaceRoot = path.resolve(options.workspace || process.cwd());
  const allTargets = getCandidateConfigPaths(workspaceRoot);

  // Per-install API token for the local API (created once; never printed).
  if (!options.dryRun && !options.restore) {
    try {
      const token = ensureAuthToken();
      if (token.created && !options.json) {
        console.log(pc.dim(`\n  Created the local API token: ${token.path} (mode 600)`));
      }
    } catch (err: any) {
      if (!options.json) {
        console.error(pc.yellow(`\n⚠️  Could not create the local API token: ${err.message}`));
      }
    }
  }

  // Filter targets based on flags
  let selectedTargets: ClientConfigTarget[] = [];
  if (options.claude) {
    selectedTargets.push(...allTargets.filter((t) => t.client === "claude"));
  }
  if (options.cursor) {
    selectedTargets.push(...allTargets.filter((t) => t.client === "cursor"));
  }
  if (options.windsurf) {
    selectedTargets.push(...allTargets.filter((t) => t.client === "windsurf"));
  }
  if (options.roo) {
    selectedTargets.push(...allTargets.filter((t) => t.client === "roo"));
  }

  // If no specific client selected or --auto, target all found existing configs
  if (selectedTargets.length === 0 || options.auto) {
    selectedTargets = allTargets.filter((t) => t.exists);
    if (selectedTargets.length === 0 && !options.json) {
      console.log(pc.yellow("\n⚠️  No existing MCP client configurations were auto-detected."));
      console.log(pc.dim("Expected locations:"));
      for (const t of allTargets) {
        console.log(`  - ${pc.bold(t.displayName)}: ${pc.dim(t.configPath)}`);
      }
      console.log();
      console.log("You can specify a target directly using --claude, --cursor, --windsurf, or --roo.\n");
      return;
    }
  }

  const results: ClientSetupResult[] = [];
  for (const target of selectedTargets) {
    try {
      // Probe before rewriting so validation always runs the original commands.
      const validations =
        options.validate && !options.restore
          ? await validateClientServers(target)
          : new Map<string, McpProbeResult>();
      const res = processClientConfig(target, {
        dryRun: options.dryRun,
        restore: options.restore,
      });
      for (const server of res.servers) {
        server.validation = validations.get(server.serverName);
      }
      results.push(res);
    } catch (err: any) {
      if (options.json) {
        console.log(JSON.stringify({ error: err.message, client: target.client }, null, 2));
        process.exitCode = 1;
        return;
      }
      console.error(pc.red(`\n❌ Error processing ${target.displayName}: ${err.message}`));
    }
  }

  const failedProbes = results.flatMap((r) => r.servers).filter((s) => s.validation && !s.validation.ok);
  if (failedProbes.length > 0) {
    process.exitCode = 1;
  }

  if (options.json) {
    console.log(JSON.stringify({ results, dryRun: Boolean(options.dryRun), restore: Boolean(options.restore) }, null, 2));
    return;
  }

  // Pretty Console Output
  const modeHeader = options.restore
    ? "AGENT MONITOR — Restore Original MCP Configurations"
    : options.dryRun
      ? "AGENT MONITOR — Auto-Setup Preview (Dry Run)"
      : "AGENT MONITOR — One-Command MCP Security Setup (v5.0.0)";

  console.log(pc.bold(`\n${modeHeader}\n`));

  for (const res of results) {
    console.log(`  ${pc.bold(res.displayName)} (${pc.cyan(res.configPath)})`);

    if (res.status === "skipped_no_config") {
      console.log(`    ${pc.dim("• Config file does not exist. Skipped.")}\n`);
      continue;
    }

    if (res.status === "no_servers") {
      console.log(`    ${pc.dim("• No 'mcpServers' entries defined in file.")}\n`);
      continue;
    }

    if (res.status === "already_up_to_date") {
      console.log(`    ${pc.green("✓ All MCP servers are already protected by Agent Monitor.")}`);
      for (const s of res.servers) {
        const label = s.action === "skipped" ? "remote server, not wrapped" : "already wrapped";
        console.log(`      - ${pc.bold(s.serverName)}: ${pc.dim(label)}${formatValidation(s.validation)}`);
      }
      console.log();
      continue;
    }

    if (res.status === "restored") {
      console.log(`    ${pc.green("✓ Successfully restored raw MCP configurations.")}`);
      for (const s of res.servers) {
        console.log(`      - ${pc.bold(s.serverName)}: unwrapped -> ${pc.cyan(s.newCommand || s.originalCommand)}`);
      }
      if (res.backupPath) {
        console.log(`    ${pc.dim(`Pre-restore backup saved: ${res.backupPath}`)}`);
      }
      console.log();
      continue;
    }

    if (res.status === "configured") {
      const verb = options.dryRun ? "Would protect" : "Protected";
      console.log(`    ${pc.green(`✓ ${verb} ${res.servers.filter((s) => s.action === "wrapped").length} MCP servers:`)}`);
      for (const s of res.servers) {
        if (s.action === "wrapped") {
          console.log(`      + ${pc.bold(s.serverName)}: ${pc.dim(s.originalCommand)} -> ${pc.cyan("agent-monitor proxy")}${formatValidation(s.validation)}`);
        } else if (s.action === "skipped") {
          console.log(`      • ${pc.bold(s.serverName)}: ${pc.dim("remote server, not wrapped")}`);
        } else {
          console.log(`      • ${pc.bold(s.serverName)}: ${pc.dim("already protected")}${formatValidation(s.validation)}`);
        }
      }
      if (res.backupPath) {
        console.log(`    ${pc.dim(`Atomic backup created: ${res.backupPath}`)}`);
      }
      console.log();
    }
  }

  if (failedProbes.length > 0) {
    console.log(pc.red(`❌ ${failedProbes.length} MCP server(s) failed the initialize handshake check.\n`));
  }

  if (!options.dryRun && !options.restore) {
    console.log(pc.bold("🛡️ Protection active:"));
    console.log("  When your AI coding agent calls tools, Agent Monitor will automatically intercept,");
    console.log("  enforce policies, redact leaked secrets, and stream live events to DevTools.\n");
    console.log(pc.dim("  To revert changes at any time: agent-monitor setup --restore\n"));
  }
}

function formatValidation(validation?: McpProbeResult): string {
  if (!validation) return "";
  if (validation.ok) {
    const info = validation.serverInfo?.name ? ` ${validation.serverInfo.name}` : "";
    return `  ${pc.green(`✓ initialize OK${info} (${validation.durationMs}ms)`)}`;
  }
  return `  ${pc.red(`✗ ${validation.error}`)}`;
}

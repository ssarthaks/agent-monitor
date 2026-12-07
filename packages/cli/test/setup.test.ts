import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  isServerAlreadyWrapped,
  wrapServerConfig,
  unwrapServerConfig,
  processClientConfig,
  probeMcpServer,
  getCandidateConfigPaths,
  ClientConfigTarget,
} from "../src/commands/setup.js";

describe("CLI Auto-Setup & MCP Wrapper (v4.2.0)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-monitor-setup-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("identifies unwrapped and already wrapped MCP servers accurately", () => {
    const rawServer = {
      command: "node",
      args: ["/path/to/server.js"],
      env: { API_KEY: "secret" },
    };
    expect(isServerAlreadyWrapped(rawServer)).toBe(false);

    const binaryWrapped = {
      command: "agent-monitor",
      args: ["mcp", "proxy", "--", "node", "/path/to/server.js"],
    };
    expect(isServerAlreadyWrapped(binaryWrapped)).toBe(true);

    const npxWrapped = {
      command: "npx",
      args: [
        "-y",
        "@agent-monitor/cli",
        "mcp",
        "proxy",
        "--",
        "node",
        "/path/to/server.js",
      ],
    };
    expect(isServerAlreadyWrapped(npxWrapped)).toBe(true);
  });

  it("wraps raw MCP server while preserving env and args", () => {
    const rawServer = {
      command: "uvx",
      args: ["mcp-server-git", "--repository", "/my/repo"],
      env: { GITHUB_TOKEN: "ghp_12345" },
    };

    const wrapped = wrapServerConfig(rawServer);
    expect(wrapped.command).toBe("npx");
    expect(wrapped.args).toEqual([
      "-y",
      "@agent-monitor/cli",
      "mcp",
      "proxy",
      "--",
      "uvx",
      "mcp-server-git",
      "--repository",
      "/my/repo",
    ]);
    expect(wrapped.env).toEqual({ GITHUB_TOKEN: "ghp_12345" });
  });

  it("unwraps a wrapped MCP server cleanly back to original state", () => {
    const wrappedServer = {
      command: "npx",
      args: [
        "-y",
        "@agent-monitor/cli",
        "mcp",
        "proxy",
        "--",
        "uvx",
        "mcp-server-git",
        "--repository",
        "/my/repo",
      ],
      env: { GITHUB_TOKEN: "ghp_12345" },
    };

    const unwrapped = unwrapServerConfig(wrappedServer);
    expect(unwrapped.command).toBe("uvx");
    expect(unwrapped.args).toEqual([
      "mcp-server-git",
      "--repository",
      "/my/repo",
    ]);
    expect(unwrapped.env).toEqual({ GITHUB_TOKEN: "ghp_12345" });
  });

  it("processes client config with atomic backup and wrapping", () => {
    const configPath = path.join(tmpDir, "claude_desktop_config.json");
    const initialConfig = {
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users"],
        },
        sqlite: {
          command: "uvx",
          args: ["mcp-server-sqlite", "--db-path", "/data.db"],
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

    const target: ClientConfigTarget = {
      client: "claude",
      displayName: "Claude Desktop",
      configPath,
      exists: true,
    };

    // 1. Wrap servers
    const result = processClientConfig(target);
    expect(result.status).toBe("configured");
    expect(result.servers.length).toBe(2);
    expect(result.servers[0].action).toBe("wrapped");
    expect(result.servers[1].action).toBe("wrapped");
    expect(result.backupPath).toBeDefined();
    expect(fs.existsSync(result.backupPath!)).toBe(true);

    // Verify modified file on disk
    const modifiedRaw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(modifiedRaw.mcpServers.filesystem.command).toBe("npx");
    expect(modifiedRaw.mcpServers.filesystem.args[1]).toBe("@agent-monitor/cli");
    expect(modifiedRaw.mcpServers.sqlite.command).toBe("npx");
    expect(modifiedRaw.mcpServers.sqlite.args[1]).toBe("@agent-monitor/cli");

    // 2. Running again should report already_up_to_date without modifying
    const resultIdempotent = processClientConfig(target);
    expect(resultIdempotent.status).toBe("already_up_to_date");

    // 3. Restore mode restores original commands
    const resultRestore = processClientConfig(target, { restore: true });
    expect(resultRestore.status).toBe("restored");

    const restoredRaw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(restoredRaw.mcpServers.filesystem.command).toBe("npx");
    expect(restoredRaw.mcpServers.filesystem.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "/Users",
    ]);
    expect(restoredRaw.mcpServers.sqlite.command).toBe("uvx");
    expect(restoredRaw.mcpServers.sqlite.args).toEqual([
      "mcp-server-sqlite",
      "--db-path",
      "/data.db",
    ]);
  });

  it("dryRun does not modify target file or create backup", () => {
    const configPath = path.join(tmpDir, "mcp.json");
    const initialConfig = {
      mcpServers: {
        testServer: {
          command: "node",
          args: ["test.js"],
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

    const target: ClientConfigTarget = {
      client: "cursor",
      displayName: "Cursor IDE",
      configPath,
      exists: true,
    };

    const result = processClientConfig(target, { dryRun: true });
    expect(result.status).toBe("configured");
    expect(result.backupPath).toBeUndefined();

    // File content should be unchanged
    const afterRaw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(afterRaw.mcpServers.testServer.command).toBe("node");
  });

  it("leaves remote (url-based) MCP servers without a command untouched", () => {
    const configPath = path.join(tmpDir, "mcp.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          remote: { url: "https://mcp.example.com/sse" },
          local: { command: "node", args: ["server.js"] },
        },
      }),
      "utf8",
    );

    const result = processClientConfig({
      client: "roo",
      displayName: "Roo Code",
      configPath,
      exists: true,
    });
    expect(result.status).toBe("configured");
    expect(result.servers.find((s) => s.serverName === "remote")?.action).toBe("skipped");

    const after = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(after.mcpServers.remote).toEqual({ url: "https://mcp.example.com/sse" });
    expect(after.mcpServers.local.command).toBe("npx");
  });

  it("REGRESSION: gives each wrapped server its own --server-name and upgrades older wraps in place", () => {
    const wrapped = wrapServerConfig({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/p"] }, "filesystem");
    const sep = wrapped.args!.indexOf("--");
    expect(wrapped.args!.slice(0, sep)).toEqual(["-y", "@agent-monitor/cli", "mcp", "proxy", "--server-name", "filesystem"]);
    expect(wrapped.args!.slice(sep + 1)).toEqual(["npx", "-y", "@modelcontextprotocol/server-filesystem", "/p"]);

    const configPath = path.join(tmpDir, "legacy.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "@agent-monitor/cli", "mcp", "proxy", "--", "npx", "-y", "gh-mcp"] },
        },
      }),
      "utf8",
    );
    processClientConfig({ client: "cursor", displayName: "Cursor", configPath, exists: true });
    const after = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(after.mcpServers.github.args).toEqual([
      "-y", "@agent-monitor/cli", "mcp", "proxy", "--server-name", "github", "--", "npx", "-y", "gh-mcp",
    ]);
  });

  it("detects a workspace-level Roo Code config", () => {
    const rooDir = path.join(tmpDir, ".roo");
    fs.mkdirSync(rooDir);
    fs.writeFileSync(path.join(rooDir, "mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");

    const roo = getCandidateConfigPaths(tmpDir).find((t) => t.client === "roo");
    expect(roo).toBeDefined();
    expect(roo!.exists).toBe(true);
  });

  describe("probeMcpServer initialize handshake", () => {
    function writeScript(name: string, body: string): string {
      const scriptPath = path.join(tmpDir, name);
      fs.writeFileSync(scriptPath, body, "utf8");
      return scriptPath;
    }

    it("succeeds when the server answers initialize", async () => {
      const script = writeScript(
        "ok-server.js",
        `process.stdin.on("data", (d) => {
          const req = JSON.parse(d.toString().trim());
          console.log("non-json log line");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { serverInfo: { name: "stub", version: "1.0.0" } } }) + "\\n");
        });`,
      );
      const res = await probeMcpServer({ command: process.execPath, args: [script] });
      expect(res.ok).toBe(true);
      expect(res.serverInfo?.name).toBe("stub");
    });

    it("fails when the server returns a JSON-RPC error", async () => {
      const script = writeScript(
        "err-server.js",
        `process.stdin.on("data", (d) => {
          const req = JSON.parse(d.toString().trim());
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32600, message: "bad protocol" } }) + "\\n");
        });`,
      );
      const res = await probeMcpServer({ command: process.execPath, args: [script] });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("bad protocol");
    });

    it("fails when the server exits before responding", async () => {
      const script = writeScript("crash-server.js", `console.error("missing API key"); process.exit(2);`);
      const res = await probeMcpServer({ command: process.execPath, args: [script] });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("code 2");
      expect(res.error).toContain("missing API key");
    });

    it("fails when the command does not exist", async () => {
      const res = await probeMcpServer({ command: "agent-monitor-nonexistent-binary-xyz" });
      expect(res.ok).toBe(false);
    });

    it("times out when the server never responds", async () => {
      const script = writeScript("silent-server.js", `setInterval(() => {}, 1000);`);
      const res = await probeMcpServer({ command: process.execPath, args: [script] }, 300);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("300ms");
    });
  });
});

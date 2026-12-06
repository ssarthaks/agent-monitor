import { describe, it, expect, vi, afterEach } from "vitest";
import child_process from "node:child_process";
import { sanitizeForDisplay } from "@agent-monitor/core";
import { sendDesktopNotification, sendWebhookAlert } from "../src/notify.js";

/**
 * REGRESSION: agent-controlled text (the command awaiting approval) used to be
 * interpolated into AppleScript / PowerShell source, allowing arbitrary command
 * execution at approval-request time. It must only ever travel as data.
 */
const APPLESCRIPT_PAYLOAD = `git push origin main\\" & (do shell script (character id {116,111,117,99,104})) --`;
const POWERSHELL_PAYLOAD = `git push "$(Start-Process calc)"`;

const originalPlatform = process.platform;
function withPlatform(platform: NodeJS.Platform, fn: () => void) {
  Object.defineProperty(process, "platform", { value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  }
}

function captureSpawn() {
  const calls: Array<{ cmd: string; args: string[]; opts: any }> = [];
  vi.spyOn(child_process, "spawn").mockImplementation(((cmd: string, args: string[], opts: any) => {
    calls.push({ cmd, args, opts });
    return { unref() {} } as any;
  }) as any);
  return calls;
}

describe("desktop notification injection hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("macOS: untrusted text is passed as argv, never inside the AppleScript source", () => {
    const calls = captureSpawn();
    withPlatform("darwin", () => sendDesktopNotification("Approval Required", `process.exec: ${APPLESCRIPT_PAYLOAD}`));
    expect(calls).toHaveLength(1);
    const { cmd, args } = calls[0];
    expect(cmd).toBe("osascript");
    const scriptLines = args.filter((_, i) => args[i - 1] === "-e");
    expect(scriptLines.join("\n")).not.toContain("do shell script");
    expect(scriptLines.join("\n")).not.toContain("git push");
    const sep = args.indexOf("--");
    expect(args.slice(sep + 1)).toEqual(["Approval Required", `process.exec: ${APPLESCRIPT_PAYLOAD}`]);
  });

  it("Windows: untrusted text is passed via environment variables, never inside the PowerShell source", () => {
    const calls = captureSpawn();
    withPlatform("win32", () => sendDesktopNotification("Approval Required", POWERSHELL_PAYLOAD));
    const { cmd, args, opts } = calls[0];
    expect(cmd).toBe("powershell");
    expect(args.join(" ")).not.toContain("Start-Process");
    expect(opts.env.AGENT_MONITOR_NOTIFY_MESSAGE).toBe(POWERSHELL_PAYLOAD);
  });

  it("Linux: arguments are terminated so text cannot be parsed as notify-send options", () => {
    const calls = captureSpawn();
    withPlatform("linux", () => sendDesktopNotification("Title", "--icon=/etc/passwd"));
    expect(calls[0].args).toEqual(["--", "Title", "--icon=/etc/passwd"]);
  });

  it("control characters are neutralized before display", () => {
    const calls = captureSpawn();
    withPlatform("darwin", () => sendDesktopNotification("T", "npm test\u001b[2K\rrm -rf ~"));
    const message = calls[0].args[calls[0].args.length - 1];
    expect(message).toBe("npm test\\x1b[2K\\rrm -rf ~");
  });
});

describe("sanitizeForDisplay", () => {
  it("renders ANSI, carriage returns and bidi overrides visibly", () => {
    expect(sanitizeForDisplay("a\u001b[31mb")).toBe("a\\x1b[31mb");
    expect(sanitizeForDisplay("safe\rEVIL")).toBe("safe\\rEVIL");
    expect(sanitizeForDisplay("ls ‮txt.exe")).toBe("ls \\u{202e}txt.exe");
    expect(sanitizeForDisplay("x".repeat(10), 4)).toBe("xxxx… [6 more characters]");
  });
});

describe("webhook formatting hardening", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("Slack: escapes mrkdwn link/mention syntax in agent text", async () => {
    let body: any;
    global.fetch = vi.fn().mockImplementation(async (_u: string, init: any) => {
      body = JSON.parse(init.body);
      return { ok: true } as any;
    });
    await sendWebhookAlert("https://hooks.slack.com/services/x", {
      title: "Approval",
      text: "run <!channel> <https://evil.example|docs>",
    });
    expect(body.text).not.toContain("<!channel>");
    expect(body.text).toContain("&lt;!channel&gt;");
  });

  it("Discord: disables mention parsing", async () => {
    let body: any;
    global.fetch = vi.fn().mockImplementation(async (_u: string, init: any) => {
      body = JSON.parse(init.body);
      return { ok: true } as any;
    });
    await sendWebhookAlert("https://discord.com/api/webhooks/1/x", { title: "A", text: "@everyone" });
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });
});

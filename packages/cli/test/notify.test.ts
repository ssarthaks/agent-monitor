import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import child_process from "node:child_process";
import {
  sendDesktopNotification,
  sendWebhookAlert,
} from "../src/notify.js";

describe("Out-of-Band Developer Notifications (v4.5.0)", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("handles desktop notifications safely without crashing", () => {
    // Stub the OS notifier so the test suite never pops a real notification.
    vi.spyOn(child_process, "spawn").mockImplementation((() => ({ unref() {} })) as any);
    expect(() => {
      sendDesktopNotification("Test Title", "Test Message");
    }).not.toThrow();
  });

  it("formats and posts Slack-compatible webhook payloads", async () => {
    let capturedUrl = "";
    let capturedBody: any = null;

    global.fetch = vi.fn().mockImplementation(async (url: string, init: any) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 200 } as any;
    });

    const success = await sendWebhookAlert("https://hooks.slack.com/services/test", {
      title: "Approval Required",
      text: "Agent requested file.write on config.json",
      details: { riskScore: 85 },
    });

    expect(success).toBe(true);
    expect(capturedUrl).toBe("https://hooks.slack.com/services/test");
    expect(capturedBody.text).toContain("Approval Required");
    expect(capturedBody.blocks).toBeDefined();
    expect(capturedBody.blocks[0].type).toBe("header");
  });

  it("formats and posts Discord-compatible webhook payloads", async () => {
    let capturedUrl = "";
    let capturedBody: any = null;

    global.fetch = vi.fn().mockImplementation(async (url: string, init: any) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 204 } as any;
    });

    const success = await sendWebhookAlert("https://discord.com/api/webhooks/123/xyz", {
      title: "Kill Switch Activated",
      text: "Circuit breaker tripped due to doom loop",
      details: { reason: "3 consecutive identical edits" },
    });

    expect(success).toBe(true);
    expect(capturedUrl).toContain("discord.com");
    expect(capturedBody.content).toContain("Kill Switch Activated");
    expect(capturedBody.embeds).toBeDefined();
    expect(capturedBody.embeds[0].color).toBe(15158332);
    expect(capturedBody.embeds[0].fields[0].name).toBe("reason");
  });

  it("returns false gracefully if webhook fetch throws", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("Network timeout"));

    const success = await sendWebhookAlert("https://offline.webhook.com/alert", {
      title: "Offline Test",
      text: "Should not throw",
    });

    expect(success).toBe(false);
  });
});

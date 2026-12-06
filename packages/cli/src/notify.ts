import child_process from "node:child_process";
import { sanitizeForDisplay } from "@agent-monitor/core";

export interface NotificationPayload {
  title: string;
  message: string;
  webhookUrl?: string;
}

/**
 * Dispatches native OS desktop notifications across macOS, Linux, and Windows.
 *
 * SECURITY: title/message may contain agent-controlled text (e.g. the command
 * awaiting approval). They are NEVER interpolated into script source: on macOS
 * they are passed as argv to an AppleScript `on run` handler, on Windows as
 * environment variables, on Linux as plain argv. Interpolating them previously
 * allowed AppleScript `do shell script` / PowerShell `$()` injection.
 */
export function sendDesktopNotification(title: string, message: string): void {
  const safeTitle = sanitizeForDisplay(title, 200);
  const safeMessage = sanitizeForDisplay(message, 500);
  try {
    const platform = process.platform;
    if (platform === "darwin") {
      child_process
        .spawn(
          "osascript",
          [
            "-e",
            "on run argv",
            "-e",
            'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"',
            "-e",
            "end run",
            "--",
            safeTitle,
            safeMessage,
          ],
          { stdio: "ignore", detached: true },
        )
        .unref();
    } else if (platform === "linux") {
      child_process
        .spawn("notify-send", ["--", safeTitle, safeMessage], {
          stdio: "ignore",
          detached: true,
        })
        .unref();
    } else if (platform === "win32") {
      // Static script; the text arrives through environment variables, which
      // PowerShell does not evaluate as code.
      const psScript = [
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;",
        "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);",
        '$textNodes = $template.GetElementsByTagName("text");',
        "$textNodes.Item(0).AppendChild($template.CreateTextNode($env:AGENT_MONITOR_NOTIFY_TITLE)) > $null;",
        "$textNodes.Item(1).AppendChild($template.CreateTextNode($env:AGENT_MONITOR_NOTIFY_MESSAGE)) > $null;",
        '$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Agent Monitor");',
        "$notification = [Windows.UI.Notifications.ToastNotification]::new($template);",
        "$notifier.Show($notification);",
      ].join(" ");
      child_process
        .spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
          stdio: "ignore",
          detached: true,
          env: {
            ...process.env,
            AGENT_MONITOR_NOTIFY_TITLE: safeTitle,
            AGENT_MONITOR_NOTIFY_MESSAGE: safeMessage,
          },
        })
        .unref();
    }
  } catch {
    // Non-fatal if desktop notifications are unsupported in current environment
  }
}

/** Escapes Slack mrkdwn control characters (&, <, >) so agent text cannot add links or mentions. */
function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Posts an alert to a configured webhook (Slack, Discord, generic HTTP).
 */
export async function sendWebhookAlert(
  webhookUrl: string,
  payload: { title: string; text: string; details?: Record<string, any> },
): Promise<boolean> {
  try {
    payload = {
      ...payload,
      title: sanitizeForDisplay(payload.title, 200),
      // Keep the caller's line structure; neutralize control/bidi characters per line.
      text: payload.text
        .split("\n")
        .map((line) => sanitizeForDisplay(line, 1500))
        .join("\n"),
    };
    let body: any;
    if (webhookUrl.includes("discord.com")) {
      body = {
        content: `🚨 **${payload.title}**\n${payload.text}`,
        // Agent text must not be able to ping @everyone/@here or users/roles.
        allowed_mentions: { parse: [] },
        embeds: [
          {
            title: payload.title,
            description: payload.text,
            color: 15158332, // Red / Warning
            fields: payload.details
              ? Object.entries(payload.details).map(([name, value]) => ({
                  name,
                  value: String(value),
                  inline: true,
                }))
              : [],
            timestamp: new Date().toISOString(),
          },
        ],
      };
    } else {
      // Slack or standard webhook format
      body = {
        text: `*${escapeSlack(payload.title)}*\n${escapeSlack(payload.text)}`,
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: payload.title },
          },
          {
            type: "section",
            text: { type: "mrkdwn", text: escapeSlack(payload.text) },
          },
        ],
      };
    }

    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

import child_process from "node:child_process";

export interface NotificationPayload {
  title: string;
  message: string;
  webhookUrl?: string;
}

/**
 * Dispatches native OS desktop notifications across macOS, Linux, and Windows.
 */
export function sendDesktopNotification(title: string, message: string): void {
  try {
    const platform = process.platform;
    if (platform === "darwin") {
      const escapedTitle = title.replace(/"/g, '\\"');
      const escapedMsg = message.replace(/"/g, '\\"');
      child_process
        .spawn(
          "osascript",
          [
            "-e",
            `display notification "${escapedMsg}" with title "${escapedTitle}" sound name "default"`,
          ],
          { stdio: "ignore", detached: true },
        )
        .unref();
    } else if (platform === "linux") {
      child_process
        .spawn("notify-send", [title, message], {
          stdio: "ignore",
          detached: true,
        })
        .unref();
    } else if (platform === "win32") {
      const psScript = `
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;
        $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);
        $textNodes = $template.GetElementsByTagName("text");
        $textNodes.Item(0).AppendChild($template.CreateTextNode("${title}")) > $null;
        $textNodes.Item(1).AppendChild($template.CreateTextNode("${message}")) > $null;
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Agent Monitor");
        $notification = [Windows.UI.Notifications.ToastNotification]::new($template);
        $notifier.Show($notification);
      `.replace(/\n/g, " ");
      child_process
        .spawn("powershell", ["-Command", psScript], {
          stdio: "ignore",
          detached: true,
        })
        .unref();
    }
  } catch {
    // Non-fatal if desktop notifications are unsupported in current environment
  }
}

/**
 * Posts an alert to a configured webhook (Slack, Discord, generic HTTP).
 */
export async function sendWebhookAlert(
  webhookUrl: string,
  payload: { title: string; text: string; details?: Record<string, any> },
): Promise<boolean> {
  try {
    let body: any;
    if (webhookUrl.includes("discord.com")) {
      body = {
        content: `🚨 **${payload.title}**\n${payload.text}`,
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
        text: `*${payload.title}*\n${payload.text}`,
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: payload.title },
          },
          {
            type: "section",
            text: { type: "mrkdwn", text: payload.text },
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

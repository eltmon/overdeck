/**
 * PAN-8130: a desktop notification on Linux, macOS, Windows and WSL. No shell runs, and the texts
 * never become program text. Without a notification program nothing happens.
 */
import { execFile } from 'node:child_process';

export interface NotificationCommand {
  command: string;
  args: string[];
}

/** PowerShell gets each text as Base64, because it reads all that follows -Command as one program. */
function toastScript(title: string, message: string): string {
  const text = (value: string) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}'))`;
  return [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
    "$nodes = $xml.GetElementsByTagName('text')",
    `$nodes.Item(0).AppendChild($xml.CreateTextNode(${text(title)})) | Out-Null`,
    `$nodes.Item(1).AppendChild($xml.CreateTextNode(${text(message)})) | Out-Null`,
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Overdeck').Show([Windows.UI.Notifications.ToastNotification]::new($xml))",
  ].join('; ');
}

export function notificationCommand(title: string, message: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): NotificationCommand {
  if (platform === 'win32' || env.WSL_DISTRO_NAME) {
    return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', toastScript(title, message)] };
  }
  if (platform === 'darwin') {
    const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run'];
    return { command: 'osascript', args: [...script.flatMap((line) => ['-e', line]), title, message] };
  }
  return { command: 'notify-send', args: ['--', title, message] };
}

/** Shows it and never throws. */
export async function sendDesktopNotification(title: string, message: string): Promise<void> {
  const { command, args } = notificationCommand(title, message);
  await new Promise<void>((resolve) => {
    execFile(command, args, { timeout: 10_000, windowsHide: true }, () => resolve());
  });
}

/**
 * Native desktop notifications for Overdeck events.
 *
 * Event types and their default enabled state (all configurable in Settings):
 *   inputNeeded   — Agent needs user input (default: on)
 *   stuckAgents   — Agent has been stuck > threshold (default: on)
 *   mergeFailures — Merge specialist failed (default: on)
 *   workComplete  — Agent signalled work done (default: on)
 *   planningDone  — Planning session complete (default: off)
 *   mergeReady    — PR ready for human merge (default: on)
 *
 * Notifications are sent from:
 * 1. Renderer → main via IPC (pan:notify) — for events the frontend detects
 * 2. Main process directly — in future when subscribing to domain events via WS
 */

import { app, ipcMain, Notification } from "electron";

import { IPC } from "./main.js";
import { showOrCreateWindow } from "./main.js";
import { getDesktopSettings } from "./settings.js";
import { resolveResourcePath, resolveWindowUrl } from "./main.js";
import { isTrustedSender } from "./window-security.js";
import type { NotificationEventType } from "./settings.js";

// ─── Send notification ────────────────────────────────────────────────────────

export function sendNotification(
  eventType: NotificationEventType,
  title: string,
  body: string,
): void {
  const settings = getDesktopSettings();
  if (!settings.notifications[eventType]) return;

  showNotification(title, body, () => showOrCreateWindow());
}

/**
 * PAN-8277: the embedded server is slow to answer. It depends on no agent-event setting, and
 * a click does nothing: the window opens by itself when the server answers.
 */
export function showStartingNotice(): void {
  showNotification("Overdeck is still starting", "The first start can take a little longer. The window opens by itself.");
}

function showNotification(title: string, body: string, onClick?: () => void): void {
  if (!Notification.isSupported()) return;

  const iconPath = resolveResourcePath("icon.png");

  const notification = new Notification({
    title,
    body,
    icon: iconPath ?? undefined,
    silent: false,
  });

  if (onClick) notification.on("click", onClick);
  notification.on("failed", (_event, error) => reportNotificationFailure(error));
  notification.show();
}

let notificationFailureReported = false;

/**
 * PAN-5702: since Electron 42, macOS notifications use the UNNotification API, which only works
 * for a code-signed app, so an unsigned build fails every notification. Say so once, with the
 * cause, rather than failing silently or logging on every event.
 */
function reportNotificationFailure(error: string): void {
  if (notificationFailureReported) return;
  notificationFailureReported = true;
  const hint = process.platform === "darwin" ? " (macOS shows notifications only for a code-signed app)" : "";
  console.warn(`[desktop/notifications] A desktop notification failed: ${error}${hint}`);
}

// ─── IPC handler registration ─────────────────────────────────────────────────

export function registerNotificationHandlers(): void {
  ipcMain.handle(IPC.NOTIFY, (event, eventType: unknown, title: unknown, body: unknown) => {
    // PAN-5756: only the dashboard's own main frame may post notifications.
    if (!isTrustedSender(event.senderFrame, resolveWindowUrl())) throw new Error(`${IPC.NOTIFY}: refused a sender that is not the dashboard`);
    if (
      typeof eventType === "string" &&
      typeof title === "string" &&
      typeof body === "string"
    ) {
      sendNotification(eventType as NotificationEventType, title, body);
    }
  });
}

// ─── App lifecycle integration ────────────────────────────────────────────────

/**
 * Called at app.ready to request notification permission on macOS.
 * On Linux/Windows, Notification.isSupported() handles availability.
 */
export function initializeNotifications(): void {
  if (!Notification.isSupported()) {
    console.log("[desktop/notifications] native notifications not supported on this platform");
  }
}

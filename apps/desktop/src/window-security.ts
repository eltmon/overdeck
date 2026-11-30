/**
 * Window hardening for the dashboard and terminal windows (PAN-5756).
 *
 * Every rule is relative to the dashboard URL the window is meant to show,
 * read at the time of each check: the embedded server's port changes when it
 * restarts, and remote mode shows another machine's origin.
 *
 * - `isDashboardUrl`: the same dashboard. The `overdeck://` fallback page
 *   compares by scheme and host, because a non-special scheme's `origin` is
 *   the string "null", which `file:` and `javascript:` URLs share.
 * - `isTrustedSender`: an IPC message from a main frame on the dashboard. The
 *   privileged bridge channels refuse anything else (a subframe, a navigated
 *   page, a destroyed frame).
 * - `guardNavigation`: navigation, redirects and new windows stay on the
 *   dashboard; any other http(s) URL opens in the browser.
 * - `installPermissionHandlers`: a window's session grants only what the
 *   dashboard uses, and only to its own main frame.
 */
import type { BrowserWindow, Session, WebContents } from "electron";

/** The `overdeck://` scheme (DESKTOP_SCHEME in main.ts) as a URL protocol. */
const DESKTOP_PROTOCOL = "overdeck:";

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** True when `url` belongs to the dashboard at `dashboardUrl`. */
export function isDashboardUrl(url: string, dashboardUrl: string): boolean {
  const target = parse(url);
  const base = parse(dashboardUrl);
  if (!target || !base) return false;
  if (base.protocol === DESKTOP_PROTOCOL) {
    return target.protocol === DESKTOP_PROTOCOL && target.host === base.host;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  if (target.origin === base.origin) return true;
  // The embedded server is reached as 127.0.0.1, but it calls itself localhost (it gets no
  // DASHBOARD_URL), so a loopback alias on the same scheme and port is the same dashboard.
  return LOOPBACK_HOSTS.has(target.hostname) && LOOPBACK_HOSTS.has(base.hostname)
    && target.protocol === base.protocol && target.port === base.port;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The parts of an IPC event's sender frame these checks read. */
export interface SenderFrameLike {
  readonly url: string;
  readonly parent: unknown;
}

/** True for an IPC message sent by a main frame showing the dashboard. */
export function isTrustedSender(frame: SenderFrameLike | null | undefined, dashboardUrl: string): boolean {
  if (!frame || frame.parent !== null) return false;
  return isDashboardUrl(frame.url, dashboardUrl);
}

/** Keep a window and the windows it opens on the dashboard; other http(s) URLs go to the browser. */
export function guardNavigation(
  win: BrowserWindow,
  dashboardUrl: () => string,
  openExternal: (url: string) => void,
): void {
  const stayOnDashboard = (event: { url: string; preventDefault(): void }) => {
    if (isDashboardUrl(event.url, dashboardUrl())) return;
    event.preventDefault();
    openExternal(event.url);
  };
  win.webContents.on("will-navigate", stayOnDashboard);
  win.webContents.on("will-redirect", stayOnDashboard);
  win.webContents.on("did-create-window", (child) => guardNavigation(child, dashboardUrl, openExternal));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isDashboardUrl(url, dashboardUrl())) return { action: "allow" };
    openExternal(url);
    return { action: "deny" };
  });
}

/**
 * What the dashboard frontend asks for: the microphone (voice) and the camera
 * (the QR scanner), the clipboard, notifications and full screen. Everything
 * else (geolocation, MIDI, HID, USB, serial, display capture, openExternal,
 * file system access, …) is refused.
 */
export const DASHBOARD_PERMISSIONS: ReadonlySet<string> = new Set([
  "media",
  "clipboard-read",
  "clipboard-sanitized-write",
  "notifications",
  "fullscreen",
]);

/** The permission decision: an allowed permission, for the dashboard's own main frame. */
export function allowPermission(
  permission: string,
  requestingUrl: string | undefined,
  isMainFrame: boolean | undefined,
  dashboardUrl: string,
): boolean {
  if (!DASHBOARD_PERMISSIONS.has(permission)) return false;
  if (isMainFrame === false) return false;
  return typeof requestingUrl === "string" && isDashboardUrl(requestingUrl, dashboardUrl);
}

/** Install the request and check handlers on a window's session (the remote partition is its own). */
export function installPermissionHandlers(session: Session, dashboardUrl: () => string): void {
  session.setPermissionRequestHandler((_webContents: WebContents, permission, callback, details) => {
    callback(allowPermission(permission, details.requestingUrl, details.isMainFrame, dashboardUrl()));
  });
  session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
    const requestingUrl = details.requestingUrl ?? requestingOrigin;
    return allowPermission(permission, requestingUrl, details.isMainFrame, dashboardUrl());
  });
}

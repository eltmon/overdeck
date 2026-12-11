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
 * - `installDashboardCsp` (PAN-5759): the local dashboard's HTML documents get
 *   the script policy from `csp-policy.ts`, hashed from the served index.html.
 */
import type { BrowserWindow, Session, WebContents } from "electron";

import { dashboardScriptPolicy } from "./csp-policy.js";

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
  // Exact origin only. A loopback alias is NOT the same dashboard: the embedded server binds
  // IPv4 only, so [::1]:<port> (which localhost may resolve to) is a socket any local process
  // can own. The server is told its exact origin instead (DASHBOARD_URL in server.ts).
  return target.origin === base.origin;
}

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
  /** Called for every window this one opens, and for the windows those open (PAN-6404: main.ts tracks them). */
  onChild?: (child: BrowserWindow) => void,
): void {
  const stayOnDashboard = (event: { url: string; preventDefault(): void }) => {
    if (isDashboardUrl(event.url, dashboardUrl())) return;
    event.preventDefault();
    openExternal(event.url);
  };
  win.webContents.on("will-navigate", stayOnDashboard);
  win.webContents.on("will-redirect", stayOnDashboard);
  win.webContents.on("did-create-window", (child) => {
    onChild?.(child);
    guardNavigation(child, dashboardUrl, openExternal, onChild);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    // PAN-6404: a dashboard child must not be closed when its opener navigates to a new origin; main.ts
    // tracks it and closes it with the main window.
    if (isDashboardUrl(url, dashboardUrl())) return { action: "allow", outlivesOpener: true };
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

type ResponseHeaders = Record<string, string[] | string>;

/** A response header's first value, matched case-insensitively. */
function headerValue(headers: ResponseHeaders | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

/** The parts of an onHeadersReceived details object the decision reads. */
export interface HeadersReceivedLike {
  readonly url: string;
  readonly resourceType: string;
  readonly responseHeaders?: ResponseHeaders;
}

/** FR-4: true only for the local dashboard's own HTML main-frame document without a CSP of its own. */
export function shouldApplyDashboardCsp(details: HeadersReceivedLike, localDashboardUrl: string | null): boolean {
  if (details.resourceType !== "mainFrame") return false;
  if (!localDashboardUrl) return false;
  if (!isDashboardUrl(details.url, localDashboardUrl)) return false;
  const pathname = parse(details.url)?.pathname ?? "";
  if (pathname === "/api" || pathname.startsWith("/api/")) return false;
  if (!headerValue(details.responseHeaders, "content-type")?.toLowerCase().includes("text/html")) return false;
  return headerValue(details.responseHeaders, "content-security-policy") === undefined;
}

export interface DashboardCspOptions {
  /** The local dashboard URL, or null in remote mode / before the server is ready. */
  localDashboardUrl: () => string | null;
  /** The index.html the embedded server serves and its ETag (from one file handle), or null when it cannot be read. */
  readIndexHtml: () => Promise<{ html: string; etag: string } | null>;
  log?: (message: string) => void;
}

/**
 * FR-6: one listener; non-matching responses pass through untouched. The policy
 * is added only when the response's ETag equals the ETag of the file that was
 * hashed, so the hashes describe this response's body. Every other case fails
 * open (FR-5) and logs its reason once.
 */
export function installDashboardCsp(session: Session, options: DashboardCspOptions): void {
  let warned = false;
  const skip = (reason: string, callback: (response: object) => void) => {
    if (!warned) {
      warned = true;
      options.log?.(`[desktop] content security policy skipped: ${reason}`);
    }
    callback({});
  };
  session.webRequest.onHeadersReceived((details, callback) => {
    if (!shouldApplyDashboardCsp(details, options.localDashboardUrl())) {
      callback({});
      return;
    }
    options.readIndexHtml().then(
      (served) => {
        if (served === null) return skip("index.html unreadable", callback);
        const responseEtag = headerValue(details.responseHeaders, "etag")?.replace(/^W\//, "");
        if (responseEtag !== served.etag) return skip("index.html changed since it was served", callback);
        callback({
          responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [dashboardScriptPolicy(served.html)] },
        });
      },
      () => skip("index.html unreadable", callback),
    );
  });
}

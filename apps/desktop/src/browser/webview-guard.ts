// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/window/DesktopWindow.ts @ 1773b175cbc
// upstream: apps/desktop/src/preview/WebviewPreferences.ts @ 1773b175cbc
//
// PAN-6050 WI-5 (P14 NFR-5): keeps the dashboard window's `<webview>` tag to native
// browser tabs. A guest attaches only on a partition browser-sessions.ts minted, always
// runs Overdeck's guest preload whatever the element asked for, and gets sandboxed,
// isolated preferences. Adapted from t3code's `will-attach-webview` handler; the
// passkey and primary-paste arguments come from WI-14 and WI-20.
import type { WebContents, WebPreferences } from "electron";

/** The `webpreferences` attribute the renderer puts on each `<webview>`. */
export const NATIVE_WEBVIEW_PREFERENCES = "contextIsolation=true,sandbox=true,nodeIntegration=false";

export interface WebviewGuardOptions {
  readonly isMinted: (partition: string) => boolean;
  /** Absolute path of the built guest preload (dist-electron/guest-preload.js). */
  readonly guestPreloadPath: string;
  /** Extra guest arguments decided at attach time (primary paste, passkeys). */
  readonly additionalArguments?: () => ReadonlyArray<string>;
}

/**
 * Applies the guard to one attach. Returns false when the attach must be prevented; otherwise
 * rewrites `webPreferences` and `params` in place.
 */
export function hardenWebviewAttach(
  webPreferences: WebPreferences,
  params: Record<string, string>,
  options: WebviewGuardOptions,
): boolean {
  if (typeof params["partition"] !== "string" || !options.isMinted(params["partition"])) return false;
  // The guest always runs the app's own preload, whatever the element asked for.
  delete params["preload"];
  delete params["preloadURL"];
  webPreferences.preload = options.guestPreloadPath;
  webPreferences.sandbox = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.disableHtmlFullscreenWindowResize = true;
  // Default mode keys zoom by host across the partition and resets it to app zoom on every
  // cross-document commit; isolated keeps each tab's zoom on its own frame across navigations.
  // Electron 44 added zoomMode; Electron 43 ignores the key, so WI-12 re-applies zoom per tab.
  (webPreferences as WebPreferences & { zoomMode?: "default" | "isolated" }).zoomMode = "isolated";
  const extra = options.additionalArguments?.() ?? [];
  if (extra.length > 0) {
    webPreferences.additionalArguments = [...(webPreferences.additionalArguments ?? []), ...extra];
  }
  return true;
}

/** Installs the guard on the dashboard window's contents (local mode only). */
export function installWebviewGuard(contents: Pick<WebContents, "on">, options: WebviewGuardOptions): void {
  contents.on("will-attach-webview", (event, webPreferences, params) => {
    if (!hardenWebviewAttach(webPreferences, params, options)) event.preventDefault();
  });
}

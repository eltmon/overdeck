// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/Manager.ts @ 1773b175cbc
//
// PAN-6050 WI-13 (P14 D-11): what a native tab's guest may open. A `window.open` with
// features (the `new-window` disposition, as OAuth uses) opens a sandboxed popup window in
// the same partition so `window.opener` survives, and that popup may open nothing further; a
// foreground or background tab is denied in the guest and sent to the server as `openTab`, which
// opens a host tab with the same owner and profile; local and inline schemes (P1's denied popup
// schemes) are denied; anything else (`blob:`, app links, form POSTs) navigates the guest itself.
// Ported: `previewWindowOpenAction`, the popup options and the nested-popup block of t3code's
// Manager.ts; the "agent led" background rule is kept.
import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails, WebContents } from "electron";

const POPUP_PROTOCOLS = new Set(["http:", "https:"]);

/** Main-process loadURL bypasses Chromium's renderer-side restrictions on local and inline URLs. */
const IN_PLACE_DENIED_PROTOCOLS = new Set(["about:", "chrome:", "data:", "devtools:", "file:", "filesystem:", "javascript:", "view-source:"]);

/** Popups bypass will-attach-webview hardening, so they are isolated and sandboxed here. */
export const POPUP_WINDOW_OPTIONS = {
  webPreferences: {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  },
} satisfies BrowserWindowConstructorOptions;

/**
 * OAuth needs a surviving popup opener. `blob:`, app links (behind the session's `openExternal`
 * prompt) and form POSTs stay in place.
 */
export const guestWindowOpenAction = (details: Pick<HandlerDetails, "url" | "disposition" | "postBody">): "popup" | "new-tab" | "navigate" | "deny" => {
  const protocol = URL.parse(details.url)?.protocol;
  if (protocol === undefined || IN_PLACE_DENIED_PROTOCOLS.has(protocol)) return "deny";
  if (!POPUP_PROTOCOLS.has(protocol)) return "navigate";
  if (details.disposition === "new-window") return "popup";
  return !details.postBody && (details.disposition === "foreground-tab" || details.disposition === "background-tab") ? "new-tab" : "navigate";
};

export interface GuestWindowDeps {
  readonly tabId: string;
  /** Sends `openTab{ openerTabId, url, background }` to the server. */
  readonly openTab: (url: string, background: boolean) => void;
  /** Whether what the page does now follows the agent's input (desktop-browser-host.ts). */
  readonly agentLedPage: () => boolean;
}

/** Installs the window rules on one guest. */
export function installGuestWindows(guest: Pick<WebContents, "setWindowOpenHandler" | "on" | "loadURL" | "focusedFrame">, deps: GuestWindowDeps): void {
  guest.setWindowOpenHandler((details) => {
    const action = guestWindowOpenAction(details);
    if (action === "popup") return { action: "allow", overrideBrowserWindowOptions: POPUP_WINDOW_OPTIONS };
    if (action === "deny") return { action: "deny" };
    if (action === "new-tab") {
      // A person's own click leaves the guest a focused frame; an agent's press does not.
      deps.openTab(details.url, details.disposition === "background-tab" || (guest.focusedFrame === null && deps.agentLedPage()));
      return { action: "deny" };
    }
    const { postBody } = details;
    void (
      postBody
        ? guest.loadURL(details.url, {
            postData: postBody.data,
            extraHeaders: postBody.boundary
              ? `content-type: ${postBody.contentType}; boundary=${postBody.boundary}`
              : `content-type: ${postBody.contentType}`,
          })
        : guest.loadURL(details.url)
    ).catch(() => undefined);
    return { action: "deny" };
  });
  // Popups inherit Electron's unrestricted window handler; block nested popups to bound the chain.
  guest.on("did-create-window", (window: BrowserWindow) => {
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  });
}

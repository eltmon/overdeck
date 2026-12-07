/**
 * PAN-6050 WI-9 (P14 D-4): desktop main's half of the webview host layer.
 *
 * The desktop host (desktop-browser-host.ts) talks to the dashboard renderer through this port:
 * createTab/closeTab/pointer/viewerSize/painting go to the main window; the renderer answers
 * with its host-layer readiness, each guest's webContents id once its `<webview>` attaches,
 * and whether a pane shows the guest. A registered guest must be a `<webview>` of the main
 * window on a partition browser-sessions.ts minted; its debugger is attached here and handed
 * to the host.
 */
import type { BrowserWindow, IpcMainEvent, WebContents } from "electron";

import type { DesktopBrowserHost, DesktopRendererPort } from "./desktop-browser-host.js";
import { applySpellingChoice, installGuestContextMenu } from "./guest-context-menu.js";
import { NATIVE_BROWSER_IPC, type NativeBrowserRendererTab } from "./native-ipc-channels.js";

export interface NativeBrowserIpcDeps {
  readonly host: DesktopBrowserHost;
  readonly mainWindow: () => BrowserWindow | null;
  /** The main window's dashboard-trusted IPC listener (main.ts `onTrusted`). */
  readonly onTrusted: (channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) => void;
  /** A guest by webContents id (Electron's `webContents.fromId`). */
  readonly guestById: (id: number) => WebContents | undefined;
  /** Whether `guest` runs on a partition browser-sessions.ts minted. */
  readonly isNativeGuest: (guest: WebContents) => boolean;
  /** WI-14: installs the keyboard and thumb-button rules on a newly registered guest. */
  readonly onGuest?: (guest: WebContents) => void;
  /** WI-14: the dashboard published the shortcuts guests forward. */
  readonly setForwardedShortcuts?: (shortcuts: unknown) => void;
  /** WI-15: the guest of a tab, for a spelling choice. */
  readonly guestOf?: (tabId: string) => WebContents | undefined;
  /** WI-16: the native picture-in-picture windows. */
  readonly pictureInPicture?: { readonly open: (tabId: string) => boolean; readonly close: (tabId: string) => void };
}

/** The renderer port the host uses; sends to the main window only. */
export function nativeRendererPort(mainWindow: () => BrowserWindow | null): DesktopRendererPort {
  const send = (channel: string, ...args: unknown[]) => {
    const win = mainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
  };
  return {
    createTab: (command) => {
      const tab: NativeBrowserRendererTab = {
        tabId: command.tabId,
        url: command.url,
        partition: command.partitionName,
        zoomFactor: command.zoomFactor,
        colorScheme: command.colorScheme,
        audioMuted: command.audioMuted,
      };
      send(NATIVE_BROWSER_IPC.CREATE_TAB, tab);
    },
    closeTab: (tabId) => send(NATIVE_BROWSER_IPC.CLOSE_TAB, tabId),
    pointer: (tabId, phase, x, y) => send(NATIVE_BROWSER_IPC.POINTER, { tabId, phase, x, y }),
    viewerSize: (tabId, size) => send(NATIVE_BROWSER_IPC.VIEWER_SIZE, { tabId, size }),
    painting: (tabId, active) => send(NATIVE_BROWSER_IPC.PAINTING, { tabId, active }),
  };
}

const isTabId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

/** Registers the renderer → main channels. */
export function installNativeBrowserIpc(deps: NativeBrowserIpcDeps): void {
  // The renderer registers a guest on every dom-ready; its listeners go on once.
  const installed = new WeakSet<WebContents>();
  deps.onTrusted(NATIVE_BROWSER_IPC.HOST_READY, (event, ready) => {
    // Only the main window hosts native tabs; another dashboard window never reports for it.
    const main = deps.mainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents) return;
    if (typeof ready === "boolean") deps.host.setHostReady(ready);
  });
  deps.onTrusted(NATIVE_BROWSER_IPC.SET_FORWARDED_SHORTCUTS, (_event, shortcuts) => deps.setForwardedShortcuts?.(shortcuts));
  deps.onTrusted(NATIVE_BROWSER_IPC.SPELLING, (_event, tabId, action, word) => {
    if (!isTabId(tabId) || (action !== "replace" && action !== "addToDictionary") || typeof word !== "string") return;
    applySpellingChoice(deps.guestOf?.(tabId), { action, word });
  });
  deps.onTrusted(NATIVE_BROWSER_IPC.OPEN_PICTURE_IN_PICTURE, (_event, tabId) => {
    if (isTabId(tabId)) deps.pictureInPicture?.open(tabId);
  });
  deps.onTrusted(NATIVE_BROWSER_IPC.CLOSE_PICTURE_IN_PICTURE, (_event, tabId) => {
    if (isTabId(tabId)) deps.pictureInPicture?.close(tabId);
  });
  deps.onTrusted(NATIVE_BROWSER_IPC.SHOWN, (_event, tabId, shown) => {
    if (isTabId(tabId) && typeof shown === "boolean") deps.host.setShown(tabId, shown);
  });
  deps.onTrusted(NATIVE_BROWSER_IPC.REGISTER_GUEST, (event, tabId, webContentsId) => {
    if (!isTabId(tabId) || typeof webContentsId !== "number") return;
    const guest = deps.guestById(webContentsId);
    // Only a <webview> of the window that asked, on a minted partition.
    if (!guest || guest.isDestroyed() || guest.hostWebContents !== event.sender || !deps.isNativeGuest(guest)) return;
    if (!guest.debugger.isAttached()) {
      try {
        guest.debugger.attach("1.3");
      } catch (error) {
        console.error("[desktop] could not attach to a browser tab:", error);
        return;
      }
    }
    deps.host.attach(tabId, { webContents: guest, debugger: guest.debugger });
    if (installed.has(guest)) return;
    installed.add(guest);
    // WI-15: the right-click's spelling goes to the window that hosts the guest.
    installGuestContextMenu(guest, tabId, (spelling) => {
      if (!event.sender.isDestroyed()) event.sender.send(NATIVE_BROWSER_IPC.CONTEXT_MENU, spelling);
    });
    deps.onGuest?.(guest);
  });
}

/** The host layer is gone when the main window's renderer reloads, crashes or closes (D-4). */
export function watchHostLayer(win: BrowserWindow, host: DesktopBrowserHost): void {
  win.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) host.setHostReady(false);
  });
  win.webContents.on("render-process-gone", () => host.setHostReady(false));
  win.on("closed", () => host.setHostReady(false));
}

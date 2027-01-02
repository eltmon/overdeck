/**
 * Preload script for the Overdeck Electron renderer.
 *
 * Exposes `window.overdeckBridge` via contextBridge.exposeInMainWorld.
 * The renderer uses this bridge to communicate with the main process over IPC.
 *
 * Security model:
 *   - contextIsolation: true — renderer JS cannot access Node.js APIs
 *   - sandbox: true — the preload needs only electron's contextBridge and ipcRenderer (PAN-5756);
 *     the bundle must keep requiring nothing but "electron"
 *   - All IPC channels are explicitly listed; no dynamic channel names
 *   - External URL validation happens in the main process (ipcMain.handle)
 */

import { contextBridge, ipcRenderer } from "electron";
import type { UpdateSnapshot } from '@overdeck/contracts';

import { NATIVE_BROWSER_IPC, PREVIEW_TUNNEL_IPC, REMOTE_DASHBOARD_ARGUMENT, WEB_LINK_IPC, type NativeBrowserRendererTab } from "./browser/native-ipc-channels.js";
import type { ForwardedShortcut } from "./browser/guest-shortcuts.js";

/** WI-19: one forwarded port, as port-forwards.ts lists it (type-only, so the preload stays small). */
interface PortForwardView {
  readonly id: string;
  readonly environmentId: string;
  readonly remotePort: number;
  readonly localPort: number;
}
type PortForwardAnswer = { readonly ok: true; readonly forward: PortForwardView } | { readonly ok: false; readonly message: string };

// ─── IPC channel names (must match main.ts IPC constants) ────────────────────

const IPC = {
  GET_SERVER_URL: "pan:get-server-url",
  GET_WS_URL: "pan:get-ws-url",
  PICK_FOLDER: "pan:pick-folder",
  OPEN_EXTERNAL: "pan:open-external",
  OPEN_TERMINAL_WINDOW: "pan:open-terminal-window",
  SET_ALWAYS_ON_TOP: "pan:set-always-on-top",
  MENU_ACTION: "pan:menu-action",
  GET_DESKTOP_SETTINGS: "pan:get-desktop-settings",
  UPDATE_DESKTOP_SETTING: "pan:update-desktop-setting",
  NOTIFY: "pan:notify",
  RESTART_DASHBOARD: "pan:restart-dashboard",
  GET_UPDATE_STATUS: "pan:get-update-status",
  CHECK_FOR_UPDATES: "pan:check-for-updates",
  DOWNLOAD_UPDATE: "pan:download-update",
  QUIT_AND_INSTALL: "pan:quit-and-install",
  RAISE_WINDOW: "pan:raise-window",
  OPEN_TRIAL: "pan:open-trial",
  CLOSE_TRIAL: "pan:close-trial",
} as const;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface DesktopSettings {
  tray: {
    showBadge: boolean;
    tooltipDetail: "minimal" | "full";
  };
  notifications: {
    inputNeeded: boolean;
    stuckAgents: boolean;
    mergeFailures: boolean;
    workComplete: boolean;
    planningDone: boolean;
    mergeReady: boolean;
  };
  autoStart: {
    enabled: boolean;
    nagCount: number;
    nagDismissed: boolean;
  };
}

export type NotificationEventType = keyof DesktopSettings["notifications"];

export interface OverdeckBridge {
  /** Returns true — used by renderer to detect desktop vs browser mode */
  isDesktopApp(): boolean;

  /** Returns base HTTP server URL (e.g. "http://127.0.0.1:7825"), or null */
  getServerUrl(): string | null;

  /** Returns base WebSocket URL (e.g. "ws://127.0.0.1:7825"), or null */
  getWsUrl(): string | null;

  /** Opens a native folder-picker dialog */
  pickFolder(): Promise<string | null>;

  /** Opens a URL in the default browser (https/http only) */
  openExternal(url: string): Promise<void>;

  /** Opens the current terminal in a dedicated desktop window. */
  openTerminalWindow(sessionName: string, title: string): void;

  /** Toggles always-on-top for the focused terminal window. */
  setAlwaysOnTop(value: boolean): void;

  /**
   * Registers a listener for menu actions dispatched from the main process.
   * Returns an unsubscribe function.
   *
   * Actions: "open-settings", "open-workspace:<issueId>",
   *          "auto-start-nag:<count>:<max>", ...
   */
  onMenuAction(listener: (action: string) => void): () => void;
  onWebLinkOpen(listener: (url: string) => void): () => void;
  readonly previewTunnel: {
    readonly available: boolean;
    open(tabId: string, url: string): void;
    listForwards(): Promise<PortForwardView[]>;
    forward(port: number): Promise<PortForwardAnswer>;
    stopForward(id: string): void;
    onForwardsChanged(listener: (forwards: PortForwardView[]) => void): () => void;
  };

  /** Gets all desktop-specific settings */
  getDesktopSettings(): Promise<DesktopSettings>;

  /**
   * Updates a single desktop setting by dotted key path.
   * e.g. updateDesktopSetting("notifications.inputNeeded", true)
   */
  updateDesktopSetting(key: string, value: unknown): Promise<void>;

  /**
   * Sends a native OS notification (if permitted by per-event-type settings).
   */
  notify(eventType: NotificationEventType, title: string, body: string): Promise<void>;

  /** Stops and restarts the embedded dashboard server in the main process. */
  restartDashboard(): Promise<void>;
  getUpdateStatus(): Promise<UpdateSnapshot>;
  checkForUpdates(): Promise<UpdateSnapshot>;
  downloadUpdate(): Promise<UpdateSnapshot>;
  quitAndInstall(): void;
  onUpdateStatus(listener: (status: UpdateSnapshot) => void): () => void;

  /** Shows and focuses this window, after it acted on a UI command (PAN-5349). */
  raiseWindow(): void;

  /** Shows a trial of the first day in a second window, and closes that window (PAN-8467). */
  openTrial(url: string): void;
  closeTrial(): void;

  /** PAN-6050: the webview host layer of native browser tabs (local mode main window only; absent in remote mode). */
  browser?: NativeBrowserBridge;
}

/** PAN-6050 WI-9: main ↔ the renderer's webview host layer (DesktopWebviewHost). */
export interface NativeBrowserBridge {
  onCreateTab(listener: (tab: NativeBrowserRendererTab) => void): () => void;
  onCloseTab(listener: (tabId: string) => void): () => void;
  onPointer(listener: (pointer: { tabId: string; phase: "move" | "click"; x: number; y: number }) => void): () => void;
  onViewerSize(listener: (change: { tabId: string; size: { width: number; height: number } | null }) => void): () => void;
  onPainting(listener: (change: { tabId: string; active: boolean }) => void): () => void;
  reportHostReady(ready: boolean): void;
  registerGuest(tabId: string, webContentsId: number): void;
  reportShown(tabId: string, shown: boolean): void;
  /** WI-15: a right-click in a guest, with its misspelled word and suggestions. */
  onContextMenu(listener: (spelling: { tabId: string; misspelledWord: string; suggestions: string[] }) => void): () => void;
  /** WI-15: replaces the misspelled word, or adds it to the dictionary. */
  chooseSpelling(tabId: string, action: "replace" | "addToDictionary", word: string): void;
  /** WI-16: opens or closes a native tab's picture-in-picture window. */
  openPictureInPicture(tabId: string): void;
  closePictureInPicture(tabId: string): void;
  /** WI-14: the shortcuts a focused guest forwards as `browser-shortcut:<id>` menu actions. */
  setForwardedShortcuts(shortcuts: ReadonlyArray<ForwardedShortcut>): void;
}

/** Subscribes to one main → renderer channel; returns the unsubscribe. */
function listen<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

// ─── Bridge implementation ────────────────────────────────────────────────────

const bridge: OverdeckBridge = {
  isDesktopApp: () => true,

  getServerUrl: () => {
    const result = ipcRenderer.sendSync(IPC.GET_SERVER_URL);
    return typeof result === "string" ? result : null;
  },

  getWsUrl: () => {
    const result = ipcRenderer.sendSync(IPC.GET_WS_URL);
    return typeof result === "string" ? result : null;
  },

  pickFolder: () =>
    ipcRenderer.invoke(IPC.PICK_FOLDER) as Promise<string | null>,

  openExternal: (url: string) =>
    ipcRenderer.invoke(IPC.OPEN_EXTERNAL, url) as Promise<void>,

  openTerminalWindow: (sessionName: string, title: string) => {
    ipcRenderer.send(IPC.OPEN_TERMINAL_WINDOW, sessionName, title);
  },

  setAlwaysOnTop: (value: boolean) => {
    ipcRenderer.send(IPC.SET_ALWAYS_ON_TOP, value);
  },

  /** PAN-6050 D-13: Open on this computer, offered only on a remote machine's dashboard. */
  previewTunnel: {
    available: process.argv.includes(REMOTE_DASHBOARD_ARGUMENT),
    open: (tabId: string, url: string) => ipcRenderer.send(PREVIEW_TUNNEL_IPC.OPEN, tabId, url),
    /** WI-19: forwarded ports of the remote machine. */
    listForwards: () => ipcRenderer.invoke(PREVIEW_TUNNEL_IPC.LIST_FORWARDS) as Promise<PortForwardView[]>,
    forward: (port: number) => ipcRenderer.invoke(PREVIEW_TUNNEL_IPC.FORWARD, port) as Promise<PortForwardAnswer>,
    stopForward: (id: string) => ipcRenderer.send(PREVIEW_TUNNEL_IPC.STOP_FORWARD, id),
    onForwardsChanged: (listener: (forwards: PortForwardView[]) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, forwards: unknown) => {
        if (Array.isArray(forwards)) listener(forwards as PortForwardView[]);
      };
      ipcRenderer.on(PREVIEW_TUNNEL_IPC.FORWARDS_CHANGED, wrapped);
      return () => ipcRenderer.removeListener(PREVIEW_TUNNEL_IPC.FORWARDS_CHANGED, wrapped);
    },
  },

  /** PAN-6050 D-17: a link the OS opened with Overdeck; subscribing tells main the dashboard listens. */
  onWebLinkOpen: (listener: (url: string) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      const url = (payload as { url?: unknown } | null)?.url;
      if (typeof url === "string") listener(url);
    };
    ipcRenderer.on(WEB_LINK_IPC.OPEN, wrapped);
    ipcRenderer.send(WEB_LINK_IPC.READY);
    return () => ipcRenderer.removeListener(WEB_LINK_IPC.OPEN, wrapped);
  },

  onMenuAction: (listener: (action: string) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (typeof action === "string") listener(action);
    };
    ipcRenderer.on(IPC.MENU_ACTION, wrapped);
    return () => ipcRenderer.removeListener(IPC.MENU_ACTION, wrapped);
  },

  getDesktopSettings: () =>
    ipcRenderer.invoke(IPC.GET_DESKTOP_SETTINGS) as Promise<DesktopSettings>,

  updateDesktopSetting: (key: string, value: unknown) =>
    ipcRenderer.invoke(IPC.UPDATE_DESKTOP_SETTING, key, value) as Promise<void>,

  notify: (eventType: NotificationEventType, title: string, body: string) =>
    ipcRenderer.invoke(IPC.NOTIFY, eventType, title, body) as Promise<void>,

  restartDashboard: () =>
    ipcRenderer.invoke(IPC.RESTART_DASHBOARD) as Promise<void>,

  getUpdateStatus: () => ipcRenderer.invoke(IPC.GET_UPDATE_STATUS) as Promise<UpdateSnapshot>,
  checkForUpdates: () => ipcRenderer.invoke(IPC.CHECK_FOR_UPDATES) as Promise<UpdateSnapshot>,
  downloadUpdate: () => ipcRenderer.invoke(IPC.DOWNLOAD_UPDATE) as Promise<UpdateSnapshot>,
  quitAndInstall: () => { ipcRenderer.send(IPC.QUIT_AND_INSTALL); },
  onUpdateStatus: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, status: UpdateSnapshot) => listener(status);
    ipcRenderer.on('update-status', wrapped);
    return () => ipcRenderer.removeListener('update-status', wrapped);
  },
  raiseWindow: () => { ipcRenderer.send(IPC.RAISE_WINDOW); },
  openTrial: (url: string) => { ipcRenderer.send(IPC.OPEN_TRIAL, url); },
  closeTrial: () => { ipcRenderer.send(IPC.CLOSE_TRIAL); },
  browser: {
    onCreateTab: (listener) => listen(NATIVE_BROWSER_IPC.CREATE_TAB, listener),
    onCloseTab: (listener) => listen(NATIVE_BROWSER_IPC.CLOSE_TAB, listener),
    onPointer: (listener) => listen(NATIVE_BROWSER_IPC.POINTER, listener),
    onViewerSize: (listener) => listen(NATIVE_BROWSER_IPC.VIEWER_SIZE, listener),
    onPainting: (listener) => listen(NATIVE_BROWSER_IPC.PAINTING, listener),
    reportHostReady: (ready) => ipcRenderer.send(NATIVE_BROWSER_IPC.HOST_READY, ready),
    registerGuest: (tabId, webContentsId) => ipcRenderer.send(NATIVE_BROWSER_IPC.REGISTER_GUEST, tabId, webContentsId),
    reportShown: (tabId, shown) => ipcRenderer.send(NATIVE_BROWSER_IPC.SHOWN, tabId, shown),
    setForwardedShortcuts: (shortcuts) => ipcRenderer.send(NATIVE_BROWSER_IPC.SET_FORWARDED_SHORTCUTS, shortcuts),
    onContextMenu: (listener) => listen(NATIVE_BROWSER_IPC.CONTEXT_MENU, listener),
    chooseSpelling: (tabId, action, word) => ipcRenderer.send(NATIVE_BROWSER_IPC.SPELLING, tabId, action, word),
    openPictureInPicture: (tabId) => ipcRenderer.send(NATIVE_BROWSER_IPC.OPEN_PICTURE_IN_PICTURE, tabId),
    closePictureInPicture: (tabId) => ipcRenderer.send(NATIVE_BROWSER_IPC.CLOSE_PICTURE_IN_PICTURE, tabId),
  },
};

// PAN-6050: a remote machine's dashboard has no native tabs (no webviewTag), so it gets no `browser`;
// the dashboard then keeps every tab streamed and offers no Render natively.
if (process.argv.includes(REMOTE_DASHBOARD_ARGUMENT)) delete bridge.browser;

contextBridge.exposeInMainWorld("overdeckBridge", bridge);

// ─── Global type augmentation (consumed by renderer TypeScript) ───────────────

declare global {
  interface Window {
    overdeckBridge?: OverdeckBridge;
  }
}

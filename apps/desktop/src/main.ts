import { execFile } from "node:child_process";
import * as FS from "node:fs";
import * as FSP from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  protocol,
  session,
  shell,
  webContents,
} from "electron";

import { createTray, destroyTray, refreshTrayMode } from "./tray.js";
import { loadDesktopSettings, getDesktopSettings, updateDesktopSetting } from "./settings.js";
import { setDesktopBrowserHost, startServer, stopServer } from "./server.js";
import { configureApplicationMenu, refreshApplicationMenu } from "./menu.js";
import { initializeNotifications, registerNotificationHandlers, showStartingNotice } from "./notifications.js";
import { handleAutoStartNag } from "./autostart.js";
import { mayAskAutoStart, mayShowWindowsNotice, readHomeView } from "./first-questions.js";
import { registerDesktopProtocol } from "./protocol.js";
import { initializeAutoUpdater, checkForUpdates, downloadUpdate, quitAndInstall, getUpdateStatus, onUpdateStatusChange } from "./updater.js";
import { planBoot } from "./boot.js";
import { showWindowsNotice, WINDOWS_NOTICE_REVISION, windowsNoticeDue } from "./windows-notice.js";
import { createTrialWindow } from "./trial-window.js";
import { guardNavigation, installDashboardCsp, installPermissionHandlers, isTrustedSender } from "./window-security.js";
import { createChildWindowRegistry, repointWindow } from "./child-windows.js";
import { createBrowserSessions, nativePartitionName, useChromeUserAgentForGuests } from "./browser/browser-sessions.js";
import { createDesktopBrowserHost } from "./browser/desktop-browser-host.js";
import { createGuestCookies } from "./browser/guest-cookies.js";
import { handleGuestDownload } from "./browser/guest-downloads.js";
import { PRIMARY_PASTE_DISABLED_ARGUMENT } from "./browser/guest-channels.js";
import { installGuestShortcuts, type ForwardedShortcut } from "./browser/guest-shortcuts.js";
import { readPrimaryPasteEnabled } from "./browser/primary-paste.js";
import { spellCheckerLanguages } from "./browser/guest-context-menu.js";
import { createPipWindows } from "./browser/pip-window.js";
import { installNativeBrowserIpc, nativeRendererPort, watchHostLayer } from "./browser/native-browser-ipc.js";
import { REMOTE_DASHBOARD_ARGUMENT } from "./browser/native-ipc-channels.js";
import { configureTouchIdPasskeys, installAccountPicker, touchIdKeychainGroup } from "./browser/passkeys.js";
import { installPreviewTunnel } from "./browser/preview-tunnel-main.js";
import { createWebLinkInbox, installWebLinks, WEB_LINK_IPC } from "./browser/web-links.js";
import { appLinkFromArgv, createCodeLinkInbox, installCodeLinks } from "./code-links.js";
import { applyAppLinkRegistration, planAppLinkRegistration } from "./app-link-registration.js";
import { installWebviewGuard } from "./browser/webview-guard.js";
import { servedFileEtag } from "./csp-policy.js";
import {
  type MachineRecord,
  deleteMachineRecord,
  loadMachineRecord,
  readMachineToken,
  setMachineActive,
} from "./machine-store.js";
import {
  type MachineClientDeps,
  deviceLabel,
  lookupAllAddresses,
  pairWithMachine,
  preflightMachine,
  revokeOwnDevice,
} from "./machine-client.js";
import {
  dashboardFetch,
  getActiveDashboard,
  prepareRemoteSession,
  setLocalDashboard,
  setRemoteDashboard,
} from "./connection.js";
import {
  type ConnectActionResult,
  closeConnectWindow,
  openConnectWindow,
  registerConnectIpc,
} from "./connect-window.js";

// ─── Constants ───────────────────────────────────────────────────────────────

const ROOT_DIR = Path.resolve(__dirname, "../../..");
const isDevelopment = Boolean(process.env.VITE_DEV_SERVER_URL);
const APP_DISPLAY_NAME = isDevelopment ? "Overdeck (Dev)" : "Overdeck";
const APP_ID = "com.overdeck.app";
const LINUX_WM_CLASS = isDevelopment ? "overdeck-dev" : "overdeck";
export const DESKTOP_SCHEME = "overdeck";

// IPC channel names
export const IPC = {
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
  GET_UPDATE_STATUS: "pan:get-update-status",
  CHECK_FOR_UPDATES: "pan:check-for-updates",
  DOWNLOAD_UPDATE: "pan:download-update",
  QUIT_AND_INSTALL: "pan:quit-and-install",
  RESTART_DASHBOARD: "pan:restart-dashboard",
  RAISE_WINDOW: "pan:raise-window",
  OPEN_TRIAL: "pan:open-trial",
  CLOSE_TRIAL: "pan:close-trial",
} as const;

// ─── State ────────────────────────────────────────────────────────────────────

let mainWindow: BrowserWindow | null = null;
export let serverPort = 0;
export let serverUrl = "";
export let serverWsUrl = "";
export let isQuitting = false;
const terminalWindows = new Map<string, BrowserWindow>();
/** PAN-6404: pane windows and pop-outs the dashboard opened with window.open. */
const childWindows = createChildWindowRegistry();
/** PAN-8467: a second Overdeck of this computer, for a trial of the first day. */
const trialWindow = createTrialWindow({
  create: (options) => new BrowserWindow(options),
  dashboardUrl: resolveWindowUrl,
  isLocal: () => getActiveDashboard().kind !== "remote",
  openExternal: (url) => void openExternalSafe(url),
  showDashboard: () => mainWindow?.show(),
});
let localServerStarted = false;
let firstQuestionsHandled = false;
/** PAN-8129: this boot is local and the Windows dialog is still to show. */
let windowsNoticePending = false;
/** Set by Use This Computer: close the connect window once the local window opens. */
let closeConnectWhenLocalReady = false;

const machineClientDeps: MachineClientDeps = {
  fetchImpl: (input, init) => fetch(input, init),
  lookupAll: lookupAllAddresses,
};

// ─── Single instance lock ─────────────────────────────────────────────────────
// A second launch must not boot another full app (window, tray, embedded
// server). Duplicates exit immediately and the running instance is focused
// via the second-instance event below (PAN-2559).

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

// `pan open` and the file-manager entry may launch the app with `--open <path>`
// (PAN-5349 O-D11): the running instance loads the `/open` link for it.
app.on("second-instance", (_event: unknown, argv: readonly string[] = []) => handleSecondInstance(argv));

// PAN-6050 D-17: links macOS opens with Overdeck as the default browser; before `ready`, as macOS requires.
const webLinks = createWebLinkInbox({ reveal: () => app.isReady() && showOrCreateWindow() });
installWebLinks(app, webLinks);

// PAN-6723: overdeck://open?… code links from the OS (open-url before ready, second-instance, cold-start argv).
const codeLinks = createCodeLinkInbox({
  dashboardBase: () => {
    const base = resolveWindowUrl();
    return base.startsWith(`${DESKTOP_SCHEME}:`) ? null : base;
  },
  mainWindow: () => mainWindow,
  createMainWindow: () => {
    mainWindow = createWindow();
  },
  isAppReady: () => app.isReady(),
  log: (message) => console.warn(message),
});
installCodeLinks(app, codeLinks);
const coldStartLink = appLinkFromArgv(process.argv);
if (coldStartLink !== null) codeLinks.open(coldStartLink);

/** The value after `--open`, or null when the flag is absent or has no value. */
export function parseOpenArg(argv: readonly string[]): string | null {
  const index = argv.indexOf("--open");
  if (index < 0) return null;
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

export function handleSecondInstance(argv: readonly string[]): void {
  const link = appLinkFromArgv(argv);
  if (link !== null) {
    // PAN-6723 D-7: an invalid link reveals nothing; a valid one shows the main window itself.
    codeLinks.open(link);
    return;
  }
  showOrCreateWindow();
  const path = parseOpenArg(argv);
  // A remote window shows another machine's files, so a local path means nothing there.
  if (!path || getActiveDashboard().kind === "remote") return;
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow ?? BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) void win.loadURL(`${resolveWindowUrl()}/open?path=${encodeURIComponent(path)}`);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** The packaged app's package.json text (D-15 reads `overdeckWebAuthn` from it), or null. */
function readAppPackageJson(): string | null {
  try {
    return FS.readFileSync(Path.join(app.getAppPath(), "package.json"), "utf8");
  } catch {
    return null;
  }
}

export function resolveResourcePath(fileName: string): string | null {
  const candidates = [
    // Packaged (electron-builder): resources are in process.resourcesPath/resources/
    Path.join(process.resourcesPath ?? "", "resources", fileName),
    // npx / global-install: resources are bundled at <package>/resources/
    Path.join(__dirname, "../resources", fileName),
    // Dev: resources are in the monorepo
    Path.join(ROOT_DIR, "apps/desktop/resources", fileName),
  ];
  for (const candidate of candidates) {
    if (FS.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveServerEntry(): string {
  if (app.isPackaged) {
    return Path.join(process.resourcesPath ?? "", "server/server.js");
  }
  // npx / global-install: server bundle is at <package>/server/server.js
  const npxBundle = Path.join(__dirname, "../server/server.js");
  if (FS.existsSync(npxBundle)) return npxBundle;
  // Dev mode: server is built in the monorepo root
  return Path.join(ROOT_DIR, "dist/dashboard/server.js");
}

export function resolveServerStaticDir(): string | null {
  const candidates: string[] = [];
  if (app.isPackaged) {
    candidates.push(Path.join(process.resourcesPath ?? "", "server/public"));
  } else {
    // npx / global-install: static assets are at <package>/server/public
    candidates.push(Path.join(__dirname, "../server/public"));
    // Dev mode fallback
    candidates.push(Path.join(ROOT_DIR, "dist/dashboard/public"));
  }
  for (const candidate of candidates) {
    if (FS.existsSync(Path.join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return null;
}

/** PAN-5759: the local dashboard origin the script policy protects; null in remote mode or before the server is up. */
function localDashboardUrlForCsp(): string | null {
  const active = getActiveDashboard();
  return active.kind === "local" && active.baseUrl ? active.baseUrl : null;
}

/** PAN-5759 FR-3: the served index.html and its ETag, read from one handle so they describe the same bytes. */
async function readServedIndexHtml(): Promise<{ html: string; etag: string } | null> {
  const dir = resolveServerStaticDir();
  if (!dir) return null;
  const handle = await FS.promises.open(Path.join(dir, "index.html"), "r").catch(() => null);
  if (!handle) return null;
  try {
    // bigint, as the server reads it: this cuts the mtime to the millisecond, a plain stat() rounds it.
    const stat = await handle.stat({ bigint: true });
    const html = await handle.readFile("utf8");
    return { html, etag: servedFileEtag(Number(stat.size), stat.mtime.getTime()) };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function resolveWindowUrl(): string {
  if (isDevelopment) {
    return process.env.VITE_DEV_SERVER_URL!;
  }
  // Remote mode loads the chosen machine's own origin, so the unchanged
  // frontend's relative fetches and sockets reach that machine (PAN-4402 D-2).
  const active = getActiveDashboard();
  if (active.kind === "remote") {
    return active.baseUrl;
  }
  // Serve the window from the embedded server's HTTP origin so the frontend's
  // relative /api fetches and /ws/* sockets are same-origin, exactly like the
  // browser dashboard. The overdeck:// protocol page has no working data
  // layer (relative fetches resolve to the app bundle, PAN-2561) — it is only
  // the pre-server fallback.
  if (serverUrl) {
    return serverUrl;
  }
  return `${DESKTOP_SCHEME}://app/index.html`;
}

function createTerminalWindow(sessionName: string, title: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 900,
    height: 650,
    title,
    webPreferences: {
      preload: Path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // PAN-5756: the preload needs only electron's contextBridge and ipcRenderer
      ...remotePartitionPreference(),
    },
    show: false,
  });

  hardenDashboardWindow(win);
  win.once("ready-to-show", () => win.show());
  void win.loadURL(`${resolveWindowUrl()}?terminal=${encodeURIComponent(sessionName)}&title=${encodeURIComponent(title)}`);
  return win;
}

// ─── IPC: basic handlers ──────────────────────────────────────────────────────

function registerIpcHandlers(): void {
  // PAN-6050 D-13: Open on this computer (remote mode); Open in Overdeck browser sends the page back.
  installPreviewTunnel({
    onTrusted,
    handleTrusted,
    sendToDashboard: (channel, payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
    },
    remote: () => {
      const active = getActiveDashboard();
      return active.kind === "remote" ? active : null;
    },
    openInOverdeck: (tabId, url) => {
      callServerApi(`/api/browser/tabs/${encodeURIComponent(tabId)}/navigate`, "POST", { url });
      showOrCreateWindow();
    },
  });
  // Only the main window takes links; a terminal or popout window never becomes the target.
  onTrusted(WEB_LINK_IPC.READY, (event) => {
    if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) webLinks.ready(event.sender);
  });
  // PAN-6050: the webview host layer's channels (native browser tabs).
  installNativeBrowserIpc({
    host: desktopBrowserHost,
    mainWindow: () => mainWindow,
    onTrusted,
    guestById: (id) => webContents.fromId(id) ?? undefined,
    isNativeGuest: (guest) => browserSessions.ownsSession(guest.session),
    guestOf: desktopBrowserHost.guestOf,
    pictureInPicture: createPipWindows({
      platform: process.platform,
      preloadPath: Path.join(__dirname, "pip-preload.js"),
      createWindow: (options) => new BrowserWindow(options),
      guestOf: desktopBrowserHost.guestOf,
    }),
    onGuest: (guest) =>
      installGuestShortcuts(guest, {
        platform: process.platform,
        shortcuts: () => forwardedShortcuts,
        sendMenuAction: (action) => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.MENU_ACTION, action);
        },
      }),
    setForwardedShortcuts: (shortcuts) => {
      if (Array.isArray(shortcuts)) forwardedShortcuts = shortcuts.filter(isForwardedShortcut).slice(0, 200);
    },
  });
  onTrusted(IPC.GET_SERVER_URL, (event) => {
    event.returnValue = serverUrl;
  }, "");

  onTrusted(IPC.GET_WS_URL, (event) => {
    event.returnValue = serverWsUrl;
  }, "");

  handleTrusted(IPC.PICK_FOLDER, async () => {
    const { dialog } = await import("electron");
    // PAN-5702: since Electron 43 a dialog with no defaultPath opens in Downloads; start at home.
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"], defaultPath: OS.homedir() });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  handleTrusted(IPC.OPEN_EXTERNAL, async (_event, url: unknown) => {
    if (typeof url !== "string") return;
    await openExternalSafe(url);
  });

  handleTrusted(IPC.GET_DESKTOP_SETTINGS, () => getDesktopSettings());

  onTrusted(IPC.OPEN_TERMINAL_WINDOW, (_event, sessionName: unknown, title: unknown) => {
    if (typeof sessionName !== "string" || typeof title !== "string") return;

    const existing = terminalWindows.get(sessionName);
    if (existing && !existing.isDestroyed()) {
      if (!existing.isVisible()) existing.show();
      existing.focus();
      return;
    }

    const win = createTerminalWindow(sessionName, title);
    terminalWindows.set(sessionName, win);
    win.on("closed", () => terminalWindows.delete(sessionName));
  });

  // A tab that acted on a UI command raises its own window (PAN-5349).
  onTrusted(IPC.RAISE_WINDOW, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    win.show();
    win.focus();
  });

  onTrusted(IPC.OPEN_TRIAL, (_event, url: unknown) => trialWindow.open(url));
  onTrusted(IPC.CLOSE_TRIAL, () => trialWindow.close());

  onTrusted(IPC.SET_ALWAYS_ON_TOP, (_event, value: unknown) => {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused) {
      focused.setAlwaysOnTop(value === true);
    }
  });

  handleTrusted(IPC.UPDATE_DESKTOP_SETTING, (_event, key: unknown, value: unknown) => {
    if (typeof key !== "string") return;
    const updated = updateDesktopSetting(key, value);
    // Apply auto-start setting immediately
    if (updated && key === "autoStart.enabled") {
      app.setLoginItemSettings({ openAtLogin: value === true });
    }
  });

  // Update IPC handlers
  handleTrusted(IPC.GET_UPDATE_STATUS, () => getUpdateStatus());

  handleTrusted(IPC.CHECK_FOR_UPDATES, async () => {
    try {
      await checkForUpdates();
    } catch (err) {
      console.error("[main] checkForUpdates failed:", err);
    }
    return getUpdateStatus();
  });

  handleTrusted(IPC.DOWNLOAD_UPDATE, async () => {
    try {
      await downloadUpdate();
    } catch (err) {
      console.error("[main] downloadUpdate failed:", err);
    }
    return getUpdateStatus();
  });

  onTrusted(IPC.QUIT_AND_INSTALL, () => {
    quitAndInstall();
  });

  handleTrusted(IPC.RESTART_DASHBOARD, async () => {
    const active = getActiveDashboard();
    if (active.kind === "remote") {
      throw new Error(`This window shows ${active.label}. Restart its dashboard on that machine.`);
    }
    console.log("[main] manual dashboard restart requested");
    stopServer();
    // Brief delay so SIGTERM has a chance to land before we re-spawn.
    await new Promise((resolve) => setTimeout(resolve, 500));
    // PAN-6404: the one ready handler, so a later crash restart still moves every window.
    startServer((port, wsUrl) => {
      onLocalServerReady(port, wsUrl);
      console.log(`[main] dashboard restarted on ${serverUrl}`);
    }, () => showStartingNotice());
  });

  registerConnectIpc({
    getState: () => {
      const record = loadMachineRecord();
      return {
        mode: getActiveDashboard().kind,
        machine: record ? { label: record.label, baseUrl: record.baseUrl } : null,
        canUseThisComputer: getActiveDashboard().kind === "remote" || !localServerStarted,
      };
    },
    pair: async (link) => {
      const result = await pairWithMachine(link, machineClientDeps);
      if (!result.ok) return result;
      return openRemoteDashboard(result.record);
    },
    openMachine: async () => {
      const record = loadMachineRecord();
      if (!record) return { ok: false, error: "No machine is paired with this computer." };
      return openRemoteDashboard(record);
    },
    useLocal: async () => switchToLocal({ closeConnectWindow: true }),
    forget: async () => forgetMachine(),
  });
}

// ─── Remote mode (PAN-4402) ───────────────────────────────────────────────────

async function openExternalSafe(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  // PAN-5756: mailto: links (the office viewers' email links) open in the mail client.
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "mailto:") return;
  await shell.openExternal(parsed.toString());
}

function remotePartitionPreference(): { partition?: string; additionalArguments?: string[] } {
  const active = getActiveDashboard();
  // WI-18: the preload offers Open on this computer only to a remote machine's dashboard.
  return active.kind === "remote" ? { partition: active.partition, additionalArguments: [REMOTE_DASHBOARD_ARGUMENT] } : {};
}

// ─── Native browser tabs (PAN-6050 P14) ───────────────────────────────────────

/** The server's answer to a guest's permission request; the desktop host (WI-4) replaces it. */
let askServerPermission: (requester: Electron.WebContents, origin: string, permission: string) => Promise<boolean> = async () => false;
let guestUserAgentSet = false;
/** D-15: set after `ready` when Touch ID passkeys were configured (packaged, signed macOS build). */
let touchIdPasskeys = false;
const passkeyPicker = { showMessageBox: (options: Electron.MessageBoxOptions) => dialog.showMessageBox(options) };

/** D-5: one session per (profile, execution host); only these back a `<webview>`. */
export const browserSessions = createBrowserSessions({
  fromPartition: (name) => {
    if (!guestUserAgentSet) {
      guestUserAgentSet = true;
      useChromeUserAgentForGuests(app, session.defaultSession, process.versions.chrome ?? "0");
    }
    return session.fromPartition(name);
  },
  chromeVersion: process.versions.chrome ?? "0",
  platform: process.platform,
  askServer: (requester, origin, permission) => askServerPermission(requester, origin, permission),
  onSession: (nativeSession) => installAccountPicker(nativeSession, passkeyPicker),
  // D-16: macOS spell-checks in the system's languages itself.
  ...(process.platform === "darwin" ? {} : { spellCheckerLanguages: (available: readonly string[]) => spellCheckerLanguages(app.getPreferredSystemLanguages(), available) }),
  onWillDownload: (item, source) =>
    handleGuestDownload(
      {
        placeForPlaywright: desktopBrowserHost.placeForPlaywright,
        tabIdOf: desktopBrowserHost.tabIdOf,
        downloadsDirOf: desktopBrowserHost.downloadsDirOf,
        emit: desktopBrowserHost.emit,
      },
      item,
      source,
    ),
});

/** Lets the desktop host answer guests' permission requests through the server (D-10). */
export function setNativePermissionAsker(asker: typeof askServerPermission): void {
  askServerPermission = asker;
}

/** D-3: the desktop end of the browser channel; server.ts connects it to each server child. */
export const desktopBrowserHost = createDesktopBrowserHost({
  renderer: nativeRendererPort(() => mainWindow),
  preparePartition: (partition, options) => browserSessions.prepare(partition, options),
  touchIdPasskeys: () => touchIdPasskeys,
  permissions: (name, action, params) => browserSessions.permissions(name, action, params),
  cookies: createGuestCookies({
    storeFor: (partition) => {
      const name = nativePartitionName(partition);
      return browserSessions.isMinted(name) ? session.fromPartition(name).cookies : null;
    },
    // A closure: the host exists by the time a cookie changes.
    emit: (event) => desktopBrowserHost.emit(event),
  }),
});
setNativePermissionAsker(desktopBrowserHost.askPermission);
setDesktopBrowserHost(desktopBrowserHost);

/** WI-14: Linux primary paste (resolved at startup) and the shortcuts guests forward. */
let primaryPasteEnabled = true;
let forwardedShortcuts: ReadonlyArray<ForwardedShortcut> = [];

const isForwardedShortcut = (value: unknown): value is ForwardedShortcut => {
  if (typeof value !== "object" || value === null) return false;
  const shortcut = value as Record<string, unknown>;
  return typeof shortcut["id"] === "string" && typeof shortcut["key"] === "string" && typeof shortcut["mod"] === "boolean"
    && typeof shortcut["shift"] === "boolean" && typeof shortcut["alt"] === "boolean";
};

/** NFR-5: only the main window in local mode may host native tabs. */
export function nativeBrowserPreference(): { webviewTag: boolean } {
  return { webviewTag: getActiveDashboard().kind !== "remote" };
}

/**
 * PAN-5756 (D-9 widened to local mode): every dashboard and terminal window stays on the
 * dashboard it shows (other http(s) URLs open in the browser), its session grants only the
 * permissions the dashboard uses, and a preload or renderer failure is logged with its cause.
 */
function hardenDashboardWindow(win: BrowserWindow): void {
  guardNavigation(win, resolveWindowUrl, (url) => void openExternalSafe(url), (child) => childWindows.track(child));
  installPermissionHandlers(win.webContents.session, resolveWindowUrl);
  win.webContents.on("preload-error", (_event, preloadPath, error) => {
    console.error(`[desktop] preload ${preloadPath} failed:`, error);
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(`[desktop] renderer gone: ${details.reason} (exit code ${details.exitCode})`);
  });
}

/** PAN-5756: the bridge channels answer only a main frame showing the dashboard. */
function fromDashboard(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return isTrustedSender(event.senderFrame, resolveWindowUrl());
}

function handleTrusted(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromDashboard(event)) throw new Error(`${channel}: refused a sender that is not the dashboard`);
    return listener(event, ...args);
  });
}

/** `refusedReturnValue` answers a refused `sendSync` caller, which would otherwise hang. */
function onTrusted(channel: string, listener: (event: IpcMainEvent, ...args: any[]) => void, refusedReturnValue?: unknown): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!fromDashboard(event)) {
      if (refusedReturnValue !== undefined) event.returnValue = refusedReturnValue;
      return;
    }
    listener(event, ...args);
  });
}

/**
 * PAN-5756: a crash restart moves the embedded server to the next port. A terminal window
 * still on the old origin would have its bridge refused, so move it to the new one, keeping
 * its path and query (the session it shows).
 */
function repointTerminalWindows(dashboardUrl: string): void {
  for (const win of terminalWindows.values()) repointWindow(win, dashboardUrl);
}

/** A window's partition cannot change, so a mode switch recreates every dashboard window (H-4). */
function destroyDashboardWindows(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  mainWindow = null;
  for (const win of terminalWindows.values()) {
    if (!win.isDestroyed()) win.destroy();
  }
  terminalWindows.clear();
  childWindows.destroyAll();
}

function refreshModeUi(): void {
  refreshApplicationMenu();
  refreshTrayMode();
}

function startLocalServer(): void {
  localServerStarted = true;
  startServer(onLocalServerReady, () => showStartingNotice());
}

function stopLocalServer(): void {
  localServerStarted = false;
  stopServer();
}

/**
 * One question per run at most, and none over the first screen of a new Overdeck (PAN-8315). The
 * auto-start question would open over the Windows dialog, so the next start asks it.
 */
async function askFirstQuestions(win: BrowserWindow, windowsNotice = false): Promise<void> {
  if (firstQuestionsHandled) return;
  const state = await readHomeView(dashboardFetch);
  if (firstQuestionsHandled || win.isDestroyed()) return;
  firstQuestionsHandled = true;
  if (windowsNotice && mayShowWindowsNotice(state)) showWindowsNoticeWhenShown(win);
  else if (mayAskAutoStart(state)) handleAutoStartNag();
}

/** PAN-8129: the dialog belongs to the main window, so it opens when that window shows. */
function showWindowsNoticeWhenShown(win: BrowserWindow): void {
  const show = () => {
    showWindowsNotice({
      markSeen: () => updateDesktopSetting("windowsNotice.revision", WINDOWS_NOTICE_REVISION),
      showMessageBox: (options) => dialog.showMessageBox(win, options),
      openConnect: () => openConnectWindow(),
    }).catch((err: unknown) => {
      console.error("[desktop] the Windows first-start dialog failed:", err);
    });
  };
  // The window can be there before the server has said what Home shows.
  if (win.isVisible()) show();
  else win.once("show", show);
}

function onLocalServerReady(port: number, wsUrl: string): void {
  serverPort = port;
  serverUrl = `http://127.0.0.1:${port}`;
  serverWsUrl = wsUrl;
  // A late callback after a switch to remote mode must not repoint anything.
  if (getActiveDashboard().kind === "remote") return;
  setLocalDashboard(serverUrl);
  // The ready callback fires again after every server crash-restart. One
  // window per callback multiplied windows under a crash loop (PAN-2570) —
  // reuse the existing window and repoint it at the current server URL.
  repointTerminalWindows(serverUrl);
  childWindows.repointAll(serverUrl);
  trialWindow.close(); // It ended with the server that started it.
  if (mainWindow && !mainWindow.isDestroyed()) {
    void mainWindow.loadURL(codeLinks.startUrl(resolveWindowUrl()));
    return;
  }
  mainWindow = createWindow();
  void askFirstQuestions(mainWindow, windowsNoticePending);
  windowsNoticePending = false;
  if (closeConnectWhenLocalReady) {
    closeConnectWhenLocalReady = false;
    closeConnectWindow();
  }
}

/** D-6: preflight first; only a 200 session mint stops the local server and opens the machine. */
async function openRemoteDashboard(record: MachineRecord): Promise<ConnectActionResult> {
  const result = await preflightMachine(record, machineClientDeps);
  if (!result.ok) {
    openConnectWindow(result.error);
    return { ok: false, error: result.error };
  }

  const previous = getActiveDashboard();
  setRemoteDashboard(record, result.token);
  const active = getActiveDashboard();
  try {
    if (active.kind === "remote") await prepareRemoteSession(active);
  } catch (err) {
    if (previous.kind === "local") setLocalDashboard(previous.baseUrl);
    const error = err instanceof Error ? err.message : String(err);
    openConnectWindow(error);
    return { ok: false, error };
  }

  stopLocalServer();
  setMachineActive(true);
  closeConnectWhenLocalReady = false;
  destroyDashboardWindows();
  mainWindow = createWindow();
  void askFirstQuestions(mainWindow);
  closeConnectWindow();
  refreshModeUi();
  return { ok: true };
}

/**
 * Use This Computer: mark the record inactive and run the embedded server.
 * The connect window stays open until the local window exists, so closing it
 * never leaves the app with no window (window-all-closed would quit).
 */
function switchToLocal(options: { closeConnectWindow: boolean }): ConnectActionResult {
  setMachineActive(false);
  if (getActiveDashboard().kind === "local" && localServerStarted) {
    if (options.closeConnectWindow) closeConnectWindow();
    refreshModeUi();
    return { ok: true };
  }
  // The connect window is the one window that survives the switch. From the
  // menu or tray no window would be left, and window-all-closed quits the app
  // on Linux and Windows; the window closes again once the local window opens.
  openConnectWindow();
  destroyDashboardWindows();
  serverUrl = "";
  setLocalDashboard("");
  closeConnectWhenLocalReady = options.closeConnectWindow;
  startLocalServer();
  refreshModeUi();
  return { ok: true };
}

/** FR-9: best-effort self-revoke, then delete the record whatever the result. */
async function forgetMachine(): Promise<ConnectActionResult> {
  const record = loadMachineRecord();
  if (!record) return switchToLocal({ closeConnectWindow: false });

  let revoked = false;
  try {
    revoked = await revokeOwnDevice(record, readMachineToken(record), machineClientDeps);
  } catch {
    revoked = false;
  }
  deleteMachineRecord();
  switchToLocal({ closeConnectWindow: false });
  if (revoked) return { ok: true };
  return {
    ok: true,
    message: `Removed from this computer. ${record.label} could not be reached; revoke "${deviceLabel()}" in its Settings → Anywhere → Paired devices.`,
  };
}

export function openConnectWindowFromMenu(): void {
  openConnectWindow();
}

export function useThisComputer(): void {
  switchToLocal({ closeConnectWindow: true });
}

// ─── Window ───────────────────────────────────────────────────────────────────

export function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: APP_DISPLAY_NAME,
    webPreferences: {
      preload: Path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // PAN-5756: the preload needs only electron's contextBridge and ipcRenderer
      ...remotePartitionPreference(),
      ...nativeBrowserPreference(),
    },
    show: false,
  });

  hardenDashboardWindow(win);
  // PAN-6404: pane windows close with the main window (macOS hides it on close, so they stay there).
  win.on("closed", () => {
    childWindows.destroyAll();
    trialWindow.close();
  });
  if (getActiveDashboard().kind !== "remote") {
    installWebviewGuard(win.webContents, {
      isMinted: browserSessions.isMinted,
      guestPreloadPath: Path.join(__dirname, "guest-preload.js"),
      additionalArguments: () => (primaryPasteEnabled ? [] : [PRIMARY_PASTE_DISABLED_ARGUMENT]),
    });
    watchHostLayer(win, desktopBrowserHost);
  }
  win.once("ready-to-show", () => win.show());

  win.on("close", (event) => {
    if (!isQuitting && process.platform === "darwin") {
      event.preventDefault();
      win.hide();
    }
  });

  void win.loadURL(codeLinks.startUrl(resolveWindowUrl()));
  return win;
}

export function showOrCreateWindow(): void {
  const existing =
    BrowserWindow.getFocusedWindow() ?? mainWindow ?? BrowserWindow.getAllWindows()[0];
  if (existing) {
    if (!existing.isVisible()) existing.show();
    existing.focus();
    return;
  }
  mainWindow = createWindow();
}

export function dispatchMenuAction(action: string): void {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow ?? BrowserWindow.getAllWindows()[0];
  if (!win) {
    showOrCreateWindow();
    setTimeout(() => dispatchMenuAction(action), 500);
    return;
  }
  const send = () => {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC.MENU_ACTION, action);
    if (!win.isVisible()) win.show();
    win.focus();
  };
  if (win.webContents.isLoadingMainFrame()) {
    win.webContents.once("did-finish-load", send);
  } else {
    send();
  }
}

// ─── Server API helper ────────────────────────────────────────────────────────

export function callServerApi(path: string, method: string, body?: unknown): void {
  if (!getActiveDashboard().baseUrl) return;
  const init: RequestInit = body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  dashboardFetch(path, init).catch((err: unknown) => {
    console.error("[desktop] server API call failed:", err);
  });
}

// ─── Protocol registration (before app.ready) ─────────────────────────────────

protocol.registerSchemesAsPrivileged([
  {
    scheme: DESKTOP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

if (process.platform === "linux") {
  app.commandLine.appendSwitch("class", LINUX_WM_CLASS);
}

// ─── App Lifecycle ────────────────────────────────────────────────────────────

app.on("ready", () => {
  // WI-14: asked once before any guest exists, so the first guest gets the right argument.
  void readPrimaryPasteEnabled({ platform: process.platform, env: process.env }).then((enabled) => {
    primaryPasteEnabled = enabled;
  });
  // D-15: Touch ID passkeys for native tabs, before the embedded server's channel says hello.
  touchIdPasskeys = configureTouchIdPasskeys(app, touchIdKeychainGroup({ platform: process.platform, isPackaged: app.isPackaged, readPackageJson: () => readAppPackageJson() }));
  loadDesktopSettings();
  // PAN-6723 D-8: register the overdeck:// OS URL handler (packaged builds only); never blocks startup.
  void applyAppLinkRegistration(
    planAppLinkRegistration({ platform: process.platform, isPackaged: app.isPackaged, execPath: process.execPath, env: process.env, home: OS.homedir() }),
    {
      setAsDefaultProtocolClient: (protocol, path, args) =>
        path === undefined ? app.setAsDefaultProtocolClient(protocol) : app.setAsDefaultProtocolClient(protocol, path, args),
      readFile: (path) => FSP.readFile(path, "utf8"),
      writeFile: (path, content) => FSP.writeFile(path, content, { mode: 0o644 }),
      mkdir: async (path) => {
        await FSP.mkdir(path, { recursive: true });
      },
      run: (command, args) =>
        new Promise((resolve, reject) =>
          execFile(command, [...args], { timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))),
        ),
      log: (message) => console.warn(message),
    },
  );
  registerIpcHandlers();
  registerNotificationHandlers();
  initializeNotifications();
  configureApplicationMenu();
  registerDesktopProtocol();
  // PAN-5759: local windows use the default session; remote windows have their own partition.
  if (!isDevelopment) {
    installDashboardCsp(session.defaultSession, {
      localDashboardUrl: localDashboardUrlForCsp,
      readIndexHtml: readServedIndexHtml,
      log: (message) => console.warn(message),
    });
  }
  const updateChannel = app.getVersion().includes("-canary") ? "beta" : "latest";
  initializeAutoUpdater(updateChannel);

  if (process.platform === "win32") {
    app.setAppUserModelId(APP_ID);
  }

  if (process.platform === "darwin" && app.dock) {
    const iconPath = resolveResourcePath("icon.png");
    if (iconPath) app.dock.setIcon(iconPath);
  }

  createTray();

  // D-7: with an active chosen machine the embedded server never starts.
  const plan = planBoot(loadMachineRecord(), isDevelopment);
  if (plan.kind === "remote") void openRemoteDashboard(plan.record);
  else {
    windowsNoticePending = windowsNoticeDue(process.platform, () => getDesktopSettings().windowsNotice.revision);
    startLocalServer();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    isQuitting = true;
    app.quit();
  }
});

app.on("activate", () => showOrCreateWindow());

app.on("before-quit", () => {
  isQuitting = true;
  destroyTray();
  stopServer();
});

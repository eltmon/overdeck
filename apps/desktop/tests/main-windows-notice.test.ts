/**
 * The Windows dialog in the desktop main process (PAN-8129 WI-1).
 *
 * Electron and the sibling modules are mocked like main-code-link.test.ts. Each start loads a
 * fresh main.ts, because module state (the main window, the pending dialog) is per load. The
 * settings mock keeps the mark between starts, as desktop-settings.json does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const appHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  class FakeBrowserWindow {
    static all: FakeBrowserWindow[] = [];
    static getAllWindows() {
      return FakeBrowserWindow.all;
    }
    static getFocusedWindow() {
      return null;
    }
    static fromWebContents = vi.fn(() => null);
    listeners = new Map<string, Array<() => void>>();
    webContents = {
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
      send: vi.fn(),
    };
    constructor(public options: { webPreferences?: { partition?: string } } = {}) {
      FakeBrowserWindow.all.push(this);
    }
    once(name: string, listener: () => void) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }
    on() {}
    /** Fires the `once` listeners of one event, then forgets them. */
    emit(name: string) {
      const listeners = this.listeners.get(name) ?? [];
      this.listeners.delete(name);
      for (const listener of listeners) listener();
    }
    loadURL() {
      return Promise.resolve();
    }
    isDestroyed() {
      return false;
    }
    destroy() {}
  }
  return {
    appHandlers,
    FakeBrowserWindow,
    showMessageBox: vi.fn(),
    app: {
      requestSingleInstanceLock: vi.fn(() => true),
      exit: vi.fn(),
      quit: vi.fn(),
      on: vi.fn((name: string, handler: (...args: unknown[]) => void) => {
        appHandlers.set(name, [...(appHandlers.get(name) ?? []), handler]);
      }),
      isReady: vi.fn(() => true),
      commandLine: { appendSwitch: vi.fn() },
      getVersion: vi.fn(() => "0.0.0"),
      setAppUserModelId: vi.fn(),
      setAsDefaultProtocolClient: vi.fn(() => true),
      isPackaged: false,
    },
  };
});

const mocks = vi.hoisted(() => ({
  settings: { revision: 0 },
  updateDesktopSetting: vi.fn(),
  startServer: vi.fn(),
  openConnectWindow: vi.fn(),
  handleAutoStartNag: vi.fn(),
  loadMachineRecord: vi.fn(),
}));

vi.mock("electron", () => ({
  app: electron.app,
  BrowserWindow: electron.FakeBrowserWindow,
  dialog: { showMessageBox: electron.showMessageBox },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  session: {
    fromPartition: vi.fn(() => ({ cookies: { set: vi.fn(async () => undefined) } })),
    defaultSession: { webRequest: { onHeadersReceived: vi.fn() } },
  },
}));
vi.mock("../src/connection.js", () => {
  let active: { kind: string; baseUrl: string; partition?: string } = { kind: "local", baseUrl: "" };
  return {
    getActiveDashboard: () => active,
    dashboardFetch: vi.fn(),
    isSameOrigin: vi.fn(() => true),
    prepareRemoteSession: vi.fn(),
    setLocalDashboard: vi.fn((baseUrl: string) => {
      active = { kind: "local", baseUrl };
    }),
    setRemoteDashboard: vi.fn(() => {
      active = { kind: "remote", baseUrl: "http://desk:3011", partition: "remote-env-desk" };
    }),
  };
});
vi.mock("../src/tray.js", () => ({ createTray: vi.fn(), destroyTray: vi.fn(), refreshTrayMode: vi.fn() }));
vi.mock("../src/settings.js", () => ({
  loadDesktopSettings: vi.fn(),
  getDesktopSettings: () => ({ windowsNotice: { revision: mocks.settings.revision } }),
  updateDesktopSetting: mocks.updateDesktopSetting,
}));
vi.mock("../src/server.js", () => ({ startServer: mocks.startServer, stopServer: vi.fn(), setDesktopBrowserHost: vi.fn() }));
vi.mock("../src/menu.js", () => ({ configureApplicationMenu: vi.fn(), refreshApplicationMenu: vi.fn() }));
vi.mock("../src/notifications.js", () => ({ initializeNotifications: vi.fn(), registerNotificationHandlers: vi.fn() }));
vi.mock("../src/autostart.js", () => ({ handleAutoStartNag: mocks.handleAutoStartNag }));
vi.mock("../src/protocol.js", () => ({ registerDesktopProtocol: vi.fn() }));
vi.mock("../src/updater.js", () => ({
  initializeAutoUpdater: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  quitAndInstall: vi.fn(),
  getUpdateStatus: vi.fn(),
  onUpdateStatusChange: vi.fn(),
}));
vi.mock("../src/machine-store.js", () => ({
  loadMachineRecord: mocks.loadMachineRecord,
  setMachineActive: vi.fn(),
  deleteMachineRecord: vi.fn(),
  readMachineToken: vi.fn(() => "odk_token"),
}));
vi.mock("../src/machine-client.js", () => ({
  preflightMachine: vi.fn(async () => ({ ok: true, token: "odk_token" })),
  pairWithMachine: vi.fn(),
  revokeOwnDevice: vi.fn(),
  deviceLabel: vi.fn(() => "test"),
  lookupAllAddresses: vi.fn(),
}));
vi.mock("../src/connect-window.js", () => ({
  openConnectWindow: mocks.openConnectWindow,
  closeConnectWindow: vi.fn(),
  registerConnectIpc: vi.fn(),
}));

const RECORD = { active: true, baseUrl: "http://desk:3011", environmentId: "env-desk", label: "desk" };

const realPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

/** One start of the app up to `ready`, with fresh module state. */
async function start() {
  vi.resetModules();
  electron.appHandlers.clear();
  electron.FakeBrowserWindow.all = [];
  mocks.startServer.mockClear();
  mocks.handleAutoStartNag.mockClear();
  electron.showMessageBox.mockClear();
  await import("../src/main.js");
  for (const handler of electron.appHandlers.get("ready") ?? []) handler();
}

/** The embedded server answers: main.ts creates the main window. */
function serverReady(port = 7825) {
  const onLocalServerReady = mocks.startServer.mock.calls[0]![0] as (port: number, wsUrl: string) => void;
  onLocalServerReady(port, `ws://127.0.0.1:${port}`);
  return electron.FakeBrowserWindow.all[0]!;
}

beforeEach(() => {
  setPlatform("win32");
  mocks.settings.revision = 0;
  mocks.loadMachineRecord.mockReturnValue(null);
  mocks.openConnectWindow.mockClear();
  mocks.updateDesktopSetting.mockReset().mockImplementation((key: string, value: number) => {
    if (key === "windowsNotice.revision") mocks.settings.revision = value;
  });
  electron.showMessageBox.mockReset().mockResolvedValue({ response: 1 });
});

afterEach(() => {
  setPlatform(realPlatform);
});

describe("the first start on Windows", () => {
  it("shows one dialog on the main window when that window shows", async () => {
    await start();
    expect(mocks.startServer).toHaveBeenCalledTimes(1);
    const win = serverReady();
    expect(electron.showMessageBox).not.toHaveBeenCalled();

    win.emit("show");

    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    expect(electron.showMessageBox.mock.calls[0]![0]).toBe(win);
    expect(mocks.updateDesktopSetting).toHaveBeenCalledWith("windowsNotice.revision", 2);
    const marked = mocks.updateDesktopSetting.mock.invocationCallOrder[0]!;
    const asked = electron.showMessageBox.mock.invocationCallOrder[0]!;
    const served = mocks.startServer.mock.invocationCallOrder[0]!;
    expect(served).toBeLessThan(asked);
    expect(marked).toBeLessThan(asked);
  });

  it("shows no second dialog when the server restarts", async () => {
    await start();
    const win = serverReady();
    win.emit("show");

    serverReady(7826);
    win.emit("show");

    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it("skips the auto-start question in that run and asks it at the next start", async () => {
    await start();
    serverReady().emit("show");
    serverReady(7826);
    expect(mocks.handleAutoStartNag).not.toHaveBeenCalled();

    await start();
    serverReady().emit("show");

    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(1);
  });

  it("opens the connect window for Connect to a Machine", async () => {
    electron.showMessageBox.mockResolvedValue({ response: 0 });
    await start();
    serverReady().emit("show");
    await vi.waitFor(() => expect(mocks.openConnectWindow).toHaveBeenCalledTimes(1));
  });

  it("opens no connect window for Continue", async () => {
    await start();
    serverReady().emit("show");
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.openConnectWindow).not.toHaveBeenCalled();
  });

  it("logs a dialog that fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    electron.showMessageBox.mockRejectedValue(new Error("no dialog"));
    await start();
    serverReady().emit("show");
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("Windows"), expect.any(Error)));
    error.mockRestore();
  });
});

describe("no Windows dialog", () => {
  it.each(["linux", "darwin"] as const)("on %s", async (platform) => {
    setPlatform(platform);
    await start();
    serverReady().emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(1);
  });

  it("on a boot that opens a chosen machine", async () => {
    mocks.loadMachineRecord.mockReturnValue(RECORD);
    await start();
    await vi.waitFor(() => expect(electron.FakeBrowserWindow.all).toHaveLength(1));
    electron.FakeBrowserWindow.all[0]!.emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.startServer).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(1);
  });
});

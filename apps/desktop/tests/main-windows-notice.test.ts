/**
 * The Windows dialog in the desktop main process (PAN-8129 WI-1).
 *
 * Electron and the sibling modules are mocked like main-code-link.test.ts. Each start loads a
 * fresh main.ts, because module state (the main window, the pending dialog) is per load. The
 * settings mock keeps the mark between starts, as desktop-settings.json does. The server says first
 * what Home shows (PAN-8315); without a word from it, as from an older one, the app asks as before.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeViewState } from "@overdeck/contracts";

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
    visible = false;
    destroyed = false;
    isVisible() {
      return this.visible;
    }
    isDestroyed() {
      return this.destroyed;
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
  dashboardFetch: vi.fn(),
  active: { kind: "local", baseUrl: "" } as { kind: string; baseUrl: string; partition?: string },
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
vi.mock("../src/connection.js", () => ({
  getActiveDashboard: () => mocks.active,
  dashboardFetch: mocks.dashboardFetch,
  isSameOrigin: vi.fn(() => true),
  prepareRemoteSession: vi.fn(),
  setLocalDashboard: vi.fn((baseUrl: string) => {
    mocks.active = { kind: "local", baseUrl };
  }),
  setRemoteDashboard: vi.fn(() => {
    mocks.active = { kind: "remote", baseUrl: "http://desk:3011", partition: "remote-env-desk" };
  }),
}));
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
  mocks.active = { kind: "local", baseUrl: "" };
  mocks.startServer.mockClear();
  mocks.handleAutoStartNag.mockClear();
  electron.showMessageBox.mockClear();
  await import("../src/main.js");
  for (const handler of electron.appHandlers.get("ready") ?? []) handler();
}

/** The server has said what Home shows, and the app has read it. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The embedded server answers: main.ts creates the main window and asks what Home shows. */
async function serverReady(port = 7825) {
  const onLocalServerReady = mocks.startServer.mock.calls[0]![0] as (port: number, wsUrl: string) => void;
  onLocalServerReady(port, `ws://127.0.0.1:${port}`);
  await settled();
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
  mocks.dashboardFetch.mockReset().mockResolvedValue(new Response("Not found", { status: 404 }));
  electron.showMessageBox.mockReset().mockResolvedValue({ response: 1 });
});

afterEach(() => {
  setPlatform(realPlatform);
});

describe("the first start on Windows", () => {
  it("shows one dialog on the main window when that window shows", async () => {
    await start();
    expect(mocks.startServer).toHaveBeenCalledTimes(1);
    const win = await serverReady();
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
    const win = await serverReady();
    win.emit("show");

    await serverReady(7826);
    win.emit("show");

    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it("skips the auto-start question in that run and asks it at the next start", async () => {
    await start();
    (await serverReady()).emit("show");
    await serverReady(7826);
    expect(mocks.handleAutoStartNag).not.toHaveBeenCalled();

    await start();
    (await serverReady()).emit("show");

    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(1);
  });

  it("opens the connect window for Connect to a Machine", async () => {
    electron.showMessageBox.mockResolvedValue({ response: 0 });
    await start();
    (await serverReady()).emit("show");
    await vi.waitFor(() => expect(mocks.openConnectWindow).toHaveBeenCalledTimes(1));
  });

  it("opens no connect window for Continue", async () => {
    await start();
    (await serverReady()).emit("show");
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.openConnectWindow).not.toHaveBeenCalled();
  });

  it("logs a dialog that fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    electron.showMessageBox.mockRejectedValue(new Error("no dialog"));
    await start();
    (await serverReady()).emit("show");
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("Windows"), expect.any(Error)));
    error.mockRestore();
  });
});

describe("no Windows dialog", () => {
  it.each(["linux", "darwin"] as const)("on %s", async (platform) => {
    setPlatform(platform);
    await start();
    (await serverReady()).emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(1);
  });

  it("on a boot that opens a chosen machine", async () => {
    mocks.loadMachineRecord.mockReturnValue(RECORD);
    await start();
    await vi.waitFor(() => expect(electron.FakeBrowserWindow.all).toHaveLength(1));
    await settled();
    electron.FakeBrowserWindow.all[0]!.emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.startServer).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(1);
  });
});

describe("while Home shows the first screen (PAN-8315)", () => {
  const at = "2026-12-31T10:00:00.000Z";
  const homeShows = (state: HomeViewState) => mocks.dashboardFetch.mockImplementation(async () => Response.json(state));

  it("holds the dialog back without a mark, and shows it once at a later start in the full view", async () => {
    homeShows({ view: "simple", choice: null, answered: false, offerSimple: false });
    await start();
    (await serverReady()).emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.updateDesktopSetting).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).not.toHaveBeenCalled();

    homeShows({ view: "everything", choice: { view: "everything", at }, answered: false, offerSimple: false });
    await start();
    (await serverReady()).emit("show");
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);

    await start();
    (await serverReady()).emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();
  });

  it("shows the dialog at once when the window was there before the server said what Home shows", async () => {
    let answer!: (response: Response) => void;
    mocks.dashboardFetch.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    await start();
    const win = await serverReady();
    win.visible = true;
    win.emit("show");
    expect(electron.showMessageBox).not.toHaveBeenCalled();

    answer(Response.json({ view: "everything", choice: null, answered: true, offerSimple: false }));
    await settled();
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a window that was closed meanwhile", async () => {
    let answer!: (response: Response) => void;
    mocks.dashboardFetch.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));
    await start();
    (await serverReady()).destroyed = true;
    answer(Response.json({ view: "everything", choice: null, answered: true, offerSimple: false }));
    await settled();
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.handleAutoStartNag).not.toHaveBeenCalled();
  });

  it("asks about the auto-start only at a start after the first answer", async () => {
    setPlatform("linux");
    for (const [state, times] of [
      [{ view: "simple", choice: null, answered: false, offerSimple: false }, 0],
      [{ view: "everything", choice: { view: "everything", at }, answered: false, offerSimple: false }, 0],
      [{ view: "everything", choice: { view: "everything", at }, answered: true, offerSimple: false }, 1],
    ] as const) {
      homeShows(state);
      await start();
      await serverReady();
      await serverReady(7826);
      expect(mocks.handleAutoStartNag).toHaveBeenCalledTimes(times);
    }
  });

  it("holds the question back for a chosen machine that is new, too", async () => {
    homeShows({ view: "simple", choice: null, answered: false, offerSimple: false });
    mocks.loadMachineRecord.mockReturnValue(RECORD);
    await start();
    await vi.waitFor(() => expect(mocks.dashboardFetch).toHaveBeenCalledTimes(1));
    await settled();
    expect(mocks.handleAutoStartNag).not.toHaveBeenCalled();
  });
});

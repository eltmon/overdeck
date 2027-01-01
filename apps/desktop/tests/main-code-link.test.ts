/**
 * overdeck://open?… code links reaching the desktop main process (PAN-6723 WI-3).
 *
 * Electron and the sibling modules are mocked like main-switch.test.ts. Each test loads a fresh
 * main.ts, because module state (the main window, the server URL, the waiting link) is per load.
 * The fake `app.on` keeps every listener per event, since installWebLinks and installCodeLinks
 * both listen for `open-url`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const appHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
  class FakeBrowserWindow {
    static all: FakeBrowserWindow[] = [];
    static getAllWindows() {
      return FakeBrowserWindow.all.filter((w) => !w.destroyed);
    }
    static getFocusedWindow() {
      return null;
    }
    static fromWebContents = vi.fn(() => null);
    destroyed = false;
    visible = false;
    urls: string[] = [];
    webContents = {
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
      send: vi.fn(),
    };
    constructor(public options: { webPreferences?: { partition?: string } } = {}) {
      FakeBrowserWindow.all.push(this);
    }
    once() {}
    on() {}
    show = vi.fn(() => {
      this.visible = true;
    });
    focus = vi.fn();
    loadURL = vi.fn((url: string) => {
      this.urls.push(url);
      return Promise.resolve();
    });
    isVisible() {
      return this.visible;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const state = { ready: false };
  return {
    appHandlers,
    FakeBrowserWindow,
    state,
    app: {
      requestSingleInstanceLock: vi.fn(() => true),
      exit: vi.fn(),
      quit: vi.fn(),
      on: vi.fn((name: string, handler: (...args: unknown[]) => void) => {
        appHandlers.set(name, [...(appHandlers.get(name) ?? []), handler]);
      }),
      isReady: vi.fn(() => state.ready),
      commandLine: { appendSwitch: vi.fn() },
      getVersion: vi.fn(() => "0.0.0"),
      setAppUserModelId: vi.fn(),
      setAsDefaultProtocolClient: vi.fn(() => true),
      isPackaged: false,
    },
  };
});

const connection = vi.hoisted(() => ({ kind: "local" as "local" | "remote" }));

const mocks = vi.hoisted(() => ({ startServer: vi.fn(), stopServer: vi.fn() }));

vi.mock("electron", () => ({
  app: electron.app,
  BrowserWindow: electron.FakeBrowserWindow,
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  session: {
    fromPartition: vi.fn(() => ({ cookies: { set: vi.fn(async () => undefined) } })),
    defaultSession: { webRequest: { onHeadersReceived: vi.fn() } },
  },
}));
vi.mock("../src/connection.js", () => ({
  getActiveDashboard: () =>
    connection.kind === "remote"
      ? { kind: "remote", baseUrl: "http://desk:3011", partition: "remote-env-desk" }
      : { kind: "local", baseUrl: "" },
  dashboardFetch: vi.fn(),
  isSameOrigin: vi.fn(() => true),
  prepareRemoteSession: vi.fn(),
  setLocalDashboard: vi.fn(),
  setRemoteDashboard: vi.fn(),
}));
vi.mock("../src/tray.js", () => ({ createTray: vi.fn(), destroyTray: vi.fn(), refreshTrayMode: vi.fn() }));
// Seen: on a Windows runner a local boot reads this, and these tests are not about the dialog (PAN-8129).
vi.mock("../src/settings.js", () => ({
  loadDesktopSettings: vi.fn(),
  getDesktopSettings: vi.fn(() => ({ windowsNotice: { revision: Infinity } })),
  updateDesktopSetting: vi.fn(),
}));
vi.mock("../src/server.js", () => ({ startServer: mocks.startServer, stopServer: mocks.stopServer, setDesktopBrowserHost: vi.fn() }));
vi.mock("../src/menu.js", () => ({ configureApplicationMenu: vi.fn(), refreshApplicationMenu: vi.fn() }));
vi.mock("../src/notifications.js", () => ({ initializeNotifications: vi.fn(), registerNotificationHandlers: vi.fn() }));
vi.mock("../src/autostart.js", () => ({ handleAutoStartNag: vi.fn() }));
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
  loadMachineRecord: vi.fn(() => null),
  setMachineActive: vi.fn(),
  deleteMachineRecord: vi.fn(),
  readMachineToken: vi.fn(),
}));
vi.mock("../src/machine-client.js", () => ({
  preflightMachine: vi.fn(),
  pairWithMachine: vi.fn(),
  revokeOwnDevice: vi.fn(),
  deviceLabel: vi.fn(() => "test"),
  lookupAllAddresses: vi.fn(),
}));
vi.mock("../src/connect-window.js", () => ({ openConnectWindow: vi.fn(), closeConnectWindow: vi.fn(), registerConnectIpc: vi.fn() }));

const LINK = "overdeck://open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7";
const QUERY = "/open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7";

function fire(name: string, ...args: unknown[]) {
  for (const handler of electron.appHandlers.get(name) ?? []) handler(...args);
}

function openUrl(url: string) {
  const preventDefault = vi.fn();
  fire("open-url", { preventDefault }, url);
  return preventDefault;
}

/** Fires ready, then the embedded server's ready callback for `port`; returns the main window. */
function bootLocal(port: number) {
  electron.state.ready = true;
  fire("ready");
  const onLocalServerReady = mocks.startServer.mock.calls[0]![0] as (port: number, wsUrl: string) => void;
  onLocalServerReady(port, `ws://127.0.0.1:${port}/ws`);
  const win = electron.FakeBrowserWindow.getAllWindows()[0]!;
  expect(win).toBeDefined();
  return win;
}

beforeEach(async () => {
  vi.resetModules();
  electron.appHandlers.clear();
  electron.FakeBrowserWindow.all = [];
  electron.state.ready = false;
  connection.kind = "local";
  mocks.startServer.mockClear();
  await import("../src/main.js");
});

describe("overdeck://open links in the desktop main process", () => {
  it("loads a second-instance link into the main window on its own server", () => {
    const win = bootLocal(7825);
    expect(win.urls.at(-1)).toBe("http://127.0.0.1:7825");

    fire("second-instance", {}, ["app", LINK]);

    expect(win.urls.at(-1)).toBe(`http://127.0.0.1:7825${QUERY}`);
    expect(win.focus).toHaveBeenCalled();
  });

  it("loads an open-url link after the server is ready and claims the event", () => {
    const win = bootLocal(7825);
    const preventDefault = openUrl(LINK);
    expect(preventDefault).toHaveBeenCalled();
    expect(win.urls.at(-1)).toBe(`http://127.0.0.1:7825${QUERY}`);
  });

  it("opens a link that arrived before ready in the first main window", () => {
    openUrl(LINK);
    const win = bootLocal(7826);
    expect(win.urls[0]).toBe(`http://127.0.0.1:7826${QUERY}`);
    expect(win.urls.some((url) => url.startsWith("overdeck://app/index.html/open"))).toBe(false);
  });

  it("ignores an invalid second-instance link without touching any window", () => {
    const win = bootLocal(7825);
    win.loadURL.mockClear();
    fire("second-instance", {}, ["app", "overdeck://open?path=..%2Fx"]);
    for (const w of electron.FakeBrowserWindow.all) {
      expect(w.loadURL).not.toHaveBeenCalled();
      expect(w.show).not.toHaveBeenCalled();
      expect(w.focus).not.toHaveBeenCalled();
    }
  });

  it("opens the link on the shown machine in remote mode", () => {
    connection.kind = "remote";
    electron.state.ready = true;
    fire("second-instance", {}, ["app", LINK]);
    const win = electron.FakeBrowserWindow.getAllWindows()[0]!;
    expect(win).toBeDefined();
    expect(win.urls).toEqual([`http://desk:3011${QUERY}`]);
  });

  it("never registers the OS handler in an unpackaged build, and still boots", () => {
    electron.app.setAsDefaultProtocolClient.mockClear();
    const win = bootLocal(7825);
    expect(electron.app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(win.urls.at(-1)).toBe("http://127.0.0.1:7825");
  });

  it("still loads /open?path= for a second launch with --open", () => {
    const win = bootLocal(7825);
    fire("second-instance", {}, ["app", "--open", "/a/b"]);
    expect(win.urls.at(-1)!.endsWith("/open?path=%2Fa%2Fb")).toBe(true);
  });
});

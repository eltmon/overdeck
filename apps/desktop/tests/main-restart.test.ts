/**
 * PAN-5756: a crash restart moves the embedded server to the next port (server.ts resolvePort),
 * and the bridge answers only the current dashboard origin, so terminal windows are moved to
 * the new origin with the main window. Boots main.ts in local mode with Electron mocked.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const appHandlers = new Map<string, (...args: unknown[]) => void>();
  const ipcOn = new Map<string, (...args: unknown[]) => void>();
  class FakeBrowserWindow {
    static all: FakeBrowserWindow[] = [];
    static getAllWindows() {
      return FakeBrowserWindow.all.filter((w) => !w.destroyed);
    }
    static getFocusedWindow() {
      return null;
    }
    destroyed = false;
    url = "";
    webContents = {
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      // PAN-5756: each dashboard window installs permission handlers on its session.
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
      send: vi.fn(),
      getURL: () => this.url,
    };
    constructor(public options: { webPreferences?: { partition?: string } }) {
      FakeBrowserWindow.all.push(this);
    }
    once() {}
    on() {}
    loadURL = vi.fn((url: string) => {
      this.url = url;
      return Promise.resolve();
    });
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      if (FakeBrowserWindow.getAllWindows().length === 0) appHandlers.get("window-all-closed")?.();
    }
  }
  const cookiesSet = vi.fn(async () => undefined);
  return {
    appHandlers,
    ipcOn,
    FakeBrowserWindow,
    cookiesSet,
    app: {
      requestSingleInstanceLock: vi.fn(() => true),
      exit: vi.fn(),
      quit: vi.fn(),
      on: vi.fn((name: string, handler: (...args: unknown[]) => void) => {
        appHandlers.set(name, handler);
      }),
      commandLine: { appendSwitch: vi.fn() },
      getVersion: vi.fn(() => "0.0.0"),
      setAppUserModelId: vi.fn(),
      isPackaged: false,
    },
  };
});

vi.mock("electron", () => ({
  app: electron.app,
  BrowserWindow: electron.FakeBrowserWindow,
  ipcMain: {
    on: vi.fn((channel: string, handler: (...args: unknown[]) => void) => electron.ipcOn.set(channel, handler)),
    handle: vi.fn(),
  },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  session: {
    fromPartition: vi.fn(() => ({ cookies: { set: electron.cookiesSet } })),
    // PAN-5759: ready installs the dashboard script policy on the default session.
    defaultSession: { webRequest: { onHeadersReceived: vi.fn() } },
  },
}));

const RECORD = null;

const mocks = vi.hoisted(() => ({
  startServer: vi.fn(),
  stopServer: vi.fn(),
  openConnectWindow: vi.fn(),
  closeConnectWindow: vi.fn(),
}));

vi.mock("../src/tray.js", () => ({ createTray: vi.fn(), destroyTray: vi.fn(), refreshTrayMode: vi.fn() }));
vi.mock("../src/settings.js", () => ({
  loadDesktopSettings: vi.fn(),
  getDesktopSettings: vi.fn(),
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
  readMachineToken: vi.fn(() => "odk_token"),
}));
vi.mock("../src/machine-client.js", () => ({
  preflightMachine: vi.fn(async () => ({ ok: true, token: "odk_token" })),
  pairWithMachine: vi.fn(),
  revokeOwnDevice: vi.fn(),
  deviceLabel: vi.fn(() => "Overdeck desktop on test"),
  lookupAllAddresses: vi.fn(),
}));
vi.mock("../src/connect-window.js", () => ({
  openConnectWindow: mocks.openConnectWindow.mockImplementation(() => new electron.FakeBrowserWindow({})),
  closeConnectWindow: mocks.closeConnectWindow,
  registerConnectIpc: vi.fn(),
}));

beforeAll(async () => {
  await import("../src/main.js");
  electron.appHandlers.get("ready")?.();
  await vi.waitFor(() => expect(mocks.startServer).toHaveBeenCalled());
});

describe("terminal windows after a crash restart (PAN-5756)", () => {
  it("move to the new server origin, keeping the session they show", () => {
    const onReady = mocks.startServer.mock.calls[0]![0] as (port: number, wsUrl: string) => void;
    onReady(7825, "ws://127.0.0.1:7825");

    const open = electron.ipcOn.get("pan:open-terminal-window")!;
    open({ senderFrame: { url: "http://127.0.0.1:7825/", parent: null } }, "agent-pan-1", "PAN-1");
    const terminal = electron.FakeBrowserWindow.all.find((w) => w.url.includes("terminal=agent-pan-1"))!;
    expect(terminal.url).toBe("http://127.0.0.1:7825?terminal=agent-pan-1&title=PAN-1");

    onReady(7826, "ws://127.0.0.1:7826");
    expect(terminal.url).toBe("http://127.0.0.1:7826/?terminal=agent-pan-1&title=PAN-1");
  });

  it("opens mailto: links in the mail client and still drops other schemes", async () => {
    const { ipcMain, shell } = await import("electron");
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === "pan:open-external")![1] as (...args: unknown[]) => Promise<void>;
    const sender = { senderFrame: { url: "http://127.0.0.1:7826/", parent: null } };
    vi.mocked(shell.openExternal).mockClear();
    await handler(sender, "mailto:ops@example.com");
    await handler(sender, "javascript:alert(1)");
    await handler(sender, "file:///etc/passwd");
    expect(vi.mocked(shell.openExternal).mock.calls).toEqual([["mailto:ops@example.com"]]);
  });
});

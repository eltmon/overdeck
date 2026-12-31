/**
 * Mode-switch tests for the desktop main process (PAN-4402 review).
 *
 * Boots main.ts on a chosen machine with Electron and the sibling modules
 * mocked. The fake BrowserWindow fires window-all-closed synchronously when
 * the last window is destroyed, as Electron 40 does, so a switch that leaves
 * no window would reach app.quit().
 */

import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const appHandlers = new Map<string, (...args: unknown[]) => void>();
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
    };
    constructor(public options: { webPreferences?: { partition?: string } }) {
      FakeBrowserWindow.all.push(this);
    }
    once() {}
    on() {}
    loadURL(url: string) {
      this.url = url;
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      if (FakeBrowserWindow.getAllWindows().length === 0) appHandlers.get("window-all-closed")?.();
    }
  }
  const cookiesSet = vi.fn(async () => undefined);
  const onHeadersReceived = vi.fn();
  return {
    appHandlers,
    FakeBrowserWindow,
    cookiesSet,
    onHeadersReceived,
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
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  session: {
    fromPartition: vi.fn(() => ({ cookies: { set: electron.cookiesSet } })),
    // PAN-5759: ready installs the dashboard script policy on the default session.
    defaultSession: { webRequest: { onHeadersReceived: electron.onHeadersReceived } },
  },
}));

const RECORD = {
  version: 1,
  active: true,
  baseUrl: "http://100.101.102.103:3011",
  environmentId: "env-desk",
  label: "desk",
  deviceId: "dev_1",
  pairedAt: "2026-11-01T05:00:00.000Z",
  tokenCiphertext: "cipher",
};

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
  loadMachineRecord: vi.fn(() => RECORD),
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

import { useThisComputer } from "../src/main.js";
import { getActiveDashboard } from "../src/connection.js";
import { dashboardScriptPolicy, servedFileEtag } from "../src/csp-policy.js";

type HeadersListener = (
  details: { url: string; resourceType: string; responseHeaders?: Record<string, string[]> },
  callback: (response: object) => void,
) => void;

/** PAN-5759: answer one response through the listener main.ts installed on the default session. */
function headersResponse(url: string, resourceType: string, responseHeaders: Record<string, string[]>): Promise<object> {
  const listener = electron.onHeadersReceived.mock.calls[0]![0] as HeadersListener;
  return new Promise((resolve) => listener({ url, resourceType, responseHeaders }, resolve));
}

function remoteMainWindow() {
  return electron.FakeBrowserWindow.getAllWindows().find(
    (w) => w.options.webPreferences?.partition === "remote-env-desk",
  );
}

beforeAll(async () => {
  electron.appHandlers.get("ready")?.();
  await vi.waitFor(() => expect(remoteMainWindow()).toBeDefined());
});

describe("main process on a chosen machine", () => {
  it("boots remote without starting the embedded server", () => {
    expect(getActiveDashboard().kind).toBe("remote");
    expect(mocks.startServer).not.toHaveBeenCalled();
  });

  it("guards navigation, redirects and child windows of the remote window", () => {
    const events = remoteMainWindow()!.webContents.on.mock.calls.map(([name]) => name);
    expect(events).toEqual(expect.arrayContaining(["will-navigate", "will-redirect", "did-create-window"]));
  });

  it("PAN-5756: runs the dashboard windows sandboxed", () => {
    expect(remoteMainWindow()!.options.webPreferences?.sandbox).toBe(true);
  });

  it("PAN-6050: hosts no native browser tabs in remote mode", () => {
    const preferences = remoteMainWindow()!.options.webPreferences as { webviewTag?: boolean };
    expect(preferences.webviewTag).toBe(false);
    const events = remoteMainWindow()!.webContents.on.mock.calls.map(([name]) => name);
    expect(events).not.toContain("will-attach-webview");
  });

  it("PAN-5756: a privileged bridge channel answers only the dashboard's main frame", async () => {
    const { ipcMain } = await import("electron");
    const { updateDesktopSetting } = await import("../src/settings.js");
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === "pan:update-desktop-setting")![1] as (...args: unknown[]) => unknown;
    vi.mocked(updateDesktopSetting).mockClear();

    for (const senderFrame of [
      { url: "https://evil.example/page", parent: null },
      { url: `${RECORD.baseUrl}/x`, parent: {} },
      null,
    ]) {
      expect(() => handler({ senderFrame }, "autoStart.enabled", true)).toThrow(/not the dashboard/);
    }
    expect(updateDesktopSetting).not.toHaveBeenCalled();

    handler({ senderFrame: { url: `${RECORD.baseUrl}/settings`, parent: null } }, "autoStart.enabled", false);
    expect(updateDesktopSetting).toHaveBeenCalledWith("autoStart.enabled", false);
  });

  it("PAN-5756: a refused sync bridge call still answers, so the renderer never hangs", async () => {
    const { ipcMain } = await import("electron");
    const listener = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === "pan:get-server-url")![1] as (event: { senderFrame: unknown; returnValue?: unknown }) => void;
    const event: { senderFrame: unknown; returnValue?: unknown } = { senderFrame: { url: "https://evil.example/", parent: null } };
    listener(event);
    expect(event.returnValue).toBe("");
  });

  it("PAN-5759: installs one header listener on the default session, which leaves remote mode alone", async () => {
    expect(electron.onHeadersReceived).toHaveBeenCalledTimes(1);
    const args = electron.onHeadersReceived.mock.calls[0]!;
    expect(args).toHaveLength(1);
    expect(typeof args[0]).toBe("function");

    const html = { "content-type": ["text/html"] };
    expect(await headersResponse(`${RECORD.baseUrl}/`, "subFrame", html)).toEqual({});
    expect(await headersResponse(`${RECORD.baseUrl}/`, "mainFrame", html)).toEqual({});
  });

  it("switches to this computer from the menu or tray without quitting the app", () => {
    useThisComputer();

    expect(electron.app.quit).not.toHaveBeenCalled();
    expect(remoteMainWindow()).toBeUndefined();
    expect(electron.FakeBrowserWindow.getAllWindows().length).toBeGreaterThan(0);
    expect(mocks.openConnectWindow).toHaveBeenCalled();
    expect(mocks.startServer).toHaveBeenCalledTimes(1);
    expect(getActiveDashboard()).toEqual({ kind: "local", baseUrl: "" });
  });

  it("PAN-5759: adds the script policy to the local document only when the served index.html matches", async () => {
    const onLocalServerReady = mocks.startServer.mock.calls[0]![0] as (port: number, wsUrl: string) => void;
    onLocalServerReady(7825, "ws://127.0.0.1:7825/ws");
    expect(getActiveDashboard()).toEqual({ kind: "local", baseUrl: "http://127.0.0.1:7825" });

    // A packaged layout in a temp dir, so the served file is known with or without a local build.
    const resources = FS.mkdtempSync(Path.join(OS.tmpdir(), "pan-5759-resources-"));
    const indexPath = Path.join(resources, "server", "public", "index.html");
    FS.mkdirSync(Path.dirname(indexPath), { recursive: true });
    const indexHtml = "<!doctype html><script>boot()</script><script type=\"module\" src=\"/assets/a.js\"></script>";
    FS.writeFileSync(indexPath, indexHtml);
    const proc = process as unknown as { resourcesPath?: string };
    const savedResourcesPath = proc.resourcesPath;
    electron.app.isPackaged = true;
    proc.resourcesPath = resources;
    try {
      // 0.7 ms past the full millisecond: the server cuts the fraction off, a plain stat() would round it up.
      FS.utimesSync(indexPath, 1_798_000_000.0007, 1_798_000_000.0007);
      const etag = servedFileEtag(Buffer.byteLength(indexHtml), 1_798_000_000_000);
      const headers = { "content-type": ["text/html; charset=utf-8"], etag: [etag] };
      expect(await headersResponse("http://127.0.0.1:7825/", "mainFrame", headers)).toEqual({
        responseHeaders: { ...headers, "Content-Security-Policy": [dashboardScriptPolicy(indexHtml)] },
      });

      const stale = { "content-type": ["text/html"], etag: ['"0-0"'] };
      expect(await headersResponse("http://127.0.0.1:7825/", "mainFrame", stale)).toEqual({});

      FS.rmSync(indexPath);
      expect(await headersResponse("http://127.0.0.1:7825/", "mainFrame", headers)).toEqual({});
    } finally {
      electron.app.isPackaged = false;
      proc.resourcesPath = savedResourcesPath;
      FS.rmSync(resources, { recursive: true, force: true });
    }
  });
});

/**
 * PAN-6050 WI-9: desktop main's half of the webview host layer.
 */
import { describe, expect, it, vi } from "vitest";

import { installNativeBrowserIpc, nativeRendererPort } from "../src/browser/native-browser-ipc.js";
import { NATIVE_BROWSER_IPC } from "../src/browser/native-ipc-channels.js";

function setup(options: { native?: boolean } = {}) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const host = { setHostReady: vi.fn(), setShown: vi.fn(), attach: vi.fn() };
  const mainContents = {};
  const guest = {
    isDestroyed: () => false,
    hostWebContents: mainContents,
    debugger: { isAttached: vi.fn(() => false), attach: vi.fn() },
    on: vi.fn(),
  };
  installNativeBrowserIpc({
    host: host as never,
    mainWindow: () => ({ isDestroyed: () => false, webContents: mainContents }) as never,
    onTrusted: (channel, listener) => void handlers.set(channel, listener as never),
    guestById: (id) => (id === 7 ? (guest as never) : undefined),
    isNativeGuest: () => options.native ?? true,
  });
  const call = (channel: string, sender: unknown, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args);
  Object.assign(mainContents, { isDestroyed: () => false, send: vi.fn() });
  return { host, guest, mainContents, call };
}

describe("native browser IPC", () => {
  it("attaches the debugger and hands a registered guest of the main window to the host", () => {
    const { host, guest, mainContents, call } = setup();
    call(NATIVE_BROWSER_IPC.REGISTER_GUEST, mainContents, "tab-1", 7);
    expect(guest.debugger.attach).toHaveBeenCalledWith("1.3");
    expect(host.attach).toHaveBeenCalledWith("tab-1", { webContents: guest, debugger: guest.debugger });
  });

  it("refuses a guest of another window, an unknown id and an unminted partition", () => {
    const foreign = setup();
    foreign.call(NATIVE_BROWSER_IPC.REGISTER_GUEST, {}, "tab-1", 7);
    foreign.call(NATIVE_BROWSER_IPC.REGISTER_GUEST, foreign.mainContents, "tab-1", 8);
    expect(foreign.host.attach).not.toHaveBeenCalled();
    const unminted = setup({ native: false });
    unminted.call(NATIVE_BROWSER_IPC.REGISTER_GUEST, unminted.mainContents, "tab-1", 7);
    expect(unminted.host.attach).not.toHaveBeenCalled();
  });

  it("passes host readiness and shown reports through, ignoring malformed ones", () => {
    const { host, call, mainContents } = setup();
    call(NATIVE_BROWSER_IPC.HOST_READY, mainContents, true);
    call(NATIVE_BROWSER_IPC.HOST_READY, mainContents, "yes");
    // Another dashboard window never reports readiness for the main window's host layer.
    call(NATIVE_BROWSER_IPC.HOST_READY, {}, false);
    call(NATIVE_BROWSER_IPC.SHOWN, {}, "tab-1", false);
    call(NATIVE_BROWSER_IPC.SHOWN, {}, 3, false);
    expect(host.setHostReady.mock.calls).toEqual([[true]]);
    expect(host.setShown.mock.calls).toEqual([["tab-1", false]]);
  });

  it("sends createTab to the main window without the proxy port or downloads folder", () => {
    const send = vi.fn();
    const port = nativeRendererPort(() => ({ isDestroyed: () => false, webContents: { send } }) as never);
    port.createTab({
      type: "createTab",
      tabId: "tab-1",
      url: "about:blank",
      partition: { profileId: "default", environmentId: "env-1", incognito: false, proxy: { socksPort: 41000 } },
      zoomFactor: 1,
      colorScheme: "dark",
      audioMuted: true,
      downloadsDir: "/home/a/Downloads",
      partitionName: "persist:overdeck-browser-0123456789abcdef0123",
    });
    expect(send).toHaveBeenCalledWith(NATIVE_BROWSER_IPC.CREATE_TAB, {
      tabId: "tab-1",
      url: "about:blank",
      partition: "persist:overdeck-browser-0123456789abcdef0123",
      zoomFactor: 1,
      colorScheme: "dark",
      audioMuted: true,
    });
  });
});

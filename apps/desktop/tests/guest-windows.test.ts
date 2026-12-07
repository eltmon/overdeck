/**
 * PAN-6050 WI-13 (D-11): what a native tab's guest may open.
 */
import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { guestWindowOpenAction, installGuestWindows, POPUP_WINDOW_OPTIONS } from "../src/browser/guest-windows.js";

function guest(focused = true) {
  let handler: ((details: Record<string, unknown>) => unknown) | null = null;
  const emitter = new EventEmitter();
  const contents = Object.assign(emitter, {
    focusedFrame: focused ? {} : null,
    loadURL: vi.fn(async () => undefined),
    setWindowOpenHandler: (next: typeof handler) => {
      handler = next;
    },
  });
  const openTab = vi.fn();
  installGuestWindows(contents as never, { tabId: "t1", openTab, agentLedPage: () => false });
  return { open: (details: Record<string, unknown>) => handler!(details), openTab, contents };
}

describe("guest window rules (D-11)", () => {
  it("opens a window.open with features as a sandboxed popup in the same partition (ac1)", () => {
    const { open } = guest();
    expect(open({ url: "https://accounts.example/oauth", disposition: "new-window" })).toEqual({
      action: "allow",
      overrideBrowserWindowOptions: POPUP_WINDOW_OPTIONS,
    });
    expect(POPUP_WINDOW_OPTIONS.webPreferences).toEqual({ contextIsolation: true, nodeIntegration: false, sandbox: true });
  });

  it("sends a target=_blank link to the server as a new tab and denies it in the guest (ac2)", () => {
    const { open, openTab } = guest();
    expect(open({ url: "https://example.com/next", disposition: "foreground-tab" })).toEqual({ action: "deny" });
    expect(openTab).toHaveBeenCalledWith("https://example.com/next", false);
    open({ url: "https://example.com/bg", disposition: "background-tab" });
    expect(openTab).toHaveBeenLastCalledWith("https://example.com/bg", true);
  });

  it("denies javascript: and other local or inline schemes (ac3)", () => {
    const { open, openTab, contents } = guest();
    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "chrome://settings"]) {
      expect(open({ url, disposition: "new-window" }), url).toEqual({ action: "deny" });
    }
    expect(openTab).not.toHaveBeenCalled();
    expect(contents.loadURL).not.toHaveBeenCalled();
  });

  it("navigates in place for blob: and app links, and blocks a popup's own popups", () => {
    expect(guestWindowOpenAction({ url: "blob:https://example.com/1", disposition: "foreground-tab" })).toBe("navigate");
    const { contents } = guest();
    let nested: (() => unknown) | null = null;
    contents.emit("did-create-window", { webContents: { setWindowOpenHandler: (next: () => unknown) => (nested = next) } });
    expect(nested!()).toEqual({ action: "deny" });
  });
});

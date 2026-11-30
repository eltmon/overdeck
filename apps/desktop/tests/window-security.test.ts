/**
 * PAN-5756: the dashboard window's origin checks, navigation guard and permission policy.
 */

import { describe, expect, it, vi } from "vitest";

import {
  allowPermission,
  guardNavigation,
  installPermissionHandlers,
  isDashboardUrl,
  isTrustedSender,
} from "../src/window-security.js";

const LOCAL = "http://127.0.0.1:7825";
const FALLBACK = "overdeck://app/index.html";

describe("isDashboardUrl", () => {
  it("matches the dashboard origin over http(s) only", () => {
    expect(isDashboardUrl(`${LOCAL}/conv/x?y=1`, LOCAL)).toBe(true);
    expect(isDashboardUrl("http://127.0.0.1:7826/", LOCAL)).toBe(false);
    expect(isDashboardUrl("http://localhost:7826/", LOCAL)).toBe(false);
    expect(isDashboardUrl("https://localhost:7825/", LOCAL)).toBe(false);
    expect(isDashboardUrl("http://evil.localhost:7825/", LOCAL)).toBe(false);
    expect(isDashboardUrl("https://evil.example/", LOCAL)).toBe(false);
    expect(isDashboardUrl("not a url", LOCAL)).toBe(false);
  });

  it("never treats a loopback alias as the dashboard: [::1] or localhost on the same port can be another process", () => {
    expect(isDashboardUrl("http://localhost:7825/conv/a", LOCAL)).toBe(false);
    expect(isDashboardUrl("http://[::1]:7825/", LOCAL)).toBe(false);
    expect(isDashboardUrl("http://127.0.0.2:7825/", LOCAL)).toBe(false);
    expect(isDashboardUrl("http://0.0.0.0:7825/", LOCAL)).toBe(false);
  });

  it("matches the overdeck:// fallback by scheme and host, never by its null origin", () => {
    expect(isDashboardUrl("overdeck://app/assets/x.js", FALLBACK)).toBe(true);
    expect(isDashboardUrl("overdeck://other/index.html", FALLBACK)).toBe(false);
    // Node reports origin "null" for all of these, the same as overdeck://app.
    expect(isDashboardUrl("file:///etc/passwd", FALLBACK)).toBe(false);
    expect(isDashboardUrl("javascript:alert(1)", FALLBACK)).toBe(false);
    expect(isDashboardUrl("data:text/html,x", FALLBACK)).toBe(false);
  });
});

describe("isTrustedSender", () => {
  it("accepts only a main frame on the dashboard", () => {
    expect(isTrustedSender({ url: `${LOCAL}/`, parent: null }, LOCAL)).toBe(true);
    expect(isTrustedSender({ url: `${LOCAL}/`, parent: {} }, LOCAL)).toBe(false);
    expect(isTrustedSender({ url: "https://evil.example/", parent: null }, LOCAL)).toBe(false);
    expect(isTrustedSender(null, LOCAL)).toBe(false);
    expect(isTrustedSender(undefined, LOCAL)).toBe(false);
  });
});

function fakeWindow() {
  const handlers = new Map<string, (...args: any[]) => void>();
  let openHandler: ((details: { url: string }) => { action: string }) | null = null;
  return {
    handlers,
    openHandler: () => openHandler!,
    webContents: {
      on: vi.fn((name: string, handler: (...args: any[]) => void) => handlers.set(name, handler)),
      setWindowOpenHandler: vi.fn((handler: typeof openHandler) => { openHandler = handler; }),
    },
  };
}

describe("guardNavigation", () => {
  it("keeps navigation and redirects on the dashboard and sends other URLs to the browser", () => {
    const win = fakeWindow();
    const openExternal = vi.fn();
    let current = LOCAL;
    guardNavigation(win as never, () => current, openExternal);

    for (const name of ["will-navigate", "will-redirect"]) {
      const inside = { url: `${LOCAL}/conv/a`, preventDefault: vi.fn() };
      win.handlers.get(name)!(inside);
      expect(inside.preventDefault).not.toHaveBeenCalled();

      const outside = { url: "https://evil.example/", preventDefault: vi.fn() };
      win.handlers.get(name)!(outside);
      expect(outside.preventDefault).toHaveBeenCalled();
    }
    expect(openExternal).toHaveBeenCalledWith("https://evil.example/");

    // The dashboard URL is read per event: after a restart on a new port the old one is outside.
    current = "http://127.0.0.1:7826";
    const stale = { url: `${LOCAL}/`, preventDefault: vi.fn() };
    win.handlers.get("will-navigate")!(stale);
    expect(stale.preventDefault).toHaveBeenCalled();
  });

  it("allows same-dashboard windows, denies others, and guards the windows it opens", () => {
    const win = fakeWindow();
    const openExternal = vi.fn();
    guardNavigation(win as never, () => LOCAL, openExternal);
    expect(win.openHandler()({ url: `${LOCAL}/terminal` })).toEqual({ action: "allow" });
    expect(win.openHandler()({ url: "https://docs.example/" })).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledWith("https://docs.example/");

    const child = fakeWindow();
    win.handlers.get("did-create-window")!(child);
    expect(child.webContents.setWindowOpenHandler).toHaveBeenCalled();
    expect(child.handlers.has("will-navigate")).toBe(true);
  });
});

describe("permissions", () => {
  it("grants only what the dashboard uses, to its own main frame", () => {
    for (const permission of ["media", "clipboard-read", "clipboard-sanitized-write", "notifications", "fullscreen"]) {
      expect(allowPermission(permission, `${LOCAL}/`, true, LOCAL), permission).toBe(true);
    }
    for (const permission of ["geolocation", "midi", "openExternal", "display-capture", "hid", "usb", "serial", "fileSystem", "unknown"]) {
      expect(allowPermission(permission, `${LOCAL}/`, true, LOCAL), permission).toBe(false);
    }
    expect(allowPermission("media", `${LOCAL}/`, false, LOCAL)).toBe(false);
    expect(allowPermission("media", "https://evil.example/", true, LOCAL)).toBe(false);
    expect(allowPermission("media", undefined, true, LOCAL)).toBe(false);
  });

  it("installs both handlers on the session", () => {
    const session = { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() };
    installPermissionHandlers(session as never, () => LOCAL);
    const request = session.setPermissionRequestHandler.mock.calls[0]![0];
    const check = session.setPermissionCheckHandler.mock.calls[0]![0];

    const callback = vi.fn();
    request({}, "media", callback, { requestingUrl: `${LOCAL}/`, isMainFrame: true });
    request({}, "geolocation", callback, { requestingUrl: `${LOCAL}/`, isMainFrame: true });
    expect(callback.mock.calls).toEqual([[true], [false]]);

    expect(check(null, "clipboard-read", LOCAL, { requestingUrl: `${LOCAL}/`, isMainFrame: true })).toBe(true);
    expect(check(null, "clipboard-read", "https://evil.example", { isMainFrame: true })).toBe(false);
  });
});

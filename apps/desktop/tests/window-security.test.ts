/**
 * PAN-5756: the dashboard window's origin checks, navigation guard and permission policy.
 */

import { describe, expect, it, vi } from "vitest";

import { dashboardScriptPolicy } from "../src/csp-policy.js";
import {
  allowPermission,
  guardNavigation,
  installDashboardCsp,
  installPermissionHandlers,
  isDashboardUrl,
  isTrustedSender,
  shouldApplyDashboardCsp,
  type DashboardCspOptions,
  type HeadersReceivedLike,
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
    expect(win.openHandler()({ url: `${LOCAL}/terminal` })).toEqual({ action: "allow", outlivesOpener: true });
    expect(win.openHandler()({ url: "https://docs.example/" })).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledWith("https://docs.example/");

    const child = fakeWindow();
    win.handlers.get("did-create-window")!(child);
    expect(child.webContents.setWindowOpenHandler).toHaveBeenCalled();
    expect(child.handlers.has("will-navigate")).toBe(true);
  });

  it("PAN-6404: onChild is called for a child and for a child of that child", () => {
    const win = fakeWindow();
    const onChild = vi.fn();
    guardNavigation(win as never, () => LOCAL, vi.fn(), onChild);
    const child = fakeWindow();
    win.handlers.get("did-create-window")!(child);
    const grandchild = fakeWindow();
    child.handlers.get("did-create-window")!(grandchild);
    expect(onChild.mock.calls.map(([w]) => w)).toEqual([child, grandchild]);
    expect(grandchild.webContents.setWindowOpenHandler).toHaveBeenCalled();
    expect(grandchild.openHandler()({ url: `${LOCAL}/popout/pane?deck=p&pane=x` })).toEqual({ action: "allow", outlivesOpener: true });
  });

  it("PAN-6050: leaves native browser tab guests alone (they are separate webContents)", () => {
    const win = fakeWindow();
    guardNavigation(win as never, () => LOCAL, vi.fn());
    // A guest navigates on its own webContents, so the dashboard's handlers never see it, and
    // the guard does not reach into attached webviews.
    expect([...win.handlers.keys()].sort()).toEqual(["did-create-window", "will-navigate", "will-redirect"]);
    expect(win.handlers.has("did-attach-webview")).toBe(false);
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

describe("shouldApplyDashboardCsp", () => {
  const html = { "content-type": ["text/html; charset=utf-8"] };
  const details = (overrides: Partial<HeadersReceivedLike> = {}): HeadersReceivedLike => ({
    url: `${LOCAL}/`,
    resourceType: "mainFrame",
    responseHeaders: html,
    ...overrides,
  });

  it("applies to the local dashboard's own HTML main-frame document", () => {
    expect(shouldApplyDashboardCsp(details(), LOCAL)).toBe(true);
    expect(shouldApplyDashboardCsp(details({ responseHeaders: { "Content-Type": "text/html" } }), LOCAL)).toBe(true);
  });

  it("skips anything that is not a main frame", () => {
    for (const resourceType of ["subFrame", "script", "xhr"]) {
      expect(shouldApplyDashboardCsp(details({ resourceType }), LOCAL), resourceType).toBe(false);
    }
  });

  it("skips other origins, loopback aliases included", () => {
    for (const url of ["http://127.0.0.1:7826/", "http://localhost:7825/", "http://[::1]:7825/"]) {
      expect(shouldApplyDashboardCsp(details({ url }), LOCAL), url).toBe(false);
    }
  });

  it("skips the API, non-HTML responses and responses with their own CSP", () => {
    expect(shouldApplyDashboardCsp(details({ url: `${LOCAL}/api/health` }), LOCAL)).toBe(false);
    expect(shouldApplyDashboardCsp(details({ url: `${LOCAL}/api` }), LOCAL)).toBe(false);
    const javascript = { "content-type": ["application/javascript"] };
    expect(shouldApplyDashboardCsp(details({ responseHeaders: javascript }), LOCAL)).toBe(false);
    for (const key of ["content-security-policy", "Content-Security-Policy"]) {
      const responseHeaders = { ...html, [key]: ["default-src 'none'"] };
      expect(shouldApplyDashboardCsp(details({ responseHeaders }), LOCAL), key).toBe(false);
    }
  });

  it("skips when there is no local dashboard", () => {
    expect(shouldApplyDashboardCsp(details(), null)).toBe(false);
    expect(shouldApplyDashboardCsp(details(), "")).toBe(false);
  });
});

describe("installDashboardCsp", () => {
  const INDEX = "<script>boot()</script>";
  type Listener = (details: HeadersReceivedLike, callback: (response: object) => void) => void;

  function install(readIndexHtml: DashboardCspOptions["readIndexHtml"]) {
    const onHeadersReceived = vi.fn();
    const log = vi.fn();
    installDashboardCsp({ webRequest: { onHeadersReceived } } as never, {
      localDashboardUrl: () => LOCAL,
      readIndexHtml,
      log,
    });
    expect(onHeadersReceived).toHaveBeenCalledTimes(1);
    expect(onHeadersReceived.mock.calls[0]).toHaveLength(1);
    const listener = onHeadersReceived.mock.calls[0]![0] as Listener;
    const respond = (responseHeaders: Record<string, string[] | string>, url = `${LOCAL}/`) =>
      new Promise<object>((resolve) => listener({ url, resourceType: "mainFrame", responseHeaders }, resolve));
    return { respond, log };
  }

  it("adds the policy when the response's ETag is the hashed file's", async () => {
    const readIndexHtml = vi.fn(async () => ({ html: INDEX, etag: '"a-1"' }));
    const { respond, log } = install(readIndexHtml);
    for (const headers of [
      { "content-type": ["text/html"], etag: ['"a-1"'] },
      { "Content-Type": ["text/html"], ETag: ['"a-1"'] },
      { "content-type": ["text/html"], etag: ['W/"a-1"'] },
    ]) {
      expect(await respond(headers)).toEqual({
        responseHeaders: { ...headers, "Content-Security-Policy": [dashboardScriptPolicy(INDEX)] },
      });
    }
    expect(log).not.toHaveBeenCalled();
  });

  it("fails open when the ETag differs or is missing", async () => {
    const { respond, log } = install(async () => ({ html: INDEX, etag: '"a-1"' }));
    expect(await respond({ "content-type": ["text/html"], etag: ['"a-2"'] })).toEqual({});
    expect(await respond({ "content-type": ["text/html"] })).toEqual({});
    expect(log.mock.calls).toEqual([["[desktop] content security policy skipped: index.html changed since it was served"]]);
  });

  it("passes non-matching responses through without reading index.html", async () => {
    const readIndexHtml = vi.fn(async () => ({ html: INDEX, etag: '"a-1"' }));
    const { respond } = install(readIndexHtml);
    expect(await respond({ "content-type": ["application/javascript"], etag: ['"a-1"'] }, `${LOCAL}/assets/a.js`)).toEqual({});
    expect(readIndexHtml).not.toHaveBeenCalled();
  });

  it("fails open with one log line when index.html is unreadable", async () => {
    const readIndexHtml = vi
      .fn<DashboardCspOptions["readIndexHtml"]>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("EACCES"));
    const { respond, log } = install(readIndexHtml);
    const headers = { "content-type": ["text/html"], etag: ['"a-1"'] };
    expect(await respond(headers)).toEqual({});
    expect(await respond(headers)).toEqual({});
    expect(readIndexHtml).toHaveBeenCalledTimes(2);
    expect(log.mock.calls).toEqual([["[desktop] content security policy skipped: index.html unreadable"]]);
  });
});

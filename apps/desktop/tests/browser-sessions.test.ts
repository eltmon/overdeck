/**
 * PAN-6050 WI-5 (D-5, D-10): native browser tab sessions.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  chromeUserAgent,
  createBrowserSessions,
  nativePartitionName,
  PERMISSION_ANSWER_TIMEOUT_MS,
  permissionPolicy,
  useChromeUserAgentForGuests,
  type BrowserSessionsDeps,
  type NativeSession,
} from "../src/browser/browser-sessions.js";

type RequestHandler = (
  webContents: unknown,
  permission: string,
  callback: (granted: boolean) => void,
  details: { requestingUrl?: string; mediaTypes?: string[] },
) => void;
type CheckHandler = (webContents: unknown, permission: string, requestingOrigin: string, details?: { mediaType?: string }) => boolean;
type HeadersHandler = (
  details: { url: string; resourceType: string; requestHeaders: Record<string, string> },
  callback: (response: { requestHeaders?: Record<string, string> }) => void,
) => void;

type BeforeRequestHandler = (details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void;

function fakeSession() {
  const handlers: { request?: RequestHandler; check?: CheckHandler; headers?: HeadersHandler; before?: BeforeRequestHandler } = {};
  const session = {
    setPermissionRequestHandler: vi.fn((handler: RequestHandler) => {
      handlers.request = handler;
    }),
    setPermissionCheckHandler: vi.fn((handler: CheckHandler) => {
      handlers.check = handler;
    }),
    setProxy: vi.fn(async () => undefined),
    resolveHost: vi.fn(async () => ({ endpoints: [] })),
    webRequest: {
      onHeadersReceived: vi.fn(),
      onBeforeRequest: vi.fn((handler: BeforeRequestHandler) => {
        handlers.before = handler;
      }),
      onBeforeSendHeaders: vi.fn((_filter: unknown, handler: HeadersHandler) => {
        handlers.headers = handler;
      }),
    },
  };
  return { session, handlers };
}

function setup(askServer: BrowserSessionsDeps["askServer"] = async () => false) {
  const sessions = new Map<string, ReturnType<typeof fakeSession>>();
  const browserSessions = createBrowserSessions({
    fromPartition: (name) => {
      const made = fakeSession();
      sessions.set(name, made);
      return made.session as unknown as NativeSession;
    },
    chromeVersion: "142.0.7444.59",
    platform: "linux",
    askServer,
  });
  return { browserSessions, sessions };
}

const LOCAL_DEFAULT = { profileId: "default", environmentId: null, incognito: false } as const;
const LINKED_P1 = { profileId: "p1", environmentId: "env-1", incognito: false } as const;

afterEach(() => {
  vi.useRealTimers();
});

describe("native partition names (D-5)", () => {
  it("are persist:overdeck-browser- plus a stable 20-hex suffix; incognito has no persist:", () => {
    const local = nativePartitionName(LOCAL_DEFAULT);
    const linked = nativePartitionName(LINKED_P1);
    expect(local).toMatch(/^persist:overdeck-browser-[0-9a-f]{20}$/);
    expect(linked).toMatch(/^persist:overdeck-browser-[0-9a-f]{20}$/);
    expect(local).not.toBe(linked);
    expect(nativePartitionName({ ...LOCAL_DEFAULT })).toBe(local);
    expect(nativePartitionName({ ...LINKED_P1, incognito: true })).toMatch(/^overdeck-browser-ephemeral-[0-9a-f]{20}$/);
  });

  it("mints a name once and knows only minted names", () => {
    const { browserSessions, sessions } = setup();
    const name = browserSessions.prepare(LOCAL_DEFAULT, { proxy: null });
    expect(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null })).toBe(name);
    expect(sessions.size).toBe(1);
    expect(browserSessions.isMinted(name)).toBe(true);
    expect(browserSessions.isMinted(nativePartitionName(LINKED_P1))).toBe(false);
    expect(browserSessions.partitionOf(name)).toEqual(LOCAL_DEFAULT);
  });

  it("proxies a linked execution host through this machine's SOCKS port", () => {
    const { browserSessions, sessions } = setup();
    const name = browserSessions.prepare(LINKED_P1, { proxy: { socksPort: 41000 } });
    expect(sessions.get(name)!.session.setProxy).toHaveBeenCalledWith({
      proxyRules: "socks5://127.0.0.1:41000",
      proxyBypassRules: "<-loopback>",
    });
    const local = browserSessions.prepare(LOCAL_DEFAULT, { proxy: null });
    expect(sessions.get(local)!.session.setProxy).not.toHaveBeenCalled();
  });

  it("re-points an existing linked partition when its SOCKS port moves (review: server restart, idle release)", async () => {
    const { browserSessions, sessions } = setup();
    const name = browserSessions.prepare(LINKED_P1, { proxy: { socksPort: 41000 } });
    const setProxy = sessions.get(name)!.session.setProxy;
    expect(browserSessions.prepare(LINKED_P1, { proxy: { socksPort: 41000 } })).toBe(name);
    expect(setProxy).toHaveBeenCalledTimes(1);
    browserSessions.prepare(LINKED_P1, { proxy: { socksPort: 41001 } });
    expect(setProxy).toHaveBeenCalledTimes(2);
    expect(setProxy).toHaveBeenLastCalledWith({ proxyRules: "socks5://127.0.0.1:41001", proxyBypassRules: "<-loopback>" });
    browserSessions.prepare(LINKED_P1, { proxy: null });
    expect(setProxy).toHaveBeenLastCalledWith({ mode: "system" });
    expect(sessions.size).toBe(1);
  });
});

describe("address blocks on the partition (PAN-8474)", () => {
  const cancelled = (handler: BeforeRequestHandler, url: string) =>
    new Promise<boolean>((resolve) => handler({ url }, ({ cancel }) => resolve(cancel === true)));

  it("are in place when prepare returns, are replaced by each call, and do not change the partition's name", async () => {
    const { browserSessions, sessions } = setup();
    const name = browserSessions.prepare(LOCAL_DEFAULT, { proxy: null, blockedUrls: ["*://*:3011/*"] });
    expect(name).toBe(nativePartitionName(LOCAL_DEFAULT));
    const { session, handlers } = sessions.get(name)!;
    expect(await cancelled(handlers.before!, "http://localhost:3011/")).toBe(true);
    expect(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null, blockedUrls: ["*://*:4011/*"] })).toBe(name);
    expect(await cancelled(handlers.before!, "http://localhost:3011/")).toBe(false);
    expect(await cancelled(handlers.before!, "http://localhost:4011/")).toBe(true);
    expect(session.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
  });

  it("block nothing for a server that sends no patterns", async () => {
    const { browserSessions, sessions } = setup();
    const { handlers } = sessions.get(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null }))!;
    expect(await cancelled(handlers.before!, "http://localhost:3011/")).toBe(false);
  });
});

describe("native permissions (D-10)", () => {
  const request = (handler: RequestHandler, permission: string, requestingUrl = "https://example.com/page") =>
    new Promise<boolean>((resolve) => handler({}, permission, resolve, { requestingUrl }));

  it("allows the t3code set, denies notifications, local fonts and screen capture, asks for the rest", async () => {
    expect(permissionPolicy("clipboard-sanitized-write")).toBe("allow");
    expect(permissionPolicy("fullscreen")).toBe("allow");
    expect(permissionPolicy("pointerLock")).toBe("allow");
    expect(permissionPolicy("notifications")).toBe("deny");
    expect(permissionPolicy("local-fonts")).toBe("deny");
    expect(permissionPolicy("display-capture")).toBe("deny");
    expect(permissionPolicy("geolocation")).toBe("ask");

    const askServer = vi.fn(async () => true);
    const { browserSessions, sessions } = setup(askServer);
    const handler = sessions.get(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null }))!.handlers.request!;
    expect(await request(handler, "notifications")).toBe(false);
    expect(await request(handler, "clipboard-sanitized-write")).toBe(true);
    expect(askServer).not.toHaveBeenCalled();
    expect(await request(handler, "geolocation")).toBe(true);
    expect(askServer).toHaveBeenCalledWith({}, "https://example.com", "geolocation");
  });

  it("denies a request the server does not answer within 30 s", async () => {
    vi.useFakeTimers();
    const { browserSessions, sessions } = setup(() => new Promise<boolean>(() => {}));
    const handler = sessions.get(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null }))!.handlers.request!;
    let answer: boolean | undefined;
    void request(handler, "geolocation").then((value) => {
      answer = value;
    });
    await vi.advanceTimersByTimeAsync(PERMISSION_ANSWER_TIMEOUT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe(false);
  });

  it("denies an opaque origin without asking", async () => {
    const askServer = vi.fn(async () => true);
    const { browserSessions, sessions } = setup(askServer);
    const handler = sessions.get(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null }))!.handlers.request!;
    expect(await request(handler, "geolocation", "about:srcdoc")).toBe(false);
    expect(askServer).not.toHaveBeenCalled();
  });

  it("honours grants made through the relay until they are reset (D-7)", async () => {
    const askServer = vi.fn(async () => false);
    const { browserSessions, sessions } = setup(askServer);
    const name = browserSessions.prepare(LOCAL_DEFAULT, { proxy: null });
    const { request: requestHandler, check } = sessions.get(name)!.handlers;
    browserSessions.permissions(name, "grant", { origin: "https://example.com", permissions: ["geolocation"] });
    expect(check!({}, "geolocation", "https://example.com")).toBe(true);
    expect(await request(requestHandler!, "geolocation")).toBe(true);
    expect(askServer).not.toHaveBeenCalled();
    browserSessions.permissions(name, "reset", {});
    expect(check!({}, "geolocation", "https://example.com")).toBe(false);
  });

  it("refuses screen capture, also after a relay grant", async () => {
    const askServer = vi.fn(async () => true);
    const { browserSessions, sessions } = setup(askServer);
    const name = browserSessions.prepare(LOCAL_DEFAULT, { proxy: null });
    const { request: handler, check } = sessions.get(name)!.handlers;
    browserSessions.permissions(name, "grant", { origin: "https://example.com", permissions: ["displayCapture"] });
    expect(await request(handler!, "display-capture")).toBe(false);
    expect(check!({}, "display-capture", "https://example.com")).toBe(false);
    expect(askServer).not.toHaveBeenCalled();
    // Camera and microphone stay the server's decision.
    const media = new Promise<boolean>((resolve) =>
      handler!({}, "media", resolve, { requestingUrl: "https://example.com/call", mediaTypes: ["video", "audio"] }),
    );
    expect(await media).toBe(true);
    expect(askServer.mock.calls.map((call) => (call as unknown[])[2])).toEqual(["camera", "microphone"]);
  });

  it("maps Playwright's CDP grant names to Electron's: camera allows media video, clipboard-read allows clipboard-read (review: D-10)", async () => {
    const askServer = vi.fn(async () => false);
    const { browserSessions, sessions } = setup(askServer);
    const name = browserSessions.prepare(LOCAL_DEFAULT, { proxy: null });
    const { request: handler, check } = sessions.get(name)!.handlers;
    // What context.grantPermissions(['camera', 'clipboard-read'], { origin }) sends through the relay.
    browserSessions.permissions(name, "grant", { origin: "https://example.com", permissions: ["videoCapture", "clipboardReadWrite"] });
    const media = (mediaTypes: string[]) =>
      new Promise<boolean>((resolve) => handler!({}, "media", resolve, { requestingUrl: "https://example.com/call", mediaTypes }));
    expect(await media(["video"])).toBe(true);
    expect(await request(handler!, "clipboard-read")).toBe(true);
    expect(askServer).not.toHaveBeenCalled();
    expect(check!({}, "media", "https://example.com", { mediaType: "video" })).toBe(true);
    expect(check!({}, "media", "https://example.com", { mediaType: "audio" })).toBe(false);
    expect(check!({}, "clipboard-read", "https://example.com")).toBe(true);
    // Camera and microphone: the microphone part is asked of the server, as "microphone".
    expect(await media(["video", "audio"])).toBe(false);
    expect(askServer).toHaveBeenCalledTimes(1);
    expect(askServer).toHaveBeenCalledWith(expect.anything(), "https://example.com", "microphone");
  });
});

describe("user agent and client hints", () => {
  it("drops the Electron and app tokens from the user agent", () => {
    const native =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) overdeck/0.94.1 Chrome/142.0.7444.59 Electron/43.8.13 Safari/537.36";
    expect(chromeUserAgent(native, "142.0.7444.59")).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    );
    const app = { userAgentFallback: native };
    const defaultSession = { setUserAgent: vi.fn() };
    useChromeUserAgentForGuests(app, defaultSession, "142.0.7444.59");
    expect(defaultSession.setUserAgent).toHaveBeenCalledWith(native);
    expect(app.userAgentFallback).toContain("Chrome/142.0.0.0 Safari");
  });

  it("adds low-entropy client hints to trustworthy navigations only", () => {
    const { browserSessions, sessions } = setup();
    const headers = sessions.get(browserSessions.prepare(LOCAL_DEFAULT, { proxy: null }))!.handlers.headers!;
    const answer = (url: string, resourceType: string) =>
      new Promise<{ requestHeaders?: Record<string, string> }>((resolve) => headers({ url, resourceType, requestHeaders: {} }, resolve));
    return Promise.all([
      answer("https://example.com/", "mainFrame").then((response) =>
        expect(response.requestHeaders).toMatchObject({ "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Linux"' }),
      ),
      answer("http://example.com/", "mainFrame").then((response) => expect(response).toEqual({})),
      answer("https://example.com/a.js", "script").then((response) => expect(response).toEqual({})),
    ]);
  });
});

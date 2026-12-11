/**
 * PAN-6050 WI-4 (D-3, D-6, D-9, D-10): the desktop end of the browser channel, on fake
 * guests and fake timers.
 */
import { EventEmitter } from "node:events";
import { join } from "node:path";

import { encodeDesktopBrowserLine, type DesktopBrowserCommand, type DesktopBrowserEvent } from "@overdeck/contracts";
import type { Cookie } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDesktopBrowserHost,
  FIRST_PAGE_TIMEOUT_MS,
  HUMAN_INPUT_THROTTLE_MS,
  type DesktopBrowserHost,
  type DesktopRendererPort,
} from "../src/browser/desktop-browser-host.js";
import { COOKIE_BATCH_MS, createGuestCookies, type CookieStore } from "../src/browser/guest-cookies.js";

const PAGE = "overdeck-desktop-page";

function fakeGuest(options: { loading?: boolean; answer?: (method: string, params: unknown) => Promise<unknown> } = {}) {
  const webContents = Object.assign(new EventEmitter(), {
    loading: options.loading ?? false,
    isLoadingMainFrame() {
      return this.loading;
    },
    isDestroyed: () => false,
    capturePage: vi.fn(async () => ({})),
    setZoomFactor: vi.fn(),
    setAudioMuted: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    loadURL: vi.fn(async () => undefined),
    getURL: () => "https://example.com/",
    getTitle: () => "Example",
    getUserAgent: () => "Chrome",
    focusedFrame: {},
    hostWebContents: null,
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    stop: vi.fn(),
  });
  const sendCommand = vi.fn(
    (method: string, params?: unknown) => options.answer?.(method, params) ?? Promise.resolve(method === "Target.getTargetInfo" ? { targetInfo: { targetId: "T" } } : {}),
  );
  const debuggee = Object.assign(new EventEmitter(), { sendCommand });
  return { webContents, debugger: debuggee, sendCommand };
}

function fakeStore() {
  const emitter = new EventEmitter();
  const store: CookieStore & { change: (cookie: Partial<Cookie>, removed?: boolean, cause?: string) => void } = {
    get: vi.fn(async () => []),
    set: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    on: (event, listener) => emitter.on(event, listener),
    change: (cookie, removed = false, cause = "explicit") =>
      emitter.emit(
        "changed",
        {},
        { name: "c", value: "v", domain: "example.com", path: "/", secure: false, httpOnly: false, session: true, sameSite: "lax", ...cookie },
        cause,
        removed,
      ),
  };
  return store;
}

const renderer = (): DesktopRendererPort & { calls: Array<[string, unknown]> } => {
  const calls: Array<[string, unknown]> = [];
  return {
    calls,
    createTab: (command) => calls.push(["createTab", command]),
    closeTab: (tabId) => calls.push(["closeTab", tabId]),
    pointer: (tabId, phase, x, y) => calls.push(["pointer", { tabId, phase, x, y }]),
    viewerSize: (tabId, size) => calls.push(["viewerSize", { tabId, size }]),
    painting: (tabId, active) => calls.push(["painting", { tabId, active }]),
  };
};

interface Setup {
  readonly host: DesktopBrowserHost;
  readonly events: DesktopBrowserEvent[];
  readonly store: ReturnType<typeof fakeStore>;
  readonly port: ReturnType<typeof renderer>;
  readonly send: (command: DesktopBrowserCommand) => void;
}

function setup(): Setup {
  const events: DesktopBrowserEvent[] = [];
  const store = fakeStore();
  const port = renderer();
  let host!: DesktopBrowserHost;
  host = createDesktopBrowserHost({
    renderer: port,
    preparePartition: () => "persist:overdeck-browser-0123456789abcdef0123",
    permissions: vi.fn(),
    cookies: createGuestCookies({ storeFor: () => store, emit: (event) => host.emit(event) }),
    now: () => Date.now(),
  });
  host.connect((event) => events.push(event));
  return { host, events, store, port, send: (command) => host.handleCommandLine(encodeDesktopBrowserLine(command).trim()) };
}

const PARTITION = { profileId: "default", environmentId: null, incognito: false } as const;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("desktop browser host channel", () => {
  it("says hello and reports the host layer first", () => {
    const { events, host } = setup();
    expect(events.slice(0, 2)).toEqual([
      { type: "hello", version: 1 },
      { type: "hostReady", ready: false },
    ]);
    host.setHostReady(true);
    expect(events.at(-1)).toEqual({ type: "hostReady", ready: true });
  });

  it("hands createTab to the renderer with the minted partition name and watches its cookies", () => {
    const { port, send } = setup();
    send({
      type: "createTab",
      tabId: "t1",
      url: "https://example.com/",
      partition: { ...PARTITION, proxy: null },
      zoomFactor: 1,
      colorScheme: "system",
      audioMuted: false,
      downloadsDir: "/tmp/d",
    });
    expect(port.calls[0]).toEqual(["createTab", expect.objectContaining({ tabId: "t1", partitionName: "persist:overdeck-browser-0123456789abcdef0123" })]);
  });
});

describe("attach (WI-4 ac2)", () => {
  it("announces a loading guest only after dom-ready", () => {
    const { host, events } = setup();
    const guest = fakeGuest({ loading: true });
    host.attach("t1", guest as never);
    expect(events.some((event) => event.type === "attached")).toBe(false);
    guest.webContents.emit("dom-ready");
    expect(events.at(-1)).toEqual({ type: "attached", tabId: "t1" });
  });

  it("announces a guest whose first page never reports after 5 s", async () => {
    const { host, events } = setup();
    host.attach("t1", fakeGuest({ loading: true }) as never);
    await vi.advanceTimersByTimeAsync(FIRST_PAGE_TIMEOUT_MS - 1);
    expect(events.some((event) => event.type === "attached")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.at(-1)).toEqual({ type: "attached", tabId: "t1" });
  });

  it("reports a crash and a close as detaches with their reason", () => {
    const { host, events } = setup();
    const first = fakeGuest();
    host.attach("t1", first as never);
    first.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(events.at(-1)).toEqual({ type: "detached", tabId: "t1", reason: "crashed" });
    const second = fakeGuest();
    host.attach("t2", second as never);
    host.closeAll("renderer-gone");
    expect(events.at(-1)).toEqual({ type: "detached", tabId: "t2", reason: "renderer-gone" });
  });
});

describe("paint nudges (WI-4 ac3)", () => {
  it("captures a stalled guest at 250, 500, 1000, 2000 and 2000 ms intervals", async () => {
    const { host, send } = setup();
    // The page never answers this evaluation, so the guest is prodded for a frame.
    const guest = fakeGuest({ answer: (method) => (method === "Runtime.evaluate" ? new Promise(() => {}) : Promise.resolve({})) });
    host.attach("t1", guest as never);
    send({ type: "cdp", tabId: "t1", message: JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: PAGE }) });
    const at: number[] = [];
    const start = Date.now();
    guest.webContents.capturePage.mockImplementation(async () => {
      at.push(Date.now() - start);
      return {};
    });
    await vi.advanceTimersByTimeAsync(250 + 500 + 1000 + 2000 + 2000);
    expect(at).toEqual([250, 750, 1750, 3750, 5750]);
  });
});

describe("screenshots", () => {
  it("sends a second screenshot only after the first answers", async () => {
    const { host, send } = setup();
    const pending: Array<() => void> = [];
    const guest = fakeGuest({
      answer: (method) =>
        method === "Page.captureScreenshot" ? new Promise((resolve) => pending.push(() => resolve({ data: "x" }))) : Promise.resolve({}),
    });
    host.attach("t1", guest as never);
    host.setCaptureDrawn("t1", true);
    const shot = (id: number) => send({ type: "cdp", tabId: "t1", message: JSON.stringify({ id, method: "Page.captureScreenshot", sessionId: PAGE }) });
    shot(1);
    shot(2);
    await vi.advanceTimersByTimeAsync(0);
    const sent = () => guest.sendCommand.mock.calls.filter(([method]) => method === "Page.captureScreenshot").length;
    expect(sent()).toBe(1);
    pending[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toBe(2);
  });
});

describe("control lock and human input (WI-4 ac4, D-9)", () => {
  it("drops a person's key while an agent holds control", () => {
    const { host, send, events } = setup();
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    send({ type: "controlLock", tabId: "t1", agentHolds: true });
    const event = { preventDefault: vi.fn() };
    guest.webContents.emit("before-input-event", event, { type: "keyDown", key: "a" });
    expect(event.preventDefault).toHaveBeenCalled();
    expect(events.some((sent) => sent.type === "humanInput")).toBe(false);
  });

  it("reports a person's input at most once per 250 ms when no agent holds control", async () => {
    const { host, events } = setup();
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    const press = () => guest.webContents.emit("before-mouse-event", { preventDefault: vi.fn() }, { type: "mouseDown" });
    press();
    press();
    guest.webContents.emit("before-mouse-event", { preventDefault: vi.fn() }, { type: "mouseMove" });
    expect(events.filter((event) => event.type === "humanInput")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HUMAN_INPUT_THROTTLE_MS);
    press();
    expect(events.filter((event) => event.type === "humanInput")).toHaveLength(2);
  });
});

describe("permissions (D-10)", () => {
  it("asks the server and resolves with its decision", async () => {
    const { host, send, events } = setup();
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    const answer = host.askPermission(guest.webContents as never, "https://example.com", "geolocation");
    const asked = events.at(-1) as Extract<DesktopBrowserEvent, { type: "permissionRequest" }>;
    expect(asked).toMatchObject({ type: "permissionRequest", tabId: "t1", origin: "https://example.com", permission: "geolocation" });
    send({ type: "permissionDecision", requestId: asked.requestId, allow: true });
    expect(await answer).toBe(true);
    expect(await host.askPermission({} as never, "https://example.com", "geolocation")).toBe(false);
  });
});

describe("cookies (WI-4 ac5, D-6)", () => {
  it("sends one cookiesChanged for three changes within 100 ms", async () => {
    const { send, store, events } = setup();
    send({
      type: "createTab",
      tabId: "t1",
      url: "https://example.com/",
      partition: { ...PARTITION, proxy: null },
      zoomFactor: 1,
      colorScheme: "system",
      audioMuted: false,
      downloadsDir: "/tmp/d",
    });
    store.change({ name: "a" });
    store.change({ name: "b" });
    store.change({ name: "a" }, true, "explicit");
    await vi.advanceTimersByTimeAsync(COOKIE_BATCH_MS);
    const changed = events.filter((event) => event.type === "cookiesChanged");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      partition: PARTITION,
      set: [expect.objectContaining({ name: "b", value: "v", expires: -1, sameSite: "Lax" })],
      removed: [{ name: "a", domain: "example.com", path: "/" }],
    });
  });

  it("does not echo a cookie it applied for the server, nor an overwrite's removal", async () => {
    const { send, store, events } = setup();
    send({
      type: "createTab",
      tabId: "t1",
      url: "https://example.com/",
      partition: { ...PARTITION, proxy: null },
      zoomFactor: 1,
      colorScheme: "system",
      audioMuted: false,
      downloadsDir: "/tmp/d",
    });
    const cookie = { name: "sid", value: "s1", domain: "example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" } as const;
    send({ type: "applyCookies", partition: PARTITION, set: [cookie], removed: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.set).toHaveBeenCalledWith(expect.objectContaining({ url: "https://example.com/", name: "sid", value: "s1", sameSite: "lax" }));
    store.change({ name: "sid", value: "old" }, true, "overwrite");
    store.change({ name: "sid", value: "s1", secure: true, httpOnly: true });
    await vi.advanceTimersByTimeAsync(COOKIE_BATCH_MS);
    expect(events.some((event) => event.type === "cookiesChanged")).toBe(false);
  });

  it("answers listCookies with the partition's jar", async () => {
    const { send, store, events } = setup();
    vi.mocked(store.get).mockResolvedValue([
      { name: "x", value: "1", domain: ".example.com", path: "/", secure: true, httpOnly: false, session: false, expirationDate: 2000000000, sameSite: "no_restriction", hostOnly: false },
    ]);
    send({ type: "listCookies", requestId: "r1", partition: PARTITION });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.at(-1)).toEqual({
      type: "cookieList",
      requestId: "r1",
      cookies: [{ name: "x", value: "1", domain: ".example.com", path: "/", expires: 2000000000, httpOnly: false, secure: true, sameSite: "None" }],
    });
  });

  it("answers a failed read with an error, not an empty jar (review: the mirror would delete every cookie)", async () => {
    const { send, store, events } = setup();
    vi.mocked(store.get).mockRejectedValue(new Error("store gone"));
    send({ type: "listCookies", requestId: "r2", partition: PARTITION });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.at(-1)).toEqual({ type: "cookieList", requestId: "r2", cookies: [], error: "store gone" });
  });
});

describe("zoom, sound and the audible indicator (WI-12, D-12)", () => {
  const createTab = (send: (command: DesktopBrowserCommand) => void) =>
    send({
      type: "createTab",
      tabId: "t1",
      url: "about:blank",
      partition: { ...PARTITION, proxy: null },
      zoomFactor: 1.25,
      colorScheme: "system",
      audioMuted: false,
      downloadsDir: "/tmp/d",
    });

  it("applies the createTab zoom and mute on attach, then each command (ac3)", () => {
    const { host, send } = setup();
    createTab(send);
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    expect(guest.webContents.setZoomFactor).toHaveBeenLastCalledWith(1.25);
    expect(guest.webContents.setAudioMuted).toHaveBeenLastCalledWith(false);
    send({ type: "audio", tabId: "t1", muted: true });
    expect(guest.webContents.setAudioMuted).toHaveBeenLastCalledWith(true);
    send({ type: "zoom", tabId: "t1", factor: 1.5 });
    expect(guest.webContents.setZoomFactor).toHaveBeenLastCalledWith(1.5);
  });

  it("applies the tab's zoom again after a navigation", () => {
    const { host, send } = setup();
    createTab(send);
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    send({ type: "zoom", tabId: "t1", factor: 2 });
    guest.webContents.setZoomFactor.mockClear();
    guest.webContents.emit("did-navigate");
    expect(guest.webContents.setZoomFactor).toHaveBeenCalledWith(2);
  });

  it("reports the guest's audible state", () => {
    const { host, events } = setup();
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    guest.webContents.emit("audio-state-changed", { audible: true });
    expect(events.at(-1)).toEqual({ type: "audible", tabId: "t1", audible: true });
  });
});

describe("downloads and new tabs (WI-13, D-11)", () => {
  it("places a guest download in Playwright's folder under the announced guid", async () => {
    const { host, send } = setup();
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    send({ type: "cdp", tabId: "t1", message: JSON.stringify({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: "/srv/pw", eventsEnabled: true } }) });
    await vi.advanceTimersByTimeAsync(0);
    guest.debugger.emit("message", {}, "Page.downloadWillBegin", { guid: "g-1" }, "");
    const item = { setSavePath: vi.fn() };
    expect(host.placeForPlaywright(guest.webContents as never, item as never)).toBe(true);
    expect(item.setSavePath).toHaveBeenCalledWith(join("/srv/pw", "g-1"));
    expect(host.placeForPlaywright(guest.webContents as never, item as never)).toBe(false);
  });

  it("sends a guest's new-tab request to the server as openTab", () => {
    const { host, events } = setup();
    const guest = fakeGuest();
    host.attach("t1", guest as never);
    const handler = guest.webContents.setWindowOpenHandler.mock.calls[0]![0] as (details: Record<string, unknown>) => unknown;
    expect(handler({ url: "https://example.com/next", disposition: "foreground-tab" })).toEqual({ action: "deny" });
    expect(events.at(-1)).toEqual({ type: "openTab", openerTabId: "t1", url: "https://example.com/next", background: false });
  });
});

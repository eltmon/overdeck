import { describe, expect, it, vi } from "vitest";

import { appLinkFromArgv, createCodeLinkInbox, installCodeLinks, type CodeLinkWindow } from "../src/code-links";

// PAN-6723 WI-2: the code-link inbox for overdeck://open?… links from the OS.

const LINK = "overdeck://open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7";
const OPEN_7825 = "http://127.0.0.1:7825/open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7";
const OPEN_7826 = "http://127.0.0.1:7826/open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7";
const IGNORED = "[desktop] ignored an overdeck:// link that is not a valid code link";

const fakeWindow = (opts: { visible?: boolean; load?: () => Promise<unknown> } = {}) => {
  const win = {
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => opts.visible ?? false),
    show: vi.fn(),
    focus: vi.fn(),
    loadURL: vi.fn((_url: string) => (opts.load ? opts.load() : Promise.resolve())),
  } satisfies CodeLinkWindow;
  return win;
};

const setup = (
  opts: {
    ready?: boolean;
    base?: string | null;
    win?: ReturnType<typeof fakeWindow> | null;
  } = {},
) => {
  const state = {
    ready: opts.ready ?? true,
    base: opts.base === undefined ? "http://127.0.0.1:7826" : opts.base,
    win: opts.win === undefined ? fakeWindow() : opts.win,
  };
  const createMainWindow = vi.fn();
  const log = vi.fn();
  const inbox = createCodeLinkInbox({
    dashboardBase: () => state.base,
    mainWindow: () => state.win,
    createMainWindow,
    isAppReady: () => state.ready,
    log,
  });
  return { inbox, state, createMainWindow, log };
};

describe("createCodeLinkInbox", () => {
  it("loads the /open URL into a running app's main window and shows and focuses it", () => {
    const { inbox, state } = setup();
    inbox.open(LINK);
    expect(state.win!.loadURL).toHaveBeenCalledTimes(1);
    expect(state.win!.loadURL).toHaveBeenCalledWith(OPEN_7826);
    expect(state.win!.show).toHaveBeenCalledTimes(1);
    expect(state.win!.focus).toHaveBeenCalledTimes(1);
  });

  it("does not show a window that is already visible", () => {
    const { inbox, state } = setup({ win: fakeWindow({ visible: true }) });
    inbox.open(LINK);
    expect(state.win!.show).not.toHaveBeenCalled();
    expect(state.win!.focus).toHaveBeenCalledTimes(1);
  });

  it("never takes a destination from the link", () => {
    const { inbox, state } = setup();
    inbox.open("overdeck://open?repo=github.com%2Facme%2Fwidget&dashboard=https%3A%2F%2Fevil.test");
    const url = state.win!.loadURL.mock.calls[0]![0];
    expect(url.startsWith("http://127.0.0.1:7826/open?")).toBe(true);
    expect(url).not.toContain("evil.test");
  });

  it.each(["overdeck://open?path=..%2Fx", "overdeck://app/index.html", "overdeck://open?repo=x"])(
    "ignores the invalid link %s without touching a window",
    (link) => {
      const { inbox, state, createMainWindow, log } = setup();
      inbox.open(link);
      expect(state.win!.loadURL).not.toHaveBeenCalled();
      expect(state.win!.show).not.toHaveBeenCalled();
      expect(state.win!.focus).not.toHaveBeenCalled();
      expect(createMainWindow).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(IGNORED);
    },
  );

  it("holds a link that arrives before ready and hands it to the first startUrl only", () => {
    const { inbox, state } = setup({ ready: false });
    inbox.open(LINK);
    expect(state.win!.loadURL).not.toHaveBeenCalled();
    expect(inbox.startUrl("http://127.0.0.1:7825")).toBe(OPEN_7825);
    expect(inbox.startUrl("http://127.0.0.1:7825")).toBe("http://127.0.0.1:7825");
  });

  it("keeps the link while the server starts and never appends it to the internal page", () => {
    const { inbox, state } = setup({ base: null });
    inbox.open(LINK);
    expect(state.win!.loadURL).not.toHaveBeenCalled();
    expect(inbox.startUrl("overdeck://app/index.html")).toBe("overdeck://app/index.html");
    expect(inbox.startUrl("http://127.0.0.1:7825")).toBe(OPEN_7825);
  });

  it("keeps only the latest waiting link", () => {
    const { inbox } = setup({ ready: false });
    inbox.open("overdeck://open?repo=github.com%2Fo%2Fold");
    inbox.open(LINK);
    expect(inbox.startUrl("http://127.0.0.1:7825")).toBe(OPEN_7825);
  });

  it("creates the main window when none exists and lets its startUrl load the link", () => {
    const { inbox, createMainWindow } = setup({ win: null });
    inbox.open(LINK);
    expect(createMainWindow).toHaveBeenCalledTimes(1);
    expect(inbox.startUrl("http://127.0.0.1:7826")).toBe(OPEN_7826);
  });

  it("logs a failed load and does not throw", async () => {
    const win = fakeWindow({ load: () => Promise.reject(new Error("boom")) });
    const { inbox, log } = setup({ win });
    expect(() => inbox.open(LINK)).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toHaveBeenCalledWith("[desktop] loading a code link failed: Error: boom");
  });
});

describe("appLinkFromArgv", () => {
  it("finds the overdeck: element wherever Chromium puts it", () => {
    expect(appLinkFromArgv(["C:\\Overdeck.exe", "--", "--allow-file-access-from-files", "OVERDECK://open?repo=a%2Fb"])).toBe(
      "OVERDECK://open?repo=a%2Fb",
    );
  });

  it("returns null when no element is an overdeck: URL", () => {
    expect(appLinkFromArgv(["app", "--open", "/x"])).toBeNull();
  });
});

describe("installCodeLinks", () => {
  const fakeApp = () => {
    type Listener = (event: { preventDefault(): void }, url: string) => void;
    let listener: Listener | null = null;
    const app = { on: (_name: "open-url", l: Listener) => (listener = l) };
    const fire = (url: string) => {
      const preventDefault = vi.fn();
      listener!({ preventDefault }, url);
      return preventDefault;
    };
    return { app, fire };
  };

  it("takes overdeck: URLs from open-url", () => {
    const { app, fire } = fakeApp();
    const inbox = { open: vi.fn(), startUrl: vi.fn() };
    installCodeLinks(app, inbox);
    expect(fire(LINK)).toHaveBeenCalledTimes(1);
    expect(inbox.open).toHaveBeenCalledWith(LINK);
  });

  it("leaves other URLs to the web-link inbox", () => {
    const { app, fire } = fakeApp();
    const inbox = { open: vi.fn(), startUrl: vi.fn() };
    installCodeLinks(app, inbox);
    expect(fire("https://example.com/")).not.toHaveBeenCalled();
    expect(inbox.open).not.toHaveBeenCalled();
  });
});

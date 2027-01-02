/** PAN-8467: the window of a trial of the first day. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createTrialWindow } from "../src/trial-window.js";

const DASHBOARD = "http://127.0.0.1:7825";
const TRIAL = "http://127.0.0.1:41234";

function fakeWindow(options: any) {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const contents = new Map<string, (...args: any[]) => void>();
  let openHandler: (details: { url: string }) => { action: string } = () => ({ action: "none" });
  let destroyed = false;
  const on = (name: string, handler: () => void) => handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  const emit = (name: string) => handlers.get(name)?.forEach((handler) => handler());
  const win = {
    options, on, once: on, emit, contents,
    show: vi.fn(), focus: vi.fn(), loadURL: vi.fn(async () => undefined),
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; emit("closed"); },
    openWindow: (url: string) => openHandler({ url }),
    webContents: {
      on: (name: string, handler: () => void) => contents.set(name, handler),
      setWindowOpenHandler: (handler: typeof openHandler) => { openHandler = handler; },
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
    },
  };
  return win;
}

let windows: Array<ReturnType<typeof fakeWindow>>;
let local: boolean;
const openExternal = vi.fn();
const showDashboard = vi.fn();
const make = () => createTrialWindow({
  create: (options) => {
    const win = fakeWindow(options);
    windows.push(win);
    return win as never;
  },
  dashboardUrl: () => DASHBOARD,
  isLocal: () => local,
  openExternal,
  showDashboard,
});
const navigate = (win: ReturnType<typeof fakeWindow>, url: string) => {
  const event = { url, preventDefault: vi.fn() };
  win.contents.get("will-navigate")!(event);
  return event.preventDefault.mock.calls.length > 0;
};

beforeEach(() => {
  windows = [];
  local = true;
  vi.clearAllMocks();
});

describe("the window of a trial", () => {
  it("has a session in memory of its own, a sandbox and no preload", () => {
    const trial = make();
    trial.open(TRIAL);
    expect(windows[0]!.loadURL).toHaveBeenCalledWith(TRIAL);
    expect(windows[0]!.options.webPreferences).toEqual({ partition: "trial-1", contextIsolation: true, nodeIntegration: false, sandbox: true });
    trial.close();
    trial.open(TRIAL);
    expect(windows[1]!.options.webPreferences.partition).toBe("trial-2");
  });

  it.each([
    `${TRIAL}/`, `${TRIAL}/settings`, "http://localhost:41234", "https://127.0.0.1:41234", "http://127.0.0.1", "http://127.0.0.1:41234@evil.example",
    "http://evil.example:41234", "file:///etc/passwd", "javascript:alert(1)", "", null, 41234, DASHBOARD,
  ])("does not open %s", (url) => {
    make().open(url);
    expect(windows).toEqual([]);
  });

  it("does not open from the page of another computer", () => {
    local = false;
    make().open(TRIAL);
    expect(windows).toEqual([]);
  });

  it("shows the one that is open, and takes the place of the window of another trial", () => {
    const trial = make();
    trial.open(TRIAL);
    trial.open(TRIAL);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.focus).toHaveBeenCalledOnce();
    trial.open("http://127.0.0.1:41235");
    expect(windows[0]!.isDestroyed()).toBe(true);
    expect(windows[1]!.isDestroyed()).toBe(false);
  });

  it("stays on its own address, and a link to elsewhere opens in the browser", () => {
    make().open(TRIAL);
    expect(navigate(windows[0]!, `${TRIAL}/settings`)).toBe(false);
    expect(navigate(windows[0]!, "https://example.com/")).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://example.com/");
    expect(windows[0]!.openWindow("https://example.org/")).toEqual({ action: "deny" });
    expect(windows[0]!.isDestroyed()).toBe(false);
  });

  it("closes, with the windows that it opened, when the trial leads back to the own dashboard", () => {
    make().open(TRIAL);
    const child = fakeWindow({});
    windows[0]!.contents.get("did-create-window")!(child);
    expect(navigate(windows[0]!, `${DASHBOARD}/`)).toBe(true);
    expect(windows[0]!.isDestroyed()).toBe(true);
    expect(child.isDestroyed()).toBe(true);
    expect(showDashboard).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("closes when it is told to, and a window that the person closed can be opened again", () => {
    const trial = make();
    trial.close();
    trial.open(TRIAL);
    windows[0]!.destroy();
    trial.open(TRIAL);
    expect(windows).toHaveLength(2);
    trial.close();
    expect(windows[1]!.isDestroyed()).toBe(true);
  });
});

/**
 * PAN-6050 WI-16 (D-18): the native picture-in-picture window.
 */
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPipWindows, fitPipContentSize, PIP_FRAME_INTERVAL_MS, pipWindowOptions } from "../src/browser/pip-window.js";

function fakeWindow() {
  let contentSize = [480, 320];
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    close: vi.fn(function (this: { destroyed: boolean; emit: (event: string) => void }) {
      this.destroyed = true;
      this.emit("closed");
    }),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    loadURL: vi.fn(async () => undefined),
    show: vi.fn(),
    focus: vi.fn(),
    getContentSize: () => contentSize,
    setContentSize: vi.fn((width: number, height: number) => {
      contentSize = [width, height];
    }),
    setAspectRatio: vi.fn(),
    webContents: { send: vi.fn() },
  });
}

function frame(width: number, height: number, bytes: number[]) {
  return {
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.from(bytes),
    toJPEG: () => Buffer.from("jpeg"),
  };
}

function setup(platform: NodeJS.Platform = "linux") {
  const windows: ReturnType<typeof fakeWindow>[] = [];
  const guest = Object.assign(new EventEmitter(), {
    capturePage: vi.fn(async () => frame(1280, 800, [1, 2, 3])),
    getTitle: () => "Example",
    isDestroyed: () => false,
  });
  const options: unknown[] = [];
  const pip = createPipWindows({
    platform,
    preloadPath: "/app/pip-preload.js",
    createWindow: (next) => {
      options.push(next);
      const window = fakeWindow();
      windows.push(window);
      return window as never;
    },
    guestOf: () => guest as never,
  });
  return { pip, guest, windows, options };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("native picture-in-picture window (D-18)", () => {
  it("opens 480x320, at least 240x160, always on top and out of the taskbar; a panel on macOS (ac1)", () => {
    expect(pipWindowOptions("darwin", "/p.js", "Example")).toMatchObject({
      width: 480,
      height: 320,
      minWidth: 240,
      minHeight: 160,
      alwaysOnTop: true,
      skipTaskbar: true,
      type: "panel",
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    expect(pipWindowOptions("linux", "/p.js", "")).not.toHaveProperty("type");
    const { pip, windows } = setup("darwin");
    expect(pip.open("t1")).toBe(true);
    expect(pip.open("t1")).toBe(true);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  });

  it("skips a frame whose fingerprint did not change (ac2)", async () => {
    const { pip, windows } = setup();
    pip.open("t1");
    await vi.advanceTimersByTimeAsync(PIP_FRAME_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(PIP_FRAME_INTERVAL_MS);
    expect(windows[0]!.webContents.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the window's area when the page's aspect changes (ac3)", async () => {
    const { pip, windows, guest } = setup();
    pip.open("t1");
    await vi.advanceTimersByTimeAsync(PIP_FRAME_INTERVAL_MS);
    guest.capturePage.mockResolvedValue(frame(800, 800, [9, 9]) as never);
    await vi.advanceTimersByTimeAsync(PIP_FRAME_INTERVAL_MS);
    const [beforeWidth, beforeHeight] = windows[0]!.setContentSize.mock.calls.at(-2)!;
    const [width, height] = windows[0]!.setContentSize.mock.calls.at(-1)!;
    expect(width).toBe(height);
    const before = beforeWidth! * beforeHeight!;
    expect(Math.abs(width! * height! - before) / before).toBeLessThan(0.01);
    expect(fitPipContentSize([480, 320], 1)).toEqual([392, 392]);
    expect(fitPipContentSize([240, 160], 10)).toEqual([1600, 160]);
  });

  it("closes when its tab's guest goes away", () => {
    const { pip, windows, guest } = setup();
    pip.open("t1");
    guest.emit("destroyed");
    expect(windows[0]!.close).toHaveBeenCalled();
  });
});

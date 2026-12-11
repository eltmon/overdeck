import { describe, expect, it, vi } from "vitest";
import { createChildWindowRegistry, repointWindow, type Movable } from "../src/child-windows";

interface FakeWindow {
  win: Movable;
  loadURL: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  emit(event: string): void;
  setDestroyed(value: boolean): void;
}

function fakeWindow(url: string): FakeWindow {
  let destroyed = false;
  const handlers = new Map<string, Array<() => void>>();
  const loadURL = vi.fn(async () => {});
  const destroy = vi.fn(() => {
    destroyed = true;
  });
  const win = {
    isDestroyed: () => destroyed,
    loadURL,
    destroy,
    on: (event: string, handler: () => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return win;
    },
    webContents: { getURL: () => url },
  } as unknown as Movable;
  return {
    win,
    loadURL,
    destroy,
    emit: (event) => handlers.get(event)?.forEach((handler) => handler()),
    setDestroyed: (value) => {
      destroyed = value;
    },
  };
}

describe("child windows (PAN-6404)", () => {
  it("repointWindow loads the same path, query and hash on the new origin", () => {
    const child = fakeWindow("http://127.0.0.1:7825/popout/pane?deck=p&pane=x#h");
    repointWindow(child.win, "http://127.0.0.1:7826");
    expect(child.loadURL).toHaveBeenCalledWith("http://127.0.0.1:7826/popout/pane?deck=p&pane=x#h");
  });

  it("repointWindow leaves a window already on the origin, a destroyed window and a non-http URL alone", () => {
    const same = fakeWindow("http://127.0.0.1:7826/popout/pane?deck=p&pane=x");
    const destroyed = fakeWindow("http://127.0.0.1:7825/popout/pane?deck=p&pane=y");
    destroyed.setDestroyed(true);
    const file = fakeWindow("file:///app/index.html");
    const blank = fakeWindow("");
    for (const child of [same, destroyed, file, blank]) repointWindow(child.win, "http://127.0.0.1:7826");
    for (const child of [same, destroyed, file, blank]) expect(child.loadURL).not.toHaveBeenCalled();
  });

  it("repointAll moves every tracked window", () => {
    const registry = createChildWindowRegistry();
    const a = fakeWindow("http://127.0.0.1:7825/popout/pane?deck=p&pane=a");
    const b = fakeWindow("http://127.0.0.1:7825/popout/conversation/7");
    registry.track(a.win);
    registry.track(b.win);
    registry.repointAll("http://127.0.0.1:7826");
    expect(a.loadURL).toHaveBeenCalledWith("http://127.0.0.1:7826/popout/pane?deck=p&pane=a");
    expect(b.loadURL).toHaveBeenCalledWith("http://127.0.0.1:7826/popout/conversation/7");
  });

  it("a closed window leaves the registry", () => {
    const registry = createChildWindowRegistry();
    const a = fakeWindow("http://127.0.0.1:7825/a");
    const b = fakeWindow("http://127.0.0.1:7825/b");
    registry.track(a.win);
    registry.track(b.win);
    registry.track(b.win);
    expect(registry.size()).toBe(2);
    a.emit("closed");
    expect(registry.size()).toBe(1);
    registry.repointAll("http://127.0.0.1:7826");
    expect(a.loadURL).not.toHaveBeenCalled();
  });

  it("destroyAll destroys the live windows", () => {
    const registry = createChildWindowRegistry();
    const a = fakeWindow("http://127.0.0.1:7825/a");
    const b = fakeWindow("http://127.0.0.1:7825/b");
    registry.track(a.win);
    registry.track(b.win);
    b.setDestroyed(true);
    registry.destroyAll();
    expect(a.destroy).toHaveBeenCalledTimes(1);
    expect(b.destroy).not.toHaveBeenCalled();
    expect(registry.size()).toBe(0);
  });
});

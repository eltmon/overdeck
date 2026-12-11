/**
 * Dashboard windows the main process did not create itself: pane windows and the conversation and diff
 * pop-outs, opened with window.open (PAN-6404). They are tracked so a restart on another port can move
 * them, and so they close with the main window.
 */
import type { BrowserWindow } from "electron";

export type Movable = Pick<BrowserWindow, "isDestroyed" | "loadURL" | "destroy" | "on" | "webContents">;

/** Load the window's current path on `dashboardUrl`'s origin, unless it is already there or not on http(s). */
export function repointWindow(win: Movable, dashboardUrl: string): void {
  if (win.isDestroyed()) return;
  const origin = new URL(dashboardUrl).origin;
  let current: URL;
  try {
    current = new URL(win.webContents.getURL());
  } catch {
    return;
  }
  if (current.origin === origin || (current.protocol !== "http:" && current.protocol !== "https:")) return;
  void win.loadURL(`${origin}${current.pathname}${current.search}${current.hash}`);
}

export interface ChildWindowRegistry {
  track(win: Movable): void;
  repointAll(dashboardUrl: string): void;
  destroyAll(): void;
  size(): number;
}

export function createChildWindowRegistry(): ChildWindowRegistry {
  const windows = new Set<Movable>();
  return {
    track(win) {
      if (windows.has(win)) return;
      windows.add(win);
      win.on("closed", () => windows.delete(win));
    },
    repointAll(dashboardUrl) {
      for (const win of windows) repointWindow(win, dashboardUrl);
    },
    destroyAll() {
      for (const win of [...windows]) if (!win.isDestroyed()) win.destroy();
      windows.clear();
    },
    size: () => windows.size,
  };
}

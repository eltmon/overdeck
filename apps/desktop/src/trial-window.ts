/**
 * The window of a trial of the first day (PAN-8467): a second Overdeck of this computer that the person's own one
 * started. It has a session in memory, so nothing of the two meets, and no preload, so the trial has no bridge to
 * this app. It closes when the trial leads back to the own dashboard, when that one says so, and with the main window.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";

import { guardNavigation, installPermissionHandlers, isDashboardUrl } from "./window-security.js";

const TRIAL_ADDRESS = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;

export interface TrialWindowDeps {
  create(options: BrowserWindowConstructorOptions): BrowserWindow;
  /** The address of the person's own dashboard. */
  dashboardUrl(): string;
  /** False while the app shows another computer: its page must not open a window on an address of this one. */
  isLocal(): boolean;
  openExternal(url: string): void;
  showDashboard(): void;
}

export interface TrialWindow {
  open(url: unknown): void;
  close(): void;
}

export function createTrialWindow(deps: TrialWindowDeps): TrialWindow {
  let shown: { url: string; windows: Set<BrowserWindow> } | null = null;
  let opened = 0;

  const close = (): void => {
    const windows = shown?.windows ?? [];
    shown = null;
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
  };

  const open = (url: unknown): void => {
    if (typeof url !== "string" || !TRIAL_ADDRESS.test(url) || !deps.isLocal() || isDashboardUrl(url, deps.dashboardUrl())) return;
    const first = shown?.url === url ? [...shown.windows][0] : undefined;
    if (first) {
      first.show();
      first.focus();
      return;
    }
    close();
    opened += 1;
    const win = deps.create({
      width: 1200,
      height: 820,
      title: "Trial",
      // Without "persist:" the session is in memory; the number keeps a new trial from the cookies of the last one.
      webPreferences: { partition: `trial-${opened}`, contextIsolation: true, nodeIntegration: false, sandbox: true },
      show: false,
    });
    const windows = new Set<BrowserWindow>();
    const track = (child: BrowserWindow): void => {
      windows.add(child);
      child.on("closed", () => windows.delete(child));
    };
    track(win);
    shown = { url, windows };
    guardNavigation(win, () => url, (other) => {
      if (!isDashboardUrl(other, deps.dashboardUrl())) return deps.openExternal(other);
      // "End the trial" leads back to the page that started it.
      close();
      deps.showDashboard();
    }, track);
    installPermissionHandlers(win.webContents.session, () => url);
    win.on("closed", () => { if (shown?.windows === windows) close(); });
    win.once("ready-to-show", () => win.show());
    void win.loadURL(url);
  };

  return { open, close };
}

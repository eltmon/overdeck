// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/Manager.ts @ 1773b175cbc
//
// PAN-6050 WI-16 (P14 D-18, T3-27 desktop part): picture-in-picture of a native tab. An
// always-on-top window (480x320, at least 240x160; a panel on every workspace on macOS; not in the
// taskbar) shows a CSP-locked data: page with one <img>, and desktop main sends it the guest's
// frames: `capturePage` every 84 ms, a frame whose CRC32 fingerprint did not change is skipped,
// JPEG quality 80, view-only, and the window keeps its area when the page's aspect changes. One
// window per tab; closing the tab or its guest closes it. Ported: openPictureInPicture,
// capturePreviewFrame, fitPictureInPictureContentSize and the window page of t3code's Manager.ts.
// Adaptations: plain timers instead of Effect, no recording consumer.
import { crc32 } from "node:zlib";

import type { BrowserWindow, BrowserWindowConstructorOptions, NativeImage, WebContents } from "electron";

import { PIP_FRAME_CHANNEL } from "./pip-channels.js";

export const PIP_FRAME_INTERVAL_MS = Math.ceil(1_000 / 12);
const PIP_JPEG_QUALITY = 80;
export const PIP_INITIAL_WIDTH = 480;
export const PIP_INITIAL_HEIGHT = 320;
export const PIP_MIN_WIDTH = 240;
export const PIP_MIN_HEIGHT = 160;
const PIP_ASPECT_RATIO_EPSILON = 0.002;

/** The window's page: one image, no network, no other script. */
export const PIP_PAGE_URL = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <meta name="color-scheme" content="dark">
    <style>
      html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #111; }
      body { display: grid; place-items: center; }
      img { width: 100%; height: 100%; object-fit: contain; user-select: none; -webkit-user-drag: none; }
    </style>
  </head>
  <body>
    <img id="frame" alt="Live browser tab">
    <script>
      const frame = document.getElementById("frame");
      window.overdeckPictureInPicture.onFrame((next) => { frame.src = "data:image/jpeg;base64," + next.data; });
    </script>
  </body>
</html>`)}`;

/** The window options (D-18). */
export function pipWindowOptions(platform: NodeJS.Platform, preloadPath: string, title: string): BrowserWindowConstructorOptions {
  return {
    width: PIP_INITIAL_WIDTH,
    height: PIP_INITIAL_HEIGHT,
    minWidth: PIP_MIN_WIDTH,
    minHeight: PIP_MIN_HEIGHT,
    title: title.length > 0 ? `Picture in picture · ${title}` : "Picture in picture",
    show: false,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    resizable: true,
    skipTaskbar: true,
    backgroundColor: "#111111",
    ...(platform === "darwin" ? { type: "panel" as const } : {}),
    webPreferences: { preload: preloadPath, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
  };
}

/** The content size for a new aspect ratio that keeps the window's area (and its minimum). */
export function fitPipContentSize(current: ReadonlyArray<number>, aspectRatio: number): readonly [width: number, height: number] {
  const currentWidth = Math.max(1, current[0] ?? PIP_INITIAL_WIDTH);
  const currentHeight = Math.max(1, current[1] ?? PIP_INITIAL_HEIGHT);
  let width = Math.sqrt(currentWidth * currentHeight * aspectRatio);
  let height = width / aspectRatio;
  const minimumScale = Math.max(1, PIP_MIN_WIDTH / width, PIP_MIN_HEIGHT / height);
  width *= minimumScale;
  height *= minimumScale;
  return [Math.round(width), Math.round(height)];
}

/** Empty readPixels results have no fingerprint and count as changed frames. */
export function fingerprintFrame(image: Pick<NativeImage, "toBitmap">, size: { width: number; height: number }): string | null {
  let bitmap: Buffer;
  try {
    bitmap = image.toBitmap();
  } catch {
    return null;
  }
  if (bitmap.byteLength === 0) return null;
  return `${size.width}x${size.height}:${crc32(bitmap)}`;
}

type PipWindow = Pick<BrowserWindow, "isDestroyed" | "close" | "once" | "setAlwaysOnTop" | "setVisibleOnAllWorkspaces" | "loadURL" | "show" | "focus" | "getContentSize" | "setContentSize" | "setAspectRatio"> & {
  readonly webContents: Pick<WebContents, "send">;
};

export interface PipWindowsDeps {
  readonly platform: NodeJS.Platform;
  readonly preloadPath: string;
  readonly createWindow: (options: BrowserWindowConstructorOptions) => PipWindow;
  readonly guestOf: (tabId: string) => Pick<WebContents, "capturePage" | "getTitle" | "isDestroyed" | "once"> | undefined;
}

export interface PipWindows {
  /** Opens (or focuses) the tab's PiP window; false when the tab has no guest. */
  readonly open: (tabId: string) => boolean;
  readonly close: (tabId: string) => void;
  readonly closeAll: () => void;
}

export function createPipWindows(deps: PipWindowsDeps): PipWindows {
  const sessions = new Map<string, { readonly window: PipWindow; readonly timer: ReturnType<typeof setInterval> }>();

  const close = (tabId: string) => {
    const session = sessions.get(tabId);
    if (!session) return;
    sessions.delete(tabId);
    clearInterval(session.timer);
    if (!session.window.isDestroyed()) session.window.close();
  };

  const open = (tabId: string) => {
    const existing = sessions.get(tabId);
    if (existing && !existing.window.isDestroyed()) {
      existing.window.focus();
      return true;
    }
    const guest = deps.guestOf(tabId);
    if (!guest || guest.isDestroyed()) return false;
    const window = deps.createWindow(pipWindowOptions(deps.platform, deps.preloadPath, guest.getTitle().trim()));
    window.setAlwaysOnTop(true, deps.platform === "darwin" ? "floating" : "normal");
    if (deps.platform === "darwin") window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    let lastFingerprint: string | null = null;
    let aspectRatio: number | undefined;
    let capturing = false;
    const capture = async () => {
      if (capturing || window.isDestroyed() || guest.isDestroyed()) return;
      capturing = true;
      try {
        const image = await guest.capturePage();
        if (window.isDestroyed()) return;
        const size = image.getSize();
        if (!(size.width > 0 && size.height > 0)) return;
        // Fingerprint before encoding, so an unchanged frame skips JPEG, base64 and IPC.
        const fingerprint = fingerprintFrame(image, size);
        if (fingerprint !== null && fingerprint === lastFingerprint) return;
        const nextAspect = size.width / size.height;
        if (aspectRatio === undefined || Math.abs(aspectRatio - nextAspect) > PIP_ASPECT_RATIO_EPSILON) {
          const [width, height] = fitPipContentSize(window.getContentSize(), nextAspect);
          window.setAspectRatio(0);
          window.setContentSize(width, height, false);
          window.setAspectRatio(nextAspect);
          aspectRatio = nextAspect;
        }
        window.webContents.send(PIP_FRAME_CHANNEL, { data: image.toJPEG(PIP_JPEG_QUALITY).toString("base64"), width: size.width, height: size.height });
        lastFingerprint = fingerprint;
      } catch {
        // A capture that fails (a guest mid-navigation) is tried again on the next tick.
      } finally {
        capturing = false;
      }
    };
    const timer = setInterval(() => void capture(), PIP_FRAME_INTERVAL_MS);
    sessions.set(tabId, { window, timer });
    window.once("closed", () => {
      if (sessions.get(tabId)?.window === window) {
        clearInterval(timer);
        sessions.delete(tabId);
      }
    });
    guest.once("destroyed", () => close(tabId));
    void window.loadURL(PIP_PAGE_URL).then(() => window.show(), () => close(tabId));
    return true;
  };

  return {
    open,
    close,
    closeAll: () => {
      for (const tabId of [...sessions.keys()]) close(tabId);
    },
  };
}

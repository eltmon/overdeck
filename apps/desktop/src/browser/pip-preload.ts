// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview-pip-preload.ts @ 1773b175cbc
//
// PAN-6050 WI-16 (P14 D-18): the native PiP window's preload. It hands each JPEG frame desktop
// main sends to the window's own page script, which draws it; nothing else is exposed.
import { contextBridge, ipcRenderer } from "electron";

import { PIP_FRAME_CHANNEL } from "./pip-channels.js";

contextBridge.exposeInMainWorld("overdeckPictureInPicture", {
  onFrame: (listener: (frame: { data: string; width: number; height: number }) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, frame: unknown) => {
      if (typeof frame !== "object" || frame === null) return;
      listener(frame as { data: string; width: number; height: number });
    };
    ipcRenderer.on(PIP_FRAME_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(PIP_FRAME_CHANNEL, wrapped);
  },
});

/// <reference lib="dom" />
// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 1773b175cbc
// upstream: apps/desktop/src/preview-pick-preload.ts @ 1773b175cbc
//
// PAN-6050 (P14): the preload every native browser tab's guest runs, forced by
// webview-guard.ts whatever the `<webview>` element asked for. WI-14 ports the shortcut,
// thumb-button and primary-paste parts: it reports a shortcut the page left unhandled (for the
// page-first find and zoom keys), replays a thumb-button press the window intercepted, and, when
// Linux primary paste is off, stops a middle click from pasting.
import { ipcRenderer } from "electron";

import { PAGE_UNHANDLED_SHORTCUT_CHANNEL, PRIMARY_PASTE_DISABLED_ARGUMENT, THUMB_PRESS_CHANNEL } from "./guest-channels.js";

// Capture runs before a page can stop the event; the task delay lets every page listener call
// preventDefault before main is told the key went unhandled.
window.addEventListener(
  "keydown",
  (event) => {
    if (!event.isTrusted || event.repeat || event.isComposing) return;
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/u.test(event.key)) return;
    setTimeout(() => {
      if (event.defaultPrevented) return;
      ipcRenderer.send(PAGE_UNHANDLED_SHORTCUT_CHANNEL, {
        key: event.key,
        code: event.code,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
      });
    }, 0);
  },
  true,
);

// The window took a thumb press so it would not navigate itself; the page still gets it.
ipcRenderer.on(THUMB_PRESS_CHANNEL, (_event, phase: unknown, x: unknown, y: unknown, button: unknown) => {
  if ((phase !== "down" && phase !== "up") || typeof x !== "number" || typeof y !== "number" || (button !== 3 && button !== 4)) return;
  const target = document.elementFromPoint(x, y) ?? document.documentElement;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button, buttons: phase === "down" ? (button === 3 ? 8 : 16) : 0 };
  target.dispatchEvent(new PointerEvent(phase === "down" ? "pointerdown" : "pointerup", { ...init, pointerType: "mouse", isPrimary: true }));
  target.dispatchEvent(new MouseEvent(phase === "down" ? "mousedown" : "mouseup", init));
  if (phase === "up") target.dispatchEvent(new MouseEvent("auxclick", init));
});

// Electron hands webPreferences.additionalArguments to sandboxed preloads in process.argv.
if (process.argv.includes(PRIMARY_PASTE_DISABLED_ARGUMENT)) {
  // Blink pastes PRIMARY on an uncancelled middle mouseup.
  window.addEventListener(
    "mouseup",
    (event) => {
      if (event.button === 1) event.preventDefault();
    },
    true,
  );
}

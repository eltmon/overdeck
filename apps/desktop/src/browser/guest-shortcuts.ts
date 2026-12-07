// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/Manager.ts @ 1773b175cbc
//
// PAN-6050 WI-14 (P14 D-14, T3-13): keyboard and thumb buttons in a native tab's guest.
// - Editing keys (select all, copy, cut, paste, undo, redo) stay with the page: the guest ignores
//   the app menu's accelerators except while one of these is pressed in a focused frame.
// - Every shortcut the dashboard publishes (`setForwardedShortcuts`) is taken from the guest and
//   sent to the dashboard as the menu action `browser-shortcut:<id>`; page-first ones (find, zoom)
//   are forwarded only when the guest preload reports the page left them unhandled. An AltGr chord
//   (Ctrl+Alt with a symbol key on Linux and Windows) types a character and is never forwarded.
// - Thumb buttons: the window would navigate itself, so the press is taken, replayed into the page,
//   and the guest goes back or forward.
// Ported: isPreviewEditingShortcut, the AltGr rule, beforeMouse and pageUnhandledShortcut.
// Adaptations: Overdeck's own shortcut shape instead of t3code's keybinding matcher.
import type { Event as ElectronEvent, Input, IpcMainEvent, MouseInputEvent, WebContents } from "electron";

import { PAGE_UNHANDLED_SHORTCUT_CHANNEL, THUMB_PRESS_CHANNEL } from "./guest-channels.js";

/** A shortcut the dashboard binds; `mod` is Cmd on macOS and Ctrl elsewhere. */
export interface ForwardedShortcut {
  readonly id: string;
  /** `KeyboardEvent.key`, compared case-insensitively. */
  readonly key: string;
  readonly mod: boolean;
  readonly ctrl?: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  /** The page may use it first (find, zoom); forwarded only when the page leaves it unhandled. */
  readonly pageFirst?: boolean;
}

export const isEditingShortcut = (input: Pick<Input, "meta" | "control" | "alt" | "shift" | "key" | "code">, platform: NodeJS.Platform): boolean => {
  const isMac = platform === "darwin";
  if (isMac ? !input.meta || input.control : !input.control || input.meta) return false;
  const key = input.key.toLowerCase();
  // Option changes the DOM key for macOS Paste and Match Style (for example, to ◊).
  if (isMac && input.alt && input.shift && input.code === "KeyV") return true;
  if (key === "v" && input.shift) return input.alt === isMac;
  if (input.alt) return false;
  if (key === "z") return !input.shift || platform !== "win32";
  if (input.shift) return false;
  return key === "a" || key === "c" || key === "v" || key === "x" || (key === "y" && platform === "win32");
};

interface Keys {
  readonly key: string;
  readonly meta: boolean;
  readonly control: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

/** The forwarded shortcut these keys press, if any; never an AltGr chord off macOS. */
export function matchForwardedShortcut(list: ReadonlyArray<ForwardedShortcut>, keys: Keys, platform: NodeJS.Platform): ForwardedShortcut | undefined {
  if (platform !== "darwin" && keys.control && keys.alt && /^(?:[^a-zA-Z0-9]|Dead)$/u.test(keys.key)) return undefined;
  const isMac = platform === "darwin";
  const key = keys.key.toLowerCase();
  return list.find((shortcut) => {
    const wantsMeta = isMac && shortcut.mod;
    const wantsControl = (!isMac && shortcut.mod) || shortcut.ctrl === true;
    return (
      shortcut.key.toLowerCase() === key &&
      keys.meta === wantsMeta &&
      keys.control === wantsControl &&
      keys.shift === shortcut.shift &&
      keys.alt === shortcut.alt
    );
  });
}

export interface GuestShortcutDeps {
  readonly platform: NodeJS.Platform;
  readonly shortcuts: () => ReadonlyArray<ForwardedShortcut>;
  /** Sends `browser-shortcut:<id>` to the dashboard window. */
  readonly sendMenuAction: (action: string) => void;
}

const holdsKeyboardFocus = (guest: Pick<WebContents, "isFocused" | "focusedFrame">) => guest.isFocused() && guest.focusedFrame !== null;

/** Installs the keyboard and thumb-button rules on one guest. */
export function installGuestShortcuts(
  guest: Pick<WebContents, "on" | "isFocused" | "focusedFrame" | "setIgnoreMenuShortcuts" | "send" | "getZoomFactor" | "navigationHistory" | "ipc">,
  deps: GuestShortcutDeps,
): void {
  guest.setIgnoreMenuShortcuts(true);
  guest.on("before-input-event", (event: ElectronEvent, input: Input) => {
    if (input.type === "keyDown") {
      guest.setIgnoreMenuShortcuts(!isEditingShortcut(input, deps.platform) || !holdsKeyboardFocus(guest));
    }
    if (input.type !== "keyDown" || input.isComposing || !holdsKeyboardFocus(guest)) return;
    const forwarded = matchForwardedShortcut(deps.shortcuts(), input, deps.platform);
    // The page keeps the page-first keys; the preload reports one it left unhandled.
    if (!forwarded || forwarded.pageFirst) return;
    event.preventDefault();
    if (!input.isAutoRepeat) deps.sendMenuAction(`browser-shortcut:${forwarded.id}`);
  });
  // Chromium navigates the outermost WebContents (the dashboard) on thumb buttons, even from guests.
  guest.on("before-mouse-event", (event: ElectronEvent, mouse: MouseInputEvent) => {
    // Electron reports thumb buttons as "back" and "forward", which its typings omit.
    const button: string | undefined = mouse.button;
    if (button !== "back" && button !== "forward") return;
    if (mouse.type !== "mouseDown" && mouse.type !== "mouseUp") return;
    event.preventDefault();
    // The page never sees the press, so the guest replays it; these coordinates are DIPs, not CSS px.
    const zoom = guest.getZoomFactor();
    const phase = mouse.type === "mouseDown" ? "down" : "up";
    guest.send(THUMB_PRESS_CHANNEL, phase, mouse.x / zoom, mouse.y / zoom, button === "back" ? 3 : 4);
    if (phase !== "up") return;
    if (button === "back") {
      if (guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack();
    } else if (guest.navigationHistory.canGoForward()) {
      guest.navigationHistory.goForward();
    }
  });
  guest.ipc.on(PAGE_UNHANDLED_SHORTCUT_CHANNEL, (_event: IpcMainEvent, raw: unknown) => {
    if (!holdsKeyboardFocus(guest) || typeof raw !== "object" || raw === null) return;
    const keys = raw as Record<string, unknown>;
    if (typeof keys["key"] !== "string") return;
    const forwarded = matchForwardedShortcut(
      deps.shortcuts(),
      { key: keys["key"], meta: keys["metaKey"] === true, control: keys["ctrlKey"] === true, shift: keys["shiftKey"] === true, alt: keys["altKey"] === true },
      deps.platform,
    );
    if (forwarded?.pageFirst) deps.sendMenuAction(`browser-shortcut:${forwarded.id}`);
  });
}

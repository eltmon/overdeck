/**
 * PAN-6050 WI-14 (D-14, T3-13): keyboard and thumb buttons in a native tab's guest.
 */
import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { PAGE_UNHANDLED_SHORTCUT_CHANNEL, THUMB_PRESS_CHANNEL } from "../src/browser/guest-channels.js";
import { installGuestShortcuts, isEditingShortcut, matchForwardedShortcut, type ForwardedShortcut } from "../src/browser/guest-shortcuts.js";

const keys = (key: string, mods: { meta?: boolean; control?: boolean; shift?: boolean; alt?: boolean; code?: string } = {}) => ({
  key,
  code: mods.code ?? `Key${key.toUpperCase()}`,
  meta: mods.meta ?? false,
  control: mods.control ?? false,
  shift: mods.shift ?? false,
  alt: mods.alt ?? false,
});

const SHORTCUTS: ForwardedShortcut[] = [
  { id: "focus-address", key: "l", mod: true, shift: false, alt: false },
  { id: "find", key: "f", mod: true, shift: false, alt: false, pageFirst: true },
  { id: "close-tab", key: "w", mod: false, ctrl: true, shift: false, alt: true },
];

function guest(focused = true) {
  const emitter = new EventEmitter();
  const ipc = new EventEmitter();
  const contents = Object.assign(emitter, {
    ipc,
    isFocused: () => focused,
    focusedFrame: focused ? {} : null,
    setIgnoreMenuShortcuts: vi.fn(),
    send: vi.fn(),
    getZoomFactor: () => 2,
    navigationHistory: { canGoBack: () => true, goBack: vi.fn(), canGoForward: () => false, goForward: vi.fn() },
  });
  const actions: string[] = [];
  installGuestShortcuts(contents as never, { platform: "darwin", shortcuts: () => SHORTCUTS, sendMenuAction: (action) => actions.push(action) });
  const press = (input: Record<string, unknown>) => {
    const event = { preventDefault: vi.fn() };
    contents.emit("before-input-event", event, { type: "keyDown", isComposing: false, isAutoRepeat: false, ...input });
    return event;
  };
  return { contents, actions, press };
}

describe("editing shortcuts stay with the page (ac1)", () => {
  it.each([
    ["darwin", keys("a", { meta: true })],
    ["darwin", keys("c", { meta: true })],
    ["darwin", keys("v", { meta: true })],
    ["darwin", keys("x", { meta: true })],
    ["darwin", keys("z", { meta: true })],
    ["darwin", keys("z", { meta: true, shift: true })],
    ["win32", keys("y", { control: true })],
  ] as const)("%s %o is an editing shortcut", (platform, input) => {
    expect(isEditingShortcut(input, platform)).toBe(true);
  });

  it("is not Ctrl+Alt+L, nor Ctrl+Y off Windows", () => {
    expect(isEditingShortcut(keys("l", { control: true, alt: true }), "linux")).toBe(false);
    expect(isEditingShortcut(keys("y", { control: true }), "linux")).toBe(false);
  });
});

describe("forwarded shortcuts (D-14)", () => {
  it("takes Cmd-L from a focused guest and sends browser-shortcut:focus-address (ac2)", () => {
    const { press, actions } = guest();
    const event = press({ key: "l", code: "KeyL", meta: true, control: false, shift: false, alt: false });
    expect(event.preventDefault).toHaveBeenCalled();
    expect(actions).toEqual(["browser-shortcut:focus-address"]);
  });

  it("never forwards an AltGr chord on Linux or Windows (ac3)", () => {
    const altgr = SHORTCUTS.concat({ id: "symbol", key: "@", mod: false, ctrl: true, shift: false, alt: true });
    expect(matchForwardedShortcut(altgr, { key: "@", meta: false, control: true, shift: false, alt: true }, "linux")).toBeUndefined();
    expect(matchForwardedShortcut(altgr, { key: "@", meta: false, control: true, shift: false, alt: true }, "win32")).toBeUndefined();
    expect(matchForwardedShortcut(SHORTCUTS, { key: "w", meta: false, control: true, shift: false, alt: true }, "linux")?.id).toBe("close-tab");
  });

  it("leaves page-first keys to the page unless the preload reports them unhandled", () => {
    const { press, actions, contents } = guest();
    const event = press({ key: "f", code: "KeyF", meta: true, control: false, shift: false, alt: false });
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
    contents.ipc.emit(PAGE_UNHANDLED_SHORTCUT_CHANNEL, {}, { key: "f", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
    expect(actions).toEqual(["browser-shortcut:find"]);
  });

  it("forwards nothing from a guest without keyboard focus", () => {
    const { press, actions } = guest(false);
    press({ key: "l", code: "KeyL", meta: true, control: false, shift: false, alt: false });
    expect(actions).toEqual([]);
  });
});

describe("thumb buttons", () => {
  it("replays a back press into the page and goes back", () => {
    const { contents } = guest();
    const down = { preventDefault: vi.fn() };
    contents.emit("before-mouse-event", down, { type: "mouseDown", button: "back", x: 100, y: 40 });
    contents.emit("before-mouse-event", { preventDefault: vi.fn() }, { type: "mouseUp", button: "back", x: 100, y: 40 });
    expect(down.preventDefault).toHaveBeenCalled();
    expect(contents.send).toHaveBeenCalledWith(THUMB_PRESS_CHANNEL, "down", 50, 20, 3);
    expect(contents.navigationHistory.goBack).toHaveBeenCalledOnce();
  });
});

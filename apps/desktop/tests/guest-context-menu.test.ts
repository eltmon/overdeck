/**
 * PAN-6050 WI-15 (D-16): spelling in a native tab's guest.
 */
import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { applySpellingChoice, installGuestContextMenu, spellCheckerLanguages, spellingOf } from "../src/browser/guest-context-menu.js";
import { installNativeBrowserIpc } from "../src/browser/native-browser-ipc.js";
import { NATIVE_BROWSER_IPC } from "../src/browser/native-ipc-channels.js";

describe("guest spelling (D-16)", () => {
  it("passes the misspelled word and at most five suggestions", () => {
    const guest = new EventEmitter();
    const sent = vi.fn();
    installGuestContextMenu(guest as never, "t1", sent);
    guest.emit("context-menu", {}, { misspelledWord: "teh", dictionarySuggestions: ["the", "tea", "ten", "tech", "tee", "tel", "ted"] });
    expect(sent).toHaveBeenCalledWith({ tabId: "t1", misspelledWord: "teh", suggestions: ["the", "tea", "ten", "tech", "tee"] });
    expect(spellingOf("t1", { misspelledWord: "", dictionarySuggestions: [] })).toEqual({ tabId: "t1", misspelledWord: "", suggestions: [] });
  });

  it("adds a word to the session's dictionary, or replaces it (ac3)", () => {
    const guest = { replaceMisspelling: vi.fn(), session: { addWordToSpellCheckerDictionary: vi.fn() } };
    expect(applySpellingChoice(guest as never, { action: "addToDictionary", word: "Overdeck" })).toBe(true);
    expect(guest.session.addWordToSpellCheckerDictionary).toHaveBeenCalledWith("Overdeck");
    applySpellingChoice(guest as never, { action: "replace", word: "the" });
    expect(guest.replaceMisspelling).toHaveBeenCalledWith("the");
    expect(applySpellingChoice(undefined, { action: "replace", word: "the" })).toBe(false);
  });

  it("routes a spelling choice from the dashboard to the tab's guest", () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    const guest = { replaceMisspelling: vi.fn(), session: { addWordToSpellCheckerDictionary: vi.fn() } };
    installNativeBrowserIpc({
      host: { setHostReady: vi.fn(), setShown: vi.fn(), attach: vi.fn() } as never,
      mainWindow: () => null,
      onTrusted: (channel, listener) => void handlers.set(channel, listener as never),
      guestById: () => undefined,
      isNativeGuest: () => true,
      guestOf: (tabId) => (tabId === "t1" ? (guest as never) : undefined),
    });
    handlers.get(NATIVE_BROWSER_IPC.SPELLING)!({}, "t1", "addToDictionary", "Overdeck");
    expect(guest.session.addWordToSpellCheckerDictionary).toHaveBeenCalledWith("Overdeck");
  });

  it("spell-checks in the system's languages that have dictionaries", () => {
    expect(spellCheckerLanguages(["de-DE", "en-GB", "xx"], ["en-US", "en-GB", "de"])).toEqual(["de", "en-GB"]);
  });
});

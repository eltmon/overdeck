/**
 * PAN-6050 WI-15 (P14 D-16, ORCA-51): spelling in a native tab's guest. A right-click on a
 * misspelled word carries Chromium's suggestions in the guest's `context-menu` event; desktop
 * main passes the word and up to five suggestions to the dashboard, which adds them to P3's page
 * menu, and applies the choice: a suggestion replaces the word, Add to dictionary adds it to the
 * session's dictionary. Off macOS the spell-check languages follow the operating system.
 */
import type { ContextMenuParams, WebContents } from "electron";

/** The most suggestions the menu shows (D-16). */
export const MAX_SPELLING_SUGGESTIONS = 5;

export interface GuestSpelling {
  readonly tabId: string;
  /** Empty when the right-click was not on a misspelled word. */
  readonly misspelledWord: string;
  readonly suggestions: readonly string[];
}

export function spellingOf(tabId: string, params: Pick<ContextMenuParams, "misspelledWord" | "dictionarySuggestions">): GuestSpelling {
  return {
    tabId,
    misspelledWord: params.misspelledWord ?? "",
    suggestions: (params.dictionarySuggestions ?? []).slice(0, MAX_SPELLING_SUGGESTIONS),
  };
}

/** Sends each right-click's spelling to the dashboard. */
export function installGuestContextMenu(guest: Pick<WebContents, "on">, tabId: string, send: (spelling: GuestSpelling) => void): void {
  guest.on("context-menu", (_event, params: ContextMenuParams) => send(spellingOf(tabId, params)));
}

/** A spelling choice from the dashboard, applied to the guest of its tab. */
export function applySpellingChoice(
  guest: Pick<WebContents, "replaceMisspelling" | "session"> | undefined,
  choice: { readonly action: "replace" | "addToDictionary"; readonly word: string },
): boolean {
  if (!guest || typeof choice.word !== "string" || choice.word === "" || choice.word.length > 200) return false;
  if (choice.action === "replace") guest.replaceMisspelling(choice.word);
  else guest.session.addWordToSpellCheckerDictionary(choice.word);
  return true;
}

/** Off macOS: the system's preferred languages that Chromium has dictionaries for. */
export function spellCheckerLanguages(preferred: readonly string[], available: readonly string[]): string[] {
  const languages: string[] = [];
  for (const language of preferred) {
    const match = available.find((candidate) => candidate === language) ?? available.find((candidate) => candidate.split("-")[0] === language.split("-")[0]);
    if (match && !languages.includes(match)) languages.push(match);
  }
  return languages;
}

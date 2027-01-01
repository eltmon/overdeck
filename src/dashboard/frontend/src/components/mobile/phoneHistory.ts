/**
 * Where the phone was (PAN-7945): one history for each machine and tab, and the scroll position and the
 * focus of each place in it.
 *
 * A page opened from another one belongs to the tab it was opened from. So Back in a conversation that
 * was opened from Home returns to Home, and a tab opens where it was left. The browser's own Back walks
 * the same entries in the order of time.
 *
 * Every entry of the browser's history names its machine. The phone app reloads the page when it changes
 * the machine but keeps the older entries, so an entry of another machine is never shown: its ids mean
 * nothing on this one. It becomes this machine's Home.
 *
 * Kept in `sessionStorage`, because a link that reaches a running phone loads the page again. It holds
 * addresses and ids, never the text of a screen.
 */
/** The four destinations of the tab bar. */
export type PhoneTab = 'home' | 'chats' | 'projects' | 'tools';

const STORAGE_KEY = 'overdeck.phoneHistory';
const PLACES_KEPT = 60;

/** What the browser keeps with an entry of its history, as `history.state.phone`. */
export interface PhoneEntry {
  readonly machine: string;
  /** The tab the page was opened from. */
  readonly tab: PhoneTab;
  /** Its position in the history of that tab. */
  readonly depth: number;
  /** Names the place; the same place opened again by its tab has the same key. */
  readonly key: string;
  /** The place one browser step before it; null when that is not known. */
  readonly before: string | null;
}

interface Step { readonly path: string; readonly key: string }

/** Where a screen was scrolled to, and the control that had the focus (`phonePlace.ts` writes it). */
export interface PhonePlace { readonly scrollTop: number; readonly focus: string | null }

interface Stored {
  /** The entry that was on screen last. */
  last: { entry: PhoneEntry; path: string } | null;
  steps: Record<string, Partial<Record<PhoneTab, Step[]>>>;
  places: Record<string, PhonePlace>;
}

/** The tab an address belongs to, and whether it is that tab's first screen. */
export interface PhoneAddress { readonly tab: PhoneTab; readonly root: boolean }

let stored: Stored | null = null;
let current: PhoneEntry | null = null;
let count = 0;

function read(): Stored {
  if (stored) return stored;
  stored = { last: null, steps: {}, places: {} };
  try {
    const value = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Stored | null;
    if (value?.steps && value.places) stored = value;
  } catch {
    // Without storage the history lasts until the page loads again.
  }
  return stored;
}

function keep(): void {
  const { places } = read();
  const keys = Object.keys(places);
  for (const key of keys.slice(0, Math.max(0, keys.length - PLACES_KEPT))) delete places[key];
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // See read().
  }
}

/** A page starts: what an earlier page of this window kept counts, not what this module remembers. */
export function loadPhoneHistory(): void {
  stored = null;
  current = null;
}

const newKey = (): string => `${Date.now().toString(36)}-${(count += 1)}`;
const pathNow = (): string => `${window.location.pathname}${window.location.search}`;
const entryNow = (): PhoneEntry | null => (window.history.state as { phone?: PhoneEntry } | null)?.phone ?? null;

/** Puts `entry` at its depth in its tab's history and drops what was after it. */
function settle(entry: PhoneEntry, path: string): PhoneEntry {
  const data = read();
  const tabs = (data.steps[entry.machine] ??= {});
  const steps = (tabs[entry.tab] ?? []).slice(0, entry.depth);
  const settled = { ...entry, depth: steps.length };
  tabs[entry.tab] = [...steps, { path, key: entry.key }];
  data.last = { entry: settled, path };
  current = settled;
  keep();
  return settled;
}

function announce(): void {
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/**
 * Takes the address the browser shows now into the history, and returns its entry. It runs when the page
 * loads and after each step. `home` is where another machine's entry leads.
 */
export function enterPhonePage(machine: string, describe: (path: string) => PhoneAddress, home: string): PhoneEntry {
  const path = pathNow();
  const known = entryNow();
  if (known?.machine === machine) return settle(known, path);
  if (known) {
    // Whatever else is in the state belongs to the other machine's page too.
    window.history.replaceState(null, '', home);
    return enterPhonePage(machine, describe, home);
  }
  const { tab, root } = describe(path);
  const { last } = read();
  const before = last?.entry.machine === machine ? last.entry : null;
  const entry: PhoneEntry = root || !before
    ? { machine, tab, depth: 0, key: newKey(), before: null }
    // The same address again replaces its entry in the browser's history.
    : last?.path === path ? before
      // A link reached the running phone: Back returns to where it was.
      : { machine, tab: before.tab, depth: before.depth + 1, key: newKey(), before: before.key };
  const settled = settle(entry, path);
  // Other owners of the entry (an open sheet, a file overlay) keep their part of its state.
  window.history.replaceState({ ...(window.history.state as object | null), phone: settled }, '');
  return settled;
}

/** Opens `path` from the page on screen. */
export function pushPhonePath(path: string): void {
  if (pathNow() !== path) {
    const phone: PhoneEntry | null = current && { ...current, depth: current.depth + 1, key: newKey(), before: current.key };
    window.history.pushState(phone ? { phone } : {}, '', path);
  }
  announce();
}

/** Shows `path` in the place of the page on screen: Back does not come here again. */
export function replacePhonePath(path: string): void {
  window.history.replaceState(window.history.state, '', path);
  announce();
}

/** Opens a tab where it was left, or at `root` when it is open already or was not open yet. */
export function openPhoneTab(tab: PhoneTab, root: string): void {
  if (!current) {
    pushPhonePath(root);
    return;
  }
  const left = tab === current.tab ? undefined : read().steps[current.machine]?.[tab];
  const step = left?.at(-1);
  if (!step && pathNow() === root) return;
  const phone: PhoneEntry = { ...current, tab, depth: step ? left!.length - 1 : 0, key: step?.key ?? newKey(), before: current.key };
  window.history.pushState({ phone }, '', step?.path ?? root);
  announce();
}

/** Back on the page: one step in this tab's history, or to `parent` when a link opened the page. */
export function backInPhoneTab(parent: string): void {
  const step = current && current.depth > 0 ? read().steps[current.machine]?.[current.tab]?.[current.depth - 1] : undefined;
  if (current && step && step.key === current.before) {
    window.history.back();
    return;
  }
  const phone: PhoneEntry | null = current && { ...current, depth: Math.max(0, current.depth - 1), key: step?.key ?? newKey() };
  // A page a link opened is replaced, so that a further Back does not open it again.
  window.history.replaceState(phone ? { phone } : null, '', step?.path ?? parent);
  announce();
}

export const phonePlace = (key: string): PhonePlace | undefined => read().places[key];

export function keepPhonePlace(key: string, place: PhonePlace): void {
  const { places } = read();
  // Last in the list: the oldest places are dropped first.
  delete places[key];
  places[key] = place;
  keep();
}

/**
 * The phone app's interface theme (PAN-7975): the theme chosen on this phone, and Match computer. It is
 * separate from System / Light / Dark (`appearance.ts`). THEMES.md in `apps/mobile` lists the states.
 *
 * A theme is applied as `data-theme` on <html>, so the shell, the shared `/m` screens and open sheets
 * change together and nothing mounts again. `main.tsx` applies the stored theme before React renders.
 *
 * Match computer reads the theme id of the machine that is open, once for each live connection
 * (`GET /api/phones/self/appearance`). It never writes to the computer, never connects by itself and
 * never repeats a failed read. An id is kept for each account and machine, so one computer's theme is
 * never shown for another. Without a usable id the theme chosen on this phone applies.
 *
 * This module may load before the native shims: it imports the shared catalog and React, and looks
 * `fetch` up only when it reads.
 */
import { DEFAULT_DESIGN_LANGUAGE, type DesignLanguage, isDesignLanguage } from '@overdeck/contracts';
import { useSyncExternalStore } from 'react';

export const PHONE_THEME_KEY = 'overdeck.phoneTheme';
export const MATCH_COMPUTER_KEY = 'overdeck.phoneTheme.matchComputer';
/** The key ({@link machineKey}) of the machine that was opened last. */
export const THEME_MACHINE_KEY = 'overdeck.phoneTheme.machine';
/** What each machine answered last: theme ids and refusals, nothing else of the computer. */
export const MATCHED_THEMES_KEY = 'overdeck.phoneTheme.matched';
/**
 * The theme on screen. `index.html` puts it on <html> before the first frame, and so does the shared
 * `useDesignLanguage` module (the terminal loads it), so it must always hold the phone's theme.
 */
export const APPLIED_THEME_KEY = 'overdeck.ui.designLanguage';

export const APPEARANCE_PATH = '/api/phones/self/appearance';
export const THEME_READ_TIMEOUT_MS = 10_000;

/** `older`: the computer has no such route. `unknown`: this app has no such theme. `unread`: no answer this time. */
export type MatchProblem = 'older' | 'unknown' | 'unread';

export interface PhoneTheme {
  /** The theme chosen on this phone. */
  readonly manual: DesignLanguage;
  readonly matchComputer: boolean;
  readonly machine: string | null;
  /** The theme on screen, and where it comes from. */
  readonly theme: DesignLanguage;
  readonly source: 'phone' | 'computer';
  readonly problem: MatchProblem | null;
}

/** What one machine answered last. */
type Answer = DesignLanguage | '!older' | '!unknown';

interface Stored {
  manual: DesignLanguage;
  matchComputer: boolean;
  machine: string | null;
  matched: Readonly<Record<string, Answer>>;
}

/** An answer belongs to one account on this phone and one machine. */
export function machineKey(accountDeviceId: string, environmentId: string): string {
  return `${accountDeviceId}/${environmentId}`;
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice still applies until the page reloads.
  }
}

function readMatched(): Record<string, Answer> {
  let value: unknown;
  try {
    value = JSON.parse(readStorage(MATCHED_THEMES_KEY) ?? '{}');
  } catch {
    return {};
  }
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, Answer] => entry[1] === '!older' || entry[1] === '!unknown' || isDesignLanguage(entry[1])),
  );
}

function readStored(): Stored {
  const manual = readStorage(PHONE_THEME_KEY);
  return {
    manual: isDesignLanguage(manual) ? manual : DEFAULT_DESIGN_LANGUAGE,
    matchComputer: readStorage(MATCH_COMPUTER_KEY) === 'on',
    machine: readStorage(THEME_MACHINE_KEY) || null,
    matched: readMatched(),
  };
}

let stored = readStored();
/** The last read of this machine got no answer. */
let unread = false;
/** The read whose answer still counts. */
let reading: AbortController | null = null;
let state = derive();
const listeners = new Set<() => void>();

function derive(): PhoneTheme {
  const { manual, matchComputer, machine, matched } = stored;
  const answer = matchComputer && machine !== null ? matched[machine] : undefined;
  const fromComputer = isDesignLanguage(answer) ? answer : null;
  return {
    manual,
    matchComputer,
    machine,
    theme: fromComputer ?? manual,
    source: fromComputer ? 'computer' : 'phone',
    problem: answer === '!older' ? 'older' : answer === '!unknown' ? 'unknown' : matchComputer && unread ? 'unread' : null,
  };
}

function changed(): void {
  state = derive();
  applyPhoneTheme();
  for (const listener of [...listeners]) listener();
}

function update(next: Partial<Stored>): void {
  stored = { ...stored, ...next };
  writeStorage(PHONE_THEME_KEY, stored.manual);
  writeStorage(MATCH_COMPUTER_KEY, stored.matchComputer ? 'on' : 'off');
  writeStorage(THEME_MACHINE_KEY, stored.machine ?? '');
  writeStorage(MATCHED_THEMES_KEY, JSON.stringify(stored.matched));
  changed();
}

function stopReading(): void {
  reading?.abort();
  reading = null;
  unread = false;
}

/** Puts the theme in use on the page. */
export function applyPhoneTheme(): void {
  document.documentElement.dataset.theme = state.theme;
  writeStorage(APPLIED_THEME_KEY, state.theme);
}

/** Reads the stored choice again: after sign-out has cleared the storage, everything is back to the default. */
export function reloadPhoneTheme(): void {
  stopReading();
  stored = readStored();
  changed();
}

export function phoneTheme(): PhoneTheme {
  return state;
}

/** Choosing a theme on this phone also ends Match computer. */
export function choosePhoneTheme(manual: DesignLanguage): void {
  stopReading();
  update({ manual, matchComputer: false });
}

/** Turning it on connects to nothing: until the next read, the last answer of the machine applies. */
export function setMatchComputer(matchComputer: boolean): void {
  stopReading();
  update({ matchComputer });
}

/** The machine that is opened: from now on only its answers count. Leaving a machine changes nothing. */
export function followMachine(machine: string): void {
  if (machine === stored.machine) return;
  stopReading();
  update({ machine });
}

function setAnswer(machine: string, answer: Answer | null): void {
  const { [machine]: _old, ...others } = stored.matched;
  update({ matched: answer === null ? others : { ...others, [machine]: answer } });
}

/** A computer that removed this phone: its theme goes too. */
export function forgetMatchedTheme(machine: string): void {
  if (machine === stored.machine) stopReading();
  if (machine in stored.matched) setAnswer(machine, null);
}

/** Keeps the answers of the paired machines of the account that is signed in, and drops all others. */
export function keepMatchedThemes(machines: readonly string[]): void {
  const matched = Object.fromEntries(Object.entries(stored.matched).filter(([machine]) => machines.includes(machine)));
  const machine = stored.machine !== null && machines.includes(stored.machine) ? stored.machine : null;
  if (machine === stored.machine && Object.keys(matched).length === Object.keys(stored.matched).length) return;
  if (machine !== stored.machine) stopReading();
  update({ machine, matched });
}

/** What the computer says: an {@link Answer}, `removed`, or null for no usable answer this time. */
async function askTheme(signal: AbortSignal): Promise<Answer | 'removed' | null> {
  const response = await fetch(APPEARANCE_PATH, { signal, cache: 'no-store' });
  if (response.status === 401) return 'removed';
  // An older server requires admin for a path that it does not know, so it answers 403 before 404.
  if (response.status === 403 || response.status === 404 || response.status === 405) return '!older';
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { theme?: unknown } | null;
  signal.throwIfAborted();
  return isDesignLanguage(body?.theme) ? body.theme : '!unknown';
}

/**
 * Reads the theme of the machine that is open, once. The caller makes sure that the connection to it is
 * live. Returns a function that ends the read; a late answer then changes nothing.
 */
export function readMatchedTheme(): () => void {
  const { machine, matchComputer } = stored;
  if (!matchComputer || machine === null) return () => {};
  reading?.abort();
  const controller = new AbortController();
  reading = controller;
  const settle = (answer: Answer | 'removed' | null) => {
    clearTimeout(timer);
    if (reading !== controller) return;
    reading = null;
    unread = answer === null;
    if (answer === null) changed();
    else setAnswer(machine, answer === 'removed' ? null : answer);
  };
  // Also ends a read whose fetch does not listen to its signal.
  const timer = setTimeout(() => {
    settle(null);
    controller.abort();
  }, THEME_READ_TIMEOUT_MS);
  askTheme(controller.signal).then(settle, () => settle(null));
  return () => {
    clearTimeout(timer);
    if (reading === controller) reading = null;
    controller.abort();
  };
}

/** Returns the uninstaller. */
export function onPhoneThemeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePhoneTheme(): PhoneTheme {
  return useSyncExternalStore(onPhoneThemeChange, phoneTheme);
}

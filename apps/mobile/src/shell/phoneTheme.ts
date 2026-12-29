/**
 * The phone app's interface theme (PAN-7975): the theme chosen on this phone, and whether the phone
 * matches its computer instead. It is separate from System / Light / Dark (`appearance.ts`).
 *
 * A theme is applied as `data-theme` on <html>, so the shell, the shared `/m` screens and open sheets
 * change together and nothing mounts again. This module only imports the shared catalog: it captures no
 * `fetch`, so it may load before the native shims, and it never writes the computer's theme.
 */
import { DEFAULT_DESIGN_LANGUAGE, type DesignLanguage, isDesignLanguage } from '@overdeck/contracts';
import { useSyncExternalStore } from 'react';

export const PHONE_THEME_KEY = 'overdeck.phoneTheme';
export const MATCH_COMPUTER_KEY = 'overdeck.phoneTheme.matchComputer';
/**
 * The theme on screen. The shared `useDesignLanguage` module (the terminal loads it) puts the theme in
 * this key on <html> when it loads, so it must hold the phone's theme.
 */
export const APPLIED_THEME_KEY = 'overdeck.ui.designLanguage';

export interface PhoneTheme {
  /** The theme chosen on this phone. */
  readonly manual: DesignLanguage;
  readonly matchComputer: boolean;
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

function readPhoneTheme(): PhoneTheme {
  const manual = readStorage(PHONE_THEME_KEY);
  return {
    manual: isDesignLanguage(manual) ? manual : DEFAULT_DESIGN_LANGUAGE,
    matchComputer: readStorage(MATCH_COMPUTER_KEY) === 'on',
  };
}

let state = readPhoneTheme();
const listeners = new Set<() => void>();

function update(next: PhoneTheme): void {
  state = next;
  writeStorage(PHONE_THEME_KEY, next.manual);
  writeStorage(MATCH_COMPUTER_KEY, next.matchComputer ? 'on' : 'off');
  applyPhoneTheme();
  for (const listener of [...listeners]) listener();
}

/** Puts the theme in use on the page. */
export function applyPhoneTheme(): void {
  document.documentElement.dataset.theme = state.manual;
  writeStorage(APPLIED_THEME_KEY, state.manual);
}

/** Reads the stored choice again. */
export function reloadPhoneTheme(): void {
  state = readPhoneTheme();
  applyPhoneTheme();
  for (const listener of [...listeners]) listener();
}

export function phoneTheme(): PhoneTheme {
  return state;
}

/** Choosing a theme on this phone also ends Match computer. */
export function choosePhoneTheme(manual: DesignLanguage): void {
  update({ ...state, manual, matchComputer: false });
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

/**
 * PAN-2908 · C-SIMPLE — Simple/Advanced UI mode: which Home a browser shows.
 *
 * One global mode, persisted per browser. Simple is the default for fresh
 * profiles; existing users (who already have dashboard localStorage footprint)
 * keep Advanced until they toggle — no jarring surprise mid-rollout. The
 * resolved mode is saved back to storage on first load: App writes last-tab
 * on every load, so an unsaved "simple" would read as "advanced" on the next
 * load (PAN-4280).
 */
import { create } from 'zustand';

export type UiMode = 'simple' | 'advanced';

const MODE_KEY = 'overdeck:ui-mode';
const LEGACY_FOOTPRINT_KEY = 'overdeck:last-tab';

export function initialMode(
  storage: Storage | undefined = typeof window === 'undefined' ? undefined : window.localStorage,
): UiMode {
  if (!storage) return 'simple';
  try {
    const stored = storage.getItem(MODE_KEY);
    if (stored === 'simple' || stored === 'advanced') return stored;
    // Fresh profiles default to simple; an existing dashboard footprint stays
    // advanced. Save the answer now: App writes last-tab on every load, so an
    // unsaved "simple" would read as "advanced" on the next load (PAN-4280).
    const resolved: UiMode = storage.getItem(LEGACY_FOOTPRINT_KEY) ? 'advanced' : 'simple';
    storage.setItem(MODE_KEY, resolved);
    return resolved;
  } catch {
    return 'simple';
  }
}

interface UiModeState {
  mode: UiMode;
  setMode: (mode: UiMode) => void;
}

export const useUiMode = create<UiModeState>((set) => ({
  mode: initialMode(),
  setMode: (mode) => {
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch {
      // storage unavailable — mode just resets next load
    }
    set({ mode });
  },
}));

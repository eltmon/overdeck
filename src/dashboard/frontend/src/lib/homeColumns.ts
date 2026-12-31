/**
 * PAN-8034 — "Show agents and cost" on Home: one choice for each browser. The
 * plain form is the default, so the key holds '1' or is absent.
 */
import { create } from 'zustand';

const KEY = 'overdeck:home-agents-and-cost';

// The key of Simple and Advanced Home. Old dashboards wrote it without being asked, so its value is no wish.
try {
  window.localStorage.removeItem('overdeck:ui-mode');
} catch {
  // Nothing reads it.
}

function stored(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

interface HomeColumnsState {
  shown: boolean;
  setShown: (shown: boolean) => void;
}

export const useHomeColumns = create<HomeColumnsState>((set) => ({
  shown: stored(),
  setShown: (shown) => {
    try {
      if (shown) window.localStorage.setItem(KEY, '1');
      else window.localStorage.removeItem(KEY);
    } catch {
      // Without storage the choice holds until the page is loaded again.
    }
    set({ shown });
  },
}));

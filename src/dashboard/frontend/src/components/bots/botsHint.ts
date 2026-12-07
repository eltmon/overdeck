/**
 * PAN-6218 D-17: the footer Bots icon's one-time "New" hint. It shows until the Bots page has
 * been opened, however it was reached (the icon or a `/bots` link). The page and the icon both
 * mark it seen here; the icon reads it with `useBotsHintSeen`, which also follows other tabs.
 */
import { useSyncExternalStore } from 'react';

export const BOTS_HINT_SEEN_KEY = 'overdeck:bots-hint-seen';
const SEEN_EVENT = 'overdeck:bots-hint-seen';

function readSeen(): boolean {
  try {
    return window.localStorage.getItem(BOTS_HINT_SEEN_KEY) !== null;
  } catch {
    return true;
  }
}

export function markBotsHintSeen(): void {
  try {
    window.localStorage.setItem(BOTS_HINT_SEEN_KEY, '1');
  } catch {
    // Storage may be unavailable (private mode); the hint then shows again next time.
  }
  window.dispatchEvent(new Event(SEEN_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(SEEN_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(SEEN_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

export function useBotsHintSeen(): boolean {
  return useSyncExternalStore(subscribe, readSeen, () => true);
}

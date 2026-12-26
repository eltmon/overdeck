/**
 * PAN-7396: spaces a patrol's repeated live read whose last answer changed
 * nothing. It is asked again when `of`, what the caller knows about the thing,
 * is another one, or after `everyMs`. In a process without local GitHub state
 * nothing is spaced: that process knows of no change.
 */
import { gitHubLocalState } from './local-state.js';

export interface LookAgain {
  due: (key: string, of?: string) => boolean;
  /** The live read was made, and there was nothing to do. */
  looked: (key: string, of?: string) => void;
  clear: () => void;
}

export function createLookAgain(everyMs: number, maxEntries = 1_000): LookAgain {
  const looks = new Map<string, { of: string; at: number }>();
  return {
    due: (key, of = '') => {
      const last = looks.get(key);
      return !last || last.of !== of || Date.now() - last.at >= everyMs || !gitHubLocalState();
    },
    looked: (key, of = '') => {
      looks.delete(key);
      looks.set(key, { of, at: Date.now() });
      if (looks.size > maxEntries) looks.delete(looks.keys().next().value!);
    },
    clear: () => looks.clear(),
  };
}

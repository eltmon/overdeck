/**
 * PAN-6014 — a one-shot request to focus one session's terminal.
 *
 * A Needs-you permission row opens a conversation or agent in terminal mode;
 * the operator should be able to press arrows and Enter on the prompt at
 * once. The opener records the session key here, and the `XTerminal` mounted
 * with that `focusKey` takes focus when its first snapshot is drawn, then
 * clears the request. Only that terminal is touched: other panes never steal
 * focus.
 */
import { create } from 'zustand';

interface TerminalFocusRequestState {
  key: string | null;
  request: (key: string) => void;
  /** True (and clears the request) when it names `key`. */
  consume: (key: string) => boolean;
}

export const useTerminalFocusRequest = create<TerminalFocusRequestState>((set, get) => ({
  key: null,
  request: (key) => set({ key }),
  consume: (key) => {
    if (get().key !== key) return false;
    set({ key: null });
    return true;
  },
}));

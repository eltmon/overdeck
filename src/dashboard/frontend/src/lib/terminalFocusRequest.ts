/**
 * PAN-6014 — a one-shot request to focus one session's terminal.
 *
 * A Needs-you permission row opens a conversation or agent in terminal mode;
 * the operator should be able to press arrows and Enter on the prompt at
 * once. The opener records the session key here. The `XTerminal` mounted with
 * that `focusKey` takes focus right away when it is already live, or when its
 * first snapshot is drawn, then clears the request. Only that terminal is
 * touched, and a request expires after FOCUS_REQUEST_TTL_MS, so a later
 * reconnect can never pull focus while the operator types elsewhere.
 */
import { create } from 'zustand';

export const FOCUS_REQUEST_TTL_MS = 10_000;

interface TerminalFocusRequestState {
  key: string | null;
  at: number;
  request: (key: string) => void;
  /** True (and clears the request) when a fresh request names `key`. */
  consume: (key: string) => boolean;
}

export const useTerminalFocusRequest = create<TerminalFocusRequestState>((set, get) => ({
  key: null,
  at: 0,
  request: (key) => set({ key, at: Date.now() }),
  consume: (key) => {
    const { key: wanted, at } = get();
    if (wanted !== key) return false;
    set({ key: null });
    return Date.now() - at <= FOCUS_REQUEST_TTL_MS;
  },
}));

/** Focus a live terminal as soon as a request names it. Returns the unsubscribe. */
export function onTerminalFocusRequest(getKey: () => string | undefined, isLive: () => boolean, focus: () => void): () => void {
  return useTerminalFocusRequest.subscribe((state) => {
    const key = getKey();
    if (key && state.key === key && isLive() && state.consume(key)) focus();
  });
}

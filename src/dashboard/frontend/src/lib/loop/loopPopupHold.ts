/**
 * The hold that keeps the app-wide AskUserQuestion, plan approval and channel
 * permission popups closed while a card answers them in place. Nothing is
 * dismissed or marked, so they open again as before when the card is gone.
 *
 * PAN-6511 — the visible Board strip holds the popups of answerable subjects,
 * so they are answered inline on the card instead of a modal.
 *
 * PAN-8026 (D-6) — a mounted `QuestionCard` holds the popups of the subjects it
 * answers itself, by agent id or conversation name, wherever it is. A popup
 * still opens for every other subject.
 *
 * UI state only: in memory, never persisted, never pipeline state.
 */
import { useLayoutEffect } from 'react';
import { create } from 'zustand';

export const useLoopPopupHold = create<{
  board: boolean;
  setBoard(board: boolean): void;
  /** Subject id → how many mounted cards answer it. */
  held: Record<string, number>;
  /** Holds the popups of these subjects until the returned function is called. */
  hold(ids: readonly string[]): () => void;
}>((set) => ({
  board: false,
  setBoard: (board) => set({ board }),
  held: {},
  hold: (ids) => {
    set((state) => ({ held: counted(state.held, ids, 1) }));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      set((state) => ({ held: counted(state.held, ids, -1) }));
    };
  },
}));

function counted(held: Record<string, number>, ids: readonly string[], step: 1 | -1): Record<string, number> {
  const next = { ...held };
  for (const id of ids) {
    const count = (next[id] ?? 0) + step;
    if (count > 0) next[id] = count;
    else delete next[id];
  }
  return next;
}

/** Only `QuestionCard` calls this. In a layout effect, so the popup never paints over the card. */
export function useHoldPopups(ids: readonly string[]): void {
  const key = ids.join('\n');
  useLayoutEffect(() => (key ? useLoopPopupHold.getState().hold(key.split('\n')) : undefined), [key]);
}

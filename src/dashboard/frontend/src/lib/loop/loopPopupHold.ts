/**
 * PAN-6143 (WI-8b, D-14, FR-21) — while the Loop page is mounted, the
 * app-wide AskUserQuestion, plan approval and channel permission popups stay
 * closed: those items are answered in the Loop's Queue column. Nothing is
 * dismissed or marked, so leaving the page lets them open again as before.
 *
 * UI state only: in memory, never persisted, never pipeline state.
 */
import { create } from 'zustand';

export const useLoopPopupHold = create<{ active: boolean; setActive(active: boolean): void }>((set) => ({
  active: false,
  setActive: (active) => set({ active }),
}));

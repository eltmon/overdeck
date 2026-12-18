/**
 * PAN-6143 (WI-8b, D-14) — the Loop page's in-memory popup hold.
 * PAN-6511 — the Board strip's own hold, `board`.
 */
import { describe, expect, it } from 'vitest';
import { useLoopPopupHold } from '../loopPopupHold';

describe('useLoopPopupHold', () => {
  it('starts inactive and round-trips setActive', () => {
    expect(useLoopPopupHold.getState().active).toBe(false);
    useLoopPopupHold.getState().setActive(true);
    expect(useLoopPopupHold.getState().active).toBe(true);
    useLoopPopupHold.getState().setActive(false);
    expect(useLoopPopupHold.getState().active).toBe(false);
  });

  it('starts with board false and round-trips setBoard', () => {
    expect(useLoopPopupHold.getState().board).toBe(false);
    useLoopPopupHold.getState().setBoard(true);
    expect(useLoopPopupHold.getState().board).toBe(true);
    useLoopPopupHold.getState().setBoard(false);
    expect(useLoopPopupHold.getState().board).toBe(false);
  });
});

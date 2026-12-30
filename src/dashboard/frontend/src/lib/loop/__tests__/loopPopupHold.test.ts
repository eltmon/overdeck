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

  it('counts the cards that hold a subject, and a release counts once (PAN-8026)', () => {
    const { hold } = useLoopPopupHold.getState();
    const first = hold(['agent-a', 'agent-b']);
    const second = hold(['agent-a']);
    first();
    first();
    expect(useLoopPopupHold.getState().held).toEqual({ 'agent-a': 1 });
    second();
    expect(useLoopPopupHold.getState().held).toEqual({});
  });
});

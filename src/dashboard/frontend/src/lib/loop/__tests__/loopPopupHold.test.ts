/** The popup holds of the Board strip (`board`, PAN-6511) and of the cards (`held`, PAN-8026). */
import { describe, expect, it } from 'vitest';
import { useLoopPopupHold } from '../loopPopupHold';

describe('useLoopPopupHold', () => {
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

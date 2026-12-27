import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useKeptTerminal } from './useKeptTerminal';

describe('useKeptTerminal (PAN-7454)', () => {
  const start = (props: { id: string; showing: boolean; live: string | null }) =>
    renderHook(({ id, showing, live }: typeof props) => useKeptTerminal(id, showing, live), { initialProps: props });

  it('keeps an open terminal when its session ends, until the operator leaves the view', () => {
    const { result, rerender } = start({ id: 'a', showing: true, live: 'agent-a' });
    expect(result.current).toMatchObject({ name: 'agent-a', run: 0 });
    rerender({ id: 'a', showing: true, live: null });
    expect(result.current).toMatchObject({ name: 'agent-a', run: 0 });
    rerender({ id: 'a', showing: false, live: null });
    rerender({ id: 'a', showing: true, live: null });
    expect(result.current).toBeNull();
  });

  it('starts another run each time the ended session is live again, and only then', () => {
    const { result, rerender } = start({ id: 'a', showing: true, live: 'agent-a' });
    const runs: Array<number | undefined> = [];
    for (const live of ['agent-a', null, null, 'agent-a', 'agent-a', null, 'agent-a']) {
      rerender({ id: 'a', showing: true, live });
      runs.push(result.current?.run);
    }
    expect(runs).toEqual([0, 0, 0, 1, 1, 1, 2]);
  });

  it('never opens one for a session that had ended before, or for another session', () => {
    expect(start({ id: 'a', showing: true, live: null }).result.current).toBeNull();
    const { result, rerender } = start({ id: 'a', showing: true, live: 'agent-a' });
    rerender({ id: 'b', showing: true, live: null });
    expect(result.current).toBeNull();
  });
});

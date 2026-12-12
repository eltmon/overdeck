import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSharedTick } from '../useSharedTick';

const renders = new Map<string, number>();

function Clock({ id, intervalMs }: { id: string; intervalMs: number }) {
  const now = useSharedTick(intervalMs);
  renders.set(id, (renders.get(id) ?? 0) + 1);
  return <span data-id={id}>{now.getTime()}</span>;
}

describe('useSharedTick (PAN-6446)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    renders.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('runs one interval per distinct cadence and ticks each at its own rate', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const fast = Array.from({ length: 10 }, (_, i) => `fast-${i}`);
    const slow = Array.from({ length: 5 }, (_, i) => `slow-${i}`);
    const { unmount } = render(
      <>
        {slow.map((id) => <Clock key={id} id={id} intervalMs={5000} />)}
        {fast.map((id) => <Clock key={id} id={id} intervalMs={1000} />)}
      </>,
    );

    const tickCallIndexes = setIntervalSpy.mock.calls
      .map(([, ms], index) => ({ ms, index }))
      .filter(({ ms }) => ms === 1000 || ms === 5000);
    expect(tickCallIndexes.map(({ ms }) => ms).sort()).toEqual([1000, 5000]);
    const timerIds = tickCallIndexes.map(({ index }) => setIntervalSpy.mock.results[index]!.value);

    const baseline = new Map(renders);
    // One act per second, so React commits each tick instead of batching
    // all five into the act's final flush.
    for (let second = 0; second < 5; second += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
    for (const id of fast) expect(renders.get(id)! - baseline.get(id)!).toBe(5);
    for (const id of slow) expect(renders.get(id)! - baseline.get(id)!).toBe(1);

    unmount();
    const cleared = clearIntervalSpy.mock.calls.map(([id]) => id);
    for (const id of timerIds) expect(cleared).toContain(id);
  });
});

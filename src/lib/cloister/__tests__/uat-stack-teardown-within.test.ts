/**
 * PAN-5966: a bounded teardown that outlives its deadline is joined by retries,
 * never queued again behind the project's stack lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UatGeneration } from '../../overdeck/merge-types.js';
import { teardownUatStackWithin, UAT_TEARDOWN_DEADLINE_MS } from '../uat-stack.js';

const gen = { name: 'uat/min-dune-1128-3' } as UatGeneration;

describe('teardownUatStackWithin', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('rejects at the deadline, and a retry joins the running teardown instead of starting another', async () => {
    let finish: () => void = () => {};
    const teardown = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));

    const first = teardownUatStackWithin(gen, UAT_TEARDOWN_DEADLINE_MS, teardown);
    const firstSettled = expect(first).rejects.toThrow('did not finish within 120 s');
    await vi.advanceTimersByTimeAsync(UAT_TEARDOWN_DEADLINE_MS);
    await firstSettled;

    const retry = teardownUatStackWithin(gen, UAT_TEARDOWN_DEADLINE_MS, teardown);
    expect(teardown).toHaveBeenCalledTimes(1);
    finish();
    await expect(retry).resolves.toBeUndefined();

    // Once it settled, the next teardown starts fresh.
    const next = teardownUatStackWithin(gen, UAT_TEARDOWN_DEADLINE_MS, async () => {});
    await expect(next).resolves.toBeUndefined();
  });
});

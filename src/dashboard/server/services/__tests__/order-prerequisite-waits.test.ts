import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BlockerLanding } from '../../../../lib/orders/blocker-landing.js';
import { landingsWithin } from '../order-prerequisite-waits.js';

describe('landingsWithin (PAN-8314)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const landed = new Map<string, BlockerLanding>([['PAN-1', { state: 'landed' }]]);
  const after = (ms: number) => async () => {
    await new Promise((resolve) => { setTimeout(resolve, ms); });
    return landed;
  };

  it('gives the answer that comes in time, and none for a late or a failed one', async () => {
    const reads = [after(99), after(101), async () => { throw new Error('git'); }].map((source) => landingsWithin(100, source)(['PAN-1']));
    await vi.advanceTimersByTimeAsync(101);
    expect(await Promise.all(reads)).toEqual([landed, new Map(), new Map()]);
  });
});

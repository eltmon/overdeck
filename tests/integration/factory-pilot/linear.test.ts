/**
 * PAN-6523: Linear slice checks against the real decodeDelegation + delegateLinear entry points.
 */
import { describe, expect, it } from 'vitest';

import { linearSlice } from '../factory-pilot/linear.js';

describe('linearSlice', () => {
  it('starts a delegated session once, dedupes a redelivery at the ledger, stops the run, and reports no-start-capability as dashboard-only', async () => {
    const outcome = await linearSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('linear');
    expect(outcome.enabled).toEqual([
      { name: 'delegated-session-starts-once', status: 'pass' },
      { name: 'redelivery-is-duplicate', status: 'pass' },
      { name: 'stop-signal-stops', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'no-start-capability-dashboard', status: 'pass' }]);
    // 2: the session start's `['start', id, '--plan', 'auto']` and the stop's `['kill', id]`.
    expect(outcome.sideEffects['launches']).toBe(2);
  });
});

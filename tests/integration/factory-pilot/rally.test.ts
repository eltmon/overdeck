/**
 * PAN-6523: Rally slice checks against the real receiveRallyPost entry point.
 */
import { describe, expect, it } from 'vitest';

import { rallySlice } from '../factory-pilot/rally.js';

describe('rallySlice', () => {
  it('starts a fresh post once, ignores a claimed repeat and a stale post, documents dashless ids as pending, and ignores a pre-floor post', async () => {
    const outcome = await rallySlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('rally');
    expect(outcome.enabled).toEqual([
      { name: 'post-starts-once', status: 'pass' },
      { name: 'claimed-post-ignored', status: 'pass' },
      { name: 'stale-post-ignored', status: 'pass' },
      { name: 'dashless-ids', status: 'pending', detail: 'PAN-6605' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'before-floor-ignored', status: 'pass' }]);
    expect(outcome.sideEffects['launches']).toBe(1);
  });
});

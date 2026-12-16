/**
 * PAN-6523: ownership slice checks against the real transferOwnership and
 * the real work-ownership store (OVERDECK_HOME stubbed to a temp directory).
 */
import { describe, expect, it } from 'vitest';

import { ownershipSlice } from '../factory-pilot/ownership.js';

describe('ownershipSlice', () => {
  it('bumps the revision on transfer, refuses a stale revision, audits the refusal, and refuses a project not shared with any team', async () => {
    const outcome = await ownershipSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('ownership');
    expect(outcome.enabled).toEqual([
      { name: 'transfer-bumps-revision', status: 'pass' },
      { name: 'stale-revision-conflict', status: 'pass' },
      { name: 'refusal-is-audited', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'not-shared-refused', status: 'pass' }]);
  });
});

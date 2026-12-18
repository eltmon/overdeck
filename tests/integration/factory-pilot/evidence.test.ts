/**
 * PAN-6523: evidence invalidation slice checks against the real evaluateIssueMergeGate.
 */
import { describe, expect, it } from 'vitest';

import { evidenceSlice } from '../factory-pilot/evidence.js';

describe('evidenceSlice', () => {
  it('enforces evidence at the exact head, refuses a new head, observe never refuses, and disabled mode attaches no acceptance field', async () => {
    const outcome = await evidenceSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('evidence');
    expect(outcome.enabled).toEqual([
      { name: 'enforce-ready-at-evidence-head', status: 'pass' },
      { name: 'enforce-refuses-new-head', status: 'pass' },
      { name: 'observe-never-refuses', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'disabled-mode-no-acceptance', status: 'pass' }]);
  });
});

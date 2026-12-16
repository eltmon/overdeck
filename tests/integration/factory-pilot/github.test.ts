/**
 * PAN-6523: GitHub slice checks against the real delegateGitHub entry point.
 */
import { describe, expect, it } from 'vitest';

import { githubSlice } from '../factory-pilot/github.js';

describe('githubSlice', () => {
  it('starts a mention once, treats a redelivery as a duplicate, ignores an unsigned delivery, and ignores every delivery with no repository configured', async () => {
    const outcome = await githubSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('github');
    expect(outcome.enabled).toEqual([
      { name: 'mention-starts-once', status: 'pass' },
      { name: 'redelivery-is-duplicate', status: 'pass' },
      { name: 'unsigned-ignored', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'no-repositories-ignored', status: 'pass' }]);
    expect(outcome.sideEffects['launches']).toBe(1);
    expect(outcome.sideEffects['messages']).toBe(1);
    expect(outcome.sideEffects['storeUpdates']).toBeGreaterThan(0);
    expect(outcome.sideEffects['ledgerWrites']).toBe(2);
  });
});

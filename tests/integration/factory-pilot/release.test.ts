/**
 * PAN-6523: release slice checks against the real classifyReleaseCheck,
 * resolveReleaseVerificationConfig and buildRegressionDraft.
 */
import { describe, expect, it } from 'vitest';

import { releaseSlice } from '../factory-pilot/release.js';

describe('releaseSlice', () => {
  it('passes a matching revision, fails a status mismatch, flags a revision mismatch as unknown, drafts a regression for a failure without leaking the probe body, and reports no release verification as disabled', async () => {
    const outcome = await releaseSlice.run({ now: Date.UTC(2026, 11, 15, 12, 0, 0) });

    expect(outcome.slice).toBe('release');
    expect(outcome.enabled).toEqual([
      { name: 'matching-revision-passes', status: 'pass' },
      { name: 'status-mismatch-fails', status: 'pass' },
      { name: 'revision-mismatch-unknown', status: 'pass' },
      { name: 'failed-release-drafts-regression', status: 'pass' },
    ]);
    expect(outcome.disabled).toEqual([{ name: 'no-release-verification-disabled', status: 'pass' }]);
  });
});

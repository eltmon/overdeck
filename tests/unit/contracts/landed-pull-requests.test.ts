/** PAN-7629: the pull requests that a commit landed, read from its subject. */
import { describe, expect, it } from 'vitest';

import { pullRequestsLandedBy } from '@overdeck/contracts';

import { buildPromoteMergeMessage } from '../../../src/lib/cloister/uat-promote.js';

describe('pullRequestsLandedBy', () => {
  it('reads a squash and takes the first issue id of its subject', () => {
    expect(pullRequestsLandedBy('PAN-6839: reader (PAN-6698 Phase 2) (#6844)'))
      .toEqual([{ prNumber: 6844, issueId: 'PAN-6839' }]);
    expect(pullRequestsLandedBy('feat: no id (#12)')).toEqual([{ prNumber: 12, issueId: null }]);
    expect(pullRequestsLandedBy('US100: rally story (#13)')).toEqual([{ prNumber: 13, issueId: null }]);
  });

  it('reads a merge-button merge and takes the issue of its feature branch', () => {
    expect(pullRequestsLandedBy('Merge pull request #12 from owner/feature/pan-7'))
      .toEqual([{ prNumber: 12, issueId: 'PAN-7' }]);
    expect(pullRequestsLandedBy('Merge pull request #14 from owner/feature/us100'))
      .toEqual([{ prNumber: 14, issueId: 'US100' }]);
    expect(pullRequestsLandedBy('Merge pull request #15 from owner/fix-the-thing'))
      .toEqual([{ prNumber: 15, issueId: null }]);
  });

  it('gives one entry for each issue of a merge-train batch, without a number', () => {
    const subject = buildPromoteMergeMessage({
      name: 'uat/pan-train-12',
      members: [{ issueId: 'PAN-1' }, { issueId: 'PAN-2' }],
      resolutions: [],
    } as unknown as Parameters<typeof buildPromoteMergeMessage>[0]);

    expect(pullRequestsLandedBy(subject)).toEqual([
      { prNumber: null, issueId: 'PAN-1' },
      { prNumber: null, issueId: 'PAN-2' },
    ]);
  });

  it('is empty for any other commit', () => {
    expect(pullRequestsLandedBy('chore: update notes')).toEqual([]);
    expect(pullRequestsLandedBy("Merge remote-tracking branch 'origin/main' into ops/x")).toEqual([]);
    expect(pullRequestsLandedBy('fix: see (#12) for the cause')).toEqual([]);
  });
});

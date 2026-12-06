import { describe, expect, it, vi } from 'vitest';

import {
  AUTO_MERGE_LABEL,
  BLOCKER_LABELS,
  HOLD_FOR_UAT_LABEL,
  autoMergeFromLabels,
  isAutoMergeEligible,
  issueWaitsForBatch,
  issueHoldsForUat,
} from '../auto-merge-eligibility.js';
import { emptyPrFacts, type PrFacts } from '../pr-facts.js';

function readyFacts(overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts('PAN-1486'),
    forge: 'github',
    exists: true,
    open: true,
    url: 'https://github.com/eltmon/overdeck/pull/1486',
    number: 1486,
    headSha: 'abc1234',
    headBranch: 'feature/pan-1486',
    reviewDecision: 'APPROVED',
    approved: true,
    approvedAtHead: true,
    mergeable: true,
    mergeableState: 'mergeable',
    checks: 'green',
    ...overrides,
  };
}

function deps(facts: PrFacts, labels: string[] = [], globalUat = false) {
  return {
    getFacts: vi.fn(async () => facts),
    getIssueLabels: vi.fn(async () => labels),
    getProjectDefault: vi.fn(() => undefined),
    isGlobalUatRequired: () => globalUat,
    ciTestsRequired: () => false,
    readReviews: vi.fn(async () => ({ headRefOid: facts.headSha, reviews: [] })),
    // PAN-4753 D4: train off (the per-PR path) unless a test turns it on.
    isTrainOn: () => false,
    droppedFromBatch: () => false,
  };
}

describe('autoMergeFromLabels (PAN-3917: the toggle is a label, not a stored flag)', () => {
  it('reads auto-merge as true', () => {
    expect(autoMergeFromLabels([AUTO_MERGE_LABEL])).toBe(true);
  });
  it('reads hold-for-uat as false', () => {
    expect(autoMergeFromLabels([HOLD_FOR_UAT_LABEL])).toBe(false);
  });
  it('is undefined when neither label is present', () => {
    expect(autoMergeFromLabels(['in-review'])).toBeUndefined();
  });
});

describe('auto-merge eligibility', () => {
  it('exports blocker labels as a readonly tuple', () => {
    expect(BLOCKER_LABELS).toEqual(['needs-design', 'needs-discussion', 'do-not-merge']);
  });

  it('is eligible when the PR is approved, green, and mergeable', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts()))).resolves.toEqual({ eligible: true });
  });

  it('is not eligible in a verification.tests: ci project whose test job was skipped (#4021)', async () => {
    const skipped = readyFacts({ testChecks: 'green', testJobSucceeded: false });
    const result = await isAutoMergeEligible('PAN-1486', { ...deps(skipped), ciTestsRequired: () => true });
    expect(result).toEqual({
      eligible: false,
      reason: 'the CI test job was skipped on PR HEAD abc1234 (verification.tests: ci)',
    });
  });

  it('rejects an unapproved PR without looking at labels', async () => {
    const d = deps(readyFacts({ approved: false, approvedAtHead: undefined, reviewDecision: 'REVIEW_REQUIRED' }));
    await expect(isAutoMergeEligible('PAN-1486', d))
      .resolves.toEqual({ eligible: false, reason: expect.stringContaining('PR is not approved at PR HEAD abc1234') });
    expect(d.getIssueLabels).not.toHaveBeenCalled();
  });

  it('rejects an approval that does not name the PR head (#3983)', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ approvedAtHead: false }))))
      .resolves.toEqual({ eligible: false, reason: expect.stringContaining('PR is not approved at PR HEAD abc1234') });
  });

  it('accepts a GitHub review approving the exact head (#3983)', async () => {
    const d = { ...deps(readyFacts({ approved: false, approvedAtHead: undefined, reviewDecision: null })),
      readReviews: vi.fn(async () => ({ headRefOid: 'abc1234', reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'OWNER', commit: { oid: 'abc1234' } }] })) };
    await expect(isAutoMergeEligible('PAN-1486', d)).resolves.toEqual(expect.objectContaining({ eligible: true }));
    expect(d.readReviews).toHaveBeenCalledWith('eltmon/overdeck', 1486);
  });

  it('rejects a PR whose latest review requested changes', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({
      approved: false, changesRequested: true, reviewDecision: 'CHANGES_REQUESTED',
    })))).resolves.toEqual({ eligible: false, reason: 'latest review requested changes' });
  });

  it('rejects failing checks and pending checks by name', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ checks: 'red' }))))
      .resolves.toEqual({ eligible: false, reason: 'CI checks failing on PR HEAD abc1234' });
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ checks: 'pending' }))))
      .resolves.toEqual({ eligible: false, reason: 'CI checks still pending on PR HEAD abc1234' });
  });

  it('rejects a draft, a closed PR, and an already-merged PR', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ draft: true }))))
      .resolves.toEqual({ eligible: false, reason: 'PR is a draft' });
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ open: false, closed: true }))))
      .resolves.toEqual({ eligible: false, reason: 'PR is closed' });
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ open: false, merged: true }))))
      .resolves.toEqual({ eligible: false, reason: 'PR is already merged' });
  });

  it('rejects an unmergeable PR with the forge state in the reason', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts({ mergeable: false, mergeableState: 'conflicting' }))))
      .resolves.toEqual({ eligible: false, reason: 'PR is not mergeable (state=conflicting)' });
  });

  it('holds when the issue has no PR at all', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(emptyPrFacts('PAN-1486'))))
      .resolves.toEqual({ eligible: false, reason: 'no pull request for this issue' });
  });

  it('holds when the forge lookup itself failed', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(emptyPrFacts('PAN-1486', 'gh pr view failed: boom'))))
      .resolves.toEqual({ eligible: false, reason: 'gh pr view failed: boom' });
  });

  it.each(BLOCKER_LABELS)('rejects issues carrying the %s label', async (label) => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts(), [label])))
      .resolves.toEqual({ eligible: false, reason: `issue carries blocker label: ${label}` });
  });

  it('holds for UAT when the issue carries hold-for-uat', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts(), [HOLD_FOR_UAT_LABEL])))
      .resolves.toEqual({ eligible: false, reason: 'held for UAT (auto-merge toggled off)' });
  });

  it('holds for UAT when the global flag is on and the issue is silent', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts(), [], true)))
      .resolves.toEqual({ eligible: false, reason: 'held for UAT (auto-merge toggled off)' });
  });

  it('auto-merge on the issue overrides the global UAT hold', async () => {
    await expect(isAutoMergeEligible('PAN-1486', deps(readyFacts(), [AUTO_MERGE_LABEL], true)))
      .resolves.toEqual({ eligible: true });
  });

  it('the per-project default decides when the issue is silent', async () => {
    const d = { ...deps(readyFacts(), [], false), getProjectDefault: vi.fn(() => 'hold' as const) };
    await expect(isAutoMergeEligible('PAN-1486', d))
      .resolves.toEqual({ eligible: false, reason: 'held for UAT (auto-merge toggled off)' });
  });

  it('blocks a normal-priority PR while the merge train is on: it waits for the batch (PAN-4753 D4)', async () => {
    await expect(isAutoMergeEligible('PAN-1486', { ...deps(readyFacts()), isTrainOn: () => true }))
      .resolves.toEqual({ eligible: false, reason: 'the merge train batches this PR; it merges with the next batch' });
  });

  it('keeps a critical PR eligible while the merge train is on (PAN-4753 D4)', async () => {
    await expect(isAutoMergeEligible('PAN-1486', { ...deps(readyFacts(), ['critical']), isTrainOn: () => true }))
      .resolves.toEqual({ eligible: true });
  });

  it('accepts a mergeable, approved GitLab MR', async () => {
    const facts = readyFacts({
      issueId: 'MIN-831',
      forge: 'gitlab',
      url: 'https://gitlab.com/eltmon/mind-your-now/-/merge_requests/62',
      number: 62,
    });
    await expect(isAutoMergeEligible('MIN-831', deps(facts))).resolves.toEqual({ eligible: true });
  });
});

describe('auto-merge eligibility when labels cannot be read (PAN-6070 review)', () => {
  it('holds instead of treating the labels as empty', async () => {
    const d = { ...deps(readyFacts()), getIssueLabels: vi.fn(async () => { throw new Error('tracker down'); }) };
    await expect(isAutoMergeEligible('PAN-1486', d)).resolves.toEqual({
      eligible: false,
      reason: "held: PAN-1486's labels could not be read (tracker down), so a hold-for-uat or blocker label cannot be ruled out",
    });
  });
});

describe('auto-merge eligibility with an injected readiness (PAN-6070: a polyrepo merge set)', () => {
  it('uses the readiness reason and never reads single-PR facts', async () => {
    const d = { ...deps(readyFacts()), readiness: vi.fn(async () => ({ ready: false, reason: 'x' })) };
    await expect(isAutoMergeEligible('MIN-1200', d)).resolves.toEqual({ eligible: false, reason: 'x' });
    expect(d.getFacts).not.toHaveBeenCalled();
    expect(d.readReviews).not.toHaveBeenCalled();
    expect(d.getIssueLabels).not.toHaveBeenCalled();
  });

  it('still refuses a ready merge set whose issue carries a blocker label', async () => {
    const d = { ...deps(readyFacts(), ['do-not-merge']), readiness: vi.fn(async () => ({ ready: true })) };
    await expect(isAutoMergeEligible('MIN-1200', d))
      .resolves.toEqual({ eligible: false, reason: 'issue carries blocker label: do-not-merge' });
    expect(d.getFacts).not.toHaveBeenCalled();
  });

  it('still holds a ready merge set for UAT', async () => {
    const d = { ...deps(readyFacts(), [HOLD_FOR_UAT_LABEL]), readiness: async () => ({ ready: true }) };
    await expect(isAutoMergeEligible('MIN-1200', d))
      .resolves.toEqual({ eligible: false, reason: 'held for UAT (auto-merge toggled off)' });
  });

  it('is eligible when the merge set is ready and no policy holds it', async () => {
    const d = { ...deps(readyFacts()), readiness: async () => ({ ready: true }) };
    await expect(isAutoMergeEligible('MIN-1200', d)).resolves.toEqual({ eligible: true });
  });
});

describe('issueHoldsForUat (review of #3993: the per-issue tier the merge train must honor)', () => {
  it('a hold-for-uat label holds an issue in an auto project', async () => {
    await expect(issueHoldsForUat('PAN-1', { auto_merge_default: 'auto' }, false, {
      getIssueLabels: async () => [HOLD_FOR_UAT_LABEL],
    })).resolves.toBe(true);
  });

  it('an auto-merge label releases an issue in a held project', async () => {
    await expect(issueHoldsForUat('PAN-1', { auto_merge_default: 'hold' }, true, {
      getIssueLabels: async () => [AUTO_MERGE_LABEL],
    })).resolves.toBe(false);
  });

  it('with no label, follows the project default, then the global flag', async () => {
    const noLabels = { getIssueLabels: async () => [] };
    await expect(issueHoldsForUat('PAN-1', { auto_merge_default: 'hold' }, false, noLabels)).resolves.toBe(true);
    await expect(issueHoldsForUat('PAN-1', {}, true, noLabels)).resolves.toBe(true);
    await expect(issueHoldsForUat('PAN-1', {}, false, noLabels)).resolves.toBe(false);
  });

  it('a label read failure falls back to the project and global tiers', async () => {
    const failing = { getIssueLabels: async () => { throw new Error('gh: rate limited'); } };
    await expect(issueHoldsForUat('PAN-1', { auto_merge_default: 'hold' }, false, failing)).resolves.toBe(true);
    await expect(issueHoldsForUat('PAN-1', { auto_merge_default: 'auto' }, true, failing)).resolves.toBe(false);
  });

  it('strict: a label read failure throws instead of guessing (the #4036 merge gate)', async () => {
    const failing = { getIssueLabels: async () => { throw new Error('gh: rate limited'); }, strict: true };
    await expect(issueHoldsForUat('PAN-1', { auto_merge_default: 'auto' }, false, failing)).rejects.toThrow('rate limited');
  });
});

describe('issueWaitsForBatch (PAN-4753: the roll leaves batch-waiting features alone)', () => {
  const base = {
    getIssueLabels: async () => [] as string[],
    getProjectDefault: () => undefined,
    isGlobalUatRequired: () => false,
    isTrainOn: () => true,
    droppedFromBatch: () => false,
  };

  it('is true for a normal-priority feature while the train is on', async () => {
    await expect(issueWaitsForBatch('PAN-1', base)).resolves.toBe(true);
  });

  it('is false with the train off, for high priority, for a held feature, and for a dropped one', async () => {
    await expect(issueWaitsForBatch('PAN-1', { ...base, isTrainOn: () => false })).resolves.toBe(false);
    await expect(issueWaitsForBatch('PAN-1', { ...base, getIssueLabels: async () => ['critical'] })).resolves.toBe(false);
    await expect(issueWaitsForBatch('PAN-1', { ...base, getIssueLabels: async () => ['hold-for-uat'] })).resolves.toBe(false);
    await expect(issueWaitsForBatch('PAN-1', { ...base, droppedFromBatch: () => true })).resolves.toBe(false);
  });

  it('is false when the labels cannot be read, so the roll keeps rebasing', async () => {
    await expect(issueWaitsForBatch('PAN-1', { ...base, getIssueLabels: async () => { throw new Error('tracker down'); } })).resolves.toBe(false);
  });
});

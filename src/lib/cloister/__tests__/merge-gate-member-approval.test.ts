/**
 * PAN-5794: `evaluateMemberPrApprovalAtHead` records the gate's approval
 * answer for one polyrepo GitHub member PR, read by its URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MERGEABILITY_REREAD_MS, evaluateMemberPrApprovalAtHead } from '../merge-gate.js';
import {
  cachedApprovalAtHead,
  emptyPrFacts,
  resetApprovalAtHeadCache,
  type GitHubReviewsAtHead,
  type PrFacts,
} from '../pr-facts.js';

const HEAD = 'cccc333300000000000000000000000000000000';
const URL = 'https://github.com/mindyournow/myn-skills/pull/4';

function memberFacts(overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts('MIN-5'),
    forge: 'github',
    url: URL,
    number: 4,
    exists: true,
    open: true,
    draft: false,
    headSha: HEAD,
    reviewDecision: 'APPROVED',
    approved: true,
    approvedAtHead: false,
    changesRequested: false,
    mergeable: true,
    checks: 'green',
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  resetApprovalAtHeadCache();
  vi.useRealTimers();
});

describe('evaluateMemberPrApprovalAtHead', () => {
  it('records an approval proven by a trusted review at the member head', async () => {
    const readFacts = vi.fn(async () => memberFacts());
    const readReviews = vi.fn(async (): Promise<GitHubReviewsAtHead> => ({
      headRefOid: HEAD,
      reviews: [{ state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'MEMBER', commit: { oid: HEAD } }],
    }));

    await evaluateMemberPrApprovalAtHead('MIN-5', URL, { readFacts, readReviews });

    expect(cachedApprovalAtHead('MIN-5', HEAD)).toBe(true);
    expect(readReviews).toHaveBeenCalledWith('mindyournow/myn-skills', 4);
  });

  it('records a refusal when no trusted review names the head', async () => {
    const readFacts = vi.fn(async () => memberFacts());
    const readReviews = vi.fn(async (): Promise<GitHubReviewsAtHead> => ({ headRefOid: HEAD, reviews: [] }));

    await evaluateMemberPrApprovalAtHead('MIN-5', URL, { readFacts, readReviews });

    expect(cachedApprovalAtHead('MIN-5', HEAD)).toBe(false);
  });

  it('rereads once when only mergeability is pending', async () => {
    const readFacts = vi.fn()
      .mockResolvedValueOnce(memberFacts({ mergeable: null }))
      .mockResolvedValueOnce(memberFacts({ mergeable: true, approvedAtHead: true }));
    const readReviews = vi.fn(async (): Promise<GitHubReviewsAtHead> => ({ headRefOid: HEAD, reviews: [] }));

    const resultPromise = evaluateMemberPrApprovalAtHead('MIN-5', URL, { readFacts, readReviews });
    await vi.advanceTimersByTimeAsync(MERGEABILITY_REREAD_MS);
    await resultPromise;

    expect(readFacts).toHaveBeenCalledTimes(2);
    expect(cachedApprovalAtHead('MIN-5', HEAD)).toBe(true);
  });

  it('records nothing and never throws for a failed read', async () => {
    const failed = emptyPrFacts('MIN-5', 'gh pr view failed');
    const resolvedWithError = await evaluateMemberPrApprovalAtHead('MIN-5', URL, { readFacts: async () => failed });
    expect(resolvedWithError.error).toBe('gh pr view failed');
    expect(cachedApprovalAtHead('MIN-5', HEAD)).toBeUndefined();

    const thrown = await evaluateMemberPrApprovalAtHead('MIN-5', URL, {
      readFacts: async () => { throw new Error('network outage'); },
    });
    expect(thrown.error).toContain('network outage');
    expect(cachedApprovalAtHead('MIN-5', HEAD)).toBeUndefined();
  });
});

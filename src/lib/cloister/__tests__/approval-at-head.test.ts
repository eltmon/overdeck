/**
 * #4066 review: the merge gate's approval answers, per head, that the board's
 * derived `ready` reads instead of the forge's `reviewDecision`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  GATE_ANSWER_REFRESH_AFTER_MS,
  GATE_ANSWER_TTL_MS,
  approvalAtHeadNeedsRefresh,
  approvalProvenAtHead,
  cachedApprovalAtHead,
  onApprovalAtHeadChanged,
  recordApprovalAtHead,
  recordReadApprovalAtHead,
  resetApprovalAtHeadCache,
} from '../approval-at-head.js';
import { emptyPrFacts, evaluateMergeReadiness, type PrFacts } from '../pr-facts.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function facts(overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    ...emptyPrFacts('PAN-1'),
    forge: 'github',
    exists: true,
    open: true,
    headSha: HEAD,
    approved: true,
    approvedAtHead: true,
    checks: 'green',
    mergeable: true,
    ...overrides,
  };
}

afterEach(() => {
  resetApprovalAtHeadCache();
  vi.useRealTimers();
});

describe('approvalProvenAtHead', () => {
  it('is the approval half of the merge gate', () => {
    expect(approvalProvenAtHead(facts())).toBe(true);
    // A reviewDecision APPROVED the gate never proved at this head.
    expect(approvalProvenAtHead(facts({ approvedAtHead: undefined }))).toBe(false);
    expect(approvalProvenAtHead(facts({ changesRequested: true }))).toBe(false);
    expect(approvalProvenAtHead(facts({ forge: 'gitlab', approvedAtHead: undefined }))).toBe(true);
    expect(approvalProvenAtHead(facts({ forge: 'gitlab', approved: false }))).toBe(false);
  });

  it('agrees with evaluateMergeReadiness under the gate policy', () => {
    for (const variant of [facts(), facts({ approvedAtHead: undefined }), facts({ forge: 'gitlab', approved: false })]) {
      expect(evaluateMergeReadiness(variant, { requireApprovalAtHead: true }).ready).toBe(approvalProvenAtHead(variant));
    }
  });
});

describe('cachedApprovalAtHead', () => {
  it('answers for the head the gate judged, and nothing else', () => {
    recordApprovalAtHead(facts());
    expect(cachedApprovalAtHead('pan-1', HEAD)).toBe(true);
    expect(cachedApprovalAtHead('PAN-1', HEAD.slice(0, 12))).toBe(true);
    expect(cachedApprovalAtHead('PAN-1', OTHER)).toBeUndefined();
    expect(cachedApprovalAtHead('PAN-2', HEAD)).toBeUndefined();
    expect(cachedApprovalAtHead('PAN-1', null)).toBeUndefined();
  });

  it('records a refusal as false, and never records a failed read', () => {
    recordApprovalAtHead(facts({ approvedAtHead: undefined }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(false);
    resetApprovalAtHeadCache();
    recordApprovalAtHead(facts({ error: 'gh: rate limited' }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBeUndefined();
  });

  it('expires, so a stale answer never derives ready', () => {
    vi.useFakeTimers();
    recordApprovalAtHead(facts());
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBeUndefined();
  });

  it("takes a read's marker proof at the head, but never a read's refusal", () => {
    recordReadApprovalAtHead(facts());
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(true);
    resetApprovalAtHeadCache();
    recordReadApprovalAtHead(facts({ approvedAtHead: undefined }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBeUndefined();
  });

  it("prefers the gate's own answer over a read's proof", () => {
    recordReadApprovalAtHead(facts());
    recordApprovalAtHead(facts({ changesRequested: true }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(false);
  });
});

describe('onApprovalAtHeadChanged', () => {
  it('fires when the answer or the head changes, not on a repeat', () => {
    const listener = vi.fn();
    const unsubscribe = onApprovalAtHeadChanged(listener);
    recordApprovalAtHead(facts());
    recordApprovalAtHead(facts());
    recordApprovalAtHead(facts({ headSha: OTHER }));
    recordApprovalAtHead(facts({ headSha: OTHER, approvedAtHead: undefined }));
    unsubscribe();
    recordApprovalAtHead(facts());
    expect(listener.mock.calls).toEqual([['PAN-1'], ['PAN-1'], ['PAN-1']]);
  });

  it('fires when the same answer replaces an expired one', () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const unsubscribe = onApprovalAtHeadChanged(listener);
    recordApprovalAtHead(facts());
    vi.advanceTimersByTime(5 * 60_000 + 1);
    // The expired answer read as unknown; the same answer restores it.
    recordApprovalAtHead(facts());
    unsubscribe();
    expect(listener.mock.calls).toEqual([['PAN-1'], ['PAN-1']]);
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(true);
  });

  it("fires when a read's proof is added or replaces an expired one, not on a repeat or a refusal", () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const unsubscribe = onApprovalAtHeadChanged(listener);
    recordReadApprovalAtHead(facts({ approvedAtHead: undefined }));
    expect(listener).not.toHaveBeenCalled();
    recordReadApprovalAtHead(facts());
    recordReadApprovalAtHead(facts());
    vi.advanceTimersByTime(60_000 + 1);
    recordReadApprovalAtHead(facts());
    recordReadApprovalAtHead(facts({ headSha: OTHER }));
    unsubscribe();
    expect(listener.mock.calls).toEqual([['PAN-1'], ['PAN-1'], ['PAN-1']]);
  });
});

describe('approvalAtHeadNeedsRefresh (PAN-4597)', () => {
  it('asks again before the answer expires, for a new head, and when nothing was judged', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-24T08:00:00.000Z'));
    expect(GATE_ANSWER_REFRESH_AFTER_MS).toBeLessThan(GATE_ANSWER_TTL_MS);
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD)).toBe(true);
    expect(approvalAtHeadNeedsRefresh('PAN-1', null)).toBe(false);

    recordApprovalAtHead(facts());
    expect(approvalAtHeadNeedsRefresh('pan-1', HEAD)).toBe(false);
    expect(approvalAtHeadNeedsRefresh('PAN-1', OTHER)).toBe(true);

    vi.advanceTimersByTime(GATE_ANSWER_REFRESH_AFTER_MS);
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD)).toBe(true);
    // Still unexpired, so the board keeps reading ready while the refresh runs.
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(true);
  });

  it('a read proof alone does not count as a fresh gate answer', () => {
    recordReadApprovalAtHead(facts());
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(true);
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD)).toBe(true);
  });
});

describe('answers per PR (PAN-5794)', () => {
  const URL_A = 'https://github.com/eltmon/overdeck/pull/1';
  const URL_B = 'https://github.com/eltmon/myn-skills/pull/2';

  it('ac1: a second PR of the same issue never evicts the first PR\'s answer', () => {
    recordApprovalAtHead(facts({ url: URL_A, headSha: HEAD }));
    recordApprovalAtHead(facts({ url: URL_B, headSha: OTHER }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(true);
    expect(cachedApprovalAtHead('PAN-1', OTHER)).toBe(true);
  });

  it('ac2: recording the same PR again at a new head drops its old-head answer', () => {
    recordApprovalAtHead(facts({ url: URL_A, headSha: HEAD }));
    recordApprovalAtHead(facts({ url: URL_A, headSha: OTHER }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBeUndefined();
    expect(cachedApprovalAtHead('PAN-1', OTHER)).toBe(true);
  });

  it('ac3: needsRefresh is false for each PR at its own fresh head, true once stale', () => {
    vi.useFakeTimers();
    recordApprovalAtHead(facts({ url: URL_A, headSha: HEAD }));
    recordApprovalAtHead(facts({ url: URL_B, headSha: OTHER }));
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD)).toBe(false);
    expect(approvalAtHeadNeedsRefresh('PAN-1', OTHER)).toBe(false);
    vi.advanceTimersByTime(GATE_ANSWER_REFRESH_AFTER_MS);
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD)).toBe(true);
    expect(approvalAtHeadNeedsRefresh('PAN-1', OTHER)).toBe(true);
  });

  it('ac5: when two PRs answer the same head, the newest answer wins', () => {
    vi.useFakeTimers();
    recordApprovalAtHead(facts({ url: URL_A, headSha: HEAD, approvedAtHead: true }));
    vi.advanceTimersByTime(1000);
    recordApprovalAtHead(facts({ url: URL_B, headSha: HEAD, approvedAtHead: undefined }));
    expect(cachedApprovalAtHead('PAN-1', HEAD)).toBe(false);
  });

  // #6832: member repos forked from one another can have PRs at the same commit.
  it('answers for one PR when asked by its URL, though another PR shares the head', () => {
    recordApprovalAtHead(facts({ url: URL_A, headSha: HEAD, approvedAtHead: true }));

    expect(cachedApprovalAtHead('PAN-1', HEAD, URL_A.toUpperCase())).toBe(true);
    expect(cachedApprovalAtHead('PAN-1', HEAD, URL_B)).toBeUndefined();
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD, URL_A)).toBe(false);
    expect(approvalAtHeadNeedsRefresh('PAN-1', HEAD, URL_B)).toBe(true);
  });

  it('a read proof of one PR does not answer for another at the same head', () => {
    recordReadApprovalAtHead(facts({ url: URL_A, headSha: HEAD, approvedAtHead: true }));

    expect(cachedApprovalAtHead('PAN-1', HEAD, URL_A)).toBe(true);
    expect(cachedApprovalAtHead('PAN-1', HEAD, URL_B)).toBeUndefined();
  });
});

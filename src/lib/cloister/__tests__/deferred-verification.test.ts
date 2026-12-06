/**
 * PAN-5760: a verification whose gate container was down is a deferral, and
 * deferrals are retried a bounded number of times at one head. The journals
 * here interleave the retry's own entries (`review.requested`,
 * `verification.started`, `stack.*`) the way production writes them, so the
 * bound is reached in the shape it is reached live.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  notifyPipeline: vi.fn(),
  surfaceIssueFeedbackNeedsYou: vi.fn(async () => {}),
}));

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../feedback-target.js', () => ({ surfaceIssueFeedbackNeedsYou: mocks.surfaceIssueFeedbackNeedsYou }));

const { appendPipelineEntry, readPipelineJournal } = await import('../pipeline-journal.js');
const {
  consecutiveVerificationDeferrals,
  deferredVerificationRetryReason,
  openVerificationDeferral,
  recordVerificationDeferral,
  VERIFICATION_DEFERRAL_CAP,
  verificationDeferralNeedsEscalation,
  verificationDeferralNeedsYou,
  verificationDeferralNeedsYouReason,
} = await import('../deferred-verification.js');

let workspace: string;

function entry(type: string, data?: Record<string, unknown>, source?: string): void {
  appendPipelineEntry(workspace, { type: type as never, issueId: 'MIN-1161', ...(source ? { source } : {}), ...(data ? { data } : {}) });
}

/** One retry round as production journals it, ending in a deferral at `head`. */
function deferredRound(head: string, source = 'request-review'): void {
  entry('review.requested', undefined, 'deacon-lite');
  entry('verification.started', { head }, source);
  entry('stack.restored', { containers: ['myn-feature-min-1161-api-1'] });
  entry('verification.deferred', { failedCheck: 'api-build', reason: 'container is not running', head }, source);
  entry('stack.reclaimed', { containers: ['myn-feature-min-1161-api-1'], reason: 'idle' });
}

beforeEach(() => {
  vi.clearAllMocks();
  workspace = mkdtempSync(join(tmpdir(), 'deferred-verification-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('consecutiveVerificationDeferrals', () => {
  it('counts deferrals at one head across the retry entries between them', () => {
    deferredRound('abc12345');
    deferredRound('abc12345');
    deferredRound('abc12345');
    expect(consecutiveVerificationDeferrals(readPipelineJournal(workspace))).toBe(3);
  });

  it('starts over after a verdict: deferred, failed, deferred counts one', () => {
    deferredRound('abc12345');
    entry('verification.failed', { failedCheck: 'typecheck', cycleCount: 1 });
    deferredRound('abc12345');
    expect(consecutiveVerificationDeferrals(readPipelineJournal(workspace))).toBe(1);
  });

  it('starts over on a new head', () => {
    deferredRound('abc12345');
    deferredRound('abc12345');
    deferredRound('def67890');
    expect(consecutiveVerificationDeferrals(readPipelineJournal(workspace))).toBe(1);
  });

  it('skips merge-door deferrals: they are not part of the review retry run', () => {
    deferredRound('abc12345');
    deferredRound('abc12345', 'merge-verify');
    deferredRound('abc12345');
    expect(consecutiveVerificationDeferrals(readPipelineJournal(workspace))).toBe(2);
  });

  it('is zero when the newest verification outcome is not a deferral', () => {
    deferredRound('abc12345');
    entry('verification.passed', { head: 'abc12345' });
    expect(consecutiveVerificationDeferrals(readPipelineJournal(workspace))).toBe(0);
  });
});

describe('recordVerificationDeferral', () => {
  const input = () => ({
    issueId: 'min-1161', workspacePath: workspace, source: 'request-review',
    failedCheck: 'api-build', reason: 'container is not running', head: 'abc12345',
  });

  it('journals the deferral and returns the count, but raises nothing: the worker has no activity store (PAN-5762)', async () => {
    for (let round = 1; round <= VERIFICATION_DEFERRAL_CAP + 1; round += 1) {
      entry('review.requested', undefined, 'deacon-lite');
      entry('verification.started', { head: 'abc12345' }, 'request-review');
      expect(await recordVerificationDeferral(input())).toBe(round);
    }
    expect(mocks.surfaceIssueFeedbackNeedsYou).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace).at(-1)).toMatchObject({
      type: 'verification.deferred',
      issueId: 'MIN-1161',
      source: 'request-review',
      data: { failedCheck: 'api-build', reason: 'container is not running', head: 'abc12345' },
    });
  });
});

describe('deferredVerificationRetryReason', () => {
  function lastEntry() {
    const entries = readPipelineJournal(workspace);
    return { entries, last: entries.filter((e) => !e.type.startsWith('stack.')).at(-1)! };
  }

  it('retries a review-door deferral below the cap', () => {
    deferredRound('abc12345');
    const { entries, last } = lastEntry();
    expect(deferredVerificationRetryReason(entries, last)).toContain('deferral 1/3');
  });

  it('stops at the cap', () => {
    deferredRound('abc12345');
    deferredRound('abc12345');
    deferredRound('abc12345');
    const { entries, last } = lastEntry();
    expect(deferredVerificationRetryReason(entries, last)).toBeNull();
  });

  it('never retries a merge-door deferral', () => {
    deferredRound('abc12345', 'merge-verify');
    const { entries, last } = lastEntry();
    expect(deferredVerificationRetryReason(entries, last)).toBeNull();
  });
});

describe('the open deferral and its escalation (PAN-5762)', () => {
  /** Escalate the newest deferral, as deacon-lite does: the entry names it by `deferredAt`. */
  function escalate(cause: string, extra: Record<string, unknown> = {}): void {
    const deferredAt = readPipelineJournal(workspace).filter((e) => e.type === 'verification.deferred').at(-1)?.at;
    entry('verification.deferral-escalated', { cause, deferrals: 3, failedCheck: 'api-build', head: 'abc12345', deferredAt, ...extra }, 'deacon-lite');
  }

  it('is open until a newer verification run or an abort supersedes it', () => {
    deferredRound('abc12345');
    expect(openVerificationDeferral(readPipelineJournal(workspace))).toMatchObject({ count: 1, mergeDoor: false, escalation: null });
    entry('review.requested', undefined, 'deacon-lite');
    expect(openVerificationDeferral(readPipelineJournal(workspace))).not.toBeNull();
    entry('verification.started', { head: 'abc12345' }, 'request-review');
    expect(openVerificationDeferral(readPipelineJournal(workspace))).toBeNull();
    deferredRound('abc12345');
    entry('review.aborted');
    expect(openVerificationDeferral(readPipelineJournal(workspace))).toBeNull();
  });

  it('needs you at the cap, and needs escalation until it is escalated', () => {
    deferredRound('abc12345');
    deferredRound('abc12345');
    expect(verificationDeferralNeedsYou(readPipelineJournal(workspace))).toBe(false);
    deferredRound('abc12345');
    const entries = readPipelineJournal(workspace);
    expect(verificationDeferralNeedsYou(entries)).toBe(true);
    expect(verificationDeferralNeedsEscalation(openVerificationDeferral(entries))).toBe(true);
    escalate('cap');
    const escalated = readPipelineJournal(workspace);
    expect(verificationDeferralNeedsYou(escalated)).toBe(true);
    expect(verificationDeferralNeedsEscalation(openVerificationDeferral(escalated))).toBe(false);
  });

  it('a 4th deferral at the same head is a new deferral: it needs a new escalation', () => {
    for (let round = 0; round < VERIFICATION_DEFERRAL_CAP; round += 1) deferredRound('abc12345');
    escalate('cap');
    deferredRound('abc12345');
    const open = openVerificationDeferral(readPipelineJournal(workspace));
    expect(open).toMatchObject({ count: 4, escalation: null });
    expect(verificationDeferralNeedsEscalation(open)).toBe(true);
  });

  it('a refused-retry escalation needs you below the cap', () => {
    deferredRound('abc12345');
    escalate('retry-refused', { deferrals: 1, refusal: 'Circuit breaker triggered' });
    const entries = readPipelineJournal(workspace);
    expect(verificationDeferralNeedsYou(entries)).toBe(true);
    const reason = verificationDeferralNeedsYouReason('MIN-1161', openVerificationDeferral(entries)!.escalation!);
    expect(reason).toContain('cannot be retried: Circuit breaker triggered');
  });

  it('ignores an escalation that names an earlier deferral, even when it lands after a newer one (race)', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse('2026-11-30T10:00:00.000Z'));
      deferredRound('abc12345');
      const first = readPipelineJournal(workspace).filter((e) => e.type === 'verification.deferred').at(-1)!.at;
      vi.setSystemTime(Date.parse('2026-11-30T11:00:00.000Z'));
      deferredRound('abc12345');
      vi.setSystemTime(Date.parse('2026-11-30T11:00:05.000Z'));
      entry('verification.deferral-escalated', { cause: 'cap', deferrals: 1, deferredAt: first }, 'deacon-lite');
      const open = openVerificationDeferral(readPipelineJournal(workspace));
      expect(open).toMatchObject({ count: 2, escalation: null });
      expect(verificationDeferralNeedsYou(readPipelineJournal(workspace))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a merge-door deferral never needs you or escalation', () => {
    for (let round = 0; round < VERIFICATION_DEFERRAL_CAP; round += 1) deferredRound('abc12345', 'merge-verify');
    const entries = readPipelineJournal(workspace);
    expect(verificationDeferralNeedsYou(entries)).toBe(false);
    expect(verificationDeferralNeedsEscalation(openVerificationDeferral(entries))).toBe(false);
  });

  it('a new head clears it', () => {
    for (let round = 0; round < VERIFICATION_DEFERRAL_CAP; round += 1) deferredRound('abc12345');
    escalate('cap');
    deferredRound('def67890');
    expect(verificationDeferralNeedsYou(readPipelineJournal(workspace))).toBe(false);
  });
});

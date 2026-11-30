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
  recordVerificationDeferral,
  VERIFICATION_DEFERRAL_CAP,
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

  it('journals the deferral and raises needs-you only on the deferral that reaches the cap', async () => {
    for (let round = 1; round <= VERIFICATION_DEFERRAL_CAP + 1; round += 1) {
      entry('review.requested', undefined, 'deacon-lite');
      entry('verification.started', { head: 'abc12345' }, 'request-review');
      const count = await recordVerificationDeferral(input());
      expect(count).toBe(round);
      expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledTimes(round >= VERIFICATION_DEFERRAL_CAP ? 1 : 0);
    }
    expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledWith(
      'MIN-1161',
      expect.stringContaining('the stack for MIN-1161 will not start'),
      expect.objectContaining({ deferrals: VERIFICATION_DEFERRAL_CAP, head: 'abc12345' }),
    );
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

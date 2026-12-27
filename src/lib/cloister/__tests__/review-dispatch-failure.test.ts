/**
 * PAN-4506. A review kickoff the terminal backend rejected outright never
 * started — there is no reviewer to recover, so this records the fact and
 * tells the operator directly instead of letting the stall detector
 * re-dispatch the same doomed text forever.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { feedSentence } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';

const surfaceIssueFeedbackNeedsYouMock = vi.fn(async () => undefined);
vi.mock('../feedback-target.js', () => ({
  surfaceIssueFeedbackNeedsYou: surfaceIssueFeedbackNeedsYouMock,
}));

const { askingForge, ForgeNoAnswerError, recordReviewDispatchFailure, recordReviewPipelineFailure, thenRequestReview } = await import('../review-dispatch-failure.js');
const { appendPipelineEntry, readPipelineJournal } = await import('../pipeline-journal.js');

let workspace: string;

beforeEach(() => {
  surfaceIssueFeedbackNeedsYouMock.mockClear();
  surfaceIssueFeedbackNeedsYouMock.mockResolvedValue(undefined);
  workspace = mkdtempSync(join(tmpdir(), 'review-dispatch-failure-'));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('recordReviewDispatchFailure', () => {
  it('journals a review.dispatch-failed entry with the uppercased issueId and the error', async () => {
    await recordReviewDispatchFailure({
      issueId: 'pan-4383',
      workspace,
      reviewer: 'agent-pan-4383-review',
      error: 'invalid_request: unexpected end of hex escape at line 1 column 4021',
    });

    const entries = readPipelineJournal(workspace);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: 'review.dispatch-failed',
      issueId: 'PAN-4383',
      source: 'review-agent',
      data: {
        reviewer: 'agent-pan-4383-review',
        error: 'invalid_request: unexpected end of hex escape at line 1 column 4021',
      },
    });
  });

  it('surfaces a needs-you with a reason containing the error, exactly once', async () => {
    await recordReviewDispatchFailure({
      issueId: 'pan-4383',
      workspace,
      reviewer: 'agent-pan-4383-review',
      error: 'invalid_request: x',
    });

    expect(surfaceIssueFeedbackNeedsYouMock).toHaveBeenCalledTimes(1);
    expect(surfaceIssueFeedbackNeedsYouMock).toHaveBeenCalledWith(
      'PAN-4383',
      'review kickoff rejected: invalid_request: x. Request the review again on the issue page, or run pan review request PAN-4383.',
      expect.anything(),
    );
  });

  it('never lets a long error push the next step out of the feed row (PAN-7478)', () => {
    const row = feedSentence(thenRequestReview(`PAN-1: ${'x'.repeat(900)}`, 'PAN-1'), 'PAN-1');
    expect(row).toMatch(/x… Request the review again on the issue page, or run pan review request PAN-1\.$/);
  });

  it('never throws, even when surfaceIssueFeedbackNeedsYou rejects', async () => {
    surfaceIssueFeedbackNeedsYouMock.mockRejectedValueOnce(new Error('activity logger down'));

    await expect(recordReviewDispatchFailure({
      issueId: 'pan-4383',
      workspace,
      reviewer: 'agent-pan-4383-review',
      error: 'invalid_request: x',
    })).resolves.toBeUndefined();
  });
});

describe('a forge that does not answer (PAN-7593)', () => {
  const failing = (error: unknown) => askingForge(async () => { throw error; }).catch((caught: unknown) => caught);

  it.each([
    'gh pr view feature/x failed: error connecting to api.github.com',
    "fatal: unable to access 'https://github.com/acme/app/': Could not resolve host: github.com",
    'gh pr create failed: HTTP 502: Bad Gateway',
    'GraphQL: API rate limit exceeded',
  ])('is told from a refusal: %s', async (message) => {
    expect(await failing(new Error(message))).toBeInstanceOf(ForgeNoAnswerError);
  });

  it.each([
    'gh pr create failed: GraphQL: No commits between main and feature/x (createPullRequest)',
    'gh pr create failed: HTTP 403: Resource not accessible by integration',
    '! [rejected] feature/x -> feature/x (non-fast-forward)',
  ])('and an answer stays what it is: %s', async (message) => {
    const error = new Error(message);
    expect(await failing(error)).toBe(error);
  });

  it('says when Overdeck tries again, and never asks a person', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-27T13:00:00Z'));
    const offline = async (n: number) => {
      recordReviewPipelineFailure('pan-7593', workspace, new ForgeNoAnswerError('error connecting to api.github.com'));
      await eventually(() => expect(readPipelineJournal(workspace)).toHaveLength(n), { advanceFakeTimers: false });
      return readPipelineJournal(workspace).at(-1)!.data;
    };
    try {
      expect(await offline(1)).toMatchObject({ noAnswer: true, nextTryAt: '2026-12-27T13:15:00.000Z' });
      // Asked again at 13:15; the next one comes an hour later.
      vi.setSystemTime(new Date('2026-12-27T13:15:00Z'));
      appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-7593', source: 'deacon-lite' });
      vi.setSystemTime(new Date('2026-12-27T13:19:00Z'));
      expect(await offline(3)).toMatchObject({ nextTryAt: '2026-12-27T14:15:00.000Z' });
      for (let n = 4; n <= 7; n += 1) await offline(n);
      expect(surfaceIssueFeedbackNeedsYouMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

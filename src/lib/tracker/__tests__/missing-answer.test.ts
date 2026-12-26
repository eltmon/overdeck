import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { GitHubApiError } from '../../errors.js';
import { GitHubQuotaPausedError } from '../../github-quota/pause-gate.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { IssueNotFoundError } from '../interface.js';
import { askAgainAt, noAnswerBackoffMs, trackerGaveNoAnswer } from '../missing-answer.js';

const until = Date.UTC(2026, 11, 25, 12, 0);
const paused = new NetworkPausedError('api.github.com', 'offline', until);
const quota = new GitHubQuotaPausedError({ pool: 'pat', bucket: 'rest', kind: 'primary', until: new Date(until).toISOString() } as never);
const wrapped = (cause: unknown) => new GitHubApiError({ operation: 'getIssue', status: 0, message: 'failed', cause });
const rejectionOf = (effect: Effect.Effect<unknown, unknown>) => Effect.runPromise(effect).then(() => null, (error: unknown) => error);

describe('trackerGaveNoAnswer (PAN-7396)', () => {
  it.each([
    ['a paused call', paused],
    ['a paused call below a tracker error', wrapped(paused)],
    ['a quota pause below a retry helper', new Error('gh api graphql failed', { cause: quota })],
    ['a dropped connection below a tracker error', wrapped(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))],
    ['gh without a network', Object.assign(new Error('Command failed'), { code: 1, stderr: 'error connecting to api.github.com' })],
  ])('is true for %s', (_name, error) => {
    expect(trackerGaveNoAnswer(error)).toBe(true);
  });

  it('is true for what an Effect rejects with', async () => {
    expect(trackerGaveNoAnswer(await rejectionOf(Effect.fail(wrapped(paused))))).toBe(true);
    expect(trackerGaveNoAnswer(await rejectionOf(Effect.never.pipe(Effect.timeout('1 millis'))))).toBe(true);
  });

  it.each([
    ['not found', new IssueNotFoundError({ id: 'PAN-1', tracker: 'github' })],
    ['a server error', new Error('graphql failed', { cause: Object.assign(new Error('x'), { stderr: 'gh: Bad gateway (HTTP 502)' }) })],
    ['an error of ours', new Error('Token not found')],
    ['nothing', null],
  ])('is false for %s', (_name, error) => {
    expect(trackerGaveNoAnswer(error)).toBe(false);
  });

  it('finds when to ask again below a wrapper', () => {
    expect(askAgainAt(wrapped(paused))).toBe(until);
    expect(askAgainAt(new Error('x'))).toBeNull();
  });

  it('doubles the wait up to its limit', () => {
    const limits = { firstMs: 30_000, maxMs: 300_000 };
    expect([1, 2, 3, 4, 5, 50].map((failures) => noAnswerBackoffMs(failures, limits, () => 0.5))).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(noAnswerBackoffMs(1, limits, () => 0)).toBe(24_000);
  });
});

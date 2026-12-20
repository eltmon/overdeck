/** PAN-6908: facts are read when the row says something changed, within a request budget. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GitLabMrApprovals, GitLabMrView, PrFacts } from '../../cloister/pr-facts.js';
import { currentGitHubCaller, withGitHubCaller } from '../../github-quota/caller-context.js';
import { GitLabRateLimitedError, isWaitingForGitLab, waitForGitLab } from '../../gitlab-quota/gate.js';
import {
  _resetGitLabMrFactsCacheForTests,
  defaultGitLabMrFactsReader,
  FACTS_REQUESTS_PER_MINUTE,
  type GitLabMrFactsReader,
  readCachedGitLabMrFacts,
  SLOW_REQUESTS_PER_MINUTE,
} from '../gitlab-mr-facts-cache.js';
import { _resetGitLabMrRowsForTests, type GlabMrRow, listOpenRepoMergeRequests } from '../gitlab-mr-rows.js';

const viewGitLabMr = vi.hoisted(() => vi.fn<(path: string, iid: number) => Promise<GitLabMrView>>());
const readGitLabMrApprovals = vi.hoisted(() => vi.fn<(path: string, iid: number) => Promise<GitLabMrApprovals>>());
vi.mock('../../cloister/gitlab-mr-readers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cloister/gitlab-mr-readers.js')>()),
  viewGitLabMr,
  readGitLabMrApprovals,
}));

const REPO = '/facts/api';
const CONFLICT = { detailed_merge_status: 'conflict' };

function row(iid: number, overrides: Partial<GlabMrRow> = {}): GlabMrRow {
  return {
    iid, state: 'opened', sha: `sha-${iid}`, source_branch: `feature/min-${iid}`, draft: false, has_conflicts: false,
    web_url: `https://gitlab.com/me/api/-/merge_requests/${iid}`, detailed_merge_status: 'mergeable',
    updated_at: '2026-11-19T00:00:00Z', ...overrides,
  };
}
function factsOf(mr: GlabMrRow, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    issueId: `MIN-${mr.iid}`, forge: 'gitlab', url: mr.web_url ?? null, number: mr.iid ?? null, exists: true, open: true,
    merged: false, closed: false, draft: false, headSha: mr.sha ?? null, headBranch: null, reviewDecision: 'APPROVED',
    approved: true, changesRequested: false, mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'none',
    ...overrides,
  };
}

/** What the fake GitLab says beyond the row, or the failure it gives. */
let answer: () => Partial<PrFacts>;
const read = vi.fn<GitLabMrFactsReader>();
const ask = (mr: GlabMrRow) => readCachedGitLabMrFacts(REPO, `MIN-${mr.iid}`, mr, read);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:00Z'));
  _resetGitLabMrFactsCacheForTests();
  _resetGitLabMrRowsForTests();
  read.mockReset().mockImplementation(async (_issueId, mr) => factsOf(mr, answer()));
  answer = () => ({});
});
afterEach(() => {
  vi.useRealTimers();
});

describe('when an MR is read', () => {
  it('reads an unchanged MR once in ten minutes', async () => {
    for (let tick = 0; tick < 60; tick += 1) {
      expect(await ask(row(1))).toMatchObject({ approved: true });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]).toHaveLength(2);
  });

  it('gives the caller the new facts when updated_at changed', async () => {
    await ask(row(1));
    answer = () => ({ approved: false });

    expect(await ask(row(1, { updated_at: '2026-12-19T11:59:00Z' }))).toMatchObject({ approved: false });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('lets the newest listing row decide, not the older row a caller holds', async () => {
    const list = (rows: GlabMrRow[]) => listOpenRepoMergeRequests(REPO, async () => rows);
    const old = row(1);
    await list([old]);
    await ask(old);
    await vi.advanceTimersByTimeAsync(30_000);
    await list([row(1, { sha: 'pushed' })]);

    expect(await ask(old)).toMatchObject({ headSha: 'pushed' });
    expect(await ask(old)).toMatchObject({ headSha: 'pushed' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('takes a newer merge status from the row, with no read', async () => {
    const list = (rows: GlabMrRow[]) => listOpenRepoMergeRequests(REPO, async () => rows);
    await list([row(1)]);
    expect(await ask(row(1))).toMatchObject({ mergeable: true });
    await vi.advanceTimersByTimeAsync(30_000);
    await list([row(1, CONFLICT)]);

    expect(await ask(row(1))).toMatchObject({ mergeable: false, mergeableState: 'conflict', approved: true });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('never serves facts 30 minutes old', async () => {
    await ask(row(1));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    answer = () => ({ approved: false });
    expect(await ask(row(1))).toMatchObject({ approved: false });
  });

  it('keeps every known field when a caller passes only the identity of the same head', async () => {
    const { iid, sha, source_branch } = row(1);
    await ask(row(1));
    await ask({ iid, sha, source_branch, web_url: undefined });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('the request budget', () => {
  it('a new head without budget answers "not read yet", never the old facts, and is read when a minute has passed', async () => {
    await ask(row(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(Array.from({ length: 10 }, (_, i) => ask(row(100 + i))));
    const pushed = row(1, { sha: 'pushed' });

    const unread = await ask(pushed);
    expect(unread).toMatchObject({ headSha: 'pushed', approved: false, mergeable: null });
    expect(unread.error).toContain('!1 is not read yet');
    expect(read).toHaveBeenCalledTimes(11);

    // No one asks again: the queue's own timer starts the read.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(12);
    expect(await ask(pushed)).toMatchObject({ headSha: 'pushed', approved: true });
  });

  it('spreads 23 first reads, the MRs that can merge first', async () => {
    const mergeable = Array.from({ length: 15 }, (_, i) => row(1 + i));
    const conflicting = Array.from({ length: 8 }, (_, i) => row(101 + i, CONFLICT));
    const started: Array<{ at: number; slow: boolean }> = [];
    read.mockImplementation(async (_issueId, mr) => {
      started.push({ at: Date.now(), slow: mr.iid! > 100 });
      return factsOf(mr);
    });
    const begin = Date.now();

    await Promise.all([...mergeable, ...conflicting].map(ask));
    expect(started).toHaveLength(FACTS_REQUESTS_PER_MINUTE / 2);
    expect(started.some((one) => one.slow)).toBe(false);
    for (let tick = 0; tick < 30; tick += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all([...mergeable, ...conflicting].map(ask));
    }

    const requests = (from: number, reads = started) => 2 * reads.filter((one) => one.at >= from && one.at < from + 60_000).length;
    const slow = started.filter((one) => one.slow);
    expect(Math.max(...started.map((one) => requests(one.at)))).toBeLessThanOrEqual(FACTS_REQUESTS_PER_MINUTE);
    expect(Math.max(...slow.map((one) => requests(one.at, slow)))).toBeLessThanOrEqual(SLOW_REQUESTS_PER_MINUTE);
    expect(started.filter((one) => !one.slow && one.at < begin + 120_000)).toHaveLength(15);
    expect(started).toHaveLength(23);
  });

  it("reads as a background call that never waits, also inside a merge's scope", async () => {
    const seen: unknown[] = [];
    answer = () => {
      seen.push(currentGitHubCaller(), isWaitingForGitLab());
      return {};
    };
    await waitForGitLab(() => withGitHubCaller('merge', () => ask(row(1))));
    expect(seen).toEqual(['pr-cache', false]);
  });
});

describe('a failed read', () => {
  it('keeps the facts of an unchanged row', async () => {
    await ask(row(1));
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    answer = () => ({ error: 'GitLab MR view failed for !1: 502' });
    await ask(row(1));
    expect(read).toHaveBeenCalledTimes(2);

    const kept = await ask(row(1));
    expect(kept.error).toBeUndefined();
    expect(kept.approved).toBe(true);
  });

  it.each([
    ['failed', () => ({ approved: false, error: 'GitLab MR view failed for !1: 502' }), '502'],
    ['was rate-limited', () => { throw new GitLabRateLimitedError('gitlab.com', Date.now() + 10_000); }, 'GitLab rate limit'],
  ])('answers with the error when the read a changed row asked for %s, and with facts after the next good one', async (_name, failure, message) => {
    await ask(row(1));
    const changed = row(1, { updated_at: '2026-12-19T11:59:00Z' });
    answer = failure;
    expect((await ask(changed)).error).toContain(message);
    answer = () => ({});
    expect((await ask(changed)).error).toContain(message);
    expect(read).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(15_000);
    const facts = await ask(changed);
    expect(facts.error).toBeUndefined();
    expect(facts.approved).toBe(true);
  });
});

describe('the default reader', () => {
  const detail = (status: string): GitLabMrView => ({
    iid: 1, state: 'opened', sha: 'sha-1', detailed_merge_status: 'mergeable', head_pipeline: { status },
  });
  const approvedBy = (...names: string[]): GitLabMrApprovals => ({ approved_by: names.map((username) => ({ user: { username } })) });
  beforeEach(() => {
    viewGitLabMr.mockReset().mockResolvedValue(detail('success'));
    readGitLabMrApprovals.mockReset().mockResolvedValue(approvedBy('eltmon'));
  });

  it('a full read sends a detail and an approvals request', async () => {
    expect(await defaultGitLabMrFactsReader('MIN-1', row(1))).toMatchObject({ checks: 'green', approved: true });
    expect(viewGitLabMr).toHaveBeenCalledTimes(1);
    expect(readGitLabMrApprovals).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('a view read sends one detail request and keeps the approval (%s)', async (approved) => {
    const previous = factsOf(row(1), { checks: 'pending', approved });
    expect(await defaultGitLabMrFactsReader('MIN-1', row(1), { parts: 'view', previous })).toMatchObject({ checks: 'green', approved });
    expect(viewGitLabMr).toHaveBeenCalledTimes(1);
    expect(readGitLabMrApprovals).not.toHaveBeenCalled();
  });

  it.each([
    ['given', approvedBy('eltmon'), true, 'APPROVED'],
    ['revoked', approvedBy(), false, 'REVIEW_REQUIRED'],
  ])('an approvals read sends one approvals request and sees an approval that was %s', async (_name, approvals, approved, reviewDecision) => {
    readGitLabMrApprovals.mockResolvedValue(approvals);
    const previous = factsOf(row(1), { checks: 'red', approved: !approved, reviewDecision: null });

    const facts = await defaultGitLabMrFactsReader('MIN-1', row(1), { parts: 'approvals', previous });

    expect(facts).toEqual({ ...previous, approved, reviewDecision });
    expect(readGitLabMrApprovals).toHaveBeenCalledExactlyOnceWith('me/api', 1, 'gitlab.com');
    expect(viewGitLabMr).not.toHaveBeenCalled();
  });

  it('a failed approvals read names the MR, and the cache keeps the facts it had', async () => {
    const mr = row(1, { updated_at: new Date(Date.now() - 10_000).toISOString() });
    const reads: Array<Promise<PrFacts>> = [];
    const recorded: GitLabMrFactsReader = (...args) => {
      const reading = defaultGitLabMrFactsReader(...args);
      reads.push(reading);
      return reading;
    };
    const askDefault = () => readCachedGitLabMrFacts(REPO, 'MIN-1', mr, recorded);
    expect((await askDefault()).approved).toBe(true);

    readGitLabMrApprovals.mockRejectedValue(new Error('GitLab API 502'));
    await vi.advanceTimersByTimeAsync(90_000);
    await askDefault();
    expect(reads).toHaveLength(2);

    expect((await reads[1]!).error).toBe('GitLab MR approvals read failed for !1: GitLab API 502');
    const kept = await askDefault();
    expect(kept.error).toBeUndefined();
    expect(kept.approved).toBe(true);
    expect(viewGitLabMr).toHaveBeenCalledTimes(1);
  });
});

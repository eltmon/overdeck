/** PAN-7396: webhook facts, review threads and previews read GitHub on a change, not again and again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), resolveCiHead: vi.fn(), getPrFacts: vi.fn(), batch: vi.fn() }));
vi.mock('../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.batch }));
vi.mock('../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../ci/main-runs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ci/main-runs.js')>()), resolveCiHead: mocks.resolveCiHead,
}));
vi.mock('../cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cloister/pr-facts.js')>()), getPrFacts: mocks.getPrFacts,
}));
vi.mock('../tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'Repo' }),
}));

import { PREVIEW_RETRY_MS, previewPrFacts, resetPrFactsPreviewForTests } from '../cloister/pr-facts-preview.js';
import { listUnresolvedThreadCounts, noteReviewThreadEvent, resetUnresolvedThreadsForTests, UNRESOLVED_THREADS_MAX_AGE_MS } from '../cloister/unresolved-threads.js';
import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../github-state/local-state.js';
import { NetworkPausedError } from '../network/network-call.js';
import { ciHeadForSuite, knownPullRequestAtHead, otherTestChecksRun, resetWebhookKnownFactsForTests } from '../webhook-known-facts.js';

const SHA = 'a'.repeat(40);
let pr: LocalPullRequest | null;
const refresh = vi.fn(async () => undefined);
const readChecks = vi.fn(async (_repository: string, _number: number): Promise<void> => undefined);
let withdraw: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of [mocks.runGh, mocks.resolveCiHead, mocks.getPrFacts, mocks.batch, refresh, readChecks]) mock.mockReset();
  for (const reset of [resetPrFactsPreviewForTests, resetUnresolvedThreadsForTests, resetWebhookKnownFactsForTests]) reset();
  pr = {
    key: { host: 'github.com', repository: 'O/Repo', number: 7 }, state: 'open', isDraft: false, title: 'PR', headBranch: 'feature/pan-7', fromFork: false,
    headSha: SHA, baseBranch: 'main', mergeable: true, reviewDecision: null, checks: 'pending', checksRead: true, checkRows: [], updatedAt: '2026-12-25T00:00:00Z',
  } as unknown as LocalPullRequest;
  const answer = <T>(value: T) => ({ value, confirmedAt: 0, restored: false });
  withdraw = setGitHubLocalState({
    openPullRequests: () => pr && answer(pr.state === 'open' ? [pr] : []),
    finishedPullRequests: () => pr && answer(pr.state === 'open' ? [] : [pr]),
    pullRequest: () => pr && answer(pr), pullRequestByHead: () => pr && answer(pr),
    issuesChangedAt: () => null, defaultBranch: () => null, refresh, readChecks, hold: () => () => undefined, onChange: () => () => undefined,
  } as GitHubLocalState);
});
afterEach(() => { withdraw(); vi.useRealTimers(); });

describe('webhook facts', () => {
  it('a pull request is known at exactly the head the event names', () => {
    expect(knownPullRequestAtHead('O/Repo', 'feature/pan-7', SHA.toUpperCase())).toBe(pr);
    expect(knownPullRequestAtHead('O/Repo', 'feature/pan-7', 'b'.repeat(40))).toBeUndefined();
    pr = { ...pr!, state: 'merged' };
    expect(knownPullRequestAtHead('O/Repo', 'feature/pan-7', SHA)).toBe('finished');
    pr = { ...pr, state: 'closed' };
    expect(knownPullRequestAtHead('O/Repo', 'feature/pan-7', SHA)).toBeUndefined();
  });

  it('one suite costs one read when it appears and one when it ended; the CI head itself costs none', async () => {
    mocks.resolveCiHead.mockResolvedValue('head');
    const ask = (id: number, sha: string, completed = false) => ciHeadForSuite('O/Repo', 'main', { id, sha, completed });
    expect(await ask(1, 'other')).toBe('head');
    expect(await ask(1, 'other')).toBe('head');
    expect(await ask(2, 'head')).toBe('head');
    expect(mocks.resolveCiHead).toHaveBeenCalledTimes(1);
    await ask(1, 'other', true);
    expect(mocks.resolveCiHead).toHaveBeenCalledTimes(2);
  });

  const shard = (name: string, status: string) => ({ name, status, conclusion: status === 'completed' ? 'success' : null }) as never;

  it('checks that nobody read never say that others still run', async () => {
    pr = { ...pr!, checksRead: false };
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(false);
  });

  it('a missing list of checks is read first, and then nothing is asked while another part runs (PAN-7529)', async () => {
    pr = { ...pr!, checksRead: false };
    readChecks.mockImplementation(async () => { pr = { ...pr!, checksRead: true, checkRows: [shard('test (1/2)', 'completed'), shard('test (2/2)', 'in_progress')] }; });
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(true);
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(true);
    expect(readChecks).toHaveBeenCalledTimes(1);
    // An event can get lost, so after 2 minutes one of them looks at GitHub.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(false);
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(true);
    pr = { ...pr!, checkRows: [shard('test (1/2)', 'completed'), shard('test (2/2)', 'completed')] };
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(false);
  });

  it('a list that could not be read, or is of another commit, says nothing (PAN-7529)', async () => {
    pr = { ...pr!, checksRead: false, checkRows: [shard('test (2/2)', 'in_progress')] };
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(false);
    expect(await otherTestChecksRun('O/Repo', 7, SHA)).toBe(false);
    readChecks.mockClear();
    expect(await otherTestChecksRun('O/Repo', 7, 'b'.repeat(40))).toBe(false);
    expect(readChecks).not.toHaveBeenCalled();
  });
});

describe('unresolved threads', () => {
  const threads = (...open: boolean[]) => ({ stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [{ number: 7, reviewThreads: { nodes: open.map((isOpen) => ({ isResolved: !isOpen })) } }] } } } }) });
  const read = () => listUnresolvedThreadCounts('O/Repo', '/w');

  it('are read again after a review event, and a lost answer keeps the last counts', async () => {
    mocks.runGh.mockResolvedValue(threads(true, true));
    for (let look = 0; look < 80; look += 1) {
      expect((await read()).get(7)).toBe(2);
      await vi.advanceTimersByTimeAsync(15_000);
    }
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    noteReviewThreadEvent('o/repo');
    mocks.runGh.mockResolvedValue(threads(true));
    expect((await read()).get(7)).toBe(1);
    mocks.runGh.mockRejectedValue(new NetworkPausedError('api.github.com', 'offline', Date.now()));
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_MAX_AGE_MS);
    expect((await read()).get(7)).toBe(1);
  });
});

describe('previewPrFacts', () => {
  const none = { totalCount: 0, nodes: [] };
  const live = (over: object = {}) => ({ errors: [], data: { p0: { pullRequest: { number: 7, state: 'OPEN', headRefOid: SHA, mergeable: 'MERGEABLE', mergedAt: null, comments: none, reviews: none, commits: { nodes: [] }, ...over } } } });

  it('reads once per change', async () => {
    mocks.batch.mockResolvedValue(live());
    for (let look = 0; look < 60; look += 1) {
      await previewPrFacts('PAN-7');
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(mocks.batch).toHaveBeenCalledTimes(1);
    pr = { ...pr!, updatedAt: '2026-12-25T01:00:00Z' };
    await previewPrFacts('PAN-7');
    expect(mocks.batch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['failed', { data: {}, errors: [{ message: 'lost' }] }], ['says there is none', { data: { p0: { pullRequest: null } }, errors: [] }], ['is of an older head', live({ headRefOid: 'b'.repeat(40) })],
  ])('an answer that %s is asked for again after a while', async (_what, answer) => {
    mocks.batch.mockResolvedValue(answer);
    await previewPrFacts('PAN-7');
    await previewPrFacts('PAN-7');
    expect(mocks.batch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PREVIEW_RETRY_MS);
    await previewPrFacts('PAN-7');
    expect(mocks.batch).toHaveBeenCalledTimes(2);
  });

  it('merged is known without a read, and unknown is an error that asks for a pulse', async () => {
    pr = { ...pr!, state: 'merged', mergedAt: '2026-12-25T01:00:00Z' };
    expect(await previewPrFacts('PAN-7')).toMatchObject({ merged: true, open: false });
    pr = null;
    const unknown = await previewPrFacts('PAN-7');
    expect(unknown).toMatchObject({ merged: false, closed: false, open: false, approved: false });
    expect(unknown.error).toBeTruthy();
    expect(refresh).toHaveBeenCalledWith({ repository: 'O/Repo' });
    expect(mocks.batch).not.toHaveBeenCalled();
  });
});

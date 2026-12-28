/** PAN-6698 WI-7: the PR and CI state routes over a fake source. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { currentNetworkLane, isDeliberate } from '../../../../lib/network/network-call.js';
import { setDeferred } from '../../../../lib/github-state/deferred.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import type { CiStateView, GitHubStateSource, PrStateView } from '../../services/github-wait/sources.js';
import { GitHubStateUnavailable } from '../../services/github-wait/sources.js';
import { handleCiState, handleCiWait, handleDiscussion, handleLocalState, handlePrByIssue, handlePrState, handlePrWait, makeGitHubStateRouteLayer, type GitHubStateRouteDeps } from '../github-state.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const prView = (snapshot: Partial<PrStateView['snapshot']> = {}): PrStateView => ({
  key: { host: 'github.com', repository: 'eltmon/overdeck', number: 42 }, headSha: A, version: 1, observedAt: '2026-12-19T17:00:00.000Z',
  snapshot: { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null, ...snapshot } as PrStateView['snapshot'],
});
const ciView = (overrides: Partial<CiStateView> = {}): CiStateView => ({
  repository: 'eltmon/overdeck', branch: 'main', headSha: A, sha: A, suites: [{ id: '1', workflowPath: '.github/workflows/ci.yml', name: 'CI', status: 'in_progress', conclusion: null, isCi: true }],
  hasCiWorkflow: true, verdict: null, greenCommits: [], firstSeenAt: '2026-12-19T16:00:00.000Z', headFirstSeenAt: '2026-12-19T16:00:00.000Z', confirmed: true,
  version: 1, observedAt: '2026-12-19T17:00:00.000Z', ...overrides,
});

function fakeSource() {
  const listeners = new Set<() => void>();
  const release = vi.fn();
  const source = {
    readPr: vi.fn<GitHubStateSource['readPr']>(async () => prView()),
    readCi: vi.fn<GitHubStateSource['readCi']>(async () => ciView()),
    findIssuePr: vi.fn<GitHubStateSource['findIssuePr']>(async () => prView().key),
    holdInterest: vi.fn<GitHubStateSource['holdInterest']>(() => release),
    onChange: (_key: string, listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } satisfies GitHubStateSource;
  return { source, release, listeners, change: () => listeners.forEach((listener) => listener()) };
}

let fake: ReturnType<typeof fakeSource>;
let deps: GitHubStateRouteDeps;
const PR = { owner: 'eltmon', repo: 'overdeck', number: '42' };
const CI = { owner: 'eltmon', repo: 'overdeck' };
const request = (params: Record<string, string>, query = '') => ({ params, query: new URLSearchParams(query) });

beforeEach(() => {
  vi.useFakeTimers();
  fake = fakeSource();
  deps = { source: fake.source, isPeer: () => false, isIsolated: () => false, isRegistered: async () => false, defaultBranch: () => 'main', noReviewComing: async () => null };
});
afterEach(() => { vi.useRealTimers(); });

describe('PR and CI state routes (PAN-6698 WI-7)', () => {
  // PAN-7222: a wait for a review that nobody will write used to run into its timeout.
  it('ends a review wait at once with the reason when no review can come', async () => {
    const noReviewComing = vi.fn(async () => 'PAN-7199 is closed. Reopen it.');
    expect(await handlePrWait(request(PR, 'until=review'), { ...deps, noReviewComing })).toMatchObject({
      status: 200, body: { status: 'done', outcome: 'failure', reason: 'no-review-coming', detail: 'PAN-7199 is closed. Reopen it.' },
    });
    expect(noReviewComing).toHaveBeenCalledWith('eltmon/overdeck', 42);
  });

  it('keeps a verdict that exists, and asks only for a review wait', async () => {
    const noReviewComing = vi.fn(async () => 'no');
    fake.source.readPr.mockResolvedValue(prView({ reviewState: 'approved', checks: 'green' }));
    expect(await handlePrWait(request(PR, 'until=review'), { ...deps, noReviewComing })).toMatchObject({ body: { reason: 'approved' } });
    noReviewComing.mockClear();
    await handlePrWait(request(PR, 'until=checks'), { ...deps, noReviewComing });
    expect(noReviewComing).not.toHaveBeenCalled();
  });

  it('a peer dashboard answers 503 on every route and reads nothing', async () => {
    const peer = { ...deps, isPeer: () => true };
    for (const handle of [handlePrState, handlePrWait, handleCiState, handleCiWait, handlePrByIssue]) {
      await expect(handle(request(PR), peer)).resolves.toEqual({ status: 503, body: { error: 'reader-unavailable' } });
    }
    expect(fake.source.readPr).not.toHaveBeenCalled();
    expect(fake.source.readCi).not.toHaveBeenCalled();
  });

  it('answers the state, 404 for what does not exist, and 503 when GitHub could not be read', async () => {
    expect(await handlePrState(request(PR), deps)).toEqual({ status: 200, body: prView() });
    expect(await handlePrByIssue(request({ issueId: 'PAN-7' }), deps)).toEqual({ status: 200, body: prView() });
    expect(await handlePrByIssue(request({ issueId: 'US100' }), deps)).toEqual({ status: 200, body: prView() });
    expect((await handlePrByIssue(request({ issueId: 'US100-' }), deps)).status).toBe(400);
    expect(await handleCiState(request(CI, `sha=${A}`), deps)).toEqual({ status: 200, body: ciView() });
    expect(fake.source.readCi).toHaveBeenLastCalledWith('eltmon/overdeck', 'main', A);

    fake.source.readPr.mockResolvedValue(null);
    fake.source.readCi.mockResolvedValue(null);
    fake.source.findIssuePr.mockResolvedValue(null);
    expect(await handlePrState(request(PR), deps)).toEqual({ status: 404, body: { error: 'unknown-pr' } });
    expect(await handlePrWait(request(PR, 'until=checks'), deps)).toEqual({ status: 404, body: { error: 'unknown-pr' } });
    expect(await handlePrByIssue(request({ issueId: 'PAN-7' }), deps)).toEqual({ status: 404, body: { error: 'no-pr' } });
    expect((await handleCiState(request(CI), deps)).status).toBe(404);

    fake.source.readPr.mockRejectedValue(new GitHubStateUnavailable('paused'));
    expect((await handlePrState(request(PR), deps)).status).toBe(503);
  });

  it.each([
    ['an unknown until', () => handlePrWait(request(PR, 'until=deployed'), deps)],
    ['a missing until', () => handlePrWait(request(PR), deps)],
    ['a timeout above one chunk', () => handlePrWait(request(PR, 'until=checks&timeoutMs=50001'), deps)],
    ['a zero CI timeout', () => handleCiWait(request(CI, 'timeoutMs=0'), deps)],
    ['a short sha', () => handleCiWait(request(CI, 'sha=abc123'), deps)],
    ['a PR number that is not one', () => handlePrState(request({ ...PR, number: 'x' }), deps)],
    ['a bad issue id', () => handlePrByIssue(request({ issueId: '../x' }), deps)],
  ])('refuses %s with 400', async (_name, handle) => {
    expect((await handle()).status).toBe(400);
  });

  it('a PR wait met mid-chunk answers done at once', async () => {
    const waiting = handlePrWait(request(PR, 'until=checks'), deps);
    await vi.advanceTimersByTimeAsync(10_000);
    fake.source.readPr.mockResolvedValue(prView({ checks: 'green' }));
    fake.change();
    await expect(waiting).resolves.toEqual({ status: 200, body: { status: 'done', outcome: 'success', reason: 'checks-green', pr: prView({ checks: 'green' }) } });
    expect(fake.listeners.size).toBe(0);
  });

  it('a wait answers pending at its timeout, and keeps waiting through a failed first read', async () => {
    fake.source.readPr.mockRejectedValueOnce(new GitHubStateUnavailable('paused'));
    const waiting = handlePrWait(request(PR, 'until=checks&timeoutMs=40000'), deps);
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(waiting).resolves.toEqual({ status: 200, body: { status: 'pending', pr: prView() } });
  });

  it('a CI wait with no sha settles on the first head, holds its interest, and reports a newer head', async () => {
    const waiting = handleCiWait(request(CI), deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.source.holdInterest).toHaveBeenCalledWith(`ci:eltmon/overdeck@main#${A}`);
    fake.source.readCi.mockImplementation(async (_repo, _branch, sha) => ciView({
      sha: sha!, headSha: B, headFirstSeenAt: '2026-12-19T16:30:00.000Z', suites: [{ id: '1', workflowPath: '.github/workflows/ci.yml', name: 'CI', status: 'completed', conclusion: 'cancelled', isCi: true }],
    }));
    fake.change();
    await expect(waiting).resolves.toMatchObject({ status: 200, body: { status: 'done', outcome: 'superseded', supersededBy: B, ci: { sha: A } } });
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('an isolated agent is answered only for a registered project repository', async () => {
    const isolated = { ...deps, isIsolated: () => true };
    expect((await handlePrState(request(PR), isolated)).status).toBe(404);
    expect((await handleCiState(request(CI), isolated)).status).toBe(404);
    expect(fake.source.readPr).not.toHaveBeenCalled();
    expect((await handlePrState(request(PR), { ...isolated, isRegistered: async () => true })).status).toBe(200);
    expect((await handlePrState(request(PR, 'host=ghe.example.com'), { ...isolated, isRegistered: async () => true })).status).toBe(404);
  });
});

describe('GET /api/github/discussions/:owner/:repo/:number (PAN-7309)', () => {
  beforeEach(() => { deps = { ...deps, isRegistered: async () => true }; });

  it('answers the filtered text, also on a peer dashboard', async () => {
    const readDiscussion = vi.fn(async () => 'the text');
    expect(await handleDiscussion(request(PR), { ...deps, isPeer: () => true, readDiscussion })).toEqual({ status: 200, body: { text: 'the text' } });
    expect(readDiscussion).toHaveBeenCalledWith('eltmon/overdeck', 42);
  });

  it('tells an unknown number from an unreadable one', async () => {
    expect(await handleDiscussion(request(PR), { ...deps, readDiscussion: async () => null })).toMatchObject({ status: 404 });
    expect(await handleDiscussion(request(PR), { ...deps, readDiscussion: async () => { throw new Error('HTTP 502'); } }))
      .toEqual({ status: 503, body: { error: 'github-unavailable', message: 'HTTP 502' } });
  });

  it('reads nothing of a repository that belongs to no project, whoever asks', async () => {
    const readDiscussion = vi.fn(async () => 'the text');
    expect(await handleDiscussion(request(PR), { ...deps, isRegistered: async () => false, readDiscussion })).toMatchObject({ status: 403, body: { error: 'unregistered-repository' } });
    expect(await handleDiscussion(request(PR), { ...deps, isRegistered: async () => false, isIsolated: () => true, readDiscussion })).toMatchObject({ status: 404 });
    expect(await handleDiscussion(request(PR, 'host=git.example.com'), { ...deps, readDiscussion })).toMatchObject({ status: 403 });
    expect(readDiscussion).not.toHaveBeenCalled();
  });
});

describe('what somebody asked for (PAN-7552)', () => {
  it('marks every read of an agent or a command, in the lane it has, and not the local state that the Deacon asks for', async () => {
    vi.useRealTimers();
    const seen: string[] = [];
    const note = <T>(name: string, answer: T) => async (): Promise<T> => { seen.push(`${name} ${isDeliberate()} ${currentNetworkLane()}`); return answer; };
    fake.source.readPr.mockImplementation(note('pr', prView({ checks: 'green' })));
    fake.source.readCi.mockImplementation(note('ci', ciView({ verdict: { sha: A, conclusion: 'success', at: '2026-12-19T17:00:00.000Z' } as never })));
    fake.source.findIssuePr.mockImplementation(note('find', prView().key));
    const layer = makeGitHubStateRouteLayer({ ...deps, isRegistered: async () => true, readDiscussion: note('discussion', 'text'), localState: note('local', 'off' as const) } as never);
    for (const path of ['discussions/o/r/1', 'pull-requests/by-issue/PAN-7', 'pull-requests/o/r/1', 'pull-requests/o/r/1/wait?until=checks', 'ci/o/r', 'ci/o/r/wait?timeoutMs=1', 'local-state']) {
      const asked = HttpServerRequest.fromWeb(new Request(`http://localhost/api/github/${path}`));
      const answer = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, asked))));
      expect([path, answer.status]).toEqual([path, 200]);
    }
    expect([...new Set(seen)]).toEqual(['discussion true undefined', 'find true undefined', 'pr true undefined', 'ci true undefined', 'local false undefined']);
  });
});

describe('GET /api/github/local-state (PAN-7396)', () => {
  const NOTHING_LEFT = { resting: NOTHING_RESTS, deferred: [] };
  const snapshot = { version: '3', status: { lastPulseAt: 1, nextPulseAt: 2, failure: null, repositories: {} }, repositories: {} };

  it('answers the state, and `unchanged` for the version the caller has', async () => {
    const localState = vi.fn(async () => snapshot);
    expect(await handleLocalState(request({}), { ...deps, localState })).toEqual({ status: 200, body: { mode: 'serve', ...NOTHING_LEFT, ...snapshot } });
    expect(await handleLocalState(request({}, 'since=3'), { ...deps, localState })).toEqual({ status: 200, body: { mode: 'serve', unchanged: true, ...NOTHING_LEFT } });
    await handleLocalState(request({}, 'refresh=o/r&hold=o/r,o/s'), { ...deps, localState });
    await handleLocalState(request({}, 'refresh=1'), { ...deps, localState });
    expect(localState.mock.calls.slice(2)).toEqual([[{ hold: ['o/r', 'o/s'], refresh: 'o/r', changed: false }], [{ hold: [], refresh: true, changed: false }]]);
    await handleLocalState(request({}, 'refresh=o/r&changed=1'), { ...deps, localState });
    expect(localState.mock.calls.at(-1)).toEqual([{ hold: [], refresh: 'o/r', changed: true }]);
  });

  it('PAN-7441: asks to wait for the first answer, and says `waiting` also when nothing changed', async () => {
    const localState = vi.fn(async () => ({ ...snapshot, waiting: true as const }));
    expect(await handleLocalState(request({}, 'first=1'), { ...deps, localState })).toEqual({ status: 200, body: { mode: 'serve', ...NOTHING_LEFT, ...snapshot, waiting: true } });
    expect(await handleLocalState(request({}, 'first=1&since=3'), { ...deps, localState })).toEqual({ status: 200, body: { mode: 'serve', unchanged: true, ...NOTHING_LEFT, waiting: true } });
    expect(localState.mock.calls).toEqual([[{ hold: [], first: true }], [{ hold: [], first: true }]]);
  });

  it('every answer names what rests, for the Deacon (PAN-7684)', async () => {
    const resting = { projects: ['a'], repositories: ['o/a'], linear: true };
    setResting(resting, 60_000);
    for (const [query, state] of [['', snapshot], ['since=3', snapshot], ['', 'off']] as const) {
      expect((await handleLocalState(request({}, query), { ...deps, localState: async () => state })).body).toMatchObject({ resting });
    }
    setResting(NOTHING_RESTS, 0);
  });

  it('every answer names whose turn has not come, for the Deacon (PAN-7683)', async () => {
    setDeferred(['O/A'], 60_000);
    for (const [query, state] of [['', snapshot], ['since=3', snapshot], ['', 'off']] as const) {
      expect((await handleLocalState(request({}, query), { ...deps, localState: async () => state })).body).toMatchObject({ deferred: ['o/a'] });
    }
    setDeferred([], 0);
  });

  it('tells an off reader from one that has not started, and refuses agents and bad names', async () => {
    expect(await handleLocalState(request({}), { ...deps, localState: async () => 'off' })).toEqual({ status: 200, body: { mode: 'off', ...NOTHING_LEFT } });
    expect((await handleLocalState(request({}), { ...deps, localState: async () => null })).status).toBe(503);
    const localState = vi.fn(async () => snapshot);
    expect((await handleLocalState(request({}), { ...deps, localState, isPeer: () => true })).status).toBe(503);
    expect((await handleLocalState(request({}), { ...deps, localState, isIsolated: () => true })).status).toBe(403);
    expect((await handleLocalState(request({}, 'hold=o"/x'), { ...deps, localState })).status).toBe(400);
    expect(localState).not.toHaveBeenCalled();
  });
});

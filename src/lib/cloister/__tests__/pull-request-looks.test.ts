/**
 * PAN-7420: what the looks at pull requests cost, counted where a request leaves: while CI runs, when main moves,
 * after a restart, and for pull requests the pulse does not list.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ graphql: vi.fn(), runGh: vi.fn() }));
vi.mock('../../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.graphql }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../github-quota/user-token.js', async (original) => ({ ...(await original<object>()), getGhUserToken: async () => 'the token of the test' }));
vi.mock('../../github-app.js', async (original) => ({
  ...(await original<typeof import('../../github-app.js')>()), isGitHubAppConfigured: () => true, appCoversRepo: async () => true, resolveAppBotLogin: async () => 'overdeck-agent[bot]',
  listPullRequestsForHead: async (_o: string, _r: string, branch: string) => JSON.parse((await mocks.runGh(['pr', 'list', '--head', branch])).stdout).map((row: { state: string }) => ({ ...row, merged: row.state === 'MERGED', state: row.state === 'OPEN' ? 'open' : 'closed', mergeCommit: null })),
}));
vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'R' }),
}));
vi.mock('../repo-merge-guards.js', async (original) => ({ ...(await original<object>()), evaluateRepoMergeGuards: async () => ({ ok: true }) }));
const gitlab = vi.hoisted(() => ({ repos: [] as object[], openMrs: [] as object[] }));
vi.mock('../../project-repos.js', async (original) => ({ ...(await original<object>()), resolveProjectReposForIssue: () => gitlab.repos }));
vi.mock('../../gitlab-merge-requests.js', async (original) => ({
  ...(await original<object>()), listOpenGitLabMergeRequests: async () => gitlab.openMrs,
}));
vi.mock('../gitlab-mr-readers.js', async (original) => ({ ...(await original<object>()), viewGitLabMr: async () => ({ iid: 12, state: 'opened' }), readGitLabMrApprovals: async () => ({ approved_by: [] }) }));
const stored = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('../stored-merge.js', () => ({ issuesStoredAsMerged: async (ids: string[]) => new Set(ids.filter((id) => stored.ids.has(id))) }));

import { setDeferred } from '../../github-state/deferred.js';
import { resetDecisionReadsForTests } from '../../github-state/decision-read.js';
import { resetSecondTriesForTests } from '../../github-quota/second-try.js';
import { notePrEvent, resetPrEventsForTests } from '../../github-state/pr-events.js';
import { KeptAnswers } from '../../kept-answers.js';
import { isWaitedFor, NetworkPausedError } from '../../network/network-call.js';
import { __resetBlockerWakeStateForTests, defaultIsMerged } from '../blocker-wake.js';
import { evaluateIssueMergeGate, MERGEABILITY_REREAD_MS } from '../merge-gate.js';
import { readPageCheckRuns } from '../page-check-runs.js';
import { resetPrFactsCache } from '../pr-facts.js';
import { hasOpenPullRequest, keepPullRequestAnswers, PREVIEW_RETRY_MS, previewMemberReadyFacts, lookAtPullRequests, previewPrFacts, resetPrFactsPreviewForTests, setPullRequestLooks } from '../pr-facts-preview.js';
import { previewIssueMergeGate } from '../preview-gate.js';
import { readPrLocally, settledByPr } from '../undelivered-feedback-patrol.js';
import { ran, running, sha, World } from './pull-request-world.js';

const OPEN = [1, 2, 3, 4, 5];
const MINUTE = 60_000;
const approval = (oid = sha('a')) => ({ id: `R-${oid}`, databaseId: 1, state: 'APPROVED', submittedAt: '2026-12-26T10:00:00Z', authorAssociation: 'CONTRIBUTOR', author: { __typename: 'Bot', login: 'overdeck-agent' }, commit: { oid } });
let dir: string;
let stop: () => void;
let kept: KeptAnswers<unknown>;
let world: World;

function start(): void {
  for (const reset of [resetPrFactsPreviewForTests, resetPrFactsCache, resetDecisionReadsForTests, __resetBlockerWakeStateForTests]) reset();
  keepPullRequestAnswers(kept = new KeptAnswers<unknown>('pull-requests', { path: join(dir, 'kept.json') }));
  world.sent.length = 0;
}
const restart = async () => { await kept.flush(); start(); };
/** What the patrols, the scheduler and the boards ask of one issue. */
const look = async (number: number) => {
  const facts = await previewPrFacts(`PAN-${number}`);
  const asked = previewIssueMergeGate(`PAN-${number}`);
  // The gate waits for a mergeability that GitHub still works out.
  let done = facts.mergeable !== null;
  void asked.finally(() => { done = true; });
  while (!done) {
    // Real files are read on the way. The clock moves only for a timer that waits, or it would run minutes ahead.
    await new Promise((resolve) => setImmediate(resolve));
    if (!done && vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(MERGEABILITY_REREAD_MS);
  }
  const gate = await asked;
  await previewMemberReadyFacts(`PAN-${number}`, `https://github.com/O/R/pull/${number}`);
  return { facts, gate };
};
const lookAtAll = async () => { for (const number of OPEN) await look(number); };

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T12:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  dir = mkdtempSync(join(tmpdir(), 'pull-request-looks-'));
  world = new World();
  stored.ids.clear();
  gitlab.repos = [];
  gitlab.openMrs = [{ iid: 12, source_branch: 'feature/pan-100', web_url: 'https://gitlab.com/g/p/-/merge_requests/12', state: 'opened' }];
  mocks.graphql.mockReset().mockImplementation(world.graphql);
  mocks.runGh.mockReset().mockImplementation(world.runGh);
  stop = world.start();
  for (const number of OPEN) world.put(number, { reviews: [approval()] });
  start();
});
afterEach(() => {
  keepPullRequestAnswers(null);
  resetPrEventsForTests();
  resetSecondTriesForTests();
  stop();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('while Overdeck runs', () => {
  it('one question answers all that somebody looks at', async () => {
    await lookAtAll();
    expect(world.sent.filter((request) => request !== 'api user')).toEqual(['graphql']);
    expect((await look(3)).gate).toMatchObject({ ready: true });
  });

  it('17 checks that end one after the other cost nothing, and each is seen', async () => {
    const names = Array.from({ length: 17 }, (_, i) => (i === 0 ? 'test' : `job ${i}`));
    const seen: unknown[] = [];
    for (let done = 0; done <= 17; done += 1) {
      world.put(1, { checks: names.map((name, i) => (i < done ? ran(name) : running(name))) });
      const { facts } = await look(1);
      seen.push([facts.checks, facts.pendingChecks, facts.testChecks]);
    }
    expect(world.sent.filter((request) => request === 'graphql')).toHaveLength(1);
    expect([seen[0], seen[1], seen[17]]).toEqual([['pending', 17, 'pending'], ['pending', 16, 'green'], ['green', 0, 'green']]);
  });

  it('a check that fails costs nothing, and is seen', async () => {
    world.put(1, { checks: [running('lint'), running('build')] });
    await look(1);
    world.sent.length = 0;
    world.put(1, { checks: [ran('lint', 'failure'), running('build')] });
    expect((await look(1)).facts).toMatchObject({ checks: 'red', pendingChecks: 1, checkFailures: [{ name: 'lint', conclusion: 'FAILURE' }] });
    world.put(1, { checks: [running('lint'), running('build')] });
    expect((await look(1)).facts).toMatchObject({ checks: 'pending', pendingChecks: 2, checkFailures: [] });
    expect(world.sent).toEqual([]);
  });

  it('main moves and GitHub works out again what can merge: no read, and nothing counts as mergeable meanwhile', async () => {
    await lookAtAll();
    world.sent.length = 0;
    for (const number of OPEN) world.put(number, { mergeable: null });
    expect((await look(2)).facts.mergeable).toBeNull();
    expect((await look(2)).gate.ready).toBe(false);
    await lookAtAll();
    for (const number of OPEN) world.put(number, { mergeable: number !== 2 });
    await lookAtAll();
    expect((await look(2)).facts.mergeable).toBe(false);
    expect((await look(3)).gate.ready).toBe(true);
    expect(world.sent).toEqual([]);
  });

  it('a mergeability nobody tells is asked for once, for all of them together', async () => {
    await lookAtAll();
    world.sent.length = 0;
    // GitHub knows it; the local state gave up asking.
    for (const number of OPEN) world.put(number, {}, { mergeable: null });
    await lookAtAll();
    await vi.advanceTimersByTimeAsync(PREVIEW_RETRY_MS);
    await lookAtAll();
    expect((await look(4)).facts.mergeable).toBe(true);
    await vi.advanceTimersByTimeAsync(PREVIEW_RETRY_MS);
    await lookAtAll();
    expect(world.sent).toEqual(['graphql']);
  });

  it.each([
    ['a push', { head: sha('b') }], ['a comment or a review', { updatedAt: '2026-12-26T11:00:00Z' }], ['a decision', { reviewDecision: 'CHANGES_REQUESTED' }], ['a draft', { isDraft: true }],
  ])('%s is read, once', async (_, change) => {
    await lookAtAll();
    world.sent.length = 0;
    world.put(3, change);
    await lookAtAll();
    await lookAtAll();
    expect(world.sent).toEqual(['graphql']);
  });

  it('5 that change together are one question', async () => {
    await lookAtAll();
    world.sent.length = 0;
    for (const number of OPEN) world.put(number, { head: sha('c') });
    await lookAtAll();
    expect(world.sent).toEqual(['graphql']);
  });

  it('a failed read says so, and is tried again after some minutes, not at every look', async () => {
    world.broken.add(1);
    expect((await look(1)).facts).toMatchObject({ error: expect.stringContaining('Something went wrong'), open: false, merged: false });
    await look(1);
    expect(world.sent.filter((request) => request === 'graphql')).toHaveLength(1);
    world.broken.clear();
    await vi.advanceTimersByTimeAsync(PREVIEW_RETRY_MS);
    expect((await look(1)).facts).toMatchObject({ open: true, number: 1 });
  });
});

describe('refused by the limit for looks (PAN-7668)', () => {
  let refusals: number;
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
  beforeEach(() => {
    refusals = 0;
    mocks.graphql.mockImplementation(async (...args: unknown[]) => {
      if (refusals <= 0) return (world.graphql as (...all: unknown[]) => unknown)(...args);
      refusals -= 1;
      throw new NetworkPausedError('api.github.com', 'budget', Date.now() + 40_000);
    });
  });
  const questions = () => mocks.graphql.mock.calls.length;

  it('all refused looks are one question at the named time, and a failed one does not look like a closed one', async () => {
    refusals = 1;
    const first = await Promise.all(OPEN.map((number) => previewPrFacts(`PAN-${number}`)));
    expect(first.every(({ error, merged }) => error !== undefined && !merged)).toBe(true);
    await vi.advanceTimersByTimeAsync(39_000);
    await Promise.all(OPEN.map((number) => previewPrFacts(`PAN-${number}`)));
    expect(questions()).toBe(1);
    await vi.advanceTimersByTimeAsync(6_000);
    await settle();
    expect(questions()).toBe(2);
    expect((await Promise.all(OPEN.map((number) => previewPrFacts(`PAN-${number}`)))).map(({ open }) => open)).toEqual([true, true, true, true, true]);
    expect(questions()).toBe(2);
  });

  it('refused twice they wait for their next turn', async () => {
    refusals = 2;
    await previewPrFacts('PAN-1');
    await vi.advanceTimersByTimeAsync(45_000);
    await settle();
    await vi.advanceTimersByTimeAsync(PREVIEW_RETRY_MS - 10_000);
    await previewPrFacts('PAN-1');
    expect(questions()).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await previewPrFacts('PAN-1')).toMatchObject({ open: true });
    expect(questions()).toBe(3);
  });

  it('the look at a pull request that GitHub calls approved passes, because the automatic merge schedules itself by it (PAN-7499)', async () => {
    const waited: boolean[] = [];
    mocks.graphql.mockImplementation(async (...args: unknown[]) => { waited.push(isWaitedFor()); return (world.graphql as (...all: unknown[]) => unknown)(...args); });
    world.put(1, { reviewDecision: 'REVIEW_REQUIRED' });
    await previewPrFacts('PAN-1');
    world.put(1, { reviewDecision: 'APPROVED' });
    await previewPrFacts('PAN-1');
    world.put(1, { reviewDecision: 'CHANGES_REQUESTED' });
    await previewPrFacts('PAN-1');
    expect(waited).toEqual([false, true, false]);
  });

  it('and so does the one after an approval in a repository without required reviews, for this commit alone (PAN-7499)', async () => {
    const waited: boolean[] = [];
    mocks.graphql.mockImplementation(async (...args: unknown[]) => { waited.push(isWaitedFor()); return (world.graphql as (...all: unknown[]) => unknown)(...args); });
    await previewPrFacts('PAN-1');
    notePrEvent('O/R', 1, { updatedAt: '2026-12-26T12:00:00Z', touchesVerdict: true, approves: sha('a') });
    world.put(1, { updatedAt: '2026-12-26T12:00:00Z' });
    await previewPrFacts('PAN-1');
    world.put(1, { head: sha('b'), updatedAt: '2026-12-26T12:01:00Z' });
    await previewPrFacts('PAN-1');
    expect(waited).toEqual([false, true, false]);
  });

  it('the Deacon hears from the server when to look again', async () => {
    refusals = 1;
    const [seen] = await lookAtPullRequests([{ repository: 'O/R', number: 1 }]);
    const againAt = seen!.againAt!;
    expect(againAt - Date.now()).toBeGreaterThanOrEqual(40_000);
    // From here on this process is the Deacon.
    resetSecondTriesForTests();
    resetPrFactsPreviewForTests();
    const server = vi.fn(async () => [seen]);
    setPullRequestLooks(server);
    await previewPrFacts('PAN-1');
    await vi.advanceTimersByTimeAsync(againAt - Date.now() - 1);
    await previewPrFacts('PAN-1');
    expect(server).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await previewPrFacts('PAN-1');
    expect(server).toHaveBeenCalledTimes(2);
  });
});

describe('after a restart', () => {
  beforeEach(async () => { await lookAtAll(); });

  it('5 unchanged ones and 20 workspaces with an unlisted one cost nothing', async () => {
    await restart();
    await lookAtAll();
    expect((await look(3)).gate).toMatchObject({ ready: true, facts: { approvedAtHead: true } });
    for (let number = 100; number < 120; number += 1) {
      const { facts, gate } = await look(number);
      expect(facts).toMatchObject({ error: expect.stringContaining('not known'), merged: false, open: false, exists: false });
      expect(gate.ready).toBe(false);
    }
    expect(world.sent).toEqual([]);
  });

  it('one new head is one read', async () => {
    world.put(4, { head: sha('b') });
    await restart();
    await lookAtAll();
    expect(world.sent).toEqual(['graphql']);
  });

  it('a red one stays red before its checks are read again, and costs nothing', async () => {
    // It turned red after the only request, which found it green.
    world.put(2, { checks: [ran('test', 'failure')] });
    await look(2);
    await restart();
    world.put(2, {}, { checksRead: false, checkRows: [] });
    expect((await look(2)).facts).toMatchObject({ checks: 'red', checkFailures: [{ name: 'test' }] });
    world.put(2);
    await look(2);
    expect(world.sent).toEqual([]);
  });

  it.each([['that failed', () => world.broken.add(1)], ['about an older head', () => world.put(1, {}, { headSha: sha('d') })]])('an answer %s is asked for again', async (_, spoil) => {
    world.put(1, { updatedAt: '2026-12-26T11:30:00Z' });
    spoil();
    await look(1);
    world.broken.clear();
    await restart();
    await look(1);
    expect(world.sent).toEqual(['graphql']);
  });

  it('the merge gate reads GitHub, whatever was kept', async () => {
    await restart();
    const pr = world.github.get(1)!;
    world.github.set(1, { ...pr, checks: [ran('test', 'failure')] });
    expect((await look(1)).gate.ready).toBe(true);
    expect((await evaluateIssueMergeGate('PAN-1', {}, { fresh: true })).ready).toBe(false);
    expect(world.sent).toContain('pr view');
    expect(world.sent).not.toContain('graphql');
  });
});

describe('a pull request the pulse does not list', () => {
  it('is not open, because the list of open ones is complete, and not known while there is no list', async () => {
    expect(await hasOpenPullRequest('PAN-1')).toBe(true);
    expect(await hasOpenPullRequest('PAN-100')).toBe(false);
    world.known = false;
    expect(await hasOpenPullRequest('PAN-1')).toBeNull();
    expect(world.sent).toEqual([]);
  });

  const blocker = { kind: 'issue', id: 'PAN-200' } as Parameters<typeof defaultIsMerged>[0];
  it('of a blocker that is stored as merged is confirmed live', async () => {
    stored.ids.add('PAN-200');
    world.github.set(200, { ...world.github.get(1)!, number: 200, state: 'merged' });
    expect(await defaultIsMerged(blocker)).toBe(true);
    expect(world.sent).toContain('pr view');
  });

  it.each([['stored as merged', true], ['not stored', false]])('of a blocker, %s, is tried again after a failed read', async (_, isStored) => {
    if (isStored) stored.ids.add('PAN-200');
    world.github.set(200, { ...world.github.get(1)!, number: 200, state: 'merged' });
    expect(await defaultIsMerged(blocker)).toBe(isStored);
    __resetBlockerWakeStateForTests();
    resetPrFactsCache();
    mocks.runGh.mockRejectedValue(Object.assign(new Error('Command failed: gh'), { stderr: 'HTTP 502: Bad Gateway' }));
    for (let minute = 0; minute < 20; minute += 5) {
      expect(await defaultIsMerged(blocker)).toBe(false);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
    }
    const failed = mocks.runGh.mock.calls.length;
    mocks.runGh.mockImplementation(world.runGh);
    let merged = false;
    // turn-count-ok: the clock is fake, and every turn moves it by 5 minutes.
    for (let minute = 0; minute < 90 && !merged; minute += 5) {
      merged = await defaultIsMerged(blocker);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
    }
    expect(failed).toBeGreaterThan(0);
    expect(merged).toBe(true);
  });

  it('of a blocker that is stored, but not merged live, is not asked about again', async () => {
    stored.ids.add('PAN-200');
    expect(await defaultIsMerged(blocker)).toBe(false);
    const asked = world.sent.length;
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(await defaultIsMerged(blocker)).toBe(false);
    expect(world.sent).toHaveLength(asked);
  });

  it('of any other blocker is asked about once, and not in the first 15 minutes', async () => {
    world.github.set(200, { ...world.github.get(1)!, number: 200, state: 'merged' });
    for (let minute = 0; minute < 14; minute += 1) {
      expect(await defaultIsMerged(blocker)).toBe(false);
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(world.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(await defaultIsMerged(blocker)).toBe(true);
  });
});

describe('a blocker whose repository waits for its first turn (PAN-7683)', () => {
  const refs = [{ kind: 'issue', id: 'PAN-200' }, { kind: 'pr', repo: 'O/R', number: 200 }] as Array<Parameters<typeof defaultIsMerged>[0]>;
  afterEach(() => setDeferred([], 0));

  it.each(refs)('is not asked about until 15 minutes after its turn: $kind', async (ref) => {
    world.github.set(200, { ...world.github.get(1)!, number: 200, state: 'merged' });
    world.known = false;
    setDeferred(['o/r'], 24 * 60 * MINUTE);
    for (let minute = 0; minute < 70; minute += 1) {
      expect(await defaultIsMerged(ref)).toBe(false);
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    setDeferred([], 0);
    // An issue counts from when its repository is known, a pull request from when it could be.
    if (ref.kind === 'issue') world.known = true;
    for (let minute = 0; minute < 15; minute += 1) {
      expect(await defaultIsMerged(ref)).toBe(false);
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(world.sent).toEqual([]);
    expect(await defaultIsMerged(ref)).toBe(true);
  });
});

describe('a pull request that closed without a merge', () => {
  it('is closed for a look, without a request, and settles a notice that reached nobody', async () => {
    world.put(6, { state: 'closed' });
    expect(await previewPrFacts('PAN-6')).toMatchObject({ exists: true, closed: true, merged: false, open: false });
    const open = { kind: 'review', rowId: 'x', at: 0, head: null, prNumber: 6, reason: '', feedbackPath: null } as const;
    expect(settledByPr(open, (await readPrLocally('PAN-6'))!)).toBe('#6 is closed');
    expect(await readPrLocally('PAN-100')).toBeNull();
    expect(world.sent).toEqual([]);
  });
});

describe('an issue whose code is on GitLab', () => {
  it('is looked up there, and not on GitHub', async () => {
    gitlab.repos = [{ forge: 'gitlab', required: true, repoPath: '/repos/x', sourceBranch: 'feature/pan-100' }];
    expect(await previewPrFacts('PAN-100')).toMatchObject({ forge: 'gitlab', number: 12, open: true });
    expect(world.sent).toEqual([]);
  });

  it('is not known without an open merge request there: it may have merged (PAN-7434)', async () => {
    gitlab.repos = [{ forge: 'gitlab', required: true, repoPath: '/repos/x', sourceBranch: 'feature/pan-100' }];
    gitlab.openMrs = [];
    expect(await previewPrFacts('PAN-100')).toMatchObject({ error: expect.stringContaining('not known'), merged: false, open: false, exists: false });
    expect(world.sent).toEqual([]);
  });
});

describe('the checks card of an open page', () => {
  it('sends nothing after a restart when nothing changed', async () => {
    const before = await readPageCheckRuns('PAN-1');
    expect(before).toMatchObject({ pr: { number: 1 }, checkRuns: [{ name: 'test', status: 'completed' }] });
    await restart();
    world.put(1, {}, { checksRead: false, checkRows: [] });
    expect(await readPageCheckRuns('PAN-1')).toEqual(before);
    world.put(1);
    expect(await readPageCheckRuns('PAN-1')).toEqual(before);
    expect(world.sent).toEqual([]);
  });

  it('reads GitHub after a check ended, and after a failed read', async () => {
    await readPageCheckRuns('PAN-1');
    world.put(1, { checks: [ran('test'), ran('lint')] });
    expect((await readPageCheckRuns('PAN-1')).checkRuns).toHaveLength(2);
    world.put(1, { checks: [ran('test'), ran('lint'), ran('build')] });
    mocks.runGh.mockRejectedValue(new Error('offline'));
    expect((await readPageCheckRuns('PAN-1')).error).toBeDefined();
    mocks.runGh.mockImplementation(world.runGh);
    expect((await readPageCheckRuns('PAN-1')).checkRuns).toHaveLength(3);
  });

  it('reads one that is not listed as before', async () => {
    world.github.set(200, { ...world.github.get(1)!, number: 200, state: 'merged' });
    world.lastPage = 200;
    expect((await readPageCheckRuns('PAN-200')).pr).toMatchObject({ number: 200 });
  });
});

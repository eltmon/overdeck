/**
 * PAN-7396: an hour of everything that looks at pull requests and CI, over the
 * real store and reader and a simulated GitHub. It counts every request, so a
 * consumer that asks past the local state fails here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), batch: vi.fn(), committed: new Map<string, string>() }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.batch }));
vi.mock('../../../../lib/github-quota/github-rest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/github-quota/github-rest.js')>()),
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => mocks.committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => mocks.committed.delete(key)),
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  findProjectByPath: () => ({ name: 'repo', path: '/projects/repo', github_repo: 'O/Repo', tracker: 'github' }),
}));
vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'O', repo: 'Repo' }),
}));
vi.mock('../../../../lib/background-exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/background-exec.js')>()),
  backgroundExecFile: vi.fn(async () => ({ stdout: 'origin\n', stderr: '' })),
}));

import { decisionRead, resetDecisionReadsForTests } from '../../../../lib/github-state/decision-read.js';
import { localStateFrom } from '../../../../lib/github-state/local-view.js';
import { setGitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { SEEDED_MS, startLocalReader, type LocalReaderWorld } from '../../../../lib/github-state/__tests__/local-reader-world.js';
import { SimulatedGh } from '../../../../lib/github-state/__tests__/simulated-gh.js';
import { SimulatedGitHub, type SimulatedCheck, type SimulatedStatus } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { GitHubStateStore } from '../../../../lib/github-state/store.js';
import type { PrRecord } from '../../../../lib/github-state/types.js';
import { checkFactsOf, getPrFacts, resetPrFactsCache, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import { previewMemberReadyFacts, previewPrFacts, resetPrFactsPreviewForTests } from '../../../../lib/cloister/pr-facts-preview.js';
import { previewIssueMergeGate } from '../../../../lib/cloister/preview-gate.js';
import { evaluateIssueMergeGate } from '../../../../lib/cloister/merge-gate.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { invalidateRepoPullRequests, listRepoPullRequestsStaleOk, readOpenRepoPullRequests, readRepoPullRequests } from '../../../../lib/overdeck/pr-listing.js';
import { resetLocalListingForTests } from '../../../../lib/overdeck/pr-listing-local.js';
import { listOpenPullRequestsSnapshot } from '../../../../lib/pipeline-membership-gather.js';
import { readIssueMrUrl, resetIssueMrUrlForTests } from '../issue-mr-url.js';
import { readFollowedPullRequest, resetUnlistedPullRequests } from '../pr-sync-local.js';
import { resetRedMainWatchForTests, watchCi } from '../red-main-watch.js';

const REPO = 'O/Repo';
const PATH = '/projects/repo';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ISSUES = [1, 2, 3, 4, 5].map((number) => `PAN-${number}`);
/** What stream B's own reads may take of the 60 attempts of an offline hour is counted with the rest. */
const OFFLINE_LIMIT = 60;

let github: SimulatedGitHub;
let gh: SimulatedGh;
let world: LocalReaderWorld | null = null;
let ciReads = 0;
const spy = { failures: [] as unknown[] };

const check = (id: number, name: string, status = 'completed', conclusion: string | null = 'success') => ({ id, name, status, conclusion });

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  mocks.committed.clear();
  resetBreakersForTests(() => 0.5);
  for (const reset of [resetNetworkCallsForTests, resetDecisionReadsForTests, resetLocalListingForTests, resetPrFactsCache, resetPrFactsPreviewForTests,
    resetIssueMrUrlForTests, resetUnlistedPullRequests, resetRedMainWatchForTests]) reset();
  invalidateRepoPullRequests(PATH);
  ciReads = 0;
  spy.failures = [];
  github = new SimulatedGitHub(mocks.committed);
  gh = new SimulatedGh(github);
  mocks.runGh.mockReset().mockImplementation(gh.runGh);
  mocks.batch.mockReset().mockImplementation(gh.pullRequestBatch);
  github.add(REPO, {
    prs: [
      { number: 1, reviewDecision: 'APPROVED' },
      { number: 2, reviewDecision: 'CHANGES_REQUESTED', mergeable: false },
      { number: 3, mergeable: null },
      { number: 4, state: 'merged', updatedAt: '2026-12-25T10:00:00Z' },
      { number: 5, reviewDecision: 'APPROVED' },
    ],
    checks: { 'sha-1': [check(1, 'test')], 'sha-2': [check(2, 'test', 'completed', 'failure')], 'sha-3': [check(3, 'test', 'in_progress', null)], 'sha-5': [check(5, 'test')] },
  });
});
afterEach(() => {
  world?.stop();
  world = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const attempts = (from: number) => github.count(from) + gh.count(from);
const quiet = (work: Promise<unknown>) => work.catch((error: unknown) => { spy.failures.push(error); });

/** One look of every consumer: the pages, the sweeps and the patrols. */
async function look(): Promise<void> {
  await quiet(readOpenRepoPullRequests(PATH));
  await quiet(readRepoPullRequests(PATH));
  await quiet(listRepoPullRequestsStaleOk(PATH));
  await quiet(listOpenPullRequestsSnapshot('O', 'Repo'));
  for (const issueId of ISSUES) {
    await quiet(previewPrFacts(issueId));
    await quiet(previewIssueMergeGate(issueId));
    await quiet(readIssueMrUrl(issueId, `/projects/repo/workspaces/${issueId}`, {
      derivedUrl: async () => null, askGitHub: async () => (await mocks.runGh(['pr', 'view', issueId.slice(4), '--repo', REPO, '--json', 'url'])).stdout,
    }));
    await quiet(previewMemberReadyFacts(issueId, `https://github.com/${REPO}/pull/${issueId.slice(4)}`));
  }
  for (const number of [1, 2, 3, 4, 5]) {
    await quiet(readFollowedPullRequest({ host: 'github.com', repository: REPO, number }, async () => {
      await mocks.runGh(['pr', 'view', String(number), '--repo', REPO, '--json', 'url,state']);
      return null;
    }));
  }
  await quiet(watchCi({ key: 'repo', repo: REPO }, null, async () => {
    ciReads += 1;
    await mocks.runGh(['pr', 'list', '--repo', REPO, '--state', 'open', '--limit', '1', '--json', 'url']);
    return { state: { verdict: { kind: 'green' }, recovered: [], settled: [] } as never };
  }));
}

async function pass(ms: number, each: () => Promise<void> = look): Promise<void> {
  for (let spent = 0; spent < ms; spent += MINUTE) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    const running = each();
    await vi.advanceTimersByTimeAsync(0);
    await running;
  }
}

describe('an hour of the consumers', () => {
  it('idle: they add no request to the pulse', async () => {
    const hourOf = async (each: () => Promise<void>) => {
      world = startLocalReader(github);
      await vi.advanceTimersByTimeAsync(SEEDED_MS);
      await pass(30 * MINUTE, each);
      const from = Date.now();
      await pass(HOUR, each);
      const spent = { reader: github.count(from), gh: gh.count(from) };
      world.stop();
      return spent;
    };
    const alone = await hourOf(async () => undefined);
    mocks.committed.clear();
    expect(await hourOf(look)).toEqual(alone);
    expect(alone.gh).toBe(0);
    expect(ciReads).toBe(1);
    expect(spy.failures).toEqual([]);
  });

  it('one changed pull request costs reads of that one alone', async () => {
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    await pass(30 * MINUTE);
    const from = Date.now();
    Object.assign(github.pr(REPO, 1), { reviewDecision: 'CHANGES_REQUESTED', updatedAt: '2026-12-25T13:30:00Z' });
    await pass(HOUR);
    const calls = gh.calls.filter((call) => call.at >= from).map((call) => call.args);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(5);
    expect(calls.filter((args) => args[1] === 'graphql')).toEqual([['api', 'graphql', '1']]);
    expect(calls.filter((args) => args[0] === 'pr' && args[1] === 'view').map((args) => args[2])).not.toContain('2');
    expect((await previewPrFacts('PAN-1')).changesRequested).toBe(true);
  });

  it(`offline: fewer than ${OFFLINE_LIMIT} attempts with the reader's own, patrols that want to act included`, async () => {
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    await pass(30 * MINUTE);
    github.down = true;
    const from = Date.now();
    await pass(HOUR, async () => {
      await look();
      // Four patrols that hold a candidate and must ask GitHub before they act.
      for (const issueId of ISSUES.slice(0, 4)) await quiet(decisionRead({ kind: 'merge', subject: issueId }, () => evaluateIssueMergeGate(issueId, {}, { fresh: true })));
    });
    expect(attempts(from)).toBeGreaterThan(0);
    expect(attempts(from)).toBeLessThan(OFFLINE_LIMIT);
    // What was known stays; nothing became empty, closed or merged.
    expect(await readOpenRepoPullRequests(PATH)).toHaveLength(4);
    expect(await previewPrFacts('PAN-1')).toMatchObject({ exists: true, open: true, merged: false });
  });

  it('before anything is known, they report unknown and ask for one pulse, never gh', async () => {
    const refresh = vi.fn(async () => undefined);
    const withdraw = setGitHubLocalState(localStateFrom(() => null, { refresh, hold: () => () => undefined, onChange: () => () => undefined }));
    expect(await readOpenRepoPullRequests(PATH)).toBeNull();
    expect(await readRepoPullRequests(PATH)).toBeNull();
    expect((await previewPrFacts('PAN-1')).error).toBeDefined();
    const gate = await previewIssueMergeGate('PAN-1');
    expect(gate.ready).toBe(false);
    expect(gate.facts.merged || gate.facts.closed).toBe(false);
    expect(await readFollowedPullRequest({ host: 'github.com', repository: REPO, number: 1 }, async () => { throw new Error('asked GitHub'); })).toBe('unknown');
    expect(gh.count()).toBe(0);
    expect(refresh).toHaveBeenCalledWith({ repository: REPO });
    withdraw();
  });
});

describe('the same answer as a live read', () => {
  // The rows of a look come through REST or a webhook, the store and the local state. What one of them loses, the gate judges wrong.
  const link = (path: string) => `https://dagger.cloud/org/traces/${path}`;
  const kinds: Array<[string, SimulatedCheck[], SimulatedStatus[]]> = [
    ['a Dagger Cloud test status', [check(1, 'lint')], [{ context: 'go-client/test', state: 'success', targetUrl: link('1') }]],
    ['a failed Dagger Cloud test status', [check(1, 'lint')], [{ context: 'go-client/test', state: 'failure', targetUrl: link('2') }]],
    ['a status of the same name from elsewhere', [check(1, 'lint')], [{ context: 'go-client/test', state: 'success', targetUrl: 'https://ci.example/3' }]],
    ['a status that still runs', [check(1, 'test')], [{ context: 'deploy/preview', state: 'pending' }]],
    ['a failed CodeRabbit check', [check(1, 'test'), check(2, 'CodeRabbit', 'completed', 'failure')], []],
    ['a failed CodeRabbit status', [check(1, 'test')], [{ context: 'CodeRabbit', state: 'failure', targetUrl: 'https://coderabbit.ai' }]],
    ['no check at all', [], []],
  ];
  const judged = ({ checks, pendingChecks, testChecks, testJobSucceeded, checkFailures }: PrFacts) => ({
    checks, pendingChecks, testChecks, testJobSucceeded, failed: checkFailures?.map(({ name, conclusion }) => `${name} ${conclusion}`).sort(),
  });

  it.each(kinds)('the checks of a look with %s', async (_, checks, statuses) => {
    // It is read once, and its checks end after that.
    const repository = github.repositories.get(REPO.toLowerCase())!;
    repository.checks['sha-1'] = [check(1, 'test', 'in_progress', null)];
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    expect((await previewPrFacts('PAN-1')).checks).toBe('pending');
    repository.checks['sha-1'] = checks;
    repository.statuses = { 'sha-1': statuses };
    for (let minute = 0; minute < 20; minute += 1) await vi.advanceTimersByTimeAsync(MINUTE);
    const live = await getPrFacts('PAN-1', {}, { fresh: true });
    expect(live.error).toBeUndefined();
    expect(judged(await previewPrFacts('PAN-1'))).toEqual(judged(live));
    // Only the look that found it for the first time asked.
    expect(gh.calls.filter((call) => call.args[1] === 'graphql')).toHaveLength(1);
  });

  describe('a commit status that runs after all checks have ended', () => {
    const statusReads = (from = 0) => github.requests.filter((request) => request.at >= from && request.path.endsWith('/status?per_page=100') && request.path.includes('sha-1'));
    const look1 = async () => (await previewPrFacts('PAN-1')).checks;
    const start = async () => {
      const repository = github.repositories.get(REPO.toLowerCase())!;
      repository.checks['sha-1'] = [check(1, 'test', 'in_progress', null)];
      world = startLocalReader(github);
      await vi.advanceTimersByTimeAsync(SEEDED_MS);
      expect(await look1()).toBe('pending');
      repository.checks['sha-1'] = [check(1, 'test')];
      repository.statuses = { 'sha-1': [{ context: 'deploy/preview', state: 'pending' }] };
      return repository;
    };

    it('that never ends is asked about at most once per pulse, and more and more rarely', async () => {
      await start();
      const from = Date.now();
      for (let minute = 0; minute < 180; minute += 1) {
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(await look1()).toBe('pending');
      }
      const reads = statusReads(from).map((request) => request.at);
      const pulses = github.requests.filter((request) => request.kind === 'graphql' && request.at >= from).map((request) => request.at);
      expect(reads.length).toBeGreaterThan(1);
      // Between two pulses there is never more than one.
      expect(pulses.slice(1).every((at, index) => reads.filter((read) => read >= pulses[index]! && read < at).length <= 1)).toBe(true);
      expect(reads.length).toBeLessThanOrEqual(8);
      expect(reads.at(-1)! - reads.at(-2)!).toBeGreaterThan(30 * MINUTE);
    });

    it('that cannot be read leaves the look pending, never green, until it answers', async () => {
      const repository = await start();
      github.fail = (request) => (request.path.includes('/status?') ? new Error('HTTP 502') : null);
      for (let minute = 0; minute < 60; minute += 1) {
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(await look1()).toBe('pending');
      }
      expect(statusReads().length).toBeGreaterThan(1);
      github.fail = null;
      repository.statuses = { 'sha-1': [{ context: 'deploy/preview', state: 'success' }] };
      for (let minute = 0; minute < 70; minute += 1) await vi.advanceTimersByTimeAsync(MINUTE);
      expect(await look1()).toBe('green');
    });

    it('that cannot be read is not green either when a webhook brought the end of the last check', async () => {
      await start();
      world!.store.applyCheckRun(REPO, 'sha-1', { id: 1, suiteId: null, name: 'test', status: 'completed', conclusion: 'success', startedAt: null, completedAt: null } as never);
      github.fail = (request) => (request.path.includes('/status?') ? new Error('HTTP 502') : null);
      for (let minute = 0; minute < 20; minute += 1) await vi.advanceTimersByTimeAsync(MINUTE);
      expect(statusReads().length).toBeGreaterThan(1);
      expect(await look1()).toBe('pending');
    });

    it('that is required and never comes does not hold the look: a decision does not see it either', async () => {
      const repository = await start();
      // GitHub says "expected" for the commit, and has no row for it.
      repository.statuses = {};
      repository.missesRequiredStatus = true;
      for (let minute = 0; minute < 20; minute += 1) await vi.advanceTimersByTimeAsync(MINUTE);
      expect(await look1()).toBe('green');
    });
  });

  it('a Dagger Cloud test status that comes as a webhook', async () => {
    const store = new GitHubStateStore();
    const record = { key: { repository: REPO.toLowerCase() }, headSha: 'abc' } as unknown as PrRecord;
    store.applyStatus(REPO, 'abc', { context: 'go-client/test', state: 'success', targetUrl: link('4'), at: 1 });
    expect(checkFactsOf(store.checkRows(record) as never).testChecks).toBe('green');
  });

  it('the previews of facts and gate equal the live ones for every issue', async () => {
    const live = async (issueId: string) => ({ facts: (await evaluateIssueMergeGate(issueId, {}, { fresh: true })) });
    const before = Object.fromEntries(await Promise.all(ISSUES.map(async (id) => {
      const running = live(id);
      await vi.advanceTimersByTimeAsync(30_000);
      return [id, await running] as const;
    })));
    world = startLocalReader(github);
    await vi.advanceTimersByTimeAsync(SEEDED_MS);
    for (const id of ISSUES) {
      const running = previewIssueMergeGate(id);
      await vi.advanceTimersByTimeAsync(30_000);
      const now = await running;
      const old = before[id]!.facts;
      expect({ id, ready: now.ready, open: now.facts.open, merged: now.facts.merged, head: now.facts.headSha, number: now.facts.number })
        .toEqual({ id, ready: old.ready, open: old.facts.open, merged: old.facts.merged, head: old.facts.headSha, number: old.facts.number });
      if (old.facts.open) expect({ checks: now.facts.checks, mergeable: now.facts.mergeable }).toEqual({ checks: old.facts.checks, mergeable: old.facts.mergeable });
    }
  });
});

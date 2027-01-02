import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { emitOnly, listWatches, committed, registered, standingItems } = vi.hoisted(() => ({
  standingItems: [] as unknown[],
  registered: [] as Array<{ key: string; config: { name: string; path: string; github_repo: string } }>,
  emitOnly: vi.fn(), listWatches: vi.fn(async () => [] as unknown[]), committed: new Map<string, string>(),
}));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly, subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: listWatches }));
vi.mock('../../../../lib/overdeck/managed-bot-item-records.js', () => ({ listStandingManagedBotItems: () => standingItems }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-quota/github-rest.js', () => ({
  githubRest: () => { throw new Error('the test injects it'); },
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));

// The path of projects.yaml is fixed when the module loads, before a test has its own home.
vi.mock('../../../../lib/projects.js', async (original) => {
  const actual = await original<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    listProjectsAsync: async () => (registered.length > 0 ? registered : actual.listProjectsAsync()),
    findProjectByPath: (path: string) => registered.find(({ config }) => config.path === path)?.config ?? actual.findProjectByPath(path),
  };
});

import { githubGraphqlPartial } from '../../../../lib/github-quota/graphql-partial.js';
import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import { SimulatedGitHub } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import { resetCheckPlansForTests, setCheckPlans } from '../../../../lib/github-state/check-plans.js';
import { currentDeferred } from '../../../../lib/github-state/deferred.js';
import type { GitHubReaderMode } from '../../../../lib/github-state/config.js';
import { issuesSaidSince, resetIssueEventsForTests } from '../../../../lib/github-state/issue-events.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { resetPrEventsForTests, verdictStands } from '../../../../lib/github-state/pr-events.js';
import { pulseAskers, resetPulseAskersForTests } from '../../../../lib/github-state/pulse-askers.js';
import type { SavedState } from '../../../../lib/github-state/saved.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { FIRST_ANSWER_WAIT_MS, firstAnswer, holdForFirstAnswer } from '../../../../lib/network/first-answer.js';
import { networkCall, resetNetworkCallsForTests, withDeliberateLane } from '../../../../lib/network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { liveRing, resetCommitRingForTests } from '../github-wait/commit-ring.js';
import { githubStateSource } from '../github-wait/sources.js';
import { gitHubLocalStateSnapshot, gitHubReaderStatus, gitHubRepositoriesWaitedOn, REMOTE_HOLD_MS, startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';

const MINUTE = 60_000;
const SHA = 'a'.repeat(40);
const repository = { full_name: 'O/R' };
const pullRequest = { number: 8, state: 'open', head: { ref: 'feature/pan-8', sha: SHA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } }, updated_at: '2026-12-19T12:00:00Z', mergeable: true };
const checkSuite = { id: 5, status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: SHA, app: { slug: 'github-actions' } };

let home: string;
let github: SimulatedGitHub;
let stop: () => void = () => undefined;
let saved: SavedState;
const previousHome = process.env.OVERDECK_HOME;
const deps = (over: Partial<GitHubStateServiceDeps> = {}): GitHubStateServiceDeps => ({
  graphql: github.graphql, rest: github.rest as unknown as NonNullable<GitHubStateServiceDeps['rest']>, readMode: async () => 'serve', readSaved: async () => ({}), writeSaved: async (state) => { saved = structuredClone(state); },
  listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true, ...over,
});
const started = async (over: Partial<GitHubStateServiceDeps> = {}, isPeerDashboard = false) => {
  stop = startGitHubStateService({ isPeerDashboard }, deps(over));
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-state-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-19T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  committed.clear();
  registered.length = 0;
  standingItems.length = 0;
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetCommitRingForTests();
  resetCheckPlansForTests();
  resetPulseAskersForTests();
  emitOnly.mockClear();
  github = new SimulatedGitHub(committed);
  github.add('o/r', { prs: [{ number: 7 }] });
});
afterEach(async () => {
  stop();
  setResting(NOTHING_RESTS, 0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  await flushLedgerWrites();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('startGitHubStateService (PAN-6698 WI-14, PAN-7396)', () => {
  it.each([['mode off', 'off', false, 'off'], ['a peer dashboard', 'serve', true, null]] as const)('%s: runs nothing and provides nothing', async (_name, mode, peer, snapshot) => {
    await started({ readMode: async () => mode as GitHubReaderMode }, peer);
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(github.requests).toEqual([]);
    expect(emitOnly).not.toHaveBeenCalled();
    expect(gitHubLocalState()).toBeNull();
    if (!peer) expect(await gitHubLocalStateSnapshot()).toBe(snapshot);
  });

  it('provides a state that knows nothing before the config is read, and none after the stop', async () => {
    stop = startGitHubStateService({ isPeerDashboard: false }, deps());
    expect(gitHubLocalState()!.openPullRequests('o/r')).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gitHubLocalState()!.openPullRequests('O/R')?.value).toHaveLength(1);
    stop();
    expect(gitHubLocalState()).toBeNull();
  });

  it('PAN-7396 D: a refresh, a hold and a listener from before the reader exists all reach it', async () => {
    let readMode = (_mode: GitHubReaderMode): void => undefined;
    stop = startGitHubStateService({ isPeerDashboard: false }, deps({ readMode: () => new Promise((resolve) => { readMode = resolve; }), relayRunning: () => false }));
    const local = gitHubLocalState()!;
    const heard = vi.fn();
    local.onChange(heard);
    const release = local.hold('o/r');
    const seen = local.refresh().then(() => local.issuesChangedAt('o/r')?.value);
    await vi.advanceTimersByTimeAsync(1_000);
    readMode('serve');
    await vi.advanceTimersByTimeAsync(1_000);
    // One pulse answers it, well within the 15 seconds the issue poller waits.
    expect(await seen).toBe('2026-12-25T11:00:00Z');
    expect(heard).toHaveBeenCalledWith(['o/r']);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(github.count(0, Infinity, 'graphql')).toBe(3);
    release();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(github.count(0, Infinity, 'graphql')).toBe(3);
  });

  it('reads the checks of a pull request that an item of a bot waits for, whatever its branch is called (PAN-8445)', async () => {
    github.add('o/r', { prs: [{ number: 7, branch: 'trial/one' }] });
    await started({ relayRunning: () => false });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const isRead = () => gitHubLocalState()!.pullRequest('o/r', 7)!.value.checksRead;
    expect(isRead()).toBe(false);
    standingItems.push({ wait: { on: { kind: 'pull-request' } }, pullRequest: { host: 'github.com', repository: 'O/R', number: 7 } });
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(isRead()).toBe(true);
  });

  it('names the repositories somebody waits on: a hold here, one of the Deacon, and a wait for a pull request (PAN-7680)', async () => {
    expect(gitHubRepositoriesWaitedOn()).toEqual([]);
    for (const name of ['o/held', 'o/deacon', 'o/waited']) github.add(name, { prs: [{ number: 7 }] });
    await started({ listRepositories: async () => ['O/R', 'O/Held', 'O/Deacon', 'O/Waited'] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gitHubRepositoriesWaitedOn()).toEqual([]);
    const release = gitHubLocalState()!.hold('O/Held');
    await gitHubLocalStateSnapshot({ hold: ['o/deacon'] });
    const releaseWait = githubStateSource().holdInterest('pr:github.com/o/waited#7');
    await vi.advanceTimersByTimeAsync(0);
    expect(gitHubRepositoriesWaitedOn().sort()).toEqual(['o/deacon', 'o/held', 'o/waited']);
    release();
    releaseWait();
    await vi.advanceTimersByTimeAsync(REMOTE_HOLD_MS);
    expect(gitHubRepositoriesWaitedOn()).toEqual([]);
  });

  it.each([
    ['the reader is off', { readMode: async () => 'off' }],
    ['the service cannot start', { readSaved: async () => { throw new Error('disk'); } }],
    ['there is no tracked repository', { listRepositories: async () => [] }],
  ] as Array<[string, Partial<GitHubStateServiceDeps>]>)('PAN-7441: automatic reads do not wait when %s', async (_name, over) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    holdForFirstAnswer('api.github.com');
    const run = vi.fn(async () => 'answer');
    const call = networkCall({ host: 'api.github.com', lane: 'background' }, run);
    await started(over);
    await expect(call).resolves.toBe('answer');
    expect(github.requests).toEqual([]);
  });

  it('PAN-7441: a snapshot that waits for the first answer comes with it, or after 10 seconds without', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let answer = (): void => undefined;
    const graphql: NonNullable<GitHubStateServiceDeps['graphql']> = async (query) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return github.graphql(query);
    };
    holdForFirstAnswer('api.github.com');
    await started({ graphql });
    const [early, late] = [vi.fn(), vi.fn()];
    void gitHubLocalStateSnapshot({ first: true }).then(early);
    await vi.advanceTimersByTimeAsync(FIRST_ANSWER_WAIT_MS - 1);
    expect(early).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(early.mock.calls[0]![0]).toMatchObject({ waiting: true, repositories: {} });
    expect(await gitHubLocalStateSnapshot({ first: true })).toMatchObject({ waiting: true });
    answer();
    await vi.advanceTimersByTimeAsync(0);
    void gitHubLocalStateSnapshot({ first: true }).then(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.mock.calls[0]![0]).not.toHaveProperty('waiting');
    expect(late.mock.calls[0]![0]).toMatchObject({ repositories: { 'o/r': { open: { restored: false } } } });
  });

  it('PAN-7441: a snapshot asked for before the pulse was answered is one from after it', async () => {
    holdForFirstAnswer('api.github.com');
    const snapshot = gitHubLocalStateSnapshot({ first: true });
    await started();
    expect(await snapshot).toMatchObject({ repositories: { 'o/r': { open: { restored: false } } } });
    expect(await snapshot).not.toHaveProperty('waiting');
  });

  it('PAN-7396 D: a refresh from before the start settles when the reader is off, and when the dashboard stops', async () => {
    stop = startGitHubStateService({ isPeerDashboard: false }, deps({ readMode: async () => 'off' }));
    await expect(gitHubLocalState()!.refresh()).resolves.toBeUndefined();
    stop = startGitHubStateService({ isPeerDashboard: false }, deps({ readMode: () => new Promise(() => undefined) }));
    const waiting = gitHubLocalState()!.refresh();
    stop();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('waits for beforeStart, but at most 5 seconds, and starts also when it fails (PAN-7684)', async () => {
    let looked = (): void => undefined;
    await started({ beforeStart: () => new Promise((resolve) => { looked = resolve; }) });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(github.count(0, Infinity, 'graphql')).toBe(0);
    looked();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(github.count(0, Infinity, 'graphql')).toBe(1);
    stop();
    await started({ beforeStart: () => new Promise(() => undefined) });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(github.count(0, Infinity, 'graphql')).toBe(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(github.count(0, Infinity, 'graphql')).toBe(2);
    stop();
    await started({ beforeStart: async () => { throw new Error('no database'); } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(github.count(0, Infinity, 'graphql')).toBe(3);
  });

  it('a lacking answer does not ask about a resting repository, a change and a person do (PAN-7684)', async () => {
    github.add('o/awake');
    setResting({ projects: ['r'], repositories: ['o/r'], linear: false }, 24 * 60 * MINUTE);
    await started({ listRepositories: async () => ['O/R', 'o/awake'] });
    await vi.advanceTimersByTimeAsync(MINUTE);
    const about = () => github.requests.filter((request) => request.repositories.some((name) => name.toLowerCase() === 'o/r')).length;
    const local = gitHubLocalState()!;
    await local.refresh({ repository: 'O/R' });
    await gitHubLocalStateSnapshot({ refresh: 'O/R' });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(about()).toBe(0);

    const ask = async (refresh: () => Promise<unknown>) => {
      const answered = refresh();
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      await answered;
      return about();
    };
    expect(await ask(() => local.refresh({ repository: 'o/r', changed: true }))).toBe(1);
    expect(await ask(() => local.refresh({ repository: 'o/r', soon: true }))).toBe(2);
    expect(await ask(() => gitHubLocalStateSnapshot({ refresh: 'o/r', changed: true }))).toBe(3);
    expect(await ask(() => withDeliberateLane(() => local.refresh({ repository: 'o/r' })))).toBe(4);
    // It wakes up: one pulse, and nobody has to ask.
    expect(await ask(async () => setResting(NOTHING_RESTS, 0))).toBeGreaterThan(4);
  });

  it('does not ask about a repository with a lasting failure, a change and a person do (PAN-7746)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    github.add('o/unreadable', { unreadable: 'Resource not accessible' });
    // Unattended, so that a full pulse comes only every 30 minutes.
    await started({ listRepositories: async () => ['o/r', 'o/unreadable'], attended: async () => false });
    await vi.advanceTimersByTimeAsync(MINUTE);
    // A full pulse asks about both, so only an ask about this one counts.
    const about = () => github.requests.filter((request) => request.repositories.join() === 'o/unreadable').length;
    const local = gitHubLocalState()!;
    const ask = async (refresh: () => Promise<unknown>) => {
      // The reader itself holds back a repeated ask about a failed repository for 5 minutes.
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      const before = about();
      const answered = refresh();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await answered;
      return about() - before;
    };
    expect(await ask(() => local.refresh({ repository: 'O/Unreadable' }))).toBe(0);
    expect(await ask(() => gitHubLocalStateSnapshot({ refresh: 'o/unreadable' }))).toBe(0);
    expect(await ask(() => local.refresh({ repository: 'o/unreadable', changed: true }))).toBe(1);
    expect(await ask(() => withDeliberateLane(() => local.refresh({ repository: 'o/unreadable' })))).toBe(1);

    // A check that works again ends it, so a later missing answer asks as before.
    github.add('o/unreadable');
    expect(await ask(() => local.refresh({ repository: 'o/unreadable', changed: true }))).toBe(1);
    expect(gitHubReaderStatus()!.repositories['o/unreadable']!.failure).toBeNull();
    expect(await ask(() => local.refresh({ repository: 'o/unreadable' }))).toBe(1);
  });

  describe('a repository with more than 1000 open pull requests (PAN-7902)', () => {
    const LARGE = 'acme/huge';
    const strangers = Array.from({ length: 1_001 }, (_, at) => ({ number: 10_000 + at, branch: `topic-${at}` }));
    const large = (over: Partial<GitHubStateServiceDeps> = {}) => {
      github.add(LARGE, { prs: [...strangers, { number: 1, branch: 'feature/acme-1' }] });
      return started({ listRepositories: async () => [LARGE], workBranches: async () => ['feature/acme-1'], ...over });
    };

    it('a reader that lacks the whole list causes no request in an hour', async () => {
      await large();
      await vi.advanceTimersByTimeAsync(1_000);
      const hour = async (each: () => Promise<unknown>) => {
        const from = github.requests.length;
        for (let at = 0; at < 120; at += 1) {
          void each();
          await vi.advanceTimersByTimeAsync(30_000);
        }
        return github.requests.length - from;
      };
      const alone = await hour(async () => undefined);
      expect(gitHubLocalState()!.openPullRequests(LARGE)).toBeNull();
      expect(alone).toBeGreaterThan(0);
      expect(await hour(() => gitHubLocalState()!.refresh({ repository: LARGE }))).toBe(alone);
      expect(await hour(() => gitHubLocalStateSnapshot({ refresh: LARGE }))).toBe(alone);
    });

    it('a person and a change are answered as early as for any other repository', async () => {
      github.add('o/small');
      await large({ listRepositories: async () => [LARGE, 'o/small'] });
      const soonAfter = async (repository: string, refresh: () => Promise<unknown>) => {
        await vi.advanceTimersByTimeAsync(MINUTE);
        const from = Date.now();
        void refresh();
        await vi.advanceTimersByTimeAsync(MINUTE);
        return github.requests.find(({ at, repositories }) => at >= from && repositories.includes(repository))!.at - from;
      };
      await vi.advanceTimersByTimeAsync(5 * MINUTE + 10_000);
      for (const repository of [LARGE, 'o/small']) {
        expect(await soonAfter(repository, () => withDeliberateLane(() => gitHubLocalState()!.refresh({ repository })))).toBe(0);
      }
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(await soonAfter(LARGE, () => gitHubLocalState()!.refresh({ repository: LARGE, changed: true }))).toBe(0);
    });

    it('a snapshot about all is answered from a fresh own part', async () => {
      await large();
      await vi.advanceTimersByTimeAsync(1_000);
      const before = github.requests.length;
      await gitHubLocalStateSnapshot({ refresh: true });
      expect(github.requests).toHaveLength(before);
    });

    it('finds the pull request of a real git worktree', async () => {
      const checkout = join(home, 'huge');
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: checkout, stdio: 'pipe' });
      await mkdir(checkout);
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'one');
      git('worktree', 'add', '-q', '-b', 'odd-branch', join(home, 'odd'));
      registered.push({ key: 'huge', config: { name: 'Huge', path: checkout, github_repo: LARGE } });
      github.add(LARGE, { prs: [...strangers, { number: 2, branch: 'odd-branch' }] });
      await started({ listRepositories: async () => [LARGE] });
      await eventually(() => expect(gitHubLocalState()!.ownPullRequests!(LARGE)?.value.map((pr) => pr.key.number)).toEqual([2]));
      expect(gitHubLocalState()!.ownPullRequests!(LARGE)!.branches).toContain('odd-branch');
    });
  });

  it('a request about all is answered from a fresh pulse while one repository rests (PAN-7684)', async () => {
    github.add('o/awake');
    setResting({ projects: ['r'], repositories: ['o/r'], linear: false }, 24 * 60 * MINUTE);
    await started({ listRepositories: async () => ['O/R', 'o/awake'] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(github.count(0, Infinity, 'graphql')).toBe(1);
    await gitHubLocalStateSnapshot({ refresh: true });
    expect(github.count(0, Infinity, 'graphql')).toBe(1);
  });

  it('leaves to their turn the repositories where nothing goes on, and says which (PAN-7683)', async () => {
    const names = Array.from({ length: 40 }, (_, index) => `o/q${index}`);
    for (const name of names) github.add(name);
    const quiet = { kind: 'quiet', reason: 'none', everyMs: 6 * 60 * MINUTE } as const;
    setCheckPlans(new Map([...names.map((name) => [name, quiet] as const), ['o/r', { kind: 'work', reason: 'agent', everyMs: MINUTE }]]), 24 * 60 * MINUTE);
    await started({ listRepositories: async () => [...names, 'O/R'] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(currentDeferred()).toHaveLength(11);
    const late = currentDeferred()[0]!;
    const sent = () => github.count(0, Infinity, 'graphql');
    const local = gitHubLocalState()!;
    // The Deacon lacks an answer about one, and about all: only the required one is looked at, and that is fresh.
    await gitHubLocalStateSnapshot({ refresh: late });
    await gitHubLocalStateSnapshot({ refresh: true });
    await local.refresh({ repository: late });
    expect(sent()).toBe(1);
    // It changed.
    await Promise.all([local.refresh({ repository: late, changed: true }), vi.advanceTimersByTimeAsync(1_000)]);
    expect(sent()).toBe(2);
    expect(local.openPullRequests(late)).not.toBeNull();
    expect(currentDeferred()).not.toContain(late);
    stop();
    expect(currentDeferred()).toEqual([]);
  });

  it('serves when the config cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await started({ readMode: async () => { throw new Error('bad yaml'); } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(github.count(0, Infinity, 'graphql')).toBe(1);
  });

  it('a webhook reaches waits, readers and events, and CI goes to the ring', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(1_000);
    emitOnly.mockClear();
    const heard = vi.fn();
    const unsubscribe = githubStateSource().onChange('github:o/r', heard);
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    noteGitHubWebhook('check_suite', { action: 'completed', repository, check_suite: checkSuite });
    unsubscribe();
    expect(heard).toHaveBeenCalled();
    expect(emitOnly.mock.calls.map(([event]) => event.type)).toEqual(['github.pr_state_changed', 'github.ci_state_changed']);
    expect(emitOnly.mock.calls[0]![0].payload).toMatchObject({ key: { repository: 'o/r', number: 8 }, headSha: SHA, snapshot: { state: 'open', mergeable: true } });
    expect(liveRing.size).toBe(1);
    expect(gitHubLocalState()!.pullRequest('o/r', 8)?.value.headBranch).toBe('feature/pan-8');
    const serving = githubStateSource();
    stop();
    expect(githubStateSource()).not.toBe(serving);
  });

  it('after a time without network, what events said explains nothing (PAN-7574, PAN-7575)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    resetIssueEventsForTests();
    resetPrEventsForTests();
    await started();
    await vi.advanceTimersByTimeAsync(MINUTE);
    const readAt = Date.now();
    const updated_at = new Date(readAt).toISOString();
    noteGitHubWebhook('issues', { action: 'labeled', repository, issue: { number: 1, updated_at } } as never);
    noteGitHubWebhook('pull_request', { action: 'labeled', repository, pull_request: { ...pullRequest, updated_at } } as never);
    const explained = () => [issuesSaidSince('o/r', updated_at, readAt) !== null, verdictStands('o/r', 8, updated_at, readAt)];
    expect(explained()).toEqual([true, true]);
    // Any request notices it: the dashboard, a page or an agent.
    const ask = () => networkCall({ host: 'api.github.com', lane: 'foreground' }, async () => {
      if (github.down) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    }).catch(() => undefined);
    github.down = true;
    for (let i = 0; i < 3; i += 1) await ask();
    expect(explained()).toEqual([true, true]);
    github.down = false;
    for (let i = 0; i < 6; i += 1) { await vi.advanceTimersByTimeAsync(MINUTE); await ask(); }
    expect(explained()).toEqual([false, false]);
  });

  it('a comment on a known pull request reaches the pages, with the same version', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(MINUTE);
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    const { version } = emitOnly.mock.calls.at(-1)![0].payload;
    emitOnly.mockClear();
    noteGitHubWebhook('issue_comment', { action: 'created', repository, issue: { number: 8, pull_request: {} } });
    noteGitHubWebhook('issue_comment', { action: 'created', repository, issue: { number: 999, pull_request: {} } });
    expect(emitOnly.mock.calls.map(([event]) => event)).toMatchObject([{ type: 'github.pr_state_changed', payload: { key: { number: 8 }, version } }]);
  });

  it('the plan of a repository says how often it is asked about', async () => {
    setCheckPlans(new Map([['O/R', { kind: 'open', reason: 'on-screen', everyMs: 15 * MINUTE }]]), 24 * 60 * MINUTE);
    await started();
    await vi.advanceTimersByTimeAsync(MINUTE);
    noteGitHubWebhook('issues', { action: 'edited', repository, issue: { updated_at: '2026-12-26T13:00:00Z' } } as never);
    expect(gitHubLocalState()!.issuesChangedAt('o/r')?.value).toBe('2026-12-26T13:00:00Z');
    await vi.advanceTimersByTimeAsync(4 * MINUTE + 10_000);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(github.count(from, Infinity, 'graphql')).toBe(4);
  });

  it('saves what it knows, and the next start shows it before GitHub answers', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    const before = saved['o/r']!;
    before.view.open!.restored = true;
    github.down = true;
    await started({ readSaved: async () => ({ 'o/r': before }) });
    const snapshot = await gitHubLocalStateSnapshot();
    expect(snapshot).toMatchObject({ repositories: { 'o/r': { open: { restored: true, value: [{ key: { number: 7 } }] } } } });
    expect(gitHubLocalState()!.openPullRequests('o/r')).toBeNull();
  });

  it('the Deacon gets a new look while the finished pull requests are the ones from disk, although the open ones are new (PAN-7619)', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    const before = saved['o/r']!;
    before.view.open!.restored = before.view.finished!.restored = true;
    github.repositories.get('o/r')!.leftOut = 'finished';
    await started({ readSaved: async () => ({ 'o/r': before }) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await gitHubLocalStateSnapshot()).toMatchObject({ repositories: { 'o/r': { open: { restored: false }, finished: { restored: true } } } });
    github.repositories.get('o/r')!.leftOut = undefined;
    const ask = async () => {
      // The last request counts for the millisecond it was sent in.
      await vi.advanceTimersByTimeAsync(1);
      const from = Date.now();
      let answer: unknown;
      void gitHubLocalStateSnapshot({ refresh: 'o/r' }).then((snapshot) => { answer = snapshot; });
      await eventually(() => expect(answer).toBeDefined(), { intervalMs: 1_000 });
      expect(answer).toMatchObject({ repositories: { 'o/r': { finished: { restored: false } } } });
      return github.count(from, Infinity, 'graphql');
    };
    expect(await ask()).toBe(1);
    expect(await ask()).toBe(0);
  });

  it('an approval by Overdeck has its name in the pulse that follows, and does not wait for the low-data mode (PAN-7619)', async () => {
    await started({ relayRunning: () => true });
    await vi.advanceTimersByTimeAsync(MINUTE);
    setDataModeState({ setting: 'low', low: true, reason: 'iPhone hotspot' });
    try {
      const from = Date.now();
      await gitHubLocalState()!.refresh({ repository: 'O/R', soon: true });
      expect(pulseAskers(['o/r']).names).toEqual(['event approval']);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(github.count(from, Infinity, 'graphql')).toBe(1);
    } finally {
      resetDataModeForTests();
    }
  });

  it('says how old what it shows from disk is, until GitHub answers', async () => {
    await started();
    expect(gitHubReaderStatus()).not.toHaveProperty('savedAt');
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    const before = saved;
    const confirmedAt = before['o/r']!.view.open!.confirmedAt;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    github.down = true;
    await started({ readSaved: async () => before });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(gitHubReaderStatus()).toMatchObject({ lastPulseAt: null, savedAt: confirmedAt });
    github.down = false;
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(gitHubReaderStatus()!.lastPulseAt).not.toBeNull();
    expect(gitHubReaderStatus()).not.toHaveProperty('savedAt');
  });

  it('the snapshot changes its version with each pulse, and its hold ends unless renewed', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(1_000);
    const first = await gitHubLocalStateSnapshot({ hold: ['O/R', 'o/unknown'] });
    expect(await gitHubLocalStateSnapshot()).toEqual(first);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(REMOTE_HOLD_MS + 1_000);
    expect(github.count(from, Infinity, 'graphql')).toBe(1);
    expect(await gitHubLocalStateSnapshot()).not.toMatchObject({ version: (first as { version: string }).version });
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(github.count(from, Infinity, 'graphql')).toBe(1);
  });

  describe('the runs of main after a merge (PAN-7561)', () => {
    const reads = () => github.restPaths().filter((path) => path.includes('/actions/')).length;
    let updated = 0;
    const event = (suite: number, file: string, sha: string, status: string, conclusion: string | null) => {
      const at = new Date(Date.now() + (updated += 1)).toISOString();
      noteGitHubWebhook('workflow_run', { action: status, repository, workflow_run: { event: 'push', check_suite_id: suite, head_sha: sha, head_branch: 'main', path: `.github/workflows/${file}`, status, conclusion, created_at: at, updated_at: at } } as never);
    };
    const pulse = async (sha: string, rollup: string) => {
      github.repositories.get('o/r')!.head = { sha, rollup };
      await vi.advanceTimersByTimeAsync(16 * MINUTE);
      return reads();
    };
    beforeEach(async () => {
      await started();
      await vi.advanceTimersByTimeAsync(1_000);
      noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest }); // Webhooks arrive.
      await Promise.all([githubStateSource().readCi('o/r', 'main'), vi.advanceTimersByTimeAsync(1_000)]);
      expect(reads()).toBe(1);
    });

    it.each([['all events came', true, 1], ['the last event got lost', false, 2]])('%s', async (_name, allCame, times) => {
      noteGitHubWebhook('push', { repository, ref: 'refs/heads/main', after: 'main-2' });
      event(9, 'ci.yml', 'main-2', 'in_progress', null);
      expect(await pulse('main-2', 'PENDING')).toBe(1);
      if (allCame) event(9, 'ci.yml', 'main-2', 'completed', 'success');
      expect(await pulse('main-2', 'SUCCESS')).toBe(times);
    });

    it('the end of one workflow got lost, and another one failed', async () => {
      event(9, 'ci.yml', 'main-2', 'in_progress', null);
      event(10, 'guard.yml', 'main-2', 'completed', 'failure');
      expect(await pulse('main-2', 'PENDING')).toBe(1);
      expect(await pulse('main-2', 'FAILURE')).toBe(2);
    });

    it('a commit runs again, and the end of that got lost', async () => {
      event(9, 'ci.yml', 'main-1', 'in_progress', null);
      expect(await pulse('main-1', 'PENDING')).toBe(1);
      // The state is the one of the first read again.
      expect(await pulse('main-1', 'SUCCESS')).toBe(2);
    });
  });

  it('a busy hour with webhooks: eight agents push, get checked and reviewed all the time', async () => {
    const names = Array.from({ length: 8 }, (_, index) => `o/busy${index}`);
    for (const name of names) github.add(name, { prs: [{ number: 7 }], checks: { 'sha-7': [{ id: 1, name: 'lint', status: 'completed', conclusion: 'success' }] } });
    await started({ listRepositories: async () => names });
    const send = (name: string, event: string, payload: object) => noteGitHubWebhook(event, { repository: { full_name: name }, ...payload } as never);
    let from = 0;
    // Half an hour to settle, then the hour that counts, which begins after the pulse due then.
    for (let at = 0; at < 180; at += 1) {
      if (at === 60) from = Date.now() + 1;
      const name = names[at % 8]!;
      const sha = `sha-${at}`;
      const row = { id: 1000 + at, name: 'lint', status: 'completed', conclusion: 'success' };
      const updatedAt = new Date().toISOString();
      Object.assign(github.pr(name, 7), { sha, updatedAt });
      github.repositories.get(name)!.checks[sha] = [row];
      const pr = { ...pullRequest, number: 7, head: { ...pullRequest.head, ref: 'feature/pan-7', sha }, updated_at: updatedAt, mergeable: null };
      send(name, 'pull_request', { action: 'synchronize', pull_request: pr });
      send(name, 'check_run', { action: 'completed', check_run: { ...row, head_sha: sha, app: { slug: 'github-actions' }, started_at: updatedAt, completed_at: updatedAt, check_suite: { id: 1, head_branch: 'feature/pan-7' } } });
      send(name, 'pull_request_review', { action: 'submitted', pull_request: pr, review: { state: 'approved' } });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    const counts = { graphql: github.count(from, Infinity, 'graphql'), rest: github.count(from, Infinity, 'rest') };
    // No full pulse comes on top: each repository was just asked about (PAN-7683).
    expect(counts).toEqual({ graphql: 30, rest: 0 });
  });

  describe('through the real GraphQL door', () => {
    const post = vi.fn<(names: string[]) => Response | null>();
    const graphql: NonNullable<GitHubStateServiceDeps['graphql']> = (query, signal) => githubGraphqlPartial(query, {}, { caller: 'github-state', ...(signal ? { signal } : {}) }, {
      userToken: async () => 'token',
      fetchImpl: (async (_url: string, init: RequestInit) => {
        const sent = (JSON.parse(String(init.body)) as { query: string }).query;
        return post([...sent.matchAll(/repository\(/g)].map(String)) ?? Response.json(await github.graphql(sent));
      }) as unknown as typeof fetch,
    });
    beforeEach(() => {
      post.mockReset().mockReturnValue(null);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    const sizes = () => post.mock.calls.map(([names]) => names.length);

    it('applies a partial answer', async () => {
      github.add('o/unreadable', { unreadable: 'Resource not accessible' });
      await started({ graphql, listRepositories: async () => ['o/r', 'o/unreadable'] });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(gitHubLocalState()!.openPullRequests('o/r')?.value).toHaveLength(1);
      expect(gitHubLocalState()!.openPullRequests('o/unreadable')).toBeNull();
    });

    it('PAN-7441: sends the first pulse although automatic reads are held, and lets them go when it was applied', async () => {
      holdForFirstAnswer('api.github.com');
      const seen = networkCall({ host: 'api.github.com', lane: 'background' }, async () => gitHubLocalState()!.openPullRequests('o/r')?.value.length);
      await started({ graphql });
      await expect(seen).resolves.toBe(1);
      expect(sizes()).toEqual([1]);
      expect(firstAnswer('api.github.com')).toBeNull();
    });

    it('asks for less after a gateway error', async () => {
      setCheckPlans(new Map(), 24 * 60 * MINUTE); // It names none of them, so none is left to its turn.
      const names = Array.from({ length: 27 }, (_, index) => `o/r${index}`);
      names.forEach((name) => github.add(name));
      post.mockReturnValueOnce(new Response('<html>', { status: 504 }));
      await started({ graphql, listRepositories: async () => names });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(sizes()).toEqual([27, 14, 13]);
      expect(gitHubLocalState()!.openPullRequests('o/r26')?.value).toEqual([]);
    });

    it('waits for the time a rate limit names', async () => {
      const reset = Math.floor(Date.now() / 1_000) + 20 * 60;
      post.mockReturnValueOnce(Response.json(
        { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
        { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': String(reset), 'x-ratelimit-resource': 'graphql' } },
      ));
      await started({ graphql });
      await vi.advanceTimersByTimeAsync(0);
      // The pause is written to disk before the refusal is thrown.
      await eventually(async () => expect((await gitHubLocalStateSnapshot() as { status: { failure: unknown } }).status.failure).not.toBeNull(), { advanceFakeTimers: false });
      await vi.advanceTimersByTimeAsync(19 * MINUTE);
      expect(sizes()).toEqual([1]);
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      expect(gitHubLocalState()!.openPullRequests('o/r')?.value).toHaveLength(1);
    });
  });
});

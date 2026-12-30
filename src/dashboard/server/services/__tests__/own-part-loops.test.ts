/**
 * PAN-7902: the loops of the server over a repository with more than 1000 open pull requests. Its complete list is null,
 * and only the own part answers: #1 is in it, #2 is open outside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUGE = 'acme/huge';
const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/background-exec.js', async (original) => ({
  ...await original<typeof import('../../../../lib/background-exec.js')>(), backgroundExecFile: vi.fn(async () => ({ stdout: 'origin\n', stderr: '' })),
}));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...await original<typeof import('../../../../lib/projects.js')>(),
  findProjectByPath: (path: string) => ({ name: 'huge', path, github_repo: 'acme/huge', tracker: 'github' }),
  resolveProjectFromIssueSync: () => ({ projectKey: 'huge', projectName: 'huge', projectPath: '/huge' }),
}));

import { InterestSet } from '../../../../lib/github-state/interest.js';
import { type GitHubLocalState, type LocalPullRequest, setGitHubLocalState } from '../../../../lib/github-state/local-state.js';
import type { RepositoryView } from '../../../../lib/github-state/local-view.js';
import { GitHubStateStore } from '../../../../lib/github-state/store.js';
import { resetLocalListingForTests } from '../../../../lib/overdeck/pr-listing-local.js';
import { createDetailsPlan } from '../details-plan.js';
import { existingDataSource, GitHubStateUnavailable, type PrStateView } from '../github-wait/sources.js';
import { storeSource } from '../github-wait/store-source.js';
import { startPrStateFreshness } from '../pr-state-freshness.js';
import { readFollowedPullRequest, resetUnlistedPullRequests, staysClosed } from '../pr-sync-local.js';
import { readProjectNews } from '../project-news.js';
import { resetRedMainWatchForTests, watchRepairs } from '../red-main-watch.js';
import { readRepositoryDecisions, type RepositoryFactsDeps } from '../repository-facts.js';
import { startResourceWarmUp } from '../resource-warm-up.js';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const CONFIRMED = NOW - MINUTE;
const pr = (number: number, over: Partial<LocalPullRequest> = {}): LocalPullRequest => ({
  key: { host: 'github.com', repository: HUGE, number }, state: 'open', isDraft: false, title: `PR ${number}`, headBranch: `feature/acme-${number}`, fromFork: false,
  headSha: `sha-${number}`, baseBranch: 'main', mergeable: null, reviewDecision: null, reviewRequested: false, checks: 'pending', author: 'a',
  updatedAt: new Date(NOW - 10 * MINUTE).toISOString(), mergedAt: null, closedAt: null, mergeCommitSha: null, version: 1, observedAt: NOW, changedAt: NOW,
  checkRows: [], checksRead: false, ...over,
} as LocalPullRequest);
const key = (number: number) => ({ host: 'github.com', repository: HUGE, number });
const answer = <T>(value: T) => ({ value, confirmedAt: CONFIRMED, restored: false });

let own: LocalPullRequest[];
let listeners: Set<(repositories: readonly string[]) => void>;
let withdraw: () => void;
const refresh = vi.fn(async () => undefined);
const state = {
  openPullRequests: () => null,
  ownPullRequests: () => ({ ...answer(own), branches: ['feature/acme-1', 'feature/acme-3'] }),
  finishedPullRequests: () => answer([] as LocalPullRequest[]),
  pullRequest: (_repository: string, number: number) => { const found = own.find((one) => one.key.number === number); return found ? answer(found) : null; },
  pullRequestByHead: () => null, issuesChangedAt: () => answer('none'), defaultBranch: () => null, refresh, hold: () => () => undefined,
  onChange: (listener: (repositories: readonly string[]) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
} as unknown as GitHubLocalState;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  own = [pr(1)];
  listeners = new Set();
  refresh.mockClear();
  mocks.runGh.mockReset().mockRejectedValue(new Error('nothing here may ask GitHub'));
  resetUnlistedPullRequests();
  resetLocalListingForTests();
  resetRedMainWatchForTests();
  withdraw = setGitHubLocalState(state);
});
afterEach(() => {
  withdraw();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a wait', () => {
  it('reads one of the own part from the store, and another one alone', async () => {
    const store = new GitHubStateStore();
    for (const number of [1, 2]) store.applyPr(HUGE, { number, state: 'open', headSha: `sha-${number}` });
    store.markSeeded(HUGE);
    const alone = { snapshot: { state: 'open' } } as PrStateView;
    const existing = { ...existingDataSource(), readPr: vi.fn(async () => alone) };
    const reader = {
      tracks: () => true, refresh: async () => undefined, wantChecks: async () => undefined, wantCi: async () => undefined, hold: () => () => undefined, holdAsked: () => () => undefined,
      view: (): RepositoryView => ({ open: null, own: state.ownPullRequests!(HUGE), finished: null, issuesChangedAt: null, defaultBranch: null }),
    };
    const source = storeSource(store, new InterestSet(), reader, existing, async (_key, _row, snapshot) => snapshot);
    expect(await source.readPr(key(1))).toMatchObject({ headSha: 'sha-1', snapshot: { state: 'open' } });
    expect(existing.readPr).not.toHaveBeenCalled();
    expect(await source.readPr(key(2))).toBe(alone);
  });

  it('for the pull request of an issue finds it, finds none, or does not know', async () => {
    const { findIssuePr } = existingDataSource();
    expect(await findIssuePr('ACME-1')).toMatchObject({ number: 1 });
    expect(await findIssuePr('ACME-3')).toBeNull();
    await expect(findIssuePr('ACME-2')).rejects.toThrow(GitHubStateUnavailable);
  });
});

describe('a followed pull request', () => {
  it('outside the own part is read alone, and is not called closed', async () => {
    const readGitHub = vi.fn(async () => 'unknown' as const);
    expect(await readFollowedPullRequest(key(1), readGitHub)).toMatchObject({ number: 1, state: 'OPEN' });
    expect(readGitHub).not.toHaveBeenCalled();
    await readFollowedPullRequest(key(2), readGitHub);
    expect(readGitHub).toHaveBeenCalledWith(key(2));
    expect(staysClosed(key(2), { state: 'closed' })).toBe(false);
  });

  it('that changed is noted once', () => {
    const note = vi.fn();
    const stop = startPrStateFreshness(note);
    const change = () => { for (const listener of listeners) listener([HUGE]); };
    change();
    note.mockClear();
    own = [pr(1, { version: 2 })];
    change();
    change();
    expect(note.mock.calls).toEqual([[HUGE, ['ACME-1'], 'github-state', 'pr-state']]);
    stop();
  });
});

describe('what is known of the project', () => {
  it('the repairs of a red main are read again when an own pull request changed', async () => {
    const read = vi.fn(async () => []);
    await watchRepairs(HUGE, 5, read);
    await watchRepairs(HUGE, 5, read);
    expect(read).toHaveBeenCalledTimes(1);
    own = [pr(1, { title: 'Repair main' })];
    await watchRepairs(HUGE, 5, read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('the news counts the own ones that wait for a review', async () => {
    own = [pr(1, { headBranch: 'fix-docs', reviewRequested: true })];
    const body = await readProjectNews({ person: 'operator', nowMs: NOW }, {
      repositories: async () => new Map([['huge', [HUGE]]]), localState: () => state, seen: () => [], mergesSince: () => [], quietMain: () => false, ofOthers: () => false,
    });
    expect(JSON.stringify(body.projects[0])).toContain('/pull/1');
  });

  it('the check plan has a last success and the open pull request', async () => {
    const none = async () => [];
    const deps: Partial<RepositoryFactsDeps> = {
      projectRepositories: () => new Map([['huge', [HUGE]]]), projectsWithAgents: none, projectsWithMerges: none, projectsWithBatches: none, watchedRepositories: async () => ['acme/huge'],
      repositoriesWaitedOn: none, followedRepositories: none, openProjects: () => [], eventsArrive: async () => true, personal: none, localState: () => state, lowData: () => false,
    };
    const { repositories } = await readRepositoryDecisions(NOW, deps);
    expect(repositories.get(HUGE)!.facts).toMatchObject({ lastSuccessAtMs: CONFIRMED, hasOpenPullRequest: true });
    // One outside the projects counts while the reader asks about it.
    expect((await readRepositoryDecisions(NOW, { ...deps, projectRepositories: () => new Map() })).repositories.has(HUGE)).toBe(true);
  });

  it('its details go with the pace of the project, and news of an own pull request makes them due', () => {
    const config = { name: 'huge', path: '/huge', github_repo: HUGE };
    const scanned = NOW - 5 * MINUTE;
    const plan = createDetailsPlan({
      listProjects: () => [{ key: 'huge', config }], openProjects: () => [], localState: () => state, scanEndedAtMs: () => scanned, scanTriedAtMs: () => scanned,
      membershipReadAtMs: () => scanned, keptAt: () => null, isQueued: () => false, freePlaces: () => null,
    });
    plan.take({ projects: new Map([['huge', [HUGE]]]), repositories: new Map([[HUGE, { facts: {}, plan: { kind: 'regular', reason: 'none', everyMs: 30 * MINUTE, dueAtMs: 0 } }]]) } as never);
    expect(plan.groupOf(config)).toBe('pace');
    expect(plan.isDue(config)).toBe(false);
    expect(plan.wantedAtStart(config)).toBe(true);
    own = [pr(1, { updatedAt: new Date(NOW).toISOString() })];
    expect(plan.isDue(config)).toBe(true);
  });

  it('the warm-up after a start gathers it once, because its own part is confirmed', async () => {
    const enqueue = vi.fn();
    const { done, stop } = startResourceWarmUp({
      loadFirstList: async () => new Set(), listProjects: () => [{ key: 'huge', config: { name: 'huge', path: '/huge', github_repo: HUGE } }], localState: () => state,
      rankOf: async () => () => 'rest', isWanted: async () => true, enqueue, whenIdle: async () => undefined, lastError: () => null,
    });
    await vi.advanceTimersByTimeAsync(0);
    await done;
    for (const listener of listeners) listener([HUGE]);
    expect(enqueue).toHaveBeenCalledTimes(1);
    stop();
  });
});

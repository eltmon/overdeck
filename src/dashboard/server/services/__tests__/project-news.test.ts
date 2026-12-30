/** PAN-7685 WI-2: what the news of a project counts, and what it says it does not know. Every source is a fake. */
import { describe, expect, it, vi } from 'vitest';

const { registry, origins } = vi.hoisted(() => ({ registry: [] as Array<{ key: string; config: Record<string, unknown> }>, origins: new Map<string, string>() }));
vi.mock('../../../../lib/projects.js', async (original) => ({
  ...await original<object>(),
  listProjectsAsync: async () => registry,
  findProjectByPath: (path: string) => registry.find(({ config }) => path === config.path || path.startsWith(`${String(config.path)}/`))?.config ?? null,
}));
vi.mock('../../../../lib/overdeck/pr-cache-policy.js', () => ({ shouldListPullRequests: async () => true }));
vi.mock('../../../../lib/background-exec.js', () => ({
  backgroundExecFile: async (_file: string, _args: string[], { cwd }: { cwd: string }) => {
    const origin = origins.get(cwd);
    if (!origin) throw Object.assign(new Error('none'), { code: 2 });
    return { stdout: `https://github.com/${origin}.git\n`, stderr: '' };
  },
}));

import { gitHubLocalStateForDisplay, setGitHubLocalState, type GitHubLocalState, type LocalAnswer, type LocalPullRequest } from '../../../../lib/github-state/local-state.js';
import { asRestored, localStateFrom } from '../../../../lib/github-state/local-view.js';
import type { ProjectSeenRow } from '../../../../lib/overdeck/project-seen.js';
import { readProjectNews, type ProjectNewsDeps } from '../project-news.js';
import { isProjectOfOthers, projectRepositories } from '../project-repositories.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-28T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function pr(number: number, over: Partial<LocalPullRequest> = {}): LocalPullRequest {
  return {
    key: { host: 'github.com', repository: 'o/r', number }, state: 'open', isDraft: false, title: `PR ${number}`, headBranch: 'fix', fromFork: false,
    headSha: 's', baseBranch: 'main', mergeable: null, reviewDecision: null, reviewRequested: false, checks: 'pending', author: 'a',
    updatedAt: iso(NOW - HOUR), mergedAt: null, closedAt: null, mergeCommitSha: null, version: 1, observedAt: NOW, changedAt: NOW,
    checkRows: [], checksRead: false, ...over,
  } as LocalPullRequest;
}
const merged = (number: number, at: number, over: Partial<LocalPullRequest> = {}) => pr(number, { state: 'merged', mergedAt: iso(at), updatedAt: iso(at), ...over });
const answer = (value: LocalPullRequest[], confirmedAt = NOW - MINUTE, restored = false): LocalAnswer<LocalPullRequest[]> => ({ value, confirmedAt, restored });
const seenRow = (seenToMs: number, over: Partial<ProjectSeenRow> = {}): ProjectSeenRow => ({ key: 'p', lookedAtMs: seenToMs, seenToMs, before: null, ...over });

interface World {
  repositories?: Record<string, string[]>;
  finished?: Record<string, LocalAnswer<LocalPullRequest[]> | null>;
  open?: Record<string, LocalAnswer<LocalPullRequest[]> | null>;
  seen?: ProjectSeenRow[];
  recorded?: Array<{ repository: string; prNumber: number; mergedAt: number }>;
  quiet?: string[];
  ofOthers?: string[];
}

function world({ repositories = { p: ['o/r'] }, finished = { 'o/r': answer([]) }, open = { 'o/r': answer([]) }, seen = [], recorded = [], quiet = [], ofOthers = [] }: World) {
  const asked = { refresh: vi.fn(), hold: vi.fn(), readChecks: vi.fn() };
  const state = {
    finishedPullRequests: vi.fn((repository: string) => finished[repository] ?? null),
    openPullRequests: vi.fn((repository: string) => open[repository] ?? null),
    ...asked,
  };
  const deps = {
    repositories: vi.fn(async () => new Map(Object.entries(repositories))),
    localState: vi.fn(() => state as unknown as GitHubLocalState),
    seen: vi.fn(() => seen),
    mergesSince: vi.fn((sinceMs: number) => recorded.filter(({ mergedAt }) => mergedAt > sinceMs)),
    quietMain: vi.fn((key: string) => quiet.includes(key)),
    ofOthers: vi.fn((key: string) => ofOthers.includes(key)),
  } satisfies ProjectNewsDeps;
  return { deps, state, asked };
}
async function one(facts: World, options: { project?: string; nowMs?: number } = {}) {
  const { deps } = world(facts);
  const body = await readProjectNews({ person: 'operator', nowMs: NOW, ...options }, deps);
  return { news: body.projects[0]!, deps };
}

describe('a project of others (PAN-8099)', () => {
  it('is said of others and not of own, and nothing more is asked', async () => {
    const { deps, asked } = world({ repositories: { p: ['them/app'], q: ['o/r'] }, ofOthers: ['p'] });
    const { projects } = await readProjectNews({ person: 'operator', nowMs: NOW }, deps);
    expect(projects.map((news) => [news.key, 'ofOthers' in news ? news.ofOthers : 'absent'])).toEqual([['p', true], ['q', 'absent']]);
    for (const ask of Object.values(asked)) expect(ask).not.toHaveBeenCalled();
  });

  it('knows it from the state saved before the last start, unless one repository of the project is the user\'s own', async () => {
    registry.push(
      { key: 'theirs', config: { name: 'theirs', path: '/work/theirs', github_repo: 'them/app' } },
      { key: 'mixed', config: { name: 'mixed', path: '/work/mixed', workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }, { name: 'web', path: 'web' }] } } },
    );
    origins.set('/work/mixed/api', 'them/api').set('/work/mixed/web', 'me/web');
    const withdraw = setGitHubLocalState(localStateFrom(
      (repository) => asRestored({
        open: null, finished: null, issuesChangedAt: null,
        defaultBranch: { value: { sha: 'main-1', checks: 'failure', canPush: repository.startsWith('me/') }, confirmedAt: 1, restored: false },
      }),
      { current: () => false, refresh: async () => {}, hold: () => () => {}, onChange: () => () => {} },
    ));
    try {
      const { deps } = world({});
      const body = await readProjectNews({ person: 'operator', nowMs: NOW }, { ...deps, repositories: projectRepositories, localState: gitHubLocalStateForDisplay, ofOthers: isProjectOfOthers });
      expect(body.projects.map((news) => [news.key, news.ofOthers])).toEqual([['theirs', true], ['mixed', undefined]]);
    } finally {
      withdraw();
    }
  });
});

describe('merges since the look', () => {
  it('counts what merged after the look, not closed ones, and is complete without asking the history', async () => {
    const list = [merged(1, NOW - HOUR), merged(2, NOW - 2 * HOUR), merged(3, NOW - 4 * HOUR), pr(4, { state: 'closed', closedAt: iso(NOW - HOUR) })];
    const { news, deps } = await one({ finished: { 'o/r': answer(list) }, seen: [seenRow(NOW - 3 * HOUR)] });
    expect(news.merges).toEqual({
      count: 2, atLeast: false, knownFromMs: null,
      href: `https://github.com/search?type=pullrequests&q=${encodeURIComponent(`is:pr is:merged merged:>${iso(NOW - 3 * HOUR)} repo:o/r`)}`,
    });
    expect(news.pulls).toBeUndefined();
    expect(deps.mergesSince).not.toHaveBeenCalled();
  });

  it('links one merge to its page and none to nothing', async () => {
    const finished = { 'o/r': answer([merged(1, NOW - HOUR)]) };
    expect((await one({ finished, seen: [seenRow(NOW - 2 * HOUR)] })).news.merges).toMatchObject({ count: 1, href: 'https://github.com/o/r/pull/1' });
    expect((await one({ finished, seen: [seenRow(NOW - MINUTE)] })).news.merges).toEqual({ count: 0, atLeast: false, knownFromMs: null, href: null });
  });

  it('says nothing about merges to a person who never looked', async () => {
    const { news } = await one({ finished: { 'o/r': answer([merged(1, NOW - HOUR)]) } });
    expect(news).toMatchObject({ since: null, merges: null, seenToMs: NOW - MINUTE });
  });

  it('goes back 7 days with fewer than 30 rows', async () => {
    const finished = { 'o/r': answer(Array.from({ length: 29 }, (_, i) => merged(i + 1, NOW - DAY - i * MINUTE))) };
    expect((await one({ finished, seen: [seenRow(NOW - 7 * DAY)] })).news.merges).toMatchObject({ count: 29, atLeast: false, knownFromMs: null });
    expect((await one({ finished, seen: [seenRow(NOW - 7 * DAY - 1)] })).news.merges).toMatchObject({ count: 29, atLeast: true, knownFromMs: NOW - 7 * DAY });
  });

  it('goes back to the 30th newest row with 30 rows, whatever old row somebody follows', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => merged(i + 1, NOW - HOUR - i * MINUTE));
    const thirtieth = NOW - HOUR - 29 * MINUTE;
    const finished = { 'o/r': answer([merged(99, NOW - 40 * DAY), ...rows]) };
    expect((await one({ finished, seen: [seenRow(thirtieth)] })).news.merges).toMatchObject({ count: 29, atLeast: false });
    expect((await one({ finished, seen: [seenRow(thirtieth - 1)] })).news.merges).toMatchObject({ count: 30, atLeast: true, knownFromMs: thirtieth });
  });

  it('proves nothing with a row whose time is missing at the 30th place, an old answer, a full store or no answer', async () => {
    const seen = [seenRow(NOW - 3 * HOUR)];
    const unknown = { count: 0, atLeast: true, knownFromMs: null };
    const timeless = Array.from({ length: 30 }, (_, i) => pr(i + 1, { state: 'closed', updatedAt: null }));
    expect((await one({ seen, finished: { 'o/r': answer(timeless) } })).news.merges).toMatchObject(unknown);
    expect((await one({ seen, finished: { 'o/r': answer([], NOW - 7 * HOUR - 1) } })).news.merges).toMatchObject(unknown);
    expect((await one({ seen, finished: { 'o/r': answer([], NOW - 7 * HOUR) } })).news.merges).toMatchObject({ atLeast: false });
    expect((await one({ seen, finished: {} })).news.merges).toMatchObject(unknown);
    // The rows of another project fill the store too, also when only this one is asked for.
    const full = {
      seen, repositories: { p: ['o/r'], q: ['o/big'] },
      finished: { 'o/r': answer([]), 'o/big': answer(Array.from({ length: 1_999 }, (_, i) => pr(i + 1, { state: 'closed' }))) },
      open: { 'o/r': answer([]), 'o/big': answer([pr(5_000)]) },
    };
    expect((await one(full, { project: 'p' })).news.merges).toMatchObject(unknown);
    expect((await one(full)).news.merges).toMatchObject(unknown);
  });

  it('adds what Overdeck merged itself where the list is short, each merge once', async () => {
    const recorded = [
      { repository: 'O/R', prNumber: 1, mergedAt: NOW - HOUR },
      { repository: 'O/R', prNumber: 2, mergedAt: NOW - 8 * DAY },
      { repository: 'o/other', prNumber: 3, mergedAt: NOW - HOUR },
    ];
    const { news } = await one({ finished: { 'o/r': answer([merged(1, NOW - HOUR)]) }, seen: [seenRow(NOW - 9 * DAY, { before: null })], recorded }, { project: 'p' });
    expect(news.merges).toMatchObject({ count: 2, atLeast: true });
    expect(news.pulls!.merges).toEqual([
      { repository: 'o/r', number: 1, title: 'PR 1', url: 'https://github.com/o/r/pull/1', at: NOW - HOUR },
      { repository: 'o/r', number: 2, title: null, url: 'https://github.com/o/r/pull/2', at: NOW - 8 * DAY },
    ]);
  });

  it('still counts a merge that GitHub confirmed after the look, and no longer after a look at that answer', async () => {
    const at = (clock: string) => Date.parse(`2026-12-28T${clock}:00.000Z`);
    // The look at 10:02 was at an answer of 09:59.
    const before = (await one({ finished: { 'o/r': answer([], at('09:59')) } }, { nowMs: at('10:02') })).news;
    expect(before.seenToMs).toBe(at('09:59'));
    const finished = { 'o/r': answer([merged(1, at('10:00'))], at('10:05')) };
    const later = (await one({ finished, seen: [seenRow(before.seenToMs, { lookedAtMs: at('10:02') })] }, { nowMs: at('10:06') })).news;
    expect(later).toMatchObject({ merges: { count: 1, atLeast: false }, seenToMs: at('10:05') });
    expect((await one({ finished, seen: [seenRow(later.seenToMs)] }, { nowMs: at('10:07') })).news.merges).toMatchObject({ count: 0, atLeast: false });
  });

  it('takes as seen the earliest repository, a webhook ahead of its confirmation, and never the future', async () => {
    const repositories = { p: ['o/r', 'o/s', 'o/unread'] };
    const open = { 'o/r': answer([]), 's/o': answer([]) };
    const seenTo = async (finished: World['finished']) => (await one({ repositories, open, finished: finished! })).news.seenToMs;
    expect(await seenTo({ 'o/r': answer([], NOW - 5 * MINUTE), 'o/s': answer([], NOW - 9 * MINUTE) })).toBe(NOW - 9 * MINUTE);
    expect(await seenTo({ 'o/r': answer([], NOW - 5 * MINUTE), 'o/s': answer([merged(1, NOW - 2 * MINUTE)], NOW - 9 * MINUTE) })).toBe(NOW - 5 * MINUTE);
    expect(await seenTo({ 'o/r': answer([merged(1, NOW + MINUTE)], NOW) })).toBe(NOW);
    expect(await seenTo({})).toBe(NOW);
  });
});

describe('reviews', () => {
  it.each<[string, boolean, Partial<LocalPullRequest>]>([
    ['a review is requested', true, { reviewRequested: true }],
    ['a review is required', true, { reviewDecision: 'REVIEW_REQUIRED' }],
    ['changes were made and it is requested again', true, { reviewRequested: true, reviewDecision: 'CHANGES_REQUESTED' }],
    ['a pipeline branch name in a fork', true, { reviewRequested: true, headBranch: 'feature/pan-1', fromFork: true }],
    ['nobody asked for a review', false, {}],
    ['changes are requested', false, { reviewDecision: 'CHANGES_REQUESTED' }],
    ['a draft', false, { reviewRequested: true, isDraft: true }],
    ['approved, and one more person was asked', false, { reviewRequested: true, reviewDecision: 'APPROVED' }],
    ['a branch that the pipeline reviews', false, { reviewDecision: 'REVIEW_REQUIRED', headBranch: 'feature/pan-1' }],
  ])('%s: %s', async (_, waits, over) => {
    const { news } = await one({ open: { 'o/r': answer([pr(7, over)]) } });
    expect(news.reviews).toEqual(waits ? { count: 1, href: 'https://github.com/o/r/pull/7' } : { count: 0, href: null });
  });

  it('links several to a search over the repositories of the project, and lists 20', async () => {
    const waiting = (n: number) => pr(n, { reviewRequested: true, updatedAt: iso(NOW - n * MINUTE) });
    const { news } = await one({
      repositories: { p: ['o/r', 'o/s'] }, finished: { 'o/r': answer([]), 'o/s': answer([]) },
      open: { 'o/r': answer(Array.from({ length: 24 }, (_, i) => waiting(24 - i))), 'o/s': answer([waiting(30)]) },
    }, { project: 'p' });
    expect(news.reviews).toEqual({ count: 25, href: `https://github.com/search?type=pullrequests&q=${encodeURIComponent('is:pr is:open draft:false repo:o/r repo:o/s')}` });
    expect(news.pulls!.reviews.map(({ number }) => number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });
});

describe('what is not known', () => {
  it('names the unread repositories of a polyrepo project and the age of the others, also of a saved answer', async () => {
    const { news } = await one({
      repositories: { p: ['o/r', 'o/s', 'o/t'] }, seen: [seenRow(NOW - 3 * HOUR)],
      finished: { 'o/r': answer([merged(1, NOW - HOUR)]), 'o/s': answer([merged(2, NOW - 2 * HOUR)], NOW - 5 * HOUR, true) },
      open: { 'o/r': answer([]), 'o/s': answer([], NOW - 5 * HOUR, true) },
    });
    expect(news).toMatchObject({ unread: ['o/t'], merges: { count: 2, atLeast: true, knownFromMs: null } });
  });

  it('answers without any GitHub state, and for a project without a GitHub repository', async () => {
    const { deps } = world({ repositories: { p: ['o/r'], local: [] }, seen: [seenRow(NOW - HOUR), seenRow(NOW - HOUR, { key: 'local' })] });
    const { projects } = await readProjectNews({ person: 'operator', nowMs: NOW }, { ...deps, localState: () => null });
    expect(projects).toMatchObject([
      { key: 'p', unread: ['o/r'], seenToMs: NOW, merges: { count: 0, atLeast: true, knownFromMs: null } },
      { key: 'local', repositories: [], unread: [], seenToMs: NOW, merges: { count: 0, atLeast: true, knownFromMs: null } },
    ]);
  });

  it('says that Overdeck leaves a red default branch alone', async () => {
    const { deps } = world({ repositories: { p: ['o/r'], q: ['o/r'] }, quiet: ['q'] });
    const { projects } = await readProjectNews({ person: 'operator', nowMs: NOW }, deps);
    expect(projects.map(({ quietMain }) => quietMain)).toEqual([false, true]);
  });
});

describe('readProjectNews', () => {
  it('counts the list from the last look and one project from the look before the visit', async () => {
    const facts = {
      finished: { 'o/r': answer([merged(1, NOW - 20 * MINUTE), merged(2, NOW - 2 * HOUR)]) },
      seen: [seenRow(NOW - 10 * MINUTE, { before: { lookedAtMs: NOW - 3 * HOUR, seenToMs: NOW - 3 * HOUR } })],
    };
    expect((await one(facts)).news.merges!.count).toBe(0);
    expect((await one(facts, { project: 'p' })).news).toMatchObject({ since: { lookedAtMs: NOW - 3 * HOUR }, merges: { count: 2 } });
  });

  it('answers with no project when the asked one is not registered', async () => {
    const { deps } = world({});
    expect(await readProjectNews({ person: 'operator', nowMs: NOW, project: 'gone' }, deps)).toEqual({ asOf: NOW, projects: [] });
  });

  it('reads each source once for 500 projects and never asks GitHub', async () => {
    const keys = Array.from({ length: 500 }, (_, i) => `p${i}`);
    const { deps, state, asked } = world({
      repositories: Object.fromEntries(keys.map((key, i) => [key, [`o/r${i}`, 'o/shared']])),
      finished: {}, open: {}, seen: keys.map((key, i) => seenRow(NOW - HOUR - i, { key })),
    });
    expect((await readProjectNews({ person: 'operator', nowMs: NOW }, deps)).projects).toHaveLength(500);
    for (const source of [deps.repositories, deps.localState, deps.seen, deps.mergesSince]) expect(source).toHaveBeenCalledTimes(1);
    expect(deps.mergesSince).toHaveBeenCalledWith(NOW - HOUR - 499);
    for (const list of [state.finishedPullRequests, state.openPullRequests]) {
      expect(list).toHaveBeenCalledTimes(501);
      expect(new Set(list.mock.calls.map(([repository]) => repository)).size).toBe(501);
    }
    for (const call of Object.values(asked)) expect(call).not.toHaveBeenCalled();
  });
});

/** PAN-7681: which project gets a turn, and when. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../repository-facts.js', () => ({
  projectPlan: (decisions: RepositoryDecisions, key: string) => decisions.repositories.get((decisions.projects.get(key) ?? [])[0] ?? '')?.plan ?? null,
  codeRepositoriesIn: ({ projects, code }: RepositoryDecisions, key: string) => code?.get(key) ?? projects.get(key) ?? [],
}));

import { setDeferred } from '../../../../lib/github-state/deferred.js';
import type { LocalPullRequest } from '../../../../lib/github-state/local-state.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { detailsPlan, setDetailsPlan } from '../current-details-plan.js';
import { createDetailsPlan, type DetailsPlan, type DetailsPlanDeps } from '../details-plan.js';
import type { RepositoryDecisions } from '../repository-facts.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const PACE = { work: MINUTE, open: 5 * MINUTE, regular: 30 * MINUTE, quiet: 6 * HOUR };
type Kind = keyof typeof PACE;

const project = (name: string, over: Partial<ProjectConfig> = {}): ProjectConfig => ({ name, path: `/${name}`, github_repo: `o/${name}`, ...over });
const pr = (updatedAt: number, over: Partial<LocalPullRequest> = {}) =>
  ({ headBranch: 'feature/pan-1', fromFork: false, updatedAt: new Date(updatedAt).toISOString(), ...over }) as LocalPullRequest;
const a = project('a');

let projects: ProjectConfig[];
let open: string[];
let hasState: boolean;
/** By repository; one that is absent is not known. */
let openPrs: Map<string, LocalPullRequest[]>;
let finishedPrs: Map<string, LocalPullRequest[]>;
let ended: Map<string, number>;
let tried: Map<string, number>;
let membership: Map<string, number>;
let kept: Map<string, number>;
let queued: Set<string>;
let free: number | null;
let plan: DetailsPlan;

const answer = <T>(value: T | undefined) => (value === undefined ? null : { value, confirmedAt: NOW, restored: false });
const deps: DetailsPlanDeps = {
  listProjects: () => projects.map((config) => ({ key: config.name, config })),
  openProjects: () => open,
  localState: () => (hasState ? { openPullRequests: (name) => answer(openPrs.get(name)), finishedPullRequests: (name) => answer(finishedPrs.get(name)) } : null),
  scanEndedAtMs: (path) => ended.get(path) ?? null,
  scanTriedAtMs: (path) => tried.get(path) ?? null,
  membershipReadAtMs: (path) => membership.get(path) ?? null,
  keptAt: (path) => (kept.has(path) ? new Date(kept.get(path)!).toISOString() : null),
  isQueued: (path) => queued.has(path),
  freePlaces: () => free,
};
const decide = (kinds: Record<string, Kind>) => ({
  projects: new Map(projects.map(({ name, github_repo }) => [name, github_repo ? [github_repo] : []])),
  repositories: new Map(Object.entries(kinds).map(([name, kind]) => [`o/${name}`, { plan: { kind, reason: 'none', everyMs: PACE[kind] } }])),
}) as unknown as RepositoryDecisions;
/** A full scan that read everything, `ago` before now. */
const scanned = (path: string, ago = 0) => {
  for (const times of [ended, tried, membership]) times.set(path, Date.now() - ago); // wall-clock-ok: the faked clock
};
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  projects = [a, project('b')];
  [open, hasState, queued, free] = [[], true, new Set(), null];
  openPrs = new Map([['o/a', []], ['o/b', []]]);
  [finishedPrs, ended, tried, membership, kept] = [new Map(), new Map(), new Map(), new Map(), new Map()];
  plan = createDetailsPlan(deps);
});
afterEach(() => {
  setDetailsPlan(null);
  setResting(NOTHING_RESTS, 0);
  vi.useRealTimers();
});

describe('the groups (D-1, D-2)', () => {
  it.each([['work', 'round'], ['open', 'round'], ['regular', 'pace'], ['quiet', 'pace']] as const)('%s is %s', (kind, group) => {
    plan.take(decide({ a: kind }));
    expect(plan.groupOf(a)).toBe(group);
  });

  it('a project that a page names now is `round`, without waiting for the next look', () => {
    plan.take(decide({ a: 'quiet' }));
    open = ['a'];
    expect(plan.groupOf(a)).toBe('round');
    open = [];
    expect(plan.groupOf(a)).toBe('pace');
  });

  it('every project is `round` before the first look and after a failed one', () => {
    expect(plan.groupOf(a)).toBe('round');
    plan.take(decide({ a: 'quiet' }));
    expect(plan.groupOf(a)).toBe('pace');
    plan.take(null);
    expect(plan.groupOf(a)).toBe('round');
  });

  it('a project that was registered after the look, or has no GitHub repository, is `round`', () => {
    projects = [a, project('local', { github_repo: undefined })];
    plan.take(decide({ a: 'quiet' }));
    expect(projects.map(plan.groupOf)).toEqual(['pace', 'round']);
    expect(plan.groupOf(project('new'))).toBe('round');
  });

  it.each([
    ['gitlab_repo', { gitlab_repo: 'g/a' }],
    ['a member with `forge: gitlab`', { workspace: { repos: [{ name: 'api', path: 'api', forge: 'gitlab' }] } }],
    ['a member with the older `remote: gitlab`', { workspace: { repos: [{ name: 'api', path: 'api', remote: 'gitlab' }] } }],
  ])('a project with %s is `round`', (_, over) => {
    projects = [project('a', over as Partial<ProjectConfig>)];
    plan.take(decide({ a: 'quiet' }));
    expect(plan.groupOf(projects[0]!)).toBe('round');
  });

  it('a project is `round` while the local state does not know its repository, and without a local state', () => {
    plan.take(decide({ a: 'quiet' }));
    openPrs.delete('o/a');
    expect(plan.groupOf(a)).toBe('round');
    openPrs.set('o/a', []);
    hasState = false;
    expect(plan.groupOf(a)).toBe('round');
  });
});

describe('when a turn is due (D-3)', () => {
  it.each([['quiet', 6 * HOUR], ['regular', 30 * MINUTE]] as const)('a %s project one pace after its last good read, less 30 seconds', (kind, pace) => {
    plan.take(decide({ a: kind }));
    scanned('/a');
    pass(pace - 31 * SECOND);
    expect(plan.isDue(a)).toBe(false);
    pass(SECOND);
    expect(plan.isDue(a)).toBe(true);
  });

  it('counts from the older of the scan and the read of its pipeline data', () => {
    plan.take(decide({ a: 'quiet' }));
    scanned('/a');
    membership.set('/a', NOW - 6 * HOUR);
    expect(plan.lastGoodMs('/a')).toBe(NOW - 6 * HOUR);
    expect(plan.isDue(a)).toBe(true);
    membership.delete('/a');
    expect(plan.lastGoodMs('/a')).toBe(NOW);
  });

  it('counts from the kept list before the first scan, and is due without one', () => {
    plan.take(decide({ a: 'quiet' }));
    expect(plan.isDue(a)).toBe(true);
    kept.set('/a', NOW - HOUR);
    expect(plan.lastGoodMs('/a')).toBe(NOW - HOUR);
    expect(plan.isDue(a)).toBe(false);
  });

  it('is due when the clock was set back behind its last good read, and behind its last turn', () => {
    plan.take(decide({ a: 'quiet' }));
    scanned('/a');
    plan.noteTurn(a);
    pass(-HOUR);
    expect(plan.isDue(a)).toBe(true);
  });

  it('is due 30 minutes after a turn that brought no good read', () => {
    plan.take(decide({ a: 'quiet' }));
    scanned('/a');
    pass(MINUTE);
    plan.noteTurn(a);
    pass(29 * MINUTE);
    expect(plan.isDue(a)).toBe(false);
    pass(MINUTE);
    expect(plan.isDue(a)).toBe(true);
    scanned('/a', 30 * MINUTE - SECOND);
    expect(plan.isDue(a)).toBe(false);
  });

  it.each(['work', 'quiet'] as const)('a %s project gets no two turns within 5 minutes, less 30 seconds', (kind) => {
    plan.take(decide({ a: kind }));
    expect(plan.isDue(a)).toBe(true);
    plan.noteTurn(a);
    pass(4 * MINUTE + 29 * SECOND);
    expect(plan.isDue(a)).toBe(false);
    pass(SECOND);
    expect(plan.isDue(a)).toBe(true);
  });
});

describe('news from the pulse (D-4)', () => {
  beforeEach(() => {
    plan.take(decide({ a: 'quiet' }));
    kept.set('/a', NOW - HOUR);
  });

  it.each([['open', () => openPrs], ['finished', () => finishedPrs]] as const)('an %s pull request that changed after the last good read, also one from before a restart', (_, list) => {
    list().set('o/a', [pr(NOW - 50 * MINUTE)]);
    expect(plan.isDue(a)).toBe(true);
    scanned('/a');
    expect(plan.isDue(a)).toBe(false);
  });

  it('allows for clocks that differ by 5 minutes', () => {
    openPrs.set('o/a', [pr(NOW - 64 * MINUTE)]);
    expect(plan.isDue(a)).toBe(true);
    openPrs.set('o/a', [pr(NOW - 65 * MINUTE)]);
    expect(plan.isDue(a)).toBe(false);
  });

  it.each([['a fork', { fromFork: true }], ['another branch', { headBranch: 'chore/x' }], ['no date', { updatedAt: null }]])('not one with %s', (_, over) => {
    openPrs.set('o/a', [pr(NOW, over)]);
    expect(plan.isDue(a)).toBe(false);
  });
});

describe('a start (D-6)', () => {
  it('wants what is `round`, was never read, has an open pipeline pull request, or has news', () => {
    kept.set('/a', NOW - HOUR);
    expect(plan.wantedAtStart(a)).toBe(true);
    plan.take(decide({ a: 'quiet' }));
    expect(plan.wantedAtStart(a)).toBe(false);
    openPrs.set('o/a', [pr(NOW - 48 * HOUR)]);
    expect(plan.wantedAtStart(a)).toBe(true);
    openPrs.set('o/a', []);
    finishedPrs.set('o/a', [pr(NOW)]);
    expect(plan.wantedAtStart(a)).toBe(true);
    finishedPrs.clear();
    kept.clear();
    expect(plan.wantedAtStart(a)).toBe(true);
  });

  it('leaves a project that is only overdue to its turn', () => {
    plan.take(decide({ a: 'quiet' }));
    kept.set('/a', NOW - 48 * HOUR);
    expect(plan.isDue(a)).toBe(true);
    expect(plan.wantedAtStart(a)).toBe(false);
  });

  it('a project whose repository waits for its first turn keeps its pace, and still gets its own turn (PAN-7683)', () => {
    openPrs.delete('o/a');
    plan.take(decide({ a: 'quiet', b: 'quiet' }));
    expect(plan.groupOf(a)).toBe('round');
    setDeferred(['O/A'], MINUTE);
    expect([plan.groupOf(a), plan.isDue(a)]).toEqual(['pace', true]);
    setDeferred([], 0);
    expect(plan.groupOf(a)).toBe('round');
  });

  it('calls a project deferred that is `pace`, not tried since the start, not due and not queued', () => {
    kept.set('/a', NOW - HOUR);
    expect(plan.isDeferred(a)).toBe(false);
    plan.take(decide({ a: 'quiet' }));
    expect(plan.isDeferred(a)).toBe(true);
    queued.add('/a');
    expect(plan.isDeferred(a)).toBe(false);
    queued.clear();
    open = ['a'];
    expect(plan.isDeferred(a)).toBe(false);
    open = [];
    tried.set('/a', NOW);
    expect(plan.isDeferred(a)).toBe(false);
    tried.clear();
    kept.set('/a', NOW - 6 * HOUR);
    expect(plan.isDeferred(a)).toBe(false);
  });
});

describe('the CI of main (D-8)', () => {
  it('is asked for once after each gather, also one that failed, and counts what waits', () => {
    expect(plan.mayAskCi('a')).toBe(true);
    plan.take(decide({ a: 'quiet', b: 'work' }));
    expect([plan.mayAskCi('a'), plan.mayAskCi('b'), plan.mayAskCi('unknown')]).toEqual([false, true, true]);
    expect(plan.takeCounts().ciLeft).toBe(1);
    tried.set('/a', NOW);
    expect([plan.mayAskCi('a'), plan.mayAskCi('a')]).toEqual([true, true]);
    expect(plan.takeCounts().ciLeft).toBe(0);
    plan.noteCiStored('a');
    expect(plan.mayAskCi('a')).toBe(false);
    tried.set('/a', NOW + MINUTE);
    expect(plan.mayAskCi('a')).toBe(true);
  });
});

describe('asking along (D-9)', () => {
  it('always takes along a repository of a `round` project, and one that is not known', () => {
    expect(plan.asksAlong('o/a')).toBe(true);
    projects = [a, project('b'), project('shared', { github_repo: 'O/a', gitlab_repo: 'g/x' })];
    plan.take(decide({ a: 'quiet', b: 'work' }));
    expect(['o/a', 'O/B', 'o/other'].map(plan.asksAlong)).toEqual([true, true, true]);
    projects = [a, project('b')];
    plan.take(decide({ a: 'quiet', b: 'work' }));
    expect(['O/A', 'o/b'].map(plan.asksAlong)).toEqual([false, true]);
  });
});

describe('the order (PAN-7682)', () => {
  it('is open, then work, then the rest, read live, and a repository has the best rank of its projects', () => {
    const [work, shared, gitlab] = [project('work'), project('shared', { github_repo: 'O/a' }), project('gitlab', { gitlab_repo: 'g/x' })];
    projects = [a, work, shared, gitlab];
    expect([plan.rankOf('o/work'), plan.rankOfProject(work)]).toEqual(['rest', 'rest']);
    plan.take(decide({ a: 'quiet', work: 'work', gitlab: 'work' }));
    expect(['o/a', 'O/Work', 'o/gitlab', 'o/other'].map(plan.rankOf)).toEqual(['rest', 'work', 'work', 'rest']);
    open = ['shared', 'work'];
    expect(['o/a', 'O/Work'].map(plan.rankOf)).toEqual(['open', 'open']);
    expect(projects.map(plan.rankOfProject)).toEqual(['rest', 'open', 'open', 'work']);
    open = [];
    expect(plan.rankOf('o/a')).toBe('rest');
  });
});

describe('who waits for a turn (PAN-7682)', () => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const waiting = () => projects.filter(plan.waitsForTurn).map(({ name }) => name);
  /** So many cold projects with nothing under way. */
  const cold = (count: number) => {
    projects = names.slice(0, count).map((name) => project(name));
    openPrs = new Map(projects.map(({ github_repo }) => [github_repo!, []]));
    plan.take(decide(Object.fromEntries(projects.map(({ name }) => [name, 'quiet']))));
  };

  it('5 cold projects wait with 7 free places, and none with 8 or without a limit', () => {
    cold(5);
    free = 7;
    expect(waiting()).toEqual(names);
    expect(projects.map((each) => [plan.isDue(each), plan.wantedAtStart(each)])).toEqual(names.map(() => [false, false]));
    for (free of [8, null]) {
      expect(waiting()).toEqual([]);
      expect(projects.every((each) => plan.isDue(each) && plan.wantedAtStart(each))).toBe(true);
    }
  });

  it('3 cold projects do not wait, however few places are free; one that is asleep does not count', () => {
    cold(3);
    free = 0;
    expect(waiting()).toEqual([]);
    cold(4);
    expect(waiting()).toEqual(['a', 'b', 'c', 'd']);
    setResting({ projects: ['d'], repositories: [], linear: false }, MINUTE);
    expect(waiting()).toEqual([]);
  });

  it('a project with a last good read, with work, on a page, or that is not known yet does not wait', () => {
    cold(5);
    free = 0;
    kept.set('/a', NOW - 48 * HOUR);
    expect(waiting()).toEqual(['b', 'c', 'd', 'e']);
    expect(plan.isDue(a)).toBe(true);
    kept.clear();
    open = ['b'];
    expect(waiting()).toEqual(['a', 'c', 'd', 'e']);
    open = [];
    openPrs.delete('o/c');
    expect(waiting()).toEqual(['a', 'b', 'd', 'e']);
    openPrs.set('o/c', []);
    plan.take(decide({ a: 'quiet', b: 'quiet', c: 'quiet', d: 'regular', e: 'work' }));
    expect(waiting()).toEqual(['a', 'b', 'c', 'd']);
    plan.take(null);
    expect(waiting()).toEqual([]);
  });

  it('one goes after 5 minutes without a turn, and its turn starts the 5 minutes anew; the turn of a known one does not', () => {
    cold(5);
    free = 0;
    pass(5 * MINUTE - SECOND);
    expect(waiting()).toEqual(names);
    pass(SECOND);
    expect(waiting()).toEqual([]);
    plan.noteTurn(a);
    expect(waiting()).toEqual(names);
    pass(3 * MINUTE);
    kept.set('/b', NOW);
    plan.noteTurn(projects[1]!);
    pass(2 * MINUTE);
    expect(waiting()).toEqual([]);
    pass(-HOUR);
    expect(waiting()).toEqual([]);
  });

  it('calls each of them deferred whatever the room, unless it is queued or without a limit', () => {
    cold(5);
    for (free of [0, 8, 20]) expect(projects.map(plan.isDeferred)).toEqual(names.map(() => true));
    queued.add('/a');
    expect(plan.isDeferred(a)).toBe(false);
    queued.clear();
    free = null;
    expect(plan.isDeferred(a)).toBe(false);
    cold(3);
    free = 0;
    expect(plan.isDeferred(a)).toBe(false);
  });
});

it('counts the turns since the last call', () => {
  plan.noteTurn(a);
  plan.noteNothingDue();
  plan.noteNothingDue();
  expect(plan.takeCounts()).toEqual({ turns: 1, nothingDue: 2, ciLeft: 0 });
  expect(plan.takeCounts()).toEqual({ turns: 0, nothingDue: 0, ciLeft: 0 });
});

it('there is no plan before the start', () => {
  expect(detailsPlan()).toBeNull();
  setDetailsPlan(plan);
  expect(detailsPlan()).toBe(plan);
});

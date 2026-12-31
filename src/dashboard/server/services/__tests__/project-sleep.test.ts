/** PAN-7684 WI-2: which sleeping projects rest. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  workspaces: [] as Array<{ path: string; issueId: string | null; projectId: string }>,
  members: {} as Record<string, string[]>,
  agents: [] as Array<{ kind: string; state: string; projectKey: string; issueId: string | null }>,
}));
vi.mock('../../../../lib/workspaces/resolver.js', () => ({ listWorkspaces: () => world.workspaces }));
vi.mock('../../../../lib/project-repos.js', () => ({
  resolveProjectReposForIssue: (issueId: string) => {
    const members = world.members[issueId];
    if (members?.includes('unreadable')) throw new Error('incomplete membership');
    return members?.map((projectKey) => ({ projectKey })) ?? null;
  },
}));
vi.mock('../agent-directory.js', () => ({ getLiveAgentDirectory: async () => ({ entries: world.agents }) }));
vi.mock('../github-state-service.js', () => ({ gitHubRepositoriesWaitedOn: () => [] }));
vi.mock('../pr-sync-local.js', () => ({ followedOpenPullRequests: () => [] }));
vi.mock('../merge-queue-service.js', () => ({ listMergeRuns: () => [], mergeRunInFlight: () => false }));
vi.mock('../project-repositories.js', () => ({ projectRepositories: async () => new Map(), projectCodeRepositories: async () => new Map() }));
vi.mock('../../../../lib/overdeck/merge-sync.js', () => ({ listActiveAutoMerges: () => [], getAllActiveQueues: () => [] }));
vi.mock('../../../../lib/overdeck/merge-sync-uat.js', () => ({ listUatGenerations: () => [] }));
vi.mock('../../../../lib/overdeck/project-personal.js', () => ({ listProjectPersonal: () => [] }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: async () => [] }));

import { pipelineJournalPath } from '../../../../lib/cloister/pipeline-journal.js';
import { currentResting, isLinearResting, isProjectResting } from '../../../../lib/projects/resting.js';
import { lookAtSleep, type ProjectSleepDeps, resetProjectSleepForTests, sleepingProjects, startProjectSleep } from '../project-sleep.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const HOUR = 60 * 60_000;
const SINCE = NOW - 3 * 24 * HOUR;
const REPOSITORIES = new Map([['a', ['O/A']], ['b', ['o/b']], ['c', ['o/c']]]);

/** `a` and `b` sleep, `c` is awake. */
const asleep = (...keys: string[]) => () => [...keys.map((key) => ({ key, starredAtMs: null, lastUsedAtMs: null, asleepAtMs: SINCE })),
  { key: 'c', starredAtMs: 1, lastUsedAtMs: 1, asleepAtMs: null }];
const look = (over: Partial<ProjectSleepDeps> = {}) => lookAtSleep({
  personal: asleep('a', 'b'), projectRepositories: () => REPOSITORIES, linearProjects: async () => [], openProjects: () => [], ...over,
});
const blockers = () => Object.fromEntries([...sleepingProjects()].map(([key, state]) => [key, state.stillRuns]));

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
  Object.assign(world, { workspaces: [], members: {}, agents: [] });
  resetProjectSleepForTests();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('which sleeping projects rest (PAN-7684)', () => {
  it('a sleeping project without work rests, with its repository', async () => {
    await look();
    expect(currentResting()).toEqual({ projects: ['a', 'b'], repositories: ['o/a', 'o/b'], linear: false });
    expect(sleepingProjects().get('a')).toEqual({ sinceMs: SINCE, stillRuns: [] });
    expect(sleepingProjects().has('c')).toBe(false);
  });

  it('reads nothing else while no project sleeps', async () => {
    const projectRepositories = vi.fn(() => REPOSITORIES);
    await look({ personal: asleep(), projectRepositories });
    expect(projectRepositories).not.toHaveBeenCalled();
    expect(currentResting().projects).toEqual([]);
  });

  it.each<[string, Partial<ProjectSleepDeps>]>([
    ['agent', { projectsWithAgents: () => ['a'] }],
    ['merge', { projectsWithMerges: () => ['a'] }],
    ['batch', { projectsWithBatches: () => ['a'] }],
    ['pipeline', { projectsWithYoungTickets: async () => ['a'] }],
    ['watched', { watchedRepositories: () => ['o/a'] }],
    ['waited-on', { repositoriesWaitedOn: () => ['o/a'] }],
    ['on-screen', { openProjects: () => ['a'] }],
  ])('%s keeps a project awake, and only that one', async (blocker, over) => {
    await look(over);
    expect(blockers()).toEqual({ a: [blocker], b: [] });
    expect(currentResting()).toMatchObject({ projects: ['b'], repositories: ['o/b'] });
  });

  it('names several reasons in their order', async () => {
    await look({ openProjects: () => ['a'], projectsWithAgents: () => ['a'], projectsWithYoungTickets: async () => ['a'] });
    expect(blockers()['a']).toEqual(['agent', 'pipeline', 'on-screen']);
  });

  const broken = () => { throw new Error('locked'); };
  it.each<keyof ProjectSleepDeps>([
    'projectRepositories', 'projectsWithAgents', 'projectsWithMerges', 'projectsWithBatches', 'watchedRepositories', 'repositoriesWaitedOn',
    'openProjects', 'issuesAtWork', 'projectsWithYoungTickets',
  ])('a failed source keeps all awake: %s', async (source) => {
    await look({ [source]: broken });
    expect(blockers()).toEqual({ a: ['not-known'], b: ['not-known'] });
    expect(currentResting()).toEqual({ projects: [], repositories: [], linear: false });
  });

  it('nothing rests when the sleepers themselves cannot be read', async () => {
    await look();
    await look({ personal: broken });
    await look({ personal: broken });
    expect(blockers()).toEqual({ a: ['not-known'], b: ['not-known'] });
    expect(isProjectResting('a')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a shared repository rests only with all its projects', async () => {
    const projectRepositories = () => new Map([['a', ['o/shared', 'o/a']], ['b', ['O/Shared']], ['c', ['o/a']]]);
    await look({ projectRepositories });
    expect(currentResting()).toMatchObject({ projects: ['a', 'b'], repositories: ['o/shared'] });
    await look({ projectRepositories, projectsWithAgents: () => ['b'] });
    expect(currentResting()).toMatchObject({ projects: ['a'], repositories: [] });
  });

  it('a member of a live ticket stays awake', async () => {
    world.members = { 'C-1': ['c', 'b'] };
    world.agents = [{ kind: 'agent', state: 'working', projectKey: 'c', issueId: 'C-1' }, { kind: 'conversation', state: 'idle', projectKey: 'a', issueId: null }];
    await look();
    expect(blockers()).toEqual({ a: [], b: ['agent'] });
    world.members = { 'C-1': ['unreadable'] };
    await look();
    expect(blockers()).toEqual({ a: ['not-known'], b: ['not-known'] });
  });

  it('Linear rests only with all projects that use it', async () => {
    await look({ linearProjects: async () => ['a', 'b'] });
    expect(isLinearResting()).toBe(true);
    await look({ linearProjects: async () => ['a', 'c'] });
    expect(isLinearResting()).toBe(false);
    await look({ linearProjects: broken });
    expect(isLinearResting()).toBe(false);
  });

  it('a look that is asked for during another one follows it', async () => {
    let sleepers = asleep('a');
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const first = look({ personal: () => sleepers(), projectsWithAgents: async () => { await slow; return []; } });
    sleepers = asleep('a', 'b');
    const second = look({ personal: () => sleepers() });
    expect(look({ personal: () => sleepers() })).toBe(second);
    release();
    await first;
    expect(currentResting().projects).toEqual(['a']);
    await second;
    expect(currentResting().projects).toEqual(['a', 'b']);
  });

  it('looks each minute until it is stopped', async () => {
    const stop = startProjectSleep();
    const setIntervals = vi.getTimerCount();
    stop();
    expect([setIntervals, vi.getTimerCount()]).toEqual([1, 0]);
    await lookAtSleep();
  });
});

describe('a ticket that moved in the last 24 hours (PAN-7684)', () => {
  let home: string;
  const workspace = (name: string, issueId: string | null, projectId: string, lines: object[] | null, touchedAt = NOW) => {
    const path = join(home, name);
    world.workspaces.push({ path, issueId, projectId });
    if (lines === null) return;
    const journal = pipelineJournalPath(path);
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    utimesSync(journal, touchedAt / 1000, touchedAt / 1000);
  };
  const step = (type: string, hoursAgo: number) => ({ type, at: new Date(NOW - hoursAgo * HOUR).toISOString() });
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pan-7684-sleep-')); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it('keeps its project and the projects of all its members awake', async () => {
    world.members = { 'C-1': ['c', 'b'] };
    workspace('one', 'C-1', 'c', [step('verification.passed', 23)]);
    workspace('two', 'A-1', 'a', [step('review.verdict', 25)], NOW - 25 * HOUR);
    workspace('three', 'A-2', 'a', null);
    await look();
    expect(blockers()).toEqual({ a: [], b: ['pipeline'] });
  });

  it('counts the last step, not the last note in the journal', async () => {
    workspace('one', 'A-1', 'a', [step('review.verdict', 30), step('close-out.deploy-observed', 1)]);
    await look();
    expect(blockers()).toEqual({ a: [], b: [] });
  });

  it('a journal that cannot be read keeps all awake', async () => {
    mkdirSync(pipelineJournalPath(join(home, 'one')), { recursive: true });
    world.workspaces.push({ path: join(home, 'one'), issueId: 'A-1', projectId: 'a' });
    utimesSync(pipelineJournalPath(join(home, 'one')), NOW / 1000, NOW / 1000);
    await look();
    expect(blockers()).toEqual({ a: ['not-known'], b: ['not-known'] });
  });
});

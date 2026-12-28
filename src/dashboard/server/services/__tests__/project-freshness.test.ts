import { afterEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({ decide: vi.fn() }));
vi.mock('../repository-facts.js', async (original) => ({ ...await original<object>(), readRepositoryDecisions: shared.decide }));
vi.mock('../github-state-service.js', () => ({ gitHubReaderStatus: () => null, gitHubRepositoriesWaitedOn: () => [] }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ issuesChecked: () => ({ at: null, failure: null }) }) }));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...await original<object>(), listProjectsAsync: async () => [] }));

import type { CheckedFact, SleepBlocker } from '@overdeck/contracts';
import type { GitHubReaderStatus } from '../../../../lib/github-state/local-view.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { lookAtProjects, readProjectFreshness, resetProjectLook, type ProjectFreshnessDeps } from '../project-freshness.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const plan = { kind: 'regular', reason: 'starred', everyMs: 30 * MINUTE } as const;
const OK: CheckedFact['failure'] = null;

interface World {
  /** When the pulse confirmed each repository; `branch` and its date are left out by an older version. */
  pulse?: Record<string, { at: number; restored?: boolean; branch?: string; changedAt?: number }>;
  issues?: Record<string, CheckedFact>;
  status?: Partial<GitHubReaderStatus> | null;
  config?: Partial<ProjectConfig>;
  repositories?: string[];
  linear?: boolean;
  readerOff?: boolean;
  sleeping?: ReturnType<ProjectFreshnessDeps['sleeping']>;
}

async function project({ pulse = {}, issues = {}, status = {}, config = { github_repo: 'O/A' }, repositories = ['O/A'], linear = false, readerOff = false, sleeping = new Map() }: World) {
  const known = (name: string) => pulse[name.toLowerCase()];
  const local = {
    openPullRequests: (name: string) => (known(name) ? { value: [], confirmedAt: known(name)!.at, restored: known(name)!.restored ?? false } : null),
    defaultBranch: (name: string) => {
      const answer = known(name);
      if (!answer) return null;
      const { at, branch = 'main', changedAt } = answer;
      return { value: { sha: 's', checks: 'none', ...(changedAt === undefined ? {} : { name: branch, committedAt: iso(changedAt) }) }, confirmedAt: at, restored: answer.restored ?? false };
    },
  };
  const deps: Partial<ProjectFreshnessDeps> = {
    decide: async () => ({ projects: new Map([['a', repositories]]), repositories: new Map(repositories.map((name) => [name.toLowerCase(), { facts: {} as never, plan: { ...plan, dueAtMs: 0 } }])) }),
    listProjects: async () => [{ key: 'a', config: { name: 'A', path: '/a', ...config } as ProjectConfig }],
    localState: () => (readerOff ? null : local) as never,
    readerStatus: () => (readerOff || status === null ? null : { lastPulseAt: NOW - MINUTE, nextPulseAt: null, failure: null, repositories: {}, ...status }),
    issuesChecked: (tracker, name) => issues[name?.toLowerCase() ?? tracker] ?? { at: null, failure: null },
    issueSources: () => ({ github: ['o/a', 'o/b'], linear, rally: false }),
    sleeping: () => sleeping,
  };
  return (await lookAtProjects(NOW, deps)).projects[0]!;
}

const fresh: World = { pulse: { 'o/a': { at: NOW - MINUTE, changedAt: NOW - 35 * MINUTE } }, issues: { 'o/a': { at: NOW - 2 * MINUTE, failure: OK } } };

describe('how old the facts of a project are (PAN-7680)', () => {
  it('gives each fact the time of its last success, the date of the newest commit and the plan', async () => {
    expect(await project(fresh)).toEqual({
      key: 'a', repositories: ['O/A'], gap: null, plan, sleep: null,
      facts: {
        issues: { at: NOW - 2 * MINUTE, failure: null },
        pullRequests: { at: NOW - MINUTE, failure: null },
        main: { at: NOW - MINUTE, failure: null, branch: 'main', changedAt: NOW - 35 * MINUTE },
      },
    });
  });

  it('of a project that rests, a time of the whole tracker counts only up to when it went to sleep (PAN-7684)', async () => {
    const world: World = { repositories: [], config: { tracker: 'linear' } as never, linear: true, issues: { linear: { at: NOW - MINUTE, failure: OK } } };
    const sleep = (stillRuns: SleepBlocker[]) => new Map([['a', { sinceMs: NOW - 5 * HOUR, stillRuns }]]);
    expect((await project({ ...world, sleeping: sleep([]) })).facts.issues).toEqual({ at: NOW - 5 * HOUR, failure: OK });
    expect((await project({ ...world, sleeping: sleep(['agent']) })).facts.issues).toEqual({ at: NOW - MINUTE, failure: OK });
  });

  it('of two repositories takes the oldest time, any failure and the newest commit', async () => {
    const failure = { reason: 'Bad gateway', since: null };
    const { facts } = await project({
      repositories: ['o/a', 'o/b'],
      pulse: { 'o/a': { at: NOW - MINUTE, changedAt: NOW - 3 * HOUR }, 'o/b': { at: NOW - 9 * MINUTE, branch: 'dev', changedAt: NOW - HOUR } },
      issues: { 'o/a': { at: NOW - 20 * MINUTE, failure }, 'o/b': { at: NOW - MINUTE, failure: OK } },
    });
    expect(facts).toEqual({
      issues: { at: NOW - 20 * MINUTE, failure },
      pullRequests: { at: NOW - 9 * MINUTE, failure: null },
      main: { at: NOW - 9 * MINUTE, failure: null, branch: 'dev', changedAt: NOW - HOUR },
    });
  });

  it('a repository that was never read makes the fact of the project never read', async () => {
    const { facts, gap } = await project({ ...fresh, repositories: ['o/a', 'o/b'] });
    expect(facts.issues).toEqual({ at: null, failure: null });
    expect(facts.pullRequests).toEqual({ at: null, failure: null });
    expect(gap).toBe('old');
  });

  it('keeps the time of an answer that was restored after a restart, and calls nothing old before the first pulse', async () => {
    const restored: World = { pulse: { 'o/a': { at: NOW - 5 * HOUR, restored: true, changedAt: NOW - 9 * HOUR } }, issues: { 'o/a': { at: NOW - 5 * HOUR, failure: OK } } };
    const starting = await project({ ...restored, status: { lastPulseAt: null } });
    expect(starting.facts.pullRequests).toEqual({ at: NOW - 5 * HOUR, failure: null });
    expect(starting.facts.main?.at).toBe(NOW - 5 * HOUR);
    expect(starting.gap).toBeNull();
    expect((await project({ ...restored, status: null })).gap).toBeNull();
    expect((await project(restored)).gap).toBe('old');
  });

  it('is old after 60 minutes, not at 60 minutes', async () => {
    const at = (age: number): World => ({ ...fresh, issues: { 'o/a': { at: NOW - age, failure: OK } } });
    expect((await project(at(HOUR))).gap).toBeNull();
    expect((await project(at(HOUR + 1))).gap).toBe('old');
  });

  it('a failure makes an old fact failed, also when the first pulse never came, and leaves a fresh one alone', async () => {
    const failure = { reason: 'getaddrinfo ENOTFOUND', since: NOW - HOUR };
    const old: World = { pulse: { 'o/a': { at: NOW - 48 * HOUR, changedAt: NOW - 72 * HOUR } }, issues: { 'o/a': { at: NOW - 48 * HOUR, failure: OK } } };
    const offline = await project({ ...old, status: { lastPulseAt: null, failure } });
    expect(offline.gap).toBe('failed');
    // The pulse is also what says that no issue changed.
    expect(offline.facts).toMatchObject({ issues: { at: NOW - 48 * HOUR, failure }, pullRequests: { failure }, main: { failure } });
    expect(await project({ ...old, status: { repositories: { 'o/a': { confirmedAt: null, failure } } } })).toMatchObject({ gap: 'failed', facts: { pullRequests: { failure } } });
    expect((await project({ ...fresh, issues: { 'o/a': { at: NOW - 2 * MINUTE, failure } } })).gap).toBeNull();
  });

  it('a failure from before the last success is over', async () => {
    const { facts } = await project({ ...fresh, status: { failure: { reason: 'offline', since: NOW - HOUR } } });
    expect(facts).toMatchObject({ issues: { failure: null }, pullRequests: { failure: null } });
  });

  it('leaves out what the server does not keep', async () => {
    // The reader is off: the issues are still polled.
    expect(Object.keys((await project({ ...fresh, readerOff: true })).facts)).toEqual(['issues']);
    // No date: an older version saved it, or the repository is empty.
    expect(Object.keys((await project({ ...fresh, pulse: { 'o/a': { at: NOW } } })).facts)).toEqual(['issues', 'pullRequests']);
    const gitlab = await project({ config: { gitlab_repo: 'g/a' }, repositories: [] });
    expect(gitlab).toMatchObject({ facts: {}, gap: null, plan: null });
    // GitHub's issues of this repository are not read.
    expect(Object.keys((await project({ config: { github_repo: 'o/c' }, repositories: ['o/c'] })).facts)).toEqual(['pullRequests']);
  });

  it('takes the issues of a project on Linear from Linear, and none without its key', async () => {
    const world: World = { config: { tracker: 'linear', issue_prefix: 'MIN' }, repositories: [], issues: { linear: { at: NOW - HOUR, failure: OK } } };
    expect((await project({ ...world, linear: true })).facts).toEqual({ issues: { at: NOW - HOUR, failure: null } });
    expect((await project(world)).facts).toEqual({});
  });
});

describe('the shared look', () => {
  afterEach(() => { vi.useRealTimers(); resetProjectLook(); });

  it('answers all readers for 10 seconds, and looks again for a fresh one', async () => {
    vi.useFakeTimers({ now: NOW });
    resetProjectLook();
    shared.decide.mockReset().mockResolvedValue({ projects: new Map(), repositories: new Map() });
    await Promise.all([readProjectFreshness(NOW), readProjectFreshness(NOW)]);
    expect(await readProjectFreshness(NOW + 5)).toEqual({ asOf: NOW + 5, projects: [] });
    expect(shared.decide).toHaveBeenCalledTimes(1);
    await readProjectFreshness(NOW, { fresh: true });
    expect(shared.decide).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + 10_000);
    await readProjectFreshness(NOW + 10_000);
    expect(shared.decide).toHaveBeenCalledTimes(3);
  });
});

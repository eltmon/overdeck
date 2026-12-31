import { afterEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({ decide: vi.fn() }));
vi.mock('../repository-facts.js', async (original) => ({ ...await original<object>(), readRepositoryDecisions: shared.decide }));
vi.mock('../github-state-service.js', () => ({ gitHubReaderStatus: () => null, gitHubRepositoriesWaitedOn: () => [] }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ issuesChecked: () => ({ at: null, failure: null }) }) }));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...await original<object>(), listProjectsAsync: async () => [] }));

import type { CheckedFact } from '@overdeck/contracts';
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
  /** When the own part was confirmed, of a repository whose whole list is not read (PAN-7902). */
  own?: Record<string, number>;
  issues?: Record<string, CheckedFact>;
  status?: Partial<GitHubReaderStatus> | null;
  config?: Partial<ProjectConfig>;
  repositories?: string[];
  /** Those with the code; absent: all. */
  code?: string[];
  linear?: boolean;
  readerOff?: boolean;
  sleeping?: ReturnType<ProjectFreshnessDeps['sleeping']>;
  lacksRepository?: boolean;
  /** How often each repository is checked (PAN-7683). */
  everyMs?: Record<string, number>;
  deferred?: string[];
}

async function project({ pulse = {}, own = {}, issues = {}, status = {}, config = { github_repo: 'O/A' }, repositories = ['O/A'], code, linear = false, readerOff = false, sleeping = new Map(), lacksRepository = true, everyMs = {}, deferred = [] }: World) {
  const known = (name: string) => pulse[name.toLowerCase()];
  const local = {
    openPullRequests: (name: string) => (known(name) && own[name.toLowerCase()] === undefined ? { value: [], confirmedAt: known(name)!.at, restored: known(name)!.restored ?? false } : null),
    ownPullRequests: (name: string) => (own[name.toLowerCase()] === undefined ? null : { value: [], branches: [], confirmedAt: own[name.toLowerCase()], restored: false }),
    defaultBranch: (name: string) => {
      const answer = known(name);
      if (!answer) return null;
      const { at, branch = 'main', changedAt } = answer;
      return { value: { sha: 's', checks: 'none', ...(changedAt === undefined ? {} : { name: branch, committedAt: iso(changedAt) }) }, confirmedAt: at, restored: answer.restored ?? false };
    },
  };
  const deps: Partial<ProjectFreshnessDeps> = {
    decide: async () => ({ projects: new Map([['a', repositories]]), ...(code ? { code: new Map([['a', code]]) } : {}), repositories: new Map(repositories.map((name) => [name.toLowerCase(), { facts: {} as never, plan: { ...plan, dueAtMs: 0 } }])) }),
    listProjects: async () => [{ key: 'a', config: { name: 'A', path: '/a', ...config } as ProjectConfig }],
    localState: () => (readerOff ? null : local) as never,
    readerStatus: () => (readerOff || status === null ? null : { lastPulseAt: NOW - MINUTE, nextPulseAt: null, failure: null, repositories: {}, ...status }),
    issuesChecked: (tracker, of) => issues[of.toLowerCase()] ?? issues[tracker] ?? { at: null, failure: null },
    issueSources: () => ({ github: ['o/a', 'o/b'], linear, rally: false }),
    sleeping: () => sleeping,
    planOf: (name) => (everyMs[name.toLowerCase()] === undefined ? 'not-known' : { ...plan, everyMs: everyMs[name.toLowerCase()]! }),
    isDeferred: (name) => deferred.includes(name.toLowerCase()),
    lacksGitHubRepository: async () => lacksRepository,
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

  it('takes the issues from the tickets repository and the rest from the code repository (PAN-8020)', async () => {
    const { repositories, facts } = await project({
      config: { github_repo: 'O/A', issues_repo: 'o/b' }, repositories: ['O/A', 'o/b'], code: ['O/A'],
      pulse: { 'o/a': { at: NOW - MINUTE, changedAt: NOW - 3 * HOUR }, 'o/b': { at: NOW - 9 * MINUTE, branch: 'dev', changedAt: NOW - HOUR } },
      issues: { 'o/a': { at: NOW - 20 * MINUTE, failure: OK }, 'o/b': { at: NOW - 2 * MINUTE, failure: OK } },
    });
    expect(repositories).toEqual(['O/A', 'o/b']);
    expect(facts).toEqual({
      issues: { at: NOW - 2 * MINUTE, failure: null },
      pullRequests: { at: NOW - MINUTE, failure: null },
      main: { at: NOW - MINUTE, failure: null, branch: 'main', changedAt: NOW - 3 * HOUR },
    });
  });

  it('asks a tracker other than GitHub about the project, whose polls can have left it out (PAN-7684)', async () => {
    const world: World = { repositories: [], config: { tracker: 'jira' } as never, issues: { a: { at: NOW - 5 * HOUR, failure: OK }, jira: { at: NOW - MINUTE, failure: OK } } };
    expect((await project(world)).facts.issues).toEqual({ at: NOW - 5 * HOUR, failure: OK });
  });

  it('of two repositories takes the oldest time, any failure and the newest commit', async () => {
    const failure = { reason: 'Bad gateway', since: null };
    const { facts } = await project({
      repositories: ['o/a', 'o/b'],
      pulse: { 'o/a': { at: NOW - MINUTE, changedAt: NOW - 3 * HOUR }, 'o/b': { at: NOW - 9 * MINUTE, branch: 'dev', changedAt: NOW - HOUR } },
      issues: { 'o/a': { at: NOW - 20 * MINUTE, failure }, 'o/b': { at: NOW - MINUTE, failure: OK } },
    });
    expect(facts).toEqual({
      issues: { at: NOW - 20 * MINUTE, failure: { ...failure, repository: 'o/a' } },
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

  describe('by the pace of its repository (PAN-7683)', () => {
    const at = (age: number, over: World = {}): World => ({ pulse: { 'o/a': { at: NOW - age, changedAt: NOW - 9 * HOUR } }, issues: { 'o/a': { at: NOW - age, failure: OK } }, everyMs: { 'o/a': 6 * HOUR }, ...over });

    it('a quiet one is old after 7 hours', async () => {
      expect((await project(at(6 * HOUR))).gap).toBeNull();
      expect((await project(at(7 * HOUR))).gap).toBeNull();
      expect((await project(at(7 * HOUR + MINUTE))).gap).toBe('old');
    });

    it('of two repositories each has its own', async () => {
      const two: World = { repositories: ['O/A', 'O/B'], everyMs: { 'o/a': 6 * HOUR, 'o/b': 30 * MINUTE }, issues: { 'o/a': { at: NOW, failure: OK }, 'o/b': { at: NOW, failure: OK } } };
      expect((await project({ ...two, pulse: { 'o/a': { at: NOW - 6 * HOUR }, 'o/b': { at: NOW - HOUR } } })).gap).toBeNull();
      expect((await project({ ...two, pulse: { 'o/a': { at: NOW - HOUR }, 'o/b': { at: NOW - 6 * HOUR } } })).gap).toBe('old');
    });

    it('one that is known from before the start stands until its turn, and one that was never read does not', async () => {
      expect((await project(at(20 * HOUR, { deferred: ['o/a'] }))).gap).toBeNull();
      expect((await project(at(20 * HOUR, { deferred: ['o/a'], pulse: {} }))).gap).toBe('old');
    });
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

describe('a repository with more than 1000 open pull requests (PAN-7902)', () => {
  it('has the time of its own part, is named, and is no gap', async () => {
    const answer = await project({ ...fresh, own: { 'o/a': NOW - 2 * MINUTE } });
    expect(answer).toMatchObject({ gap: null, facts: { pullRequests: { at: NOW - 2 * MINUTE, failure: null, ownOnly: ['O/A'] } } });
    expect(answer).not.toHaveProperty('problem');
  });

  it('of two repositories names only that one', async () => {
    const answer = await project({
      repositories: ['o/a', 'o/b'], pulse: { 'o/a': { at: NOW - MINUTE }, 'o/b': { at: NOW - MINUTE } }, own: { 'o/b': NOW - 3 * MINUTE },
      issues: { 'o/a': { at: NOW, failure: OK }, 'o/b': { at: NOW, failure: OK } },
    });
    expect(answer.facts.pullRequests).toEqual({ at: NOW - 3 * MINUTE, failure: null, ownOnly: ['o/b'] });
  });

  it('gives the pull requests a failure while main was checked', async () => {
    const reason = 'GitHub did not list your pull requests';
    const { facts } = await project({ ...fresh, own: { 'o/a': NOW - 10 * MINUTE }, status: { repositories: { 'o/a': { confirmedAt: NOW - 10 * MINUTE, failure: { reason, since: NOW - 2 * MINUTE } } } } });
    expect(facts.pullRequests?.failure?.reason).toBe(reason);
    expect(facts.main?.failure).toBeNull();
  });
});

describe('why a project cannot be checked (PAN-7746)', () => {
  const never: World = { issues: { 'o/a': { at: NOW - MINUTE, failure: OK } } };
  const failing = (reason: string, name = 'o/a') => ({ [name]: { confirmedAt: null, failure: { reason, since: NOW - HOUR } } });
  const refused = 'Resource not accessible by integration';

  it.each([
    ['REST 401', 'signed-out'],
    ['the pulse got no data: Resource protected by organization SAML enforcement', 'sso'],
    ['Could not resolve to a Repository with the name \'o/a\'.', 'not-found'],
    ['Resource not accessible by integration', 'no-access'],
    ['HTTP 403: API rate limit exceeded', 'other'],
  ])('names the repository and the kind of "%s": %s', async (reason, kind) => {
    const answer = await project({ ...never, status: { repositories: failing(reason) } });
    expect(answer).toMatchObject({ gap: 'failed', problem: { kind, reason, about: 'O/A' } });
  });

  it('a failure of all repositories concerns no one of them', async () => {
    const answer = await project({ ...never, status: { failure: { reason: 'no gh login', since: NOW - HOUR } } });
    expect(answer.problem).toEqual({ kind: 'signed-out', reason: 'no gh login' });
  });

  it('of two repositories names the one that fails', async () => {
    const answer = await project({
      repositories: ['o/a', 'o/b'], pulse: { 'o/a': { at: NOW - MINUTE, changedAt: NOW - HOUR } },
      issues: { 'o/a': { at: NOW - MINUTE, failure: OK }, 'o/b': { at: NOW - MINUTE, failure: OK } },
      status: { repositories: failing(refused, 'o/b') },
    });
    expect(answer.problem).toEqual({ kind: 'no-access', reason: refused, about: 'o/b' });
  });

  it('takes the fault that says what is wrong before one that does not', async () => {
    const answer = await project({ issues: { 'o/a': { at: null, failure: { reason: 'Bad gateway', since: null } } }, status: { repositories: failing(refused) } });
    expect(answer.problem?.kind).toBe('no-access');
  });

  it('says that the tracker refused, and names it', async () => {
    const answer = await project({
      config: { tracker: 'linear', issue_prefix: 'MIN' }, repositories: [], linear: true,
      issues: { linear: { at: NOW - 5 * HOUR, failure: { reason: 'Linear API error: 401 Unauthorized', since: null } } },
    });
    expect(answer.problem).toEqual({ kind: 'tracker-refused', reason: 'Linear API error: 401 Unauthorized', about: 'Linear' });
  });

  it('has neither gap nor problem once the check works again', async () => {
    const answer = await project({ ...never, status: { repositories: failing(refused) } });
    expect(answer.gap).toBe('failed');
    const after = await project(fresh);
    expect(after.gap).toBeNull();
    expect(after).not.toHaveProperty('problem');
  });

  it('a project that names GitHub as its tracker and has no repository is a fault', async () => {
    const answer = await project({ config: { tracker: 'github' }, repositories: [] });
    expect(answer).toMatchObject({ gap: 'failed', problem: { kind: 'no-repository', reason: 'no GitHub repository' }, facts: {} });
  });

  it.each([
    ['only an issue prefix', { config: { issue_prefix: 'ABC' }, repositories: [] }],
    ['another tracker', { config: { tracker: 'jira' }, repositories: [] }],
    ['GitHub as its tracker, and git failed for a moment', { config: { tracker: 'github' }, repositories: [], lacksRepository: false }],
  ] as Array<[string, World]>)('is no fault without a repository with %s', async (_name, world) => {
    const answer = await project({ ...world, issues: { jira: { at: NOW - MINUTE, failure: OK } } });
    expect(answer.gap).toBeNull();
    expect(answer).not.toHaveProperty('problem');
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

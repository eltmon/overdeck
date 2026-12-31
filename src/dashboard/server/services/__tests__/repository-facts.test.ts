import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sources = vi.hoisted(() => ({
  agents: [] as Array<Record<string, string>>, merges: [] as Array<{ projectKey: string }>, queues: [] as Array<{ projectKey: string }>,
  runs: [] as Array<{ issueId: string; phase: string }>, batches: [] as Array<{ projectRoot: string }>,
  watches: [] as Array<{ host: string; repository: string }>, healthy: true, installation: async (_owner: string, _repo: string): Promise<string | null> => '1',
}));
vi.mock('../agent-directory.js', () => ({ getLiveAgentDirectory: async () => ({ entries: sources.agents }) }));
vi.mock('../github-state-service.js', () => ({ gitHubRepositoriesWaitedOn: () => [] }));
vi.mock('../pr-sync-local.js', () => ({ followedOpenPullRequests: () => [] }));
vi.mock('../project-repositories.js', () => ({ projectRepositories: async () => new Map(), projectCodeRepositories: async () => new Map() }));
vi.mock('../../../../lib/overdeck/merge-sync.js', () => ({
  listActiveAutoMerges: (limit = 100) => sources.merges.slice(0, limit), getAllActiveQueues: () => sources.queues,
}));
vi.mock('../merge-queue-service.js', () => ({ listMergeRuns: () => sources.runs, mergeRunInFlight: (run: { phase: string }) => run.phase === 'merging' }));
vi.mock('../../../../lib/overdeck/merge-sync-uat.js', () => ({ listUatGenerations: () => sources.batches }));
vi.mock('../../../../lib/overdeck/project-personal.js', () => ({ listProjectPersonal: () => [] }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: async () => sources.watches }));
vi.mock('../../../../lib/overdeck/pr-freshness.js', async (original) => ({ ...await original<object>(), webhooksHealthy: () => sources.healthy }));
vi.mock('../../../../lib/github-app-installations.js', () => ({ appSeemsToCover: async (owner: string, repo: string) => await sources.installation(owner, repo) !== null }));
vi.mock('../../../../lib/projects/project-key.js', () => ({ findProjectKeyByPath: (path: string) => (path === '/work/b' ? 'b' : null) }));
vi.mock('../../../../lib/projects.js', () => ({ resolveProjectFromIssueSync: (id: string) => (id.startsWith('B-') ? { projectKey: 'b' } : null) }));

import type { GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { projectPlan, readRepositoryDecisions, type RepositoryFactsDeps } from '../repository-facts.js';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-28T12:00:00Z');

type Heads = Array<{ headBranch: string; fromFork?: boolean }>;
/** A state that confirmed these repositories a minute ago. */
const localState = (known: Record<string, Heads>, issuesAt = NOW - MINUTE) => () => ({
  openPullRequests: (name: string) => (known[name] ? { value: known[name], confirmedAt: NOW - MINUTE, restored: false } : null),
  issuesChangedAt: (name: string) => (known[name] ? { value: 'none', confirmedAt: issuesAt, restored: false } : null),
}) as unknown as GitHubLocalState;
/** Two projects with one repository each. */
const look = (over: Partial<RepositoryFactsDeps> = {}) => readRepositoryDecisions(NOW, {
  projectRepositories: () => new Map([['a', ['O/A']], ['b', ['o/b']]]),
  openProjects: () => [], localState: localState({ 'o/a': [], 'o/b': [] }), lowData: () => false, ...over,
});
const reasons = async (over: Partial<RepositoryFactsDeps> = {}) => Object.fromEntries([...(await look(over)).repositories].map(([name, { plan }]) => [name, plan.reason]));

beforeEach(() => {
  Object.assign(sources, { agents: [], merges: [], queues: [], runs: [], batches: [], watches: [], healthy: true, installation: async () => '1' });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('readRepositoryDecisions (PAN-7680)', () => {
  it('counts no pull request of a repository that has only the tickets (PAN-8020)', async () => {
    sources.healthy = false;
    const heads = [{ headBranch: 'feature/abc-12' }];
    const over = { projectRepositories: () => new Map([['a', ['o/a', 'o/tickets']]]), localState: localState({ 'o/a': [], 'o/tickets': heads }) };
    expect(await reasons({ ...over, projectCodeRepositories: () => new Map([['a', ['o/a']]]) })).toEqual({ 'o/a': 'no-events', 'o/tickets': 'no-events' });
    expect(await reasons(over)).toEqual({ 'o/a': 'no-events', 'o/tickets': 'open-pull-request' });
  });

  it('is quiet when nothing speaks for a repository', async () => {
    expect(await reasons()).toEqual({ 'o/a': 'none', 'o/b': 'none' });
  });

  it.each([
    ['agent', 'idle', 'agent'], ['external', 'unknown', 'agent'], ['agent', 'stopped', 'none'],
    ['conversation', 'working', 'agent'], ['conversation', 'blocked', 'agent'], ['subagent', 'unknown', 'agent'],
    ['conversation', 'idle', 'none'], ['subagent', 'done', 'none'],
  ])('an entry of kind %s that is %s gives %s', async (kind, state, reason) => {
    sources.agents = [{ kind, state, projectKey: 'b' }, { kind: 'agent', state: 'working', projectKey: 'unassigned' }];
    expect(await reasons()).toEqual({ 'o/a': 'none', 'o/b': reason });
  });

  it('counts a scheduled merge, also the 101st, a queued one and one that runs', async () => {
    sources.merges = [...Array.from({ length: 100 }, () => ({ projectKey: 'removed' })), { projectKey: 'b' }];
    expect(await reasons()).toEqual({ 'o/a': 'none', 'o/b': 'merge' });
    Object.assign(sources, { merges: [], queues: [{ projectKey: 'a' }], runs: [{ issueId: 'B-1', phase: 'merging' }, { issueId: 'X-1', phase: 'merging' }] });
    expect(await reasons()).toEqual({ 'o/a': 'merge', 'o/b': 'merge' });
    Object.assign(sources, { queues: [], runs: [{ issueId: 'B-1', phase: 'merged' }] });
    expect(await reasons()).toEqual({ 'o/a': 'none', 'o/b': 'none' });
  });

  it('counts a merge batch by its project, and none of a project that is gone', async () => {
    sources.batches = [{ projectRoot: '/work/b' }, { projectRoot: '/work/gone' }];
    expect(await reasons()).toEqual({ 'o/a': 'none', 'o/b': 'batch' });
  });

  it('counts a watch on github.com, and a repository that is waited on', async () => {
    sources.watches = [{ host: 'github.com', repository: 'O/B' }, { host: 'gitlab.com', repository: 'o/a' }];
    expect(await reasons()).toEqual({ 'o/a': 'none', 'o/b': 'watched' });
    expect(await reasons({ watchedRepositories: () => [], repositoriesWaitedOn: () => ['o/a'] })).toEqual({ 'o/a': 'waited-on', 'o/b': 'none' });
  });

  it('counts an open pull request of the pipeline or a followed one, without events', async () => {
    sources.healthy = false;
    const known = { 'o/a': [{ headBranch: 'feature/pan-1', fromFork: true }, { headBranch: 'topic' }], 'o/b': [{ headBranch: 'feature/pan-2' }] };
    expect(await reasons({ localState: localState(known) })).toEqual({ 'o/a': 'no-events', 'o/b': 'open-pull-request' });
    expect(await reasons({ followedRepositories: () => ['O/A'] })).toEqual({ 'o/a': 'open-pull-request', 'o/b': 'no-events' });
  });

  it('asks the relay and the installation whether events arrive; an unknown installation counts as missing', async () => {
    sources.installation = async (_owner, repo) => {
      if (repo === 'a') throw new Error('no answer');
      return null;
    };
    expect(await reasons()).toEqual({ 'o/a': 'no-events', 'o/b': 'no-events' });
  });

  it('a repository of two projects takes the highest kind of them', async () => {
    const { repositories } = await look({
      projectRepositories: () => new Map([['a', ['o/shared']], ['b', ['O/Shared']]]),
      openProjects: () => ['b'],
      personal: () => [{ key: 'a', starredAtMs: 1, lastUsedAtMs: null }],
      localState: localState({ 'o/shared': [] }),
    });
    expect([...repositories.keys()]).toEqual(['o/shared']);
    expect(repositories.get('o/shared')!.plan).toMatchObject({ kind: 'open', reason: 'on-screen' });
  });

  it('a project of two repositories takes the highest kind of them', async () => {
    const decisions = await look({
      projectRepositories: () => new Map([['both', ['O/A', 'o/b']], ['none', []]]), repositoriesWaitedOn: () => ['o/b'],
    });
    expect(decisions.repositories.get('o/a')!.plan.kind).toBe('quiet');
    expect(projectPlan(decisions, 'both')).toEqual({ kind: 'work', reason: 'waited-on', everyMs: 15 * MINUTE });
    expect(projectPlan(decisions, 'none')).toBeNull();
  });

  it.each(['projectsWithAgents', 'projectsWithMerges', 'projectsWithBatches', 'watchedRepositories', 'repositoriesWaitedOn', 'followedRepositories'] as const)(
    'without %s every repository is work, because that is not known', async (source) => {
      expect(await reasons({ [source]: () => { throw new Error('gone'); } })).toEqual({ 'o/a': 'not-known', 'o/b': 'not-known' });
      expect(await reasons({ [source]: async () => { throw new Error('gone'); } })).toEqual({ 'o/a': 'not-known', 'o/b': 'not-known' });
    },
  );

  it('without the stars and uses every repository counts as used, and a lasting failure is said once', async () => {
    const personal = () => { throw new Error('locked'); };
    expect(await reasons({ personal })).toEqual({ 'o/a': 'used', 'o/b': 'used' });
    await look({ personal });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('is due one pace after the older of the two answers, and now when one is missing', async () => {
    const personal = () => [{ key: 'a', starredAtMs: 1, lastUsedAtMs: null }];
    const { repositories } = await look({ personal, localState: localState({ 'o/a': [] }, NOW - 10 * MINUTE) });
    expect(repositories.get('o/a')!.plan.dueAtMs).toBe(NOW + 20 * MINUTE);
    expect(repositories.get('o/b')!.plan.dueAtMs).toBe(NOW);
  });

  it('decides about a followed repository outside the projects once it was read', async () => {
    const watchedRepositories = () => ['x/known', 'x/unknown'];
    expect(await reasons({ watchedRepositories, localState: localState({ 'x/known': [] }) }))
      .toEqual({ 'o/a': 'none', 'o/b': 'none', 'x/known': 'watched' });
  });

  it('reads each source once, whatever the number of projects', async () => {
    const projectsWithAgents = vi.fn(() => []);
    const personal = vi.fn(() => []);
    await look({ projectRepositories: () => new Map(Array.from({ length: 200 }, (_, i) => [`p${i}`, [`o/r${i}`]])), projectsWithAgents, personal });
    expect(projectsWithAgents).toHaveBeenCalledTimes(1);
    expect(personal).toHaveBeenCalledTimes(1);
  });
});

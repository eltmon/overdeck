import { seedSharedPrefix } from '../../../helpers/shared-prefix.js';
import { describe, expect, it, vi } from 'vitest';
import {
  findTicketWork,
  findTicketWorkForKeys,
  epicProjectFor,
  ticketHomeFor,
  type TicketCandidatePr,
  type TicketKeysSourceWork,
  type TicketSearchPage,
  type TicketWorkSource,
} from '../../../../src/lib/tickets/ticket-work-search.js';
import { createGitHubTicketSource, searchGitHubRepositories } from '../../../../src/lib/tickets/ticket-github-source.js';

function pr(overrides: Partial<TicketCandidatePr> & { number: number }): TicketCandidatePr {
  return {
    url: `https://example.test/pr/${overrides.number}`,
    title: '',
    body: '',
    state: 'open',
    headRef: `branch-${overrides.number}`,
    headSha: `sha${overrides.number}`,
    baseRef: 'main',
    isCrossRepository: false,
    author: null,
    commitMessages: [],
    commitsTruncated: false,
    ...overrides,
  };
}

function buildSource(overrides: Partial<TicketWorkSource> & Pick<TicketWorkSource, 'projectKey' | 'repoKey' | 'forge'>): TicketWorkSource {
  return {
    repository: `${overrides.projectKey}/${overrides.repoKey}`,
    candidatePullRequests: async () => ({ prs: [], truncated: false }),
    pullRequestsForBranches: async () => new Map(),
    remoteBranches: async () => [],
    ...overrides,
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('findTicketWork', () => {
  it('finds a PR by branch, title, body and commit message', async () => {
    const github = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => ({
        prs: [
          pr({ number: 1, headRef: 'feature/ABC-123-fix', title: 'unrelated', author: 'ada', commitMessages: ['noop'] }),
          pr({ number: 2, headRef: 'feature/other', title: 'Fix ABC-123 bug', commitMessages: ['noop'] }),
        ],
        truncated: false,
      }),
    });
    const gitlab = buildSource({
      projectKey: 'proj-b',
      repoKey: 'proj-b',
      forge: 'gitlab',
      candidatePullRequests: async () => ({
        prs: [
          pr({ number: 3, headRef: 'feature/other2', title: 'unrelated', body: 'Closes ABC-123' }),
          pr({ number: 4, headRef: 'feature/other3', title: 'unrelated', commitMessages: ['Fixes ABC-123 issue'] }),
        ],
        truncated: false,
      }),
    });

    const result = await findTicketWork('ABC-123', {
      sources: async () => [github, gitlab],
      projects: async () => [],
    });

    const allPrs = result.projects.flatMap((p) => p.prs);
    expect(allPrs.find((p) => p.number === 1)?.matchedBy).toEqual(['branch']);
    expect(allPrs.find((p) => p.number === 2)?.matchedBy).toEqual(['title']);
    expect(allPrs.find((p) => p.number === 3)?.matchedBy).toEqual(['body']);
    expect(allPrs.find((p) => p.number === 4)?.matchedBy).toEqual(['commit']);
    expect(allPrs.find((p) => p.number === 1)?.author).toBe('ada');
    expect(allPrs.find((p) => p.number === 2)?.author).toBeNull();
  });

  it('ignores near-miss keys', async () => {
    const source = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => ({
        prs: [
          pr({ number: 1, headRef: 'feature/ABC-12-old', title: 'ABC-12 near miss' }),
          pr({ number: 2, headRef: 'feature/ABC-1234-new', title: 'ABC-1234 near miss' }),
          pr({ number: 3, headRef: 'feature/XABC-123-weird', title: 'XABC-123 near miss' }),
        ],
        truncated: false,
      }),
      remoteBranches: async () => ['ABC-12-old', 'ABC-1234-new', 'XABC-123-weird'],
    });

    const result = await findTicketWork('ABC-123', {
      sources: async () => [source],
      projects: async () => [],
    });

    expect(result.projects[0]!.prs).toEqual([]);
    expect(result.projects[0]!.branchesWithoutPr).toEqual([]);
  });

  it('looks up a matching branch only when the search did not already return its PR', async () => {
    const pullRequestsForBranches = vi.fn(async (branches: string[]) => {
      const map = new Map<string, TicketCandidatePr[]>();
      for (const branch of branches) map.set(branch, [pr({ number: 99, headRef: branch, title: 'looked up' })]);
      return map;
    });

    const source = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => ({
        prs: [pr({ number: 1, headRef: 'ABC-123-existing', title: 'found by search' })],
        truncated: false,
      }),
      remoteBranches: async () => ['ABC-123-existing', 'ABC-123-other'],
      pullRequestsForBranches,
    });

    await findTicketWork('ABC-123', { sources: async () => [source], projects: async () => [] });

    expect(pullRequestsForBranches).toHaveBeenCalledTimes(1);
    expect(pullRequestsForBranches.mock.calls[0]![0]).toEqual(['ABC-123-other']);
  });

  it('lists a matching branch with no PR in branchesWithoutPr', async () => {
    const source = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      remoteBranches: async () => ['ABC-123-orphan'],
      pullRequestsForBranches: async () => new Map(),
    });

    const result = await findTicketWork('ABC-123', { sources: async () => [source], projects: async () => [] });

    expect(result.projects[0]!.branchesWithoutPr).toEqual(['ABC-123-orphan']);
  });

  it('a failing source answers error and the other source still answers', async () => {
    const failing = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => {
        throw new Error('boom\nextra detail');
      },
    });
    const healthy = buildSource({
      projectKey: 'proj-b',
      repoKey: 'proj-b',
      forge: 'gitlab',
      candidatePullRequests: async () => ({
        prs: [pr({ number: 1, headRef: 'ABC-123-ok', title: 'fine' })],
        truncated: false,
      }),
    });

    const result = await findTicketWork('ABC-123', {
      sources: async () => [failing, healthy],
      projects: async () => [],
    });

    expect(result.projects[0]!.error).toBe('boom');
    expect(result.projects[0]!.prs).toEqual([]);
    expect(result.projects[1]!.error).toBeUndefined();
    expect(result.projects[1]!.prs).toHaveLength(1);
  });

  it('falls back to the error message when stderr is an empty string', async () => {
    const failing = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => {
        const error = new Error('spawn gh ENOENT');
        (error as Error & { stderr: string }).stderr = '';
        throw error;
      },
    });

    const result = await findTicketWork('ABC-123', { sources: async () => [failing], projects: async () => [] });

    expect(result.projects[0]!.error).toBe('spawn gh ENOENT');
  });

  it('a source that never settles answers timed out after 20s', async () => {
    vi.useFakeTimers();
    try {
      const hung = buildSource({
        projectKey: 'proj-a',
        repoKey: 'proj-a',
        forge: 'github',
        candidatePullRequests: () => new Promise<never>(() => {}),
      });

      const resultPromise = findTicketWork('ABC-123', { sources: async () => [hung], projects: async () => [] });

      await vi.advanceTimersByTimeAsync(20_000);

      const result = await resultPromise;
      expect(result.projects[0]!.error).toBe('timed out after 20s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs at most 4 sources at once', async () => {
    const started = [false, false, false, false, false, false];
    const resolvers: Array<() => void> = [];

    const sources = started.map((_, i) =>
      buildSource({
        projectKey: `p${i}`,
        repoKey: `p${i}`,
        forge: 'github',
        candidatePullRequests: async () => {
          started[i] = true;
          await new Promise<void>((resolve) => {
            resolvers[i] = resolve;
          });
          return { prs: [], truncated: false };
        },
      }),
    );

    const resultPromise = findTicketWork('ABC-123', { sources: async () => sources, projects: async () => [] });

    await flush();
    await flush();

    expect(started.filter(Boolean)).toHaveLength(4);

    resolvers[0]!();
    resolvers[1]!();
    await flush();
    await flush();

    expect(started.filter(Boolean)).toHaveLength(6);

    for (const resolve of resolvers) resolve();
    await resultPromise;
  });

  it('home is the owning project, and a missing prefix is an error', async () => {
    const owner = [{ key: 'widgets', config: { path: '/code/widgets', issue_prefix: 'ABC' } }];
    expect(ticketHomeFor('ABC-123', owner)).toEqual({ projectKey: 'widgets' });
    expect(epicProjectFor('ABC', owner)).toEqual({ projectKey: 'widgets' });

    const none = { error: 'No registered project owns the prefix ABC' };
    expect(ticketHomeFor('ABC-123', [])).toEqual(none);
    expect(epicProjectFor('ABC', [])).toEqual(none);
    expect((await findTicketWork('ABC-123', { sources: async () => [], projects: async () => [] })).home).toEqual(none);
  });

  it('takes the home of a ticket when projects share the prefix, and the project with its tracker for an epic (PAN-7807)', async () => {
    const projects = [
      { key: 'widgets', config: { path: '/code/widgets', issue_prefix: 'ABC' } },
      { key: 'gadgets', config: { path: '/code/gadgets', issue_prefixes: ['ABC'], tracker: 'jira' as const } },
    ];
    const cleanup = seedSharedPrefix({}, { 'ABC-123': 'gadgets' });
    try {
      const homeOf = async (key: string) => (await findTicketWork(key, { sources: async () => [], projects: async () => projects })).home;
      expect(await homeOf('ABC-123')).toEqual({ projectKey: 'gadgets' });
      expect(await homeOf('ABC-124')).toEqual({
        error: 'ABC-124 has no home project. The prefix ABC is shared by widgets and gadgets. Choose one with "pan project home ABC-124=<project>", or on the order book\'s page.',
      });
      expect(epicProjectFor('ABC', projects)).toEqual({ projectKey: 'gadgets' });
    } finally {
      cleanup();
    }
  });

  it('drops body and commit messages from the result', async () => {
    const source = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => ({
        prs: [pr({ number: 1, headRef: 'ABC-123-x', title: 'fix', body: 'Closes ABC-123', commitMessages: ['ABC-123 work'] })],
        truncated: false,
      }),
    });

    const result = await findTicketWork('ABC-123', { sources: async () => [source], projects: async () => [] });

    expect(result.projects[0]!.prs[0]).not.toHaveProperty('body');
    expect(result.projects[0]!.prs[0]).not.toHaveProperty('commitMessages');
    expect(result.projects[0]!.prs[0]).not.toHaveProperty('commitsTruncated');
  });

  it('sorts each row\'s prs by number descending', async () => {
    const source = buildSource({
      projectKey: 'proj-a',
      repoKey: 'proj-a',
      forge: 'github',
      candidatePullRequests: async () => ({
        prs: [
          pr({ number: 3, title: 'ABC-123 third' }),
          pr({ number: 10, title: 'ABC-123 tenth' }),
          pr({ number: 7, title: 'ABC-123 seventh' }),
        ],
        truncated: false,
      }),
    });

    const result = await findTicketWork('ABC-123', { sources: async () => [source], projects: async () => [] });

    expect(result.projects[0]!.prs.map((p) => p.number)).toEqual([10, 7, 3]);
  });
});

describe('findTicketWorkForKeys', () => {
  const none = (): TicketSearchPage => ({ prs: [], truncated: false });
  const github = (overrides: Partial<TicketWorkSource> = {}, search = vi.fn(async (_keys: readonly string[]) => none())) =>
    buildSource({ projectKey: 'proj-a', repoKey: 'proj-a', forge: 'github', joinedSearch: { maxKeys: 6, search }, ...overrides });
  const numbers = (work: TicketKeysSourceWork, key: string) => work.prsByKey.get(key)!.map((match) => match.number);

  it('searches seven keys in two groups of at most six and reads the branches once', async () => {
    const search = vi.fn(async (_keys: readonly string[]) => none());
    const remoteBranches = vi.fn(async () => ['main']);
    const keys = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7'];

    const [work] = await findTicketWorkForKeys([...keys, 'a-1'], { sources: async () => [github({ remoteBranches, repoPath: '/repo' }, search)] });

    expect(search.mock.calls.map(([group]) => group)).toEqual([keys.slice(0, 6), ['A-7']]);
    expect(remoteBranches).toHaveBeenCalledTimes(1);
    expect([...work!.prsByKey.keys()]).toEqual(keys);
    expect(work).toMatchObject({ repoPath: '/repo', unsearchedKeys: [] });
    expect(work).not.toHaveProperty('error');
  });

  it('lists each PR of a joined search only under the keys it names, newest first', async () => {
    const search = vi.fn(async () => ({
      prs: [
        pr({ number: 1, title: 'ABC-123: fix' }),
        pr({ number: 2, title: 'ABC-12 and ABC-123 together' }),
        pr({ number: 3, title: 'unrelated', body: 'part of ABC-12', commitMessages: ['ABC-12 work'] }),
      ],
      truncated: false,
    }));

    const [work] = await findTicketWorkForKeys(['ABC-12', 'ABC-123'], { sources: async () => [github({}, search)] });

    expect(numbers(work!, 'ABC-12')).toEqual([3, 2]);
    expect(numbers(work!, 'ABC-123')).toEqual([2, 1]);
    expect(work!.prsByKey.get('ABC-12')![0]!.matchedBy).toEqual(['body', 'commit']);
  });

  it('searches a truncated group again key by key, and no other key', async () => {
    const search = vi.fn(async (group: readonly string[]) => ({ prs: [], truncated: group.includes('A-1') }));
    const candidatePullRequests = vi.fn(async (key: string) => ({ prs: [pr({ number: Number(key.slice(2)), title: key })], truncated: true }));

    const [work] = await findTicketWorkForKeys(['A-1', 'A-2', 'A-3'], {
      sources: async () => [github({ candidatePullRequests, joinedSearch: { maxKeys: 2, search } })],
    });

    expect(candidatePullRequests.mock.calls.map(([key]) => key)).toEqual(['A-1', 'A-2']);
    expect(numbers(work!, 'A-2')).toEqual([2]);
    expect(work!.unsearchedKeys).toEqual([]);
  });

  it('searches key by key without commit reads when the forge cannot join keys', async () => {
    const candidatePullRequests = vi.fn(async () => none());

    await findTicketWorkForKeys(['A-1', 'A-2'], {
      sources: async () => [buildSource({ projectKey: 'p', repoKey: 'p', forge: 'gitlab', candidatePullRequests })],
    });

    expect(candidatePullRequests.mock.calls).toEqual([
      ['A-1', { timeoutMs: expect.any(Number), skipCommitReads: true }],
      ['A-2', { timeoutMs: expect.any(Number), skipCommitReads: true }],
    ]);
  });

  it('looks up the matching branches of all keys in one call, except heads already read', async () => {
    const search = vi.fn(async () => ({
      prs: [pr({ number: 1, headRef: 'feature/A-1' }), pr({ number: 2, headRef: 'A-2-fork', isCrossRepository: true })],
      truncated: false,
    }));
    const pullRequestsForBranches = vi.fn(async (_branches: string[]) => new Map([['A-2-late', [pr({ number: 9, headRef: 'A-2-late', state: 'merged' })]]]));

    const [work] = await findTicketWorkForKeys(['A-1', 'A-2'], {
      sources: async () => [github({ remoteBranches: async () => ['feature/A-1', 'A-2-fork', 'A-2-late', 'A-22', 'main'], pullRequestsForBranches }, search)],
    });

    expect(pullRequestsForBranches.mock.calls.map(([branches]) => branches)).toEqual([['A-2-fork', 'A-2-late']]);
    expect(numbers(work!, 'A-2')).toEqual([9, 2]);
  });

  it('keeps what a source read before its budget ran out, and names the keys it did not reach', async () => {
    vi.useFakeTimers();
    try {
      const search = vi.fn((group: readonly string[]) => (group.includes('A-1')
        ? Promise.resolve({ prs: [pr({ number: 1, title: 'A-1' })], truncated: false })
        : new Promise<TicketSearchPage>(() => {})));
      const slow = github({ joinedSearch: { maxKeys: 2, search } });
      const quick = github({ projectKey: 'proj-b' }, vi.fn(async () => ({ prs: [pr({ number: 5, title: 'A-3' })], truncated: false })));

      const pending = findTicketWorkForKeys(['A-1', 'A-2', 'A-3', 'A-4', 'A-5'], { sources: async () => [slow, quick] });
      await vi.advanceTimersByTimeAsync(20_000);
      const [slowWork, quickWork] = await pending;

      expect(numbers(slowWork!, 'A-1')).toEqual([1]);
      expect(slowWork).toMatchObject({ error: 'timed out after 20s', unsearchedKeys: ['A-3', 'A-4', 'A-5'] });
      expect(search).toHaveBeenCalledTimes(2);
      expect(numbers(quickWork!, 'A-3')).toEqual([5]);
      expect(quickWork!.unsearchedKeys).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the search results of a source whose branch read fails', async () => {
    const search = vi.fn(async () => ({ prs: [pr({ number: 1, title: 'A-1' })], truncated: false }));

    const [work] = await findTicketWorkForKeys(['A-1'], {
      sources: async () => [github({ remoteBranches: () => Promise.reject(new Error('no origin')) }, search)],
    });

    expect(numbers(work!, 'A-1')).toEqual([1]);
    expect(work).toMatchObject({ error: 'no origin', unsearchedKeys: [] });
  });

  it('reports the number of sources first, then each source as it finishes', async () => {
    const onProgress = vi.fn();
    const failing = github({ projectKey: 'proj-b' }, vi.fn(() => Promise.reject(new Error('boom'))));

    const works = await findTicketWorkForKeys(['A-1'], {
      sources: async () => [github(), failing, github({ projectKey: 'proj-c' })],
      onProgress,
    });

    const calls = onProgress.mock.calls.map(([progress]) => progress as { done: number; total: number; latest?: TicketKeysSourceWork });
    expect(calls.map(({ done, total }) => [done, total])).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    expect(calls[0]!.latest).toBeUndefined();
    expect(new Set(calls.slice(1).map(({ latest }) => latest))).toEqual(new Set(works));
    expect(works[1]).toMatchObject({ projectKey: 'proj-b', error: 'boom', unsearchedKeys: ['A-1'] });
  });

  it('throws for an invalid key and builds no sources without keys', async () => {
    const sources = vi.fn(async () => []);

    await expect(findTicketWorkForKeys(['A-1', 'nope'], { sources })).rejects.toThrow('Invalid ticket key');
    await expect(findTicketWorkForKeys([], { sources })).resolves.toEqual([]);
    expect(sources).not.toHaveBeenCalled();
  });
});

describe('findTicketWorkForKeys with a joint search', () => {
  const keys = (count: number) => Array.from({ length: count }, (_, i) => `A-${i + 1}`);
  const source = (name: string, search = vi.fn(async (_group: readonly string[]): Promise<TicketSearchPage> => ({ prs: [], truncated: false }))) =>
    buildSource({ projectKey: name, repoKey: name, forge: 'github', repository: `Acme/${name}`, joinedSearch: { maxKeys: 6, search } });
  const numbers = (work: TicketKeysSourceWork, key: string) => work.prsByKey.get(key)!.map((match) => match.number);

  it('30 keys in two rounds over 22 GitHub repositories start 5 searches', async () => {
    const node = (repository: string, number: number, title: string) => ({
      number, title, url: `https://github.com/${repository}/pull/${number}`, body: '', state: 'OPEN',
      headRefName: `branch-${number}`, headRefOid: 'sha', baseRefName: 'main', isCrossRepository: false, author: null,
      commits: { totalCount: 0, nodes: [] },
    });
    const runGh = vi.fn(async (args: string[]) => {
      const q = args.find((arg) => arg.startsWith('q='))!;
      const nodes = [
        ...(q.includes('"A-1"') ? [node('acme/p3', 9, 'A-1: fix')] : []),
        ...(q.includes('"A-25"') ? [node('acme/p21', 9, 'A-25: fix')] : []),
      ];
      return { stdout: JSON.stringify({ data: { search: { issueCount: nodes.length, nodes } } }) };
    });
    const sources = Array.from({ length: 22 }, (_, i) => createGitHubTicketSource(
      { projectKey: `p${i}`, repoKey: `p${i}`, repoPath: `/repos/p${i}`, repository: `acme/p${i}` },
      { runGh, remoteBranches: async () => [] },
    ));
    const deps = {
      sources: async () => sources,
      searchTogether: (...args: Parameters<typeof searchGitHubRepositories>) => searchGitHubRepositories(args[0], args[1], args[2], { runGh }),
    };

    const rounds = [await findTicketWorkForKeys(keys(30).slice(0, 24), deps), await findTicketWorkForKeys(keys(30).slice(24), deps)];

    expect(runGh).toHaveBeenCalledTimes(5);
    expect(rounds.flat().flatMap((work) => work.unsearchedKeys)).toEqual([]);
    expect(rounds.flat().filter((work) => work.error)).toEqual([]);
    expect(rounds.flat().flatMap((work) => [...work.prsByKey]
      .flatMap(([key, prs]) => prs.map((match) => [work.repository, key, match.url])))).toEqual([
      ['acme/p3', 'A-1', 'https://github.com/acme/p3/pull/9'],
      ['acme/p21', 'A-25', 'https://github.com/acme/p21/pull/9'],
    ]);
  });

  it('a repository that the joint search did not cover is searched alone, the others are not', async () => {
    const covered = vi.fn(async () => ({ prs: [], truncated: false }));
    const alone = vi.fn(async (group: readonly string[]) => ({ prs: [pr({ number: 2, title: group.join(' ') })], truncated: false }));
    // The first group finds `web`; the second group leaves it out.
    const searchTogether = vi.fn(async (_repositories: readonly string[], group: readonly string[]) => new Map<string, TicketCandidatePr[]>([
      ['acme/api', []],
      ...(group.includes('A-1') ? [['acme/web', [pr({ number: 1, title: 'A-1' })]] as [string, TicketCandidatePr[]]] : []),
    ]));

    const [web, api] = await findTicketWorkForKeys(keys(8), { sources: async () => [source('web', alone), source('api', covered)], searchTogether });

    expect(searchTogether.mock.calls.map(([repositories, group]) => [repositories, group])).toEqual([
      [['Acme/web', 'Acme/api'], keys(6)],
      [['Acme/web', 'Acme/api'], ['A-7', 'A-8']],
    ]);
    expect(covered).not.toHaveBeenCalled();
    expect(alone.mock.calls.map(([group]) => group)).toEqual([['A-7', 'A-8']]);
    expect(numbers(web!, 'A-1')).toEqual([1]);
    expect(numbers(web!, 'A-7')).toEqual([2]);
    expect([web!.unsearchedKeys, api!.unsearchedKeys]).toEqual([[], []]);
  });

  it('a joint search that fails or runs out of time loses nothing', async () => {
    vi.useFakeTimers();
    try {
      for (const searchTogether of [
        () => Promise.reject(new Error('HTTP 502')),
        () => new Promise<Map<string, TicketCandidatePr[]>>(() => {}),
      ]) {
        const web = vi.fn(async () => ({ prs: [pr({ number: 1, title: 'A-1' })], truncated: false }));
        const api = vi.fn(async () => ({ prs: [], truncated: false }));

        const pending = findTicketWorkForKeys(['A-1'], { sources: async () => [source('web', web), source('api', api)], searchTogether });
        await vi.advanceTimersByTimeAsync(20_000);
        const work = await pending;

        expect(numbers(work[0]!, 'A-1')).toEqual([1]);
        expect(work.map((entry) => [entry.error, entry.unsearchedKeys])).toEqual([[undefined, []], [undefined, []]]);
        expect(api).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a GitHub source that cannot be read keeps its error and is not in the joint search', async () => {
    const reject = () => Promise.reject(new Error('Cannot read the GitHub repository'));
    const broken = buildSource({
      projectKey: 'broken', repoKey: 'broken', forge: 'github', repository: 'broken',
      candidatePullRequests: reject, pullRequestsForBranches: reject, remoteBranches: reject,
    });
    const gitlab = buildSource({ projectKey: 'lab', repoKey: 'lab', forge: 'gitlab' });
    const searchTogether = vi.fn(async (repositories: readonly string[]) => new Map<string, TicketCandidatePr[]>(
      repositories.map((repository) => [repository.toLowerCase(), []]),
    ));

    const work = await findTicketWorkForKeys(['A-1'], { sources: async () => [source('web'), source('api'), broken, gitlab], searchTogether });

    expect(searchTogether.mock.calls.map(([repositories]) => repositories)).toEqual([['Acme/web', 'Acme/api']]);
    expect(work[2]).toMatchObject({ error: 'Cannot read the GitHub repository', unsearchedKeys: ['A-1'] });
    expect(work[3]).toMatchObject({ unsearchedKeys: [] });
  });
});

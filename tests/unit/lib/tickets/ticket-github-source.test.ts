import { describe, expect, it, vi } from 'vitest';
import { isGhRead } from '../../../../src/lib/github-quota/run-gh.js';
import {
  buildBranchQuery, createGitHubTicketSource, GITHUB_MAX_KEYS_PER_SEARCH, searchGitHubRepositories,
} from '../../../../src/lib/tickets/ticket-github-source.js';

function prNode(overrides: Partial<Record<string, unknown>> & { number: number }) {
  return {
    number: overrides.number,
    url: `https://github.com/acme/web/pull/${overrides.number}`,
    title: 'title',
    body: 'body',
    state: 'OPEN',
    headRefName: `branch-${overrides.number}`,
    headRefOid: `sha${overrides.number}`,
    baseRefName: 'main',
    isCrossRepository: false,
    author: { login: 'ada' },
    commits: { totalCount: 1, nodes: [{ commit: { message: 'msg' } }] },
    ...overrides,
  };
}

describe('createGitHubTicketSource', () => {
  it('searches with a quoted key and caller "ui", mapping state', async () => {
    const runGh = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        data: {
          search: {
            issueCount: 2,
            nodes: [prNode({ number: 1, state: 'OPEN' }), prNode({ number: 2, state: 'MERGED', author: null })],
          },
        },
      }),
    });

    const source = createGitHubTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { runGh },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(runGh).toHaveBeenCalledTimes(1);
    const [args, opts] = runGh.mock.calls[0]!;
    expect(args).toContain('-f');
    expect(args).toContain('q=repo:acme/web is:pr "ABC-123"');
    expect(opts.caller).toBe('ui');

    expect(page.truncated).toBe(false);
    expect(page.prs.map((pr) => pr.state)).toEqual(['open', 'merged']);
    expect(args.find((arg: string) => arg.startsWith('query='))).toContain('author { login }');
    expect(page.prs.map((pr) => pr.author)).toEqual(['ada', null]);
  });

  it('passes branches named --evil and @file only as raw -f fields, and keeps both out of the query text', async () => {
    const runGh = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ data: { repository: { b0: { nodes: [] }, b1: { nodes: [] } } } }),
    });

    const source = createGitHubTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { runGh },
    );

    await source.pullRequestsForBranches(['--evil', '@file'], { timeoutMs: 5000 });

    const args: string[] = runGh.mock.calls[0]![0];
    const queryArg = args.find((a) => a.startsWith('query='))!;
    expect(queryArg).not.toContain('--evil');
    expect(queryArg).not.toContain('@file');

    for (const fieldArg of ['b0=--evil', 'b1=@file']) {
      const index = args.indexOf(fieldArg);
      expect(index).toBeGreaterThan(-1);
      expect(args[index - 1]).toBe('-f');
    }
  });

  it('chunks 25 branches into two runGh calls and returns a Map keyed by the original branch names', async () => {
    const branches = Array.from({ length: 25 }, (_, i) => `branch-${i}`);
    const runGh = vi.fn().mockImplementation(async (args: string[]) => {
      const bArgs = args.filter((a) => /^b\d+=/.test(a));
      const repository: Record<string, { nodes: unknown[] }> = {};
      bArgs.forEach((a, i) => {
        repository[`b${i}`] = { nodes: [] };
      });
      return { stdout: JSON.stringify({ data: { repository } }) };
    });

    const source = createGitHubTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { runGh },
    );

    const result = await source.pullRequestsForBranches(branches, { timeoutMs: 5000 });

    expect(runGh).toHaveBeenCalledTimes(2);
    expect(result.size).toBe(25);
    for (const branch of branches) expect(result.has(branch)).toBe(true);
  });

  it('passes a shrinking timeout across branch-lookup chunks as time elapses', async () => {
    vi.useFakeTimers();
    try {
      const branches = Array.from({ length: 25 }, (_, i) => `branch-${i}`);
      const timeouts: number[] = [];
      const runGh = vi.fn().mockImplementation(async (args: string[], opts: { timeout: number }) => {
        timeouts.push(opts.timeout);
        vi.advanceTimersByTime(4000);
        const bArgs = args.filter((a) => /^b\d+=/.test(a));
        const repository: Record<string, { nodes: unknown[] }> = {};
        bArgs.forEach((a, i) => {
          repository[`b${i}`] = { nodes: [] };
        });
        return { stdout: JSON.stringify({ data: { repository } }) };
      });

      const source = createGitHubTicketSource(
        { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
        { runGh },
      );

      await source.pullRequestsForBranches(branches, { timeoutMs: 20_000 });

      expect(timeouts).toHaveLength(2);
      expect(timeouts[1]).toBeLessThan(timeouts[0]!);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets truncated when issueCount exceeds 50 and commitsTruncated when commits exceed the node count', async () => {
    const runGh = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        data: {
          search: {
            issueCount: 51,
            nodes: [prNode({ number: 1, commits: { totalCount: 150, nodes: [{ commit: { message: 'a' } }] } })],
          },
        },
      }),
    });

    const source = createGitHubTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { runGh },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(page.truncated).toBe(true);
    expect(page.prs[0]!.commitsTruncated).toBe(true);
  });
});

describe('buildBranchQuery', () => {
  it('joins six keys with OR in one query, and names its checkout', async () => {
    const runGh = vi.fn().mockResolvedValue({ stdout: JSON.stringify({ data: { search: { issueCount: 1, nodes: [prNode({ number: 1 })] } } }) });
    const source = createGitHubTicketSource({ projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' }, { runGh });

    const page = await source.joinedSearch!.search(['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6'], { timeoutMs: 5000 });

    expect(source.joinedSearch!.maxKeys).toBe(GITHUB_MAX_KEYS_PER_SEARCH);
    expect(source.repoPath).toBe('/repo');
    expect(runGh).toHaveBeenCalledTimes(1);
    expect(runGh.mock.calls[0]![0]).toContain('q=repo:acme/web is:pr "A-1" OR "A-2" OR "A-3" OR "A-4" OR "A-5" OR "A-6"');
    expect(page.prs.map((pr) => pr.number)).toEqual([1]);
  });

  it('refuses seven keys, and none, without calling GitHub', async () => {
    const runGh = vi.fn();
    const source = createGitHubTicketSource({ projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' }, { runGh });

    await expect(source.joinedSearch!.search(['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7'], { timeoutMs: 5000 })).rejects.toThrow('1 to 6 ticket keys, not 7');
    await expect(source.joinedSearch!.search([], { timeoutMs: 5000 })).rejects.toThrow('not 0');
    expect(runGh).not.toHaveBeenCalled();
  });

  it('builds one aliased field per branch count', () => {
    const query = buildBranchQuery(2);
    expect(query).toContain('b0: pullRequests');
    expect(query).toContain('b1: pullRequests');
    expect(query).not.toContain('b2: pullRequests');
  });
});

describe('searchGitHubRepositories', () => {
  const pr = (repository: string, number: number) => prNode({ number, url: `https://github.com/${repository}/pull/${number}` });
  const page = (issueCount: number, nodes: unknown[]) => ({ stdout: JSON.stringify({ data: { search: { issueCount, nodes } } }) });
  const searched = (args: string[]) => args.find((arg) => arg.startsWith('q='))!;
  const numbers = (found: Map<string, Array<{ number: number }>>) =>
    Object.fromEntries([...found].map(([repository, prs]) => [repository, prs.map((entry) => entry.number)]));

  it('names every repository in one search and gives each its own pull requests', async () => {
    const runGh = vi.fn().mockResolvedValue(page(2, [pr('Acme/Web', 1), pr('acme/api', 1)]));

    const found = await searchGitHubRepositories(['acme/web', 'acme/API', 'acme/docs'], ['A-1', 'A-2'], { timeoutMs: 5000 }, { runGh });

    expect(runGh).toHaveBeenCalledTimes(1);
    expect(searched(runGh.mock.calls[0]![0])).toBe('q=repo:acme/web repo:acme/API repo:acme/docs is:pr "A-1" OR "A-2"');
    expect(numbers(found)).toEqual({ 'acme/web': [1], 'acme/api': [1], 'acme/docs': [] });
  });

  it('searches the quiet repositories again when a busy one fills the page, and leaves out the busy one', async () => {
    const runGh = vi.fn()
      .mockResolvedValueOnce(page(51, [pr('Acme/Busy', 7)]))
      .mockResolvedValueOnce(page(1, [pr('acme/web', 3)]));

    const found = await searchGitHubRepositories(['acme/busy', 'acme/web', 'acme/api'], ['A-1'], { timeoutMs: 5000 }, { runGh });

    expect(searched(runGh.mock.calls[1]![0])).toBe('q=repo:acme/web repo:acme/api is:pr "A-1"');
    expect(numbers(found)).toEqual({ 'acme/web': [3], 'acme/api': [] });
  });

  it('asks at most twice', async () => {
    const runGh = vi.fn()
      .mockResolvedValueOnce(page(51, [pr('acme/busy', 1)]))
      .mockResolvedValueOnce(page(51, [pr('acme/web', 2)]));

    const found = await searchGitHubRepositories(['acme/busy', 'acme/web', 'acme/api'], ['A-1'], { timeoutMs: 5000 }, { runGh });

    expect(runGh).toHaveBeenCalledTimes(2);
    expect(found.size).toBe(0);
  });

  it('asks once when a full page names no asked repository, or every one', async () => {
    for (const nodes of [[pr('acme/renamed', 1)], [pr('acme/web', 1), pr('acme/api', 2)]]) {
      const runGh = vi.fn().mockResolvedValue(page(51, nodes));

      const found = await searchGitHubRepositories(['acme/web', 'acme/api'], ['A-1'], { timeoutMs: 5000 }, { runGh });

      expect(runGh).toHaveBeenCalledTimes(1);
      expect(found.size).toBe(0);
    }
  });

  it('gives the second search the time that is left', async () => {
    vi.useFakeTimers();
    try {
      const runGh = vi.fn(async (_args: string[], _opts: { timeout?: number }) => {
        vi.advanceTimersByTime(4000);
        return page(51, [pr('acme/busy', 1)]);
      });

      await searchGitHubRepositories(['acme/busy', 'acme/web'], ['A-1'], { timeoutMs: 20_000 }, { runGh });

      expect(runGh.mock.calls.map(([, opts]) => opts.timeout)).toEqual([20_000, 16_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns nothing when the second search fails', async () => {
    const runGh = vi.fn()
      .mockResolvedValueOnce(page(51, [pr('acme/busy', 1)]))
      .mockRejectedValueOnce(new Error('HTTP 502'));

    const found = await searchGitHubRepositories(['acme/busy', 'acme/web'], ['A-1'], { timeoutMs: 5000 }, { runGh });

    expect(found.size).toBe(0);
  });

  it('`isGhRead` takes the search for a read', async () => {
    const runGh = vi.fn().mockResolvedValue(page(0, []));

    await searchGitHubRepositories(['acme/web', 'acme/api'], ['A-1'], { timeoutMs: 5000 }, { runGh });

    expect(isGhRead(runGh.mock.calls[0]![0])).toBe(true);
  });
});

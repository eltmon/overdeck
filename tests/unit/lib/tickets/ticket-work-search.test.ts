import { describe, expect, it, vi } from 'vitest';
import {
  findTicketWork,
  ticketHomeFor,
  type TicketCandidatePr,
  type TicketWorkSource,
} from '../../../../src/lib/tickets/ticket-work-search.js';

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
          pr({ number: 1, headRef: 'feature/ABC-123-fix', title: 'unrelated', commitMessages: ['noop'] }),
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

  it('home is the owning project; a missing or shared prefix is an error', async () => {
    expect(ticketHomeFor('ABC', [{ key: 'widgets', config: { issue_prefix: 'ABC' } }])).toEqual({
      projectKey: 'widgets',
    });

    expect(ticketHomeFor('ABC', [])).toEqual({ error: 'No registered project owns the prefix ABC' });

    expect(
      ticketHomeFor('ABC', [
        { key: 'widgets', config: { issue_prefix: 'ABC' } },
        { key: 'gadgets', config: { issue_prefixes: ['ABC'] } },
      ]),
    ).toEqual({ error: 'The prefix ABC is claimed by widgets, gadgets' });

    const result = await findTicketWork('ABC-123', {
      sources: async () => [],
      projects: async () => [],
    });
    expect(result.home).toEqual({ error: 'No registered project owns the prefix ABC' });

    const sharedResult = await findTicketWork('ABC-123', {
      sources: async () => [],
      projects: async () => [
        { key: 'widgets', config: { issue_prefix: 'ABC' } },
        { key: 'gadgets', config: { issue_prefixes: ['ABC'] } },
      ],
    });
    expect(sharedResult.home).toEqual({ error: 'The prefix ABC is claimed by widgets, gadgets' });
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

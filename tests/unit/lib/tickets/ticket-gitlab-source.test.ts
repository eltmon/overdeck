import { describe, expect, it, vi } from 'vitest';
import { createGitLabTicketSource } from '../../../../src/lib/tickets/ticket-gitlab-source.js';

function mrRow(overrides: Partial<Record<string, unknown>> & { iid: number }) {
  return {
    iid: overrides.iid,
    web_url: `https://gitlab.test/acme/web/-/merge_requests/${overrides.iid}`,
    title: 'title',
    description: 'description',
    state: 'opened',
    source_branch: `branch-${overrides.iid}`,
    target_branch: 'main',
    sha: `sha${overrides.iid}`,
    source_project_id: 1,
    target_project_id: 1,
    ...overrides,
  };
}

describe('createGitLabTicketSource', () => {
  it('searches merge_requests?search=<key>&state=all&per_page=50 and reads commits only for MRs naming the key nowhere else', async () => {
    const calls: Array<{ apiPath: string }> = [];
    const get = vi.fn(async (_repoPath: string, apiPath: string) => {
      calls.push({ apiPath });
      if (apiPath.startsWith('merge_requests?search=')) {
        return [
          mrRow({ iid: 1, source_branch: 'ABC-123-fix', title: 'unrelated', description: 'unrelated' }),
          mrRow({ iid: 2, source_branch: 'other', title: 'unrelated', description: 'unrelated' }),
        ];
      }
      if (apiPath === 'merge_requests/2/commits?per_page=100') {
        return [{ message: 'ABC-123 work' }];
      }
      throw new Error(`unexpected call: ${apiPath}`);
    });

    const source = createGitLabTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { get },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(calls[0]!.apiPath).toBe('merge_requests?search=ABC-123&state=all&per_page=50');
    expect(calls.some((c) => c.apiPath === 'merge_requests/1/commits?per_page=100')).toBe(false);
    expect(calls.some((c) => c.apiPath === 'merge_requests/2/commits?per_page=100')).toBe(true);

    const prTwo = page.prs.find((p) => p.number === 2)!;
    expect(prTwo.commitMessages).toEqual(['ABC-123 work']);
    const prOne = page.prs.find((p) => p.number === 1)!;
    expect(prOne.commitMessages).toEqual([]);
  });

  it('url-encodes the branch when looking up by source_branch, and reads no commits path', async () => {
    const get = vi.fn().mockResolvedValue([]);

    const source = createGitLabTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { get },
    );

    await source.pullRequestsForBranches(['feature/abc-123'], { timeoutMs: 5000 });

    expect(get).toHaveBeenCalledWith('/repo', 'merge_requests?source_branch=feature%2Fabc-123&state=all&per_page=5', 5000);
    expect(get.mock.calls.some(([, apiPath]: [string, string]) => apiPath.includes('/commits'))).toBe(false);
  });

  it('maps state, isCrossRepository and author', async () => {
    const get = vi.fn(async (_repoPath: string, apiPath: string) => {
      if (apiPath.startsWith('merge_requests?search=')) {
        return [
          mrRow({ iid: 1, state: 'opened', source_branch: 'ABC-123-a', author: { username: 'ada' } }),
          mrRow({ iid: 2, state: 'merged', source_branch: 'ABC-123-b' }),
          mrRow({ iid: 3, state: 'closed', source_branch: 'ABC-123-c' }),
          mrRow({ iid: 4, state: 'locked', source_branch: 'ABC-123-d' }),
          mrRow({ iid: 5, state: 'opened', source_branch: 'ABC-123-e', source_project_id: 1, target_project_id: 2 }),
        ];
      }
      return [];
    });

    const source = createGitLabTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { get },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(page.prs.find((p) => p.number === 1)!.state).toBe('open');
    expect(page.prs.find((p) => p.number === 2)!.state).toBe('merged');
    expect(page.prs.find((p) => p.number === 3)!.state).toBe('closed');
    expect(page.prs.find((p) => p.number === 4)!.state).toBe('closed');
    expect(page.prs.find((p) => p.number === 5)!.isCrossRepository).toBe(true);
    expect(page.prs.find((p) => p.number === 1)!.isCrossRepository).toBe(false);
    expect(page.prs.map((p) => p.author)).toEqual(['ada', null, null, null, null]);
  });

  it('reads at most 10 commit pages for twelve matching rows and sets truncated; a 50-row search and a 100-row commit page also set truncated flags', async () => {
    const twelveRows = Array.from({ length: 12 }, (_, i) => mrRow({ iid: i + 1, source_branch: `other-${i}`, title: 'unrelated', description: 'unrelated' }));
    let commitCalls = 0;
    const get = vi.fn(async (_repoPath: string, apiPath: string) => {
      if (apiPath.startsWith('merge_requests?search=')) return twelveRows;
      if (apiPath.includes('/commits')) {
        commitCalls++;
        return [{ message: 'msg' }];
      }
      return [];
    });

    const source = createGitLabTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { get },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(commitCalls).toBe(10);
    expect(page.truncated).toBe(true);
  });

  it('reads no commits with skipCommitReads, and does not call the unread ones truncated', async () => {
    const get = vi.fn(async (_repoPath: string, _apiPath: string) =>
      Array.from({ length: 12 }, (_, i) => mrRow({ iid: i + 1, source_branch: `other-${i}`, title: 'unrelated', description: 'unrelated' })));
    const source = createGitLabTicketSource({ projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' }, { get });

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000, skipCommitReads: true });

    expect(get.mock.calls.map(([, apiPath]) => apiPath)).toEqual(['merge_requests?search=ABC-123&state=all&per_page=50']);
    expect(page.prs).toHaveLength(12);
    expect(page.truncated).toBe(false);
    expect(source.repoPath).toBe('/repo');
    expect(source.joinedSearch).toBeUndefined();
  });

  it('sets truncated when the search returns 50 rows', async () => {
    const fiftyRows = Array.from({ length: 50 }, (_, i) => mrRow({ iid: i + 1, source_branch: 'ABC-123-match' }));
    const get = vi.fn(async (_repoPath: string, apiPath: string) => (apiPath.startsWith('merge_requests?search=') ? fiftyRows : []));

    const source = createGitLabTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { get },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(page.truncated).toBe(true);
  });

  it('sets commitsTruncated when a commit read returns 100 rows', async () => {
    const hundredCommits = Array.from({ length: 100 }, (_, i) => ({ message: `msg ${i}` }));
    const get = vi.fn(async (_repoPath: string, apiPath: string) => {
      if (apiPath.startsWith('merge_requests?search=')) {
        return [mrRow({ iid: 1, source_branch: 'other', title: 'unrelated', description: 'unrelated' })];
      }
      if (apiPath === 'merge_requests/1/commits?per_page=100') return hundredCommits;
      return [];
    });

    const source = createGitLabTicketSource(
      { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
      { get },
    );

    const page = await source.candidatePullRequests('ABC-123', { timeoutMs: 5000 });

    expect(page.prs[0]!.commitsTruncated).toBe(true);
  });

  it('passes a shrinking timeout to the commit read after the search call takes time', async () => {
    vi.useFakeTimers();
    try {
      const timeouts: number[] = [];
      const get = vi.fn(async (_repoPath: string, apiPath: string, timeoutMs: number) => {
        timeouts.push(timeoutMs);
        vi.advanceTimersByTime(8000);
        if (apiPath.startsWith('merge_requests?search=')) {
          return [mrRow({ iid: 1, source_branch: 'other', title: 'unrelated', description: 'unrelated' })];
        }
        if (apiPath === 'merge_requests/1/commits?per_page=100') return [{ message: 'msg' }];
        return [];
      });

      const source = createGitLabTicketSource(
        { projectKey: 'proj', repoKey: 'proj', repoPath: '/repo', repository: 'acme/web' },
        { get },
      );

      await source.candidatePullRequests('ABC-123', { timeoutMs: 20_000 });

      expect(timeouts).toHaveLength(2);
      expect(timeouts[1]).toBeLessThan(timeouts[0]!);
    } finally {
      vi.useRealTimers();
    }
  });
});

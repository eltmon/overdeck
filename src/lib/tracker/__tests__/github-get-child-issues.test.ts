/**
 * GitHubTracker.getChildIssues (PAN-7137): native sub-issues, or the issues the
 * parent's body lists when it names more of them.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';
import { GitHubTracker } from '../github.js';

function restIssue(number: number, over: Record<string, unknown> = {}) {
  return {
    id: number * 1000,
    number,
    title: `Child ${number}`,
    body: 'text',
    state: 'open',
    state_reason: null,
    labels: [{ name: 'api' }],
    user: { login: 'ada' },
    assignee: { login: 'grace' },
    html_url: `https://github.com/acme/web/issues/${number}`,
    repository_url: 'https://api.github.com/repos/Acme/Web',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
    ...over,
  };
}

function graphIssue(number: number, over: Record<string, unknown> = {}) {
  return {
    databaseId: number * 1000,
    number,
    title: `Child ${number}`,
    state: 'OPEN',
    stateReason: null,
    url: `https://github.com/acme/web/issues/${number}`,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    author: { login: 'ada' },
    assignees: { nodes: [{ login: 'grace' }] },
    labels: { nodes: [{ name: 'in-progress' }] },
    ...over,
  };
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const bodyListing = (numbers: number[]) => numbers.map((n) => `- [ ] #${n}`).join('\n');

/** The numbers a query asks for, by its aliases. */
const askedFor = (query: string) => [...query.matchAll(/i(\d+): issue\(number: \1\)/g)].map((m) => Number(m[1]));

describe('GitHubTracker.getChildIssues', () => {
  let get: ReturnType<typeof vi.fn>;
  let request: ReturnType<typeof vi.fn>;
  let graphql: ReturnType<typeof vi.fn>;
  let tracker: GitHubTracker;

  beforeEach(() => {
    get = vi.fn();
    request = vi.fn();
    graphql = vi.fn(async (query: string) => ({
      repository: Object.fromEntries(askedFor(query).map((n) => [`i${n}`, graphIssue(n)])),
    }));
    tracker = new GitHubTracker('token', 'acme', 'web');
    (tracker as unknown as { octokit: unknown }).octokit = { issues: { get }, request, graphql };
  });

  const parent = (native: number, listed: number[]) =>
    get.mockResolvedValue({ data: restIssue(1, { body: bodyListing(listed), sub_issues_summary: { total: native, completed: 0 } }) });
  const read = () => Effect.runPromise(tracker.getChildIssues('WEB-1'));

  it('reads native sub-issues, one of them in another repository, closed ones included', async () => {
    parent(2, []);
    request.mockResolvedValue({ data: [
      restIssue(12, { state: 'closed', state_reason: 'completed' }),
      restIssue(5, { repository_url: 'https://api.github.com/repos/other/repo' }),
    ] });

    const issues = await read();

    expect(issues.map(({ ref, state }) => [ref, state])).toEqual([['#12', 'closed'], ['other/repo#5', 'open']]);
    expect(issues[0]!.canonicalState).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
      owner: 'acme', repo: 'web', issue_number: 1, per_page: 100, page: 1,
    });
    expect(graphql).not.toHaveBeenCalled();
  });

  it('pages native sub-issues and stops at 101', async () => {
    parent(250, []);
    request.mockImplementation(async (_route: string, { page }: { page: number }) => ({ data: range(page * 1000, 100).map((n) => restIssue(n)) }));

    expect(await read()).toHaveLength(101);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads the issues the body lists with one GraphQL request when there are no native ones', async () => {
    parent(0, [12, 13, 14]);
    graphql.mockResolvedValue({ repository: {
      i12: graphIssue(12),
      i13: graphIssue(13, { state: 'CLOSED', stateReason: 'COMPLETED', labels: { nodes: [] } }),
      i14: graphIssue(14, { state: 'CLOSED', stateReason: 'NOT_PLANNED', assignees: { nodes: [] } }),
    } });

    const issues = await read();

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(graphql).toHaveBeenCalledWith(expect.any(String), { owner: 'acme', name: 'web' });
    expect(askedFor(graphql.mock.calls[0]![0] as string)).toEqual([12, 13, 14]);
    expect(issues.map(({ ref, title, state, canonicalState, assignee }) => [ref, title, state, canonicalState, assignee])).toEqual([
      ['#12', 'Child 12', 'in_progress', undefined, 'grace'],
      ['#13', 'Child 13', 'closed', undefined, 'grace'],
      ['#14', 'Child 14', 'closed', 'canceled', undefined],
    ]);
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the body list when it names more children than there are native ones', async () => {
    parent(22, range(100, 27));

    expect((await read()).map((issue) => issue.ref)).toEqual(range(100, 27).map((n) => `#${n}`));
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the native sub-issues when both name equally many', async () => {
    parent(2, [12, 13]);
    request.mockResolvedValue({ data: [restIssue(20), restIssue(21)] });

    expect((await read()).map((issue) => issue.ref)).toEqual(['#20', '#21']);
    expect(graphql).not.toHaveBeenCalled();
  });

  it('asks for at most 50 listed children per request, and for at most 101', async () => {
    parent(0, range(100, 130));

    expect(await read()).toHaveLength(101);
    expect(graphql.mock.calls.map(([query]) => askedFor(query as string).length)).toEqual([50, 50, 1]);
  });

  it('leaves out a listed number that is a pull request or does not exist', async () => {
    parent(0, [12, 13, 14]);
    graphql.mockRejectedValue(Object.assign(new Error('Could not resolve to an Issue with the number of 13.'), {
      data: { repository: { i12: graphIssue(12), i13: null, i14: graphIssue(14) } },
      errors: [{ type: 'NOT_FOUND', path: ['repository', 'i13'] }],
    }));

    expect((await read()).map((issue) => issue.ref)).toEqual(['#12', '#14']);
  });

  it('fails with GitHubApiError when any other GraphQL error is among them', async () => {
    parent(0, [12, 13]);
    graphql.mockRejectedValue(Object.assign(new Error('partial failure'), {
      data: { repository: { i12: graphIssue(12), i13: null } },
      errors: [{ type: 'NOT_FOUND' }, { type: 'FORBIDDEN' }],
    }));

    expect(await Effect.runPromise(Effect.flip(tracker.getChildIssues('WEB-1')))).toMatchObject({ _tag: 'GitHubApiError', message: 'partial failure' });
  });

  it('fails with IssueNotFoundError when the parent does not exist', async () => {
    get.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));

    expect((await Effect.runPromise(Effect.flip(tracker.getChildIssues('WEB-404'))))._tag).toBe('IssueNotFoundError');
  });

  it('answers an empty list for an issue with no children of either kind', async () => {
    parent(0, []);

    await expect(read()).resolves.toEqual([]);
    expect(request).not.toHaveBeenCalled();
    expect(graphql).not.toHaveBeenCalled();
  });
});

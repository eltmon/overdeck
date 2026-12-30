/**
 * Route-level regression tests for GET /api/issues/:id/discussions
 * (PAN-830, pan-1r7j).
 *
 * Exercises `fetchIssueDiscussions()` — the testable core of the route
 * handler. The route shells out to `gh pr list`, `gh api repos/.../issues/.../comments`,
 * `gh api repos/.../pulls/.../reviews`, and `gh api repos/.../pulls/.../comments`
 * through the metered `runGh` door (PAN-6698), so we mock that door (and
 * node:child_process exec); we also mock the tracker resolution and
 * GitHub repo config so non-GH and GH-resolved issues can be exercised without
 * touching projects.yaml.
 *
 * Cases covered:
 *   - Linear-only issue with no GH repo mapping → returns Linear comments only
 *   - GitHub issue with PR → merges all 4 GH sources sorted chronologically
 *   - GitHub issue without PR → returns issue comments only
 *   - Empty COMMENTED reviews are filtered out
 *   - gh failures collected into `errors` (partial success)
 *   - Linear + GitHub-PR-only (Linear-tracked but PR exists in mapped repo)
 *
 * Same `vi.hoisted` + `vi.mock('node:child_process')` pattern as
 * issue-pr.test.ts so the test stays insulated from the rest of issues.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockExec = vi.fn();
/** Every `runGh` call: the argument vector and the options, as the door received them. */
const ghCalls: Array<{ args: string[]; opts: Record<string, unknown> }> = [];
const mockResolveGitHubIssue = vi.fn();
const mockResolveTrackerType = vi.fn();
const mockGetGitHubConfig = vi.fn();
const mockResolveGitHubPullRequestRepo = vi.fn();
const mockCreateJiraTrackerForIssue = vi.fn();
const mockSplitProjectOf = vi.fn();

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    exec: (...args: unknown[]) => {
      const cb = args[args.length - 1] as Function;
      const cmdArgs = args.slice(0, -1);
      const result = mockExec(...cmdArgs);
      Promise.resolve(result).then(
        (val: any) => cb(null, val),
        (err: Error) => cb(err),
      );
      return { unref: vi.fn() };
    },
    execFile: (file: string, args: unknown[], ...rest: unknown[]) => {
      const cb = rest[rest.length - 1] as Function;
      const opts = rest.slice(0, -1);
      const cmdStr = [file, ...(Array.isArray(args) ? args : [])].join(' ');
      const result = mockExec(cmdStr, ...opts);
      Promise.resolve(result).then(
        (val: any) => cb(null, val),
        (err: Error) => cb(err),
      );
      return { unref: vi.fn() };
    },
  };
});

// PAN-6698: every gh call goes through runGh. The mock answers from the same
// `mockExec` queue, keyed by the joined command line the assertions read.
vi.mock('../../../../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../src/lib/github-quota/run-gh.js')>()),
  runGh: async (args: string[], opts: Record<string, unknown>) => {
    ghCalls.push({ args, opts });
    return mockExec(['gh', ...args].join(' '), opts);
  },
}));

vi.mock('../../../../../src/lib/tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/tracker-utils.js')>();
  return {
    ...actual,
    resolveGitHubIssue: (...args: unknown[]) => mockResolveGitHubIssue(...args),
    resolveTrackerType: (...args: unknown[]) => mockResolveTrackerType(...args),
    resolveGitHubPullRequestRepo: (...args: unknown[]) => mockResolveGitHubPullRequestRepo(...args),
  };
});

vi.mock('../../../../../src/lib/projects/issues-repo.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), splitProjectOf: (...args: unknown[]) => mockSplitProjectOf(...args),
}));

vi.mock('../../../../../src/lib/tracker/factory.js', () => ({
  createJiraTrackerForIssue: (...args: unknown[]) => mockCreateJiraTrackerForIssue(...args),
}));

vi.mock('../../../../../src/dashboard/server/services/tracker-config.js', () => ({
  getGitHubConfig: () => mockGetGitHubConfig(),
  getRallyConfig: vi.fn(),
}));

// PAN-5153: no repository is covered, matching isGitHubAppConfigured() === false,
// so no test sends a real installation lookup.
vi.mock('../../../../../src/lib/github-app-installations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/github-app-installations.js')>();
  return { ...actual, appCoversRepo: vi.fn(async () => false) };
});

vi.mock('../../../../../src/lib/github-app.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/github-app.js')>();
  return {
    ...actual,
    isGitHubAppConfigured: vi.fn(() => false),
  };
});

// Stub modules imported at issues.ts module scope that are unused by this test.
vi.mock('../../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssue: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  extractTeamPrefix: vi.fn(),
}));
vi.mock('../../../../../src/lib/agents.js', () => ({
  getAgentStateAsync: vi.fn(),
  normalizeAgentId: vi.fn((s: string) => s),
}));
vi.mock('../../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(),
}));

// Import the function under test after mocks.
import { fetchIssueDiscussions } from '../../../../../src/lib/overdeck/discussions.js';
import { clearIssuePrTabCacheForTests } from '../../../../../src/dashboard/server/services/pr-tab-cache.js';

beforeEach(() => {
  vi.clearAllMocks();
  ghCalls.length = 0;
  clearIssuePrTabCacheForTests();
  mockResolveTrackerType.mockReturnValue('github');
  mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });
  mockGetGitHubConfig.mockReturnValue(null);
  mockSplitProjectOf.mockReturnValue(null);
  // Same answer as the real resolver for non-Jira issues: the GitHub issue's repo.
  mockResolveGitHubPullRequestRepo.mockImplementation((id: string) => {
    const resolved = mockResolveGitHubIssue(id);
    return resolved?.isGitHub ? { owner: resolved.owner, repo: resolved.repo } : null;
  });
});

describe('fetchIssueDiscussions — GET /api/issues/:id/discussions', () => {
  it('returns Linear comments only when issue is Linear and no GH repo is mapped', async () => {
    mockResolveTrackerType.mockReturnValue('linear');
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });

    const linearGetIssueId = vi.fn().mockResolvedValue('uuid-1');
    const linearGetComments = vi.fn().mockResolvedValue([
      { author: 'eltmon', body: 'first', createdAt: '2026-04-20T00:00:00Z' },
      { author: 'eltmon', body: 'second', createdAt: '2026-04-21T00:00:00Z' },
    ]);

    const result = await fetchIssueDiscussions('MIN-449', {
      linearGetIssueId,
      linearGetComments,
    });

    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.source).toBe('linear');
    expect(result.items[0]?.body).toBe('first');
    expect(result.items[1]?.body).toBe('second');
    expect(result.prNumber).toBeNull();
    expect(result.errors).toBeUndefined();
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('merges all 4 GitHub sources for a GH issue with an open PR', async () => {
    mockResolveTrackerType.mockReturnValue('github');
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });

    // gh api repos/.../issues/830/comments → issue conversation
    const issueCommentsJson = JSON.stringify([
      { id: 1, user: { login: 'alice' }, body: 'on the issue', created_at: '2026-04-20T00:00:00Z', html_url: 'u1' },
    ]);
    // gh pr list → 642
    const prListStdout = JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]);
    // gh api repos/.../issues/642/comments → PR conversation
    const prConvJson = JSON.stringify([
      { id: 2, user: { login: 'bob' }, body: 'pr conv', created_at: '2026-04-22T00:00:00Z', html_url: 'u2' },
    ]);
    // gh api repos/.../pulls/642/reviews → review submissions
    const prReviewsJson = JSON.stringify([
      { id: 3, user: { login: 'carol' }, body: 'looks good', state: 'APPROVED', submitted_at: '2026-04-23T00:00:00Z', html_url: 'u3' },
      { id: 4, user: { login: 'carol' }, body: '', state: 'COMMENTED', submitted_at: '2026-04-23T01:00:00Z' }, // filtered
    ]);
    // gh api repos/.../pulls/642/comments → inline review comments
    const prRcJson = JSON.stringify([
      { id: 5, user: { login: 'carol' }, body: 'tweak me', created_at: '2026-04-21T00:00:00Z', html_url: 'u5', path: 'src/foo.ts', line: 42 },
    ]);

    mockExec
      .mockResolvedValueOnce({ stdout: issueCommentsJson, stderr: '' })
      .mockResolvedValueOnce({ stdout: prListStdout, stderr: '' })
      .mockResolvedValueOnce({ stdout: prConvJson, stderr: '' })
      .mockResolvedValueOnce({ stdout: prReviewsJson, stderr: '' })
      .mockResolvedValueOnce({ stdout: prRcJson, stderr: '' });

    const result = await fetchIssueDiscussions('PAN-830');

    expect(result.prNumber).toBe(642);
    expect(result.errors).toBeUndefined();
    // Sorted chronologically, COMMENTED-empty review filtered out
    expect(result.items.map((i) => i.source)).toEqual([
      'github-issue',           // 2026-04-20
      'github-pr-review-comment', // 2026-04-21
      'github-pr-conversation', // 2026-04-22
      'github-pr-review',       // 2026-04-23 (APPROVED only; empty COMMENTED dropped)
    ]);
    const inline = result.items.find((i) => i.source === 'github-pr-review-comment');
    expect(inline?.filePath).toBe('src/foo.ts');
    expect(inline?.line).toBe(42);
    expect(inline?.prNumber).toBe(642);
    const review = result.items.find((i) => i.source === 'github-pr-review');
    expect(review?.reviewState).toBe('APPROVED');

    // Each REST path, query string included, reaches gh as one argument
    // (it was a shell-quoted string before PAN-6698).
    const apiCalls = ghCalls.filter((call) => call.args[0] === 'api');
    expect(apiCalls.map((call) => call.args)).toEqual([
      ['api', 'repos/eltmon/overdeck/issues/830/comments?per_page=100'],
      ['api', 'repos/eltmon/overdeck/issues/642/comments?per_page=100'],
      ['api', 'repos/eltmon/overdeck/pulls/642/reviews?per_page=100'],
      ['api', 'repos/eltmon/overdeck/pulls/642/comments?per_page=100'],
    ]);
    for (const call of apiCalls) {
      expect(call.opts).toEqual({ caller: 'ui', timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    }
  });

  it('returns issue comments only when no PR exists for the branch', async () => {
    mockResolveTrackerType.mockReturnValue('github');
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });

    mockExec
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' }) // issue comments empty
      .mockResolvedValueOnce({ stdout: '', stderr: '' }); // gh pr list empty

    const result = await fetchIssueDiscussions('PAN-830');

    expect(result.items).toEqual([]);
    expect(result.prNumber).toBeNull();
    // gh pr list was called, but no further `pr conv/reviews/comments` calls
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('collects gh failures into errors[] and returns partial data', async () => {
    mockResolveTrackerType.mockReturnValue('github');
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });

    mockExec
      .mockRejectedValueOnce(new Error('gh: not authenticated')) // issue comments
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' }) // gh pr list ok
      .mockRejectedValueOnce(new Error('rate limit'))            // pr conversation
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })       // pr reviews ok
      .mockRejectedValueOnce(new Error('boom'));                 // pr review comments

    const result = await fetchIssueDiscussions('PAN-830');

    expect(result.prNumber).toBe(642);
    expect(result.items).toEqual([]);
    expect(result.errors?.length).toBe(3);
    expect(result.errors?.some((e) => e.includes('gh issue comments failed'))).toBe(true);
    expect(result.errors?.some((e) => e.includes('gh pr conversation failed'))).toBe(true);
    expect(result.errors?.some((e) => e.includes('gh pr review comments failed'))).toBe(true);
  });

  it('looks up PR via project-mapped repo for Linear-tracked issues', async () => {
    mockResolveTrackerType.mockReturnValue('linear');
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });
    mockGetGitHubConfig.mockReturnValue({
      repos: [{ owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' }],
    });

    const linearGetIssueId = vi.fn().mockResolvedValue('uuid-1');
    const linearGetComments = vi.fn().mockResolvedValue([
      { author: 'eltmon', body: 'on linear', createdAt: '2026-04-20T00:00:00Z' },
    ]);

    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' }) // gh pr list found
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })       // pr conversation empty
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })       // pr reviews empty
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' });      // pr review comments empty

    const result = await fetchIssueDiscussions('PAN-830', {
      linearGetIssueId,
      linearGetComments,
    });

    expect(result.prNumber).toBe(642);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.source).toBe('linear');
    expect(mockExec).toHaveBeenCalledTimes(4);
    const [listCmd] = mockExec.mock.calls[0]!;
    expect(listCmd).toContain('gh pr list');
    expect(listCmd).toContain('eltmon/overdeck');
  });

  it('never looks for a pull request in the tickets repository of a split project (PAN-8020)', async () => {
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: true, owner: 'o', repo: 'tickets', number: 12 });
    mockResolveGitHubPullRequestRepo.mockReturnValue(null);
    mockSplitProjectOf.mockReturnValue({ key: 'app', project: {} });
    mockGetGitHubConfig.mockReturnValue({ repos: [{ owner: 'o', repo: 'tickets', prefix: 'ABC' }] });
    mockExec.mockResolvedValue({ stdout: '[]', stderr: '' });
    expect((await fetchIssueDiscussions('ABC-12', {})).prNumber).toBeNull();
    expect(ghCalls.map(({ args }) => args.join(' ')).filter((line) => line.startsWith('pr '))).toEqual([]);
  });

  it('skips Linear fetch when deps are not provided (no Linear client wired)', async () => {
    mockResolveTrackerType.mockReturnValue('linear');
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });

    const result = await fetchIssueDiscussions('MIN-1');

    expect(result.items).toEqual([]);
    expect(result.prNumber).toBeNull();
    expect(result.errors).toBeUndefined();
    expect(mockExec).not.toHaveBeenCalled();
  });
});

describe('fetchIssueDiscussions for Jira issues (PAN-5152)', () => {
  // Built at runtime so push protection never sees a token-shaped literal (NFR-3).
  const fakeToken = ['fake', 'jira', 'token'].join('-');

  async function stubJiraTracker() {
    const { JiraTracker } = await import('../../../../../src/lib/tracker/jira.js');
    const adfText = (text: string, marks?: Array<{ type: string }>) => ({
      type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text, ...(marks ? { marks } : {}) }] }],
    });
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ comments: [
      { id: 'c1', author: { displayName: 'Ada' }, created: '2026-11-01T00:00:00Z', body: adfText('needs **care**') },
      { id: 'c2', author: { displayName: 'Grace' }, created: '2026-11-02T00:00:00Z', body: adfText('shipped', [{ type: 'strong' }]) },
    ] }));
    return new JiraTracker({
      credentials: { token: fakeToken, email: 'dev@example.com', site: 'https://acme.atlassian.net' },
      projectKey: 'PROJ',
      project: { deployment: 'cloud' },
      fetchImpl,
    });
  }

  it('returns Jira comments as Markdown items with source jira', async () => {
    mockResolveTrackerType.mockReturnValue('jira');
    mockCreateJiraTrackerForIssue.mockReturnValue(await stubJiraTracker());

    const result = await fetchIssueDiscussions('PROJ-4');

    const jira = result.items.filter((item) => item.source === 'jira');
    expect(jira.map((item) => [item.author, item.body])).toEqual([
      ['Ada', 'needs **care**'],
      ['Grace', '**shipped**'],
    ]);
    expect(jira[0]?.id).toBe('jira-PROJ-4-0');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('still loads PR threads from a Jira project github_repo', async () => {
    mockResolveTrackerType.mockReturnValue('jira');
    mockResolveGitHubPullRequestRepo.mockReturnValue({ owner: 'o', repo: 'acme' });
    mockCreateJiraTrackerForIssue.mockReturnValue(await stubJiraTracker());

    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 77, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify([
        { id: 9, user: { login: 'bob' }, body: 'pr conv', created_at: '2026-11-03T00:00:00Z', html_url: 'u9' },
      ]), stderr: '' })
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' });

    const result = await fetchIssueDiscussions('PROJ-4');

    expect(result.prNumber).toBe(77);
    expect(result.items.map((item) => item.source)).toEqual(['jira', 'jira', 'github-pr-conversation']);
    expect(String(mockExec.mock.calls[0]?.[0])).toContain('o/acme');
  });
});


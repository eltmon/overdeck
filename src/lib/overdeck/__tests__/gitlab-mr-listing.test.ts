/**
 * PAN-5680: the GitLab MR listing behind the ready set and the derived state.
 *
 * - a failed read logs glab's own error once per repo per failure streak, and
 *   the first success after it logs the recovery;
 * - the read uses `:fullpath`, which costs one GitLab request, not `:id`,
 *   which costs two;
 * - a polyrepo issue's MR is read from its member repos, never from the
 *   project root, which is a wrapper directory and not a git repo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedProjectRepo } from '../../project-repos.js';

const mockFindProjectByPath = vi.hoisted(() => vi.fn());
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  findProjectByPath: mockFindProjectByPath,
}));

const mockFindProjectKeyByPath = vi.hoisted(() => vi.fn((_path: string): string | null => null));
vi.mock('../../projects/project-key.js', () => ({ findProjectKeyByPath: mockFindProjectKeyByPath }));

const mockResolveProjectReposForIssue = vi.hoisted(() => vi.fn());
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  resolveProjectReposForIssue: mockResolveProjectReposForIssue,
}));

/** `glab api` by cwd: rows, or an error thrown the way execFile throws it. */
const mockGlab = vi.hoisted(() => vi.fn<(cwd: string, args: string[]) => unknown[]>());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (file: string, args: string[], options: { cwd: string }, callback: (error: Error | null, out?: { stdout: string; stderr: string }) => void) => {
    if (file !== 'glab') {
      callback(new Error(`unexpected ${file}`));
      return;
    }
    try {
      callback(null, { stdout: JSON.stringify(mockGlab(options.cwd, args)), stderr: '' });
    } catch (error) {
      callback(error as Error);
    }
  },
}));

import { gitLabMrSources, loadIssueStatesForProject, readRepoMergeRequests } from '../derived-issue-state.js';
import {
  _resetGitLabMrListingCacheForTests,
  type GlabMrRow,
  loadGitLabPrsForIssues,
  readMrWithGlab,
  readRepoMergeRequestsStaleOk,
} from '../gitlab-mr-listing.js';
import { _resetGitLabMrFactsCacheForTests, type GitLabMrFactsReader } from '../gitlab-mr-facts-cache.js';
import type { PrFacts } from '../../cloister/pr-facts.js';
import { _resetGitLabGateForTests } from '../../gitlab-quota/gate.js';
import { withDeliberateLane } from '../../network/network-call.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';

// PAN-5824: one test's fake 429 pauses the host, as it does in production.
beforeEach(() => _resetGitLabGateForTests());
// PAN-6908: the tests of one file share the facts cache's request budget.
beforeEach(() => _resetGitLabMrFactsCacheForTests());

function repo(repoKey: string, required: boolean, overrides: Partial<ResolvedProjectRepo> = {}): ResolvedProjectRepo {
  return {
    projectKey: 'myn', projectPath: '/proj', repoKey, repoPath: `/proj/${repoKey}`, forge: 'gitlab',
    sourceBranch: 'feature/min-7', targetBranch: 'main', mergeOrder: 0, required, ...overrides,
  };
}

describe('readRepoMergeRequests failure logging (PAN-5680)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockGlab.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('logs the underlying error once per failure streak and logs the recovery', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const api = vi.fn<(path: string, query: string) => Promise<never[]>>();
    api.mockRejectedValue(new Error('Command failed: glab api projects/:fullpath/merge_requests\nglab: HTTP 429\n'));

    expect(await readRepoMergeRequests('/streak/fe', api)).toBeNull();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await readRepoMergeRequests('/streak/fe', api)).toBeNull();

    expect(api).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[mr-listing] /streak/fe: GitLab MR listing failed: Command failed: glab api projects/:fullpath/merge_requests glab: HTTP 429',
    );

    api.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await readRepoMergeRequests('/streak/fe', api)).toEqual([]);
    expect(log).toHaveBeenCalledWith('[mr-listing] /streak/fe: GitLab MR listing read again');

    // A new streak logs again.
    api.mockRejectedValue(new Error('glab: HTTP 502'));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await readRepoMergeRequests('/streak/fe', api)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('reads the listing through projects/:fullpath, never projects/:id', async () => {
    mockGlab.mockReturnValue([]);

    await readRepoMergeRequests('/fullpath/api');

    const paths = mockGlab.mock.calls.map(([, args]) => args[1]);
    expect(paths).toEqual([
      'projects/:fullpath/merge_requests?state=opened&per_page=100&page=1',
      'projects/:fullpath/merge_requests?state=merged&order_by=updated_at&per_page=100',
    ]);
  });
});

describe('readRepoMergeRequestsStaleOk (PAN-6480)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _resetGitLabMrListingCacheForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Open-only row set: the mock returns it for `state=opened`, nothing for `state=merged`. */
  function openOnlyApi(rows: readonly GlabMrRow[]): (path: string, query: string) => Promise<readonly GlabMrRow[]> {
    return async (_path, query) => (query.includes('state=opened') ? rows : []);
  }

  it('serves the last listing past the 30 s TTL while one refresh runs', async () => {
    const rowsA: readonly GlabMrRow[] = [{ iid: 1 }];
    const rowsB: readonly GlabMrRow[] = [{ iid: 2 }];
    const api = vi.fn<(path: string, query: string) => Promise<readonly GlabMrRow[]>>();
    api.mockImplementation(openOnlyApi(rowsA));

    expect(await readRepoMergeRequestsStaleOk('/swr/fe', undefined, api)).toEqual(rowsA);
    await vi.advanceTimersByTimeAsync(31_000);
    const callsBeforeRefresh = api.mock.calls.length;

    api.mockImplementation(openOnlyApi(rowsB));
    const stale = await readRepoMergeRequestsStaleOk('/swr/fe', undefined, api);
    expect(stale).toEqual(rowsA);
    await vi.advanceTimersByTimeAsync(0);
    // One more background read: one open-MR page plus the merged page.
    expect(api.mock.calls.length - callsBeforeRefresh).toBe(2);

    const refreshed = await readRepoMergeRequestsStaleOk('/swr/fe', undefined, api);
    expect(refreshed).toEqual(rowsB);
    expect(api.mock.calls.length - callsBeforeRefresh).toBe(2);
  });

  it('waits for the forge when the last listing is older than maxStaleMs', async () => {
    const rowsA: readonly GlabMrRow[] = [{ iid: 1 }];
    const rowsFresh: readonly GlabMrRow[] = [{ iid: 3 }];
    const api = vi.fn<(path: string, query: string) => Promise<readonly GlabMrRow[]>>();
    api.mockImplementation(openOnlyApi(rowsA));

    expect(await readRepoMergeRequestsStaleOk('/swr/stale', undefined, api)).toEqual(rowsA);
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);

    api.mockImplementation(openOnlyApi(rowsFresh));
    expect(await readRepoMergeRequestsStaleOk('/swr/stale', undefined, api)).toEqual(rowsFresh);
  });
});

describe('loadGitLabPrsForIssues (PAN-6480)', () => {
  beforeEach(() => {
    mockFindProjectByPath.mockReset();
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/batch', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    _resetGitLabMrFactsCacheForTests();
  });

  /** The batch's two member repos, each issue's own branch in the polyrepo rule. */
  function batchRepos(issueId: string): ResolvedProjectRepo[] {
    const sourceBranch = `feature/${issueId.toLowerCase()}`;
    return [
      repo('fe', true, { repoPath: '/batch/fe', sourceBranch }),
      repo('api', true, { repoPath: '/batch/api', sourceBranch }),
    ];
  }

  it('reads each member repo listing once for 350 issues and reads facts only for open MRs', async () => {
    const issueIds = Array.from({ length: 350 }, (_, index) => `MIN-${index + 1}`);
    const feRows: GlabMrRow[] = [
      { iid: 1, state: 'opened', source_branch: 'feature/min-1', sha: 'o1' },
      { iid: 10, state: 'merged', source_branch: 'feature/min-3', sha: 'm3' },
      { iid: 11, state: 'merged', source_branch: 'feature/min-4', sha: 'm4' },
    ];
    const apiRows: GlabMrRow[] = [
      { iid: 2, state: 'opened', source_branch: 'feature/min-2', sha: 'o2' },
      { iid: 12, state: 'merged', source_branch: 'feature/min-5', sha: 'm5' },
    ];
    const readMergeRequests = vi.fn(async (repoPath: string) => (repoPath === '/batch/fe' ? feRows : repoPath === '/batch/api' ? apiRows : []));
    const readFacts = vi.fn<GitLabMrFactsReader>(async (_issueId, row) => mrFacts({ headSha: row.sha ?? null, checks: 'green', mergeable: true }));

    const result = await loadGitLabPrsForIssues('/batch', issueIds, { readMergeRequests, readFacts, resolveRepos: batchRepos });

    expect(readMergeRequests).toHaveBeenCalledTimes(2);
    expect(readFacts).toHaveBeenCalledTimes(2);
    expect(result.get('MIN-1')).toMatchObject({ number: 1, checks: 'green', mergeable: true });
    expect(result.get('MIN-2')).toMatchObject({ number: 2, checks: 'green', mergeable: true });
    expect(result.get('MIN-3')).toMatchObject({ number: 10, merged: true });
    expect(result.get('MIN-4')).toMatchObject({ number: 11, merged: true });
    expect(result.get('MIN-5')).toMatchObject({ number: 12, merged: true });
    expect(result.has('MIN-6')).toBe(false);
    expect(result.size).toBe(5);
  });

  it('reports no MR when another member listing returned null', async () => {
    const issueId = 'MIN-9';
    const feRows: GlabMrRow[] = [{ iid: 20, state: 'merged', source_branch: 'feature/min-9', sha: 'm9' }];
    const readMergeRequests = vi.fn(async (repoPath: string) => (repoPath === '/batch/fe' ? feRows : null));

    const result = await loadGitLabPrsForIssues('/batch', [issueId], { readMergeRequests, resolveRepos: batchRepos });

    expect(result.has(issueId)).toBe(false);
  });

  it('prefers an open MR in one member over a merged MR in another', async () => {
    const issueId = 'MIN-9';
    const feRows: GlabMrRow[] = [{ iid: 21, state: 'merged', source_branch: 'feature/min-9', sha: 'm9' }];
    const apiRows: GlabMrRow[] = [{ iid: 22, state: 'opened', source_branch: 'feature/min-9', sha: 'o9' }];
    const readMergeRequests = vi.fn(async (repoPath: string) => (repoPath === '/batch/fe' ? feRows : apiRows));
    const readFacts = vi.fn<GitLabMrFactsReader>(async (_issueId, row) => mrFacts({ headSha: row.sha ?? null, checks: 'green', mergeable: true }));

    const result = await loadGitLabPrsForIssues('/batch', [issueId], { readMergeRequests, readFacts, resolveRepos: batchRepos });

    expect(result.get(issueId)).toMatchObject({ number: 22, merged: false });
  });
});

// #6830: an unread writable member may hold an unapproved MR, so its mergeability, and the issue's, is unknown.
describe('an open MR while another member listing failed (#6830)', () => {
  const ISSUE = 'MIN-9';
  const openMr: GlabMrRow = { iid: 30, state: 'opened', source_branch: 'feature/min-9', detailed_merge_status: 'mergeable', sha: 'o30' };
  const readFacts: GitLabMrFactsReader = async (_issueId, row) => mrFacts({ headSha: row.sha ?? null, checks: 'green', mergeable: true });

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockGlab.mockReset();
    mockFindProjectByPath.mockReset();
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/held', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    mockResolveProjectReposForIssue.mockReset();
    _resetGitLabMrFactsCacheForTests();
    _resetGitLabMrListingCacheForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const members = (otherRequired: boolean) => [
    repo('fe', true, { repoPath: '/held/fe', sourceBranch: 'feature/min-9' }),
    repo('other', otherRequired, { repoPath: '/held/other', sourceBranch: 'feature/min-9' }),
  ];

  it.each([
    ['a writable', true, null],
    ['a read-only', false, true],
  ])('%s unread member (writable: %s): the batch loader reports mergeable %s', async (_access, required, mergeable) => {
    const prs = await loadGitLabPrsForIssues('/held', [ISSUE], {
      readMergeRequests: async (repoPath) => (repoPath === '/held/fe' ? [openMr] : null),
      readFacts,
      resolveRepos: () => members(required),
    });

    expect(prs.get(ISSUE)).toMatchObject({ number: 30, checks: 'green', mergeable });
  });

  it.each([
    ['a writable', true, null],
    ['a read-only', false, true],
  ])('%s unread member (writable: %s): the single-issue reader reports mergeable %s', async (_access, required, mergeable) => {
    mockResolveProjectReposForIssue.mockReturnValue(members(required));
    mockGlab.mockImplementation((cwd, args) => {
      if (cwd === '/held/other') throw new Error('glab: HTTP 429');
      return args[1]?.includes('state=opened') ? [openMr] : [];
    });

    expect(await readMrWithGlab(ISSUE, '/held', 'feature/min-9', readFacts)).toMatchObject({ number: 30, checks: 'green', mergeable });
  });
});

describe('loadIssueStatesForProject reads GitLab through deps.readMergeRequests (PAN-6480)', () => {
  beforeEach(() => {
    mockFindProjectByPath.mockReset();
  });

  it('reads each GitLab listing once through deps.readMergeRequests for a 50-issue batch', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'single', path: '/single-batch', gitlab_repo: 'me/single' });
    const issueIds = Array.from({ length: 50 }, (_, index) => `MIN-${index + 1}`);
    const readMergeRequests = vi.fn(async () => [] as GlabMrRow[]);

    await loadIssueStatesForProject('/single-batch', issueIds, {
      readMergeRequests,
      panes: [],
      issues: Object.fromEntries(issueIds.map((id) => [id, { open: true, labels: [] }])),
      isDeftPipeline: async () => false,
      readPrOutsidePipeline: async () => undefined,
      readBranch: async () => null,
      readWorkStart: () => null,
    });

    expect(readMergeRequests).toHaveBeenCalledTimes(1);
    expect(readMergeRequests).toHaveBeenCalledWith('/single-batch');
  });
});

describe('gitLabMrSources (PAN-5680)', () => {
  beforeEach(() => {
    mockFindProjectByPath.mockReset();
  });

  it('a single-repo project reads its own path and branch', () => {
    mockFindProjectByPath.mockReturnValue({ name: 'solo', path: '/solo', gitlab_repo: 'me/solo' });

    expect(gitLabMrSources('SOLO-1', '/solo', 'feature/solo-1', () => [])).toEqual([{ repoPath: '/solo', branch: 'feature/solo-1' }]);
  });

  it('a polyrepo project reads each member GitLab repo, writable members first, never the root', () => {
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/proj', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    const repos = [
      repo('docs', false),
      repo('fe', true, { sourceBranch: 'feat/min-7' }),
      repo('gh-only', true, { forge: 'github' }),
      repo('api', true),
    ];

    expect(gitLabMrSources('MIN-7', '/proj', 'feature/min-7', () => repos)).toEqual([
      { repoPath: '/proj/fe', branch: 'feat/min-7' },
      { repoPath: '/proj/api', branch: 'feature/min-7' },
      { repoPath: '/proj/docs', branch: 'feature/min-7', readOnly: true },
    ]);
  });
});

describe('derived state for a polyrepo GitLab issue (PAN-5680)', () => {
  beforeEach(() => {
    mockGlab.mockReset();
    mockFindProjectByPath.mockReset();
    mockResolveProjectReposForIssue.mockReset();
  });

  it('finds the MR in a member repo instead of failing at the project root', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/poly', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    mockResolveProjectReposForIssue.mockReturnValue([
      repo('fe', true, { repoPath: '/poly/fe' }),
      repo('api', true, { repoPath: '/poly/api' }),
    ]);
    mockGlab.mockImplementation((cwd, args) => {
      if (cwd === '/poly') throw new Error('Unable to expand placeholder in path: fatal: not a git repository');
      if (cwd === '/poly/api' && args[1]?.includes('state=opened')) {
        return [{ iid: 42, web_url: 'https://gitlab.com/me/api/-/merge_requests/42', state: 'opened', source_branch: 'feature/min-7', detailed_merge_status: 'mergeable', sha: 'abc' }];
      }
      return [];
    });

    const states = await loadIssueStatesForProject('/poly', ['MIN-7'], {
      panes: [],
      issues: { 'MIN-7': { open: true, labels: [] } },
      isDeftPipeline: async () => false,
      readPrOutsidePipeline: async () => undefined,
    });

    expect(states.get('MIN-7')).toMatchObject({ state: 'in-review', pr: { number: 42 } });
    expect(mockGlab.mock.calls.map(([cwd]) => cwd)).not.toContain('/poly');
  });

  // Review of PAN-5680: a polyrepo merge that stopped partway leaves fe's MR
  // merged and api's open. The issue is not merged, so its retry can resume.
  it('prefers an open member MR over a merged one in an earlier repo', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/partial', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    mockResolveProjectReposForIssue.mockReturnValue([
      repo('fe', true, { repoPath: '/partial/fe' }),
      repo('api', true, { repoPath: '/partial/api' }),
    ]);
    mockGlab.mockImplementation((cwd, args) => {
      if (cwd === '/partial/fe' && args[1]?.includes('state=merged')) {
        return [{ iid: 7, web_url: 'https://gitlab.com/me/fe/-/merge_requests/7', state: 'merged', source_branch: 'feature/min-7', sha: 'fe1' }];
      }
      if (cwd === '/partial/api' && args[1]?.includes('state=opened')) {
        return [{ iid: 43, web_url: 'https://gitlab.com/me/api/-/merge_requests/43', state: 'opened', source_branch: 'feature/min-7', detailed_merge_status: 'mergeable', sha: 'api1' }];
      }
      return [];
    });

    const states = await loadIssueStatesForProject('/partial', ['MIN-7'], {
      panes: [],
      issues: { 'MIN-7': { open: true, labels: [] } },
      isDeftPipeline: async () => false,
      readPrOutsidePipeline: async () => undefined,
    });

    expect(states.get('MIN-7')).toMatchObject({ state: 'in-review', pr: { number: 43 } });
  });

  // CodeRabbit: an unread member could hold the open MR, so a merged MR in
  // another repo is not proof the issue merged.
  it('reports no MR, not merged, when another member listing failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/unread', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    mockResolveProjectReposForIssue.mockReturnValue([
      repo('fe', true, { repoPath: '/unread/fe' }),
      repo('api', true, { repoPath: '/unread/api' }),
    ]);
    mockGlab.mockImplementation((cwd, args) => {
      if (cwd === '/unread/api') throw new Error('glab: HTTP 429');
      return cwd === '/unread/fe' && args[1]?.includes('state=merged')
        ? [{ iid: 8, web_url: 'https://gitlab.com/me/fe/-/merge_requests/8', state: 'merged', source_branch: 'feature/min-7', sha: 'fe2' }]
        : [];
    });

    const states = await loadIssueStatesForProject('/unread', ['MIN-7'], {
      panes: [],
      issues: { 'MIN-7': { open: true, labels: [] } },
      isDeftPipeline: async () => false,
      readPrOutsidePipeline: async () => undefined,
      readBranch: async () => null,
      readWorkStart: () => null,
    });

    expect(states.get('MIN-7')?.state).not.toBe('merged');
    expect(states.get('MIN-7')?.pr).toBeUndefined();
  });

  it('falls back to a merged member MR when no repo has an open one', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: '/landed', gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    mockResolveProjectReposForIssue.mockReturnValue([
      repo('fe', true, { repoPath: '/landed/fe' }),
      repo('api', true, { repoPath: '/landed/api' }),
    ]);
    mockGlab.mockImplementation((cwd, args) => (
      cwd === '/landed/api' && args[1]?.includes('state=merged')
        ? [{ iid: 44, web_url: 'https://gitlab.com/me/api/-/merge_requests/44', state: 'merged', source_branch: 'feature/min-7', sha: 'api2' }]
        : []
    ));

    const states = await loadIssueStatesForProject('/landed', ['MIN-7'], {
      panes: [],
      issues: { 'MIN-7': { open: true, labels: [] } },
      isDeftPipeline: async () => false,
      readPrOutsidePipeline: async () => undefined,
    });

    expect(states.get('MIN-7')).toMatchObject({ state: 'merged' });
  });
});

/** One MR's facts as `readGitLabMrFacts` reports them; only the fields under test vary. */
function mrFacts(overrides: Partial<PrFacts>): PrFacts {
  return {
    issueId: 'MIN-9', forge: 'gitlab', url: null, number: null, exists: true, open: true, merged: false, closed: false,
    draft: false, headSha: null, headBranch: 'feature/min-9', reviewDecision: null, approved: false,
    changesRequested: false, mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'none',
    ...overrides,
  } as PrFacts;
}

/** An open MR listing row as GitLab's list endpoint returns it: no `head_pipeline`, no `approved`. */
function openRow(cwd: string, iid: number, sha: string) {
  return { iid, web_url: `https://gitlab.com/me${cwd}/-/merge_requests/${iid}`, state: 'opened', source_branch: 'feature/min-9', detailed_merge_status: 'mergeable', sha };
}

describe('derived MR checks from each MR\'s own facts (#5792)', () => {
  beforeEach(() => {
    mockGlab.mockReset();
    mockFindProjectByPath.mockReset();
    mockResolveProjectReposForIssue.mockReset();
    _resetGitLabMrFactsCacheForTests();
  });

  /** A polyrepo whose members list one open MR each, by repo key. */
  function polyrepo(root: string, members: Array<{ key: string; sha: string; ciNone?: boolean }>) {
    mockFindProjectByPath.mockReturnValue({ name: 'myn', path: root, gitlab_repo: 'me/myn', workspace: { type: 'polyrepo' } });
    mockResolveProjectReposForIssue.mockReturnValue(members.map((member, index) =>
      repo(member.key, true, { repoPath: `${root}/${member.key}`, sourceBranch: 'feature/min-9', mergeOrder: index, ...(member.ciNone ? { ciNone: true } : {}) })));
    mockGlab.mockImplementation((cwd, args) => {
      const member = members.find((candidate) => cwd === `${root}/${candidate.key}`);
      return member && args[1]?.includes('state=opened') ? [openRow(cwd, 10 + members.indexOf(member), member.sha)] : [];
    });
  }

  /** Facts by MR head sha. */
  function readerBySha(bySha: Record<string, Partial<PrFacts>>): GitLabMrFactsReader {
    return vi.fn(async (_issueId, row) => mrFacts({ headSha: row.sha ?? null, ...bySha[row.sha ?? ''] }));
  }

  it('reads a passed pipeline as green, where the listing row alone read pending', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'solo', path: '/solo-green', gitlab_repo: 'me/solo' });
    mockGlab.mockImplementation((cwd, args) => (args[1]?.includes('state=opened') ? [openRow(cwd, 5, 'aaa')] : []));

    const pr = await readMrWithGlab('MIN-9', '/solo-green', 'feature/min-9', readerBySha({ aaa: { checks: 'green', mergeable: true } }));

    expect(pr).toMatchObject({ number: 5, checks: 'green', mergeable: true });
  });

  it('a polyrepo issue takes the worst checks across its open member MRs', async () => {
    polyrepo('/poly-worst', [{ key: 'fe', sha: 'f1' }, { key: 'api', sha: 'a1' }, { key: 'docs', sha: 'd1' }]);
    const pending = await readMrWithGlab('MIN-9', '/poly-worst', 'feature/min-9', readerBySha({
      f1: { checks: 'green' }, a1: { checks: 'pending' }, d1: { checks: 'green' },
    }));
    expect(pending).toMatchObject({ number: 10, checks: 'pending' });

    _resetGitLabMrFactsCacheForTests();
    const red = await readMrWithGlab('MIN-9', '/poly-worst', 'feature/min-9', readerBySha({
      f1: { checks: 'green' }, a1: { checks: 'pending' }, d1: { checks: 'red' },
    }));
    expect(red).toMatchObject({ checks: 'red' });
  });

  it('a polyrepo issue is mergeable only when every open member MR is', async () => {
    polyrepo('/poly-merge', [{ key: 'fe', sha: 'f2' }, { key: 'api', sha: 'a2' }]);
    const pr = await readMrWithGlab('MIN-9', '/poly-merge', 'feature/min-9', readerBySha({
      f2: { mergeable: true }, a2: { mergeable: false },
    }));
    expect(pr).toMatchObject({ checks: 'green', mergeable: false });
  });

  it('a member that declares ci: none passes with no pipeline', async () => {
    polyrepo('/poly-cinone', [{ key: 'fe', sha: 'f3' }, { key: 'infra', sha: 'i3', ciNone: true }]);
    const pr = await readMrWithGlab('MIN-9', '/poly-cinone', 'feature/min-9', readerBySha({
      f3: { checks: 'green' }, i3: { checks: 'none' },
    }));
    expect(pr).toMatchObject({ checks: 'green' });
  });

  it('keeps the listing values when the facts read failed or saw a newer head', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'solo', path: '/solo-keep', gitlab_repo: 'me/solo' });
    mockGlab.mockImplementation((cwd, args) => (args[1]?.includes('state=opened') ? [openRow(cwd, 6, 'bbb')] : []));

    const failed = await readMrWithGlab('MIN-9', '/solo-keep', 'feature/min-9', readerBySha({
      bbb: { checks: 'green', mergeable: false, error: 'GitLab MR view failed for !6: HTTP 429' },
    }));
    expect(failed).toMatchObject({ checks: 'pending', mergeable: true });

    _resetGitLabMrFactsCacheForTests();
    const moved = await readMrWithGlab('MIN-9', '/solo-keep', 'feature/min-9', readerBySha({
      bbb: { checks: 'red', headSha: 'ccc' },
    }));
    expect(moved).toMatchObject({ checks: 'pending', mergeable: true });
  });

  it('never takes the approval from the facts: GitLab keeps an approval across a push', async () => {
    mockFindProjectByPath.mockReturnValue({ name: 'solo', path: '/solo-approval', gitlab_repo: 'me/solo' });
    mockGlab.mockImplementation((cwd, args) => (args[1]?.includes('state=opened') ? [openRow(cwd, 7, 'ddd')] : []));

    const pr = await readMrWithGlab('MIN-9', '/solo-approval', 'feature/min-9', readerBySha({
      ddd: { approved: true, reviewDecision: 'APPROVED' },
    }));

    expect(pr?.reviewState).toBe('none');
    expect(pr?.checks).toBe('green');
  });
});

describe('a repo whose project rests (PAN-7684)', () => {
  const rows: GlabMrRow[] = [{ iid: 1, state: 'opened', source_branch: 'feature/min-1', sha: 'o1', web_url: 'https://gitlab.com/me/fe/-/merge_requests/1' }];
  const open = async (_path: string, query: string) => (query.includes('state=opened') ? rows : []);

  beforeEach(() => {
    vi.useFakeTimers();
    _resetGitLabMrListingCacheForTests();
    mockFindProjectByPath.mockReset().mockReturnValue({ name: 'myn', path: '/rest', gitlab_repo: 'me/fe' });
    mockFindProjectKeyByPath.mockImplementation((path: string) => (path.startsWith('/rest') ? 'myn' : 'other'));
  });
  afterEach(() => {
    mockFindProjectKeyByPath.mockReset();
    setResting(NOTHING_RESTS, 0);
    vi.useRealTimers();
  });

  it('is read once after a start, and then its last listing stands, however old; a person still gets a new one', async () => {
    setResting({ projects: ['myn'], repositories: [], linear: false }, 24 * 60 * 60_000);
    const [resting, awake] = [vi.fn(open), vi.fn(open)];
    for (let round = 0; round < 3; round += 1) {
      expect(await readRepoMergeRequestsStaleOk('/rest', undefined, resting)).toEqual(rows);
      expect(await readRepoMergeRequestsStaleOk('/awake', undefined, awake)).toEqual(rows);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    }
    const first = resting.mock.calls.length;
    expect(awake.mock.calls.length).toBe(3 * first);
    await withDeliberateLane(() => readRepoMergeRequestsStaleOk('/rest', undefined, resting));
    expect(resting.mock.calls.length).toBeGreaterThan(first);
  });

  it('shows its merge request as it was, with no listing and no read of its facts', async () => {
    mockGlab.mockReset().mockImplementation((_cwd, args) => (args[1]!.includes('state=opened') ? rows : []));
    const readFacts = vi.fn<GitLabMrFactsReader>(async (_issueId, row) => mrFacts({ headSha: row.sha ?? null, checks: 'green', mergeable: true }));
    const load = async () => (await loadGitLabPrsForIssues('/rest', ['MIN-1'], { readFacts })).get('MIN-1');
    expect(await load()).toMatchObject({ number: 1, checks: 'green', mergeable: true });
    const [listings, facts] = [mockGlab.mock.calls.length, readFacts.mock.calls.length];

    setResting({ projects: ['myn'], repositories: [], linear: false }, 24 * 60 * 60_000);
    for (let hour = 0; hour < 5; hour += 1) {
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(await load()).toMatchObject({ number: 1, checks: 'green', mergeable: true });
    }
    expect([mockGlab.mock.calls.length, readFacts.mock.calls.length]).toEqual([listings, facts]);
    // Merges decide by this one, so it always reads.
    await readRepoMergeRequests('/rest');
    expect(mockGlab.mock.calls.length).toBeGreaterThan(listings);
  });
});

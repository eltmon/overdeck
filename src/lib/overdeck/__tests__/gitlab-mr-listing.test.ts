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
      { repoPath: '/proj/docs', branch: 'feature/min-7' },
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

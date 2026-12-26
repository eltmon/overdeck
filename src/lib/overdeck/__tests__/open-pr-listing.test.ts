/**
 * PAN-4597: `listOpenPullRequestsForProject` is the approval refresher's
 * forge read — the project's open, non-draft PRs/MRs by issue, from the same
 * cached listings the board derives from (GitHub via `gh`, GitLab via `glab`,
 * never both for one project). PAN-5789 WI-2: moved to `project-pr-listing.ts`
 * so a polyrepo project reads its member repos instead of its (non-git) root;
 * the GitHub and GitLab monorepo fixtures below are unchanged proof the move
 * kept the same behavior (ac4).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../../projects.js';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  findProjectByPath: vi.fn<(projectPath: string) => ProjectConfig | null>(),
  execFileAsync: vi.fn(),
}));

vi.mock('../../github-quota/run-gh.js', () => ({
  runGh: mocks.runGh,
}));

vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  return { ...actual, findProjectByPath: mocks.findProjectByPath };
});

// Both the `git remote` check (pr-cache-policy.js, the gh path's gate) and the
// `glab api` call (the gitlab path) go through `promisify(execFile)` from
// 'node:child_process'; one mock answers both by inspecting the file argument.
vi.mock('node:child_process', () => {
  function execFile(): void {
    throw new Error('execFile callback form is not used in open-pr-listing tests');
  }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.execFileAsync;
  return { execFile };
});

import type { ProjectPrListingDeps } from '../project-pr-listing.js';
import { listOpenPullRequestsForProject } from '../project-pr-listing.js';
import type { ReadySetRepo } from '../ready-set.js';

beforeEach(() => {
  mocks.runGh.mockReset();
  mocks.findProjectByPath.mockReset();
  mocks.execFileAsync.mockReset();
  mocks.execFileAsync.mockImplementation((file: string) => {
    if (file === 'git') return Promise.resolve({ stdout: 'origin\n', stderr: '' });
    throw new Error(`unexpected exec: ${file}`);
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('listOpenPullRequestsForProject — GitHub (PAN-4597)', () => {
  const PROJECT = '/fake/open-pr-listing-github';

  beforeEach(() => {
    // No registered project: forgeForProject defaults to github, and
    // shouldListPullRequests skips the tracker check and only asks git.
    mocks.findProjectByPath.mockReturnValue(null);
  });

  it('returns open, non-draft PRs keyed by the issue in their feature branch', async () => {
    mocks.runGh.mockResolvedValue({
      stdout: JSON.stringify([
        {
          isCrossRepository: false, number: 10, url: 'https://github.com/eltmon/overdeck/pull/10', state: 'OPEN',
          mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
          headRefName: 'feature/pan-10', headRefOid: 'a'.repeat(40), isDraft: false,
        },
        {
          isCrossRepository: false, number: 11, url: 'https://github.com/eltmon/overdeck/pull/11', state: 'OPEN',
          mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED',
          headRefName: 'feature/pan-11', headRefOid: 'b'.repeat(40), isDraft: true,
        },
        {
          isCrossRepository: false, number: 12, url: 'https://github.com/eltmon/overdeck/pull/12', state: 'MERGED',
          mergedAt: '2026-10-01T00:00:00Z', headRefName: 'feature/pan-12', headRefOid: 'c'.repeat(40), isDraft: false,
        },
        {
          isCrossRepository: false, number: 13, url: 'https://github.com/eltmon/overdeck/pull/13', state: 'CLOSED',
          headRefName: 'feature/pan-13', headRefOid: 'd'.repeat(40), isDraft: false,
        },
      ]),
    });

    const open = await listOpenPullRequestsForProject(PROJECT);

    expect(open).toEqual([
      expect.objectContaining({ issueId: 'PAN-10', pr: expect.objectContaining({ number: 10, headSha: 'a'.repeat(40) }) }),
    ]);
    // PAN-5042: this reads only the open listing, never the closed one.
    expect(mocks.runGh).toHaveBeenCalledTimes(1);
    expect(mocks.runGh.mock.calls[0]![0]).toEqual(expect.arrayContaining(['--state', 'open']));
  });
});

describe('listOpenPullRequestsForProject — GitLab (PAN-4597)', () => {
  const PROJECT = '/fake/open-pr-listing-gitlab';

  beforeEach(() => {
    mocks.findProjectByPath.mockReturnValue({
      name: 'gl-project', path: PROJECT, gitlab_repo: 'group/repo',
    } as ProjectConfig);
  });

  it('reads the merge request listing instead of gh', async () => {
    // PAN-5320: the listing reads every open page, then the newest merged
    // page; GitLab answers each by its `state` filter.
    const openRows = [
      {
        iid: 20, web_url: 'https://gitlab.com/group/repo/-/merge_requests/20', state: 'opened',
        source_branch: 'feature/pan-20', draft: false, detailed_merge_status: 'mergeable',
        approved: true, sha: 'e'.repeat(40),
      },
      {
        iid: 21, web_url: 'https://gitlab.com/group/repo/-/merge_requests/21', state: 'opened',
        source_branch: 'feature/pan-21', draft: true, sha: 'f'.repeat(40),
      },
    ];
    const mergedRows = [
      {
        iid: 22, web_url: 'https://gitlab.com/group/repo/-/merge_requests/22', state: 'merged',
        source_branch: 'feature/pan-22', sha: 'g'.repeat(40),
      },
    ];
    mocks.execFileAsync.mockImplementation((file: string, args: string[]) => {
      if (file === 'glab') {
        const rows = args[1]?.includes('state=opened') ? openRows : args[1]?.includes('state=merged') ? mergedRows : [];
        return Promise.resolve({ stdout: JSON.stringify(rows), stderr: '' });
      }
      throw new Error(`unexpected exec: ${file}`);
    });

    const open = await listOpenPullRequestsForProject(PROJECT);

    expect(open).toEqual([
      expect.objectContaining({ issueId: 'PAN-20', pr: expect.objectContaining({ number: 20, headSha: 'e'.repeat(40) }) }),
    ]);
    // #5792: a GitLab MR carries its listing row, which its own facts read needs.
    expect(open[0]!.glabRow).toMatchObject({ iid: 20 });
    expect(open[0]!.repo.forge).toBe('gitlab');
    // The gitlab path never touches gh — the merge request listing is read instead.
    expect(mocks.runGh).not.toHaveBeenCalled();
    expect(mocks.execFileAsync.mock.calls.filter(([file]) => file === 'glab').map(([, args]) => (args as string[])[1])).toEqual([
      'projects/:fullpath/merge_requests?state=opened&per_page=100&page=1',
      'projects/:fullpath/merge_requests?state=merged&order_by=updated_at&per_page=100',
    ]);
  });
});

describe('listOpenPullRequestsForProject — polyrepo members (PAN-5789)', () => {
  const PROJECT = '/fake/open-pr-listing-polyrepo';
  const MYN_CONFIG = {
    name: 'myn', path: PROJECT, gitlab_repo: 'eltmon/mind-your-now',
    workspace: {
      type: 'polyrepo',
      repos: [
        { name: 'fe', path: 'frontend', branch_prefix: 'feature/' },
        { name: 'api', path: 'api', branch_prefix: 'feature/' },
        { name: 'skills', path: 'myn-skills', branch_prefix: 'feature/', remote: 'github' },
      ],
    },
  } as unknown as ProjectConfig;

  beforeEach(() => {
    // The mock-boundary note: `shouldListPullRequests` (the GitHub member's
    // gate) resolves a project for the member path too — `findProjectByPath`
    // matches by containment in production — and needs a resolvable tracker
    // (`gitlab_repo` above) plus a non-empty `git remote` answer to proceed.
    mocks.findProjectByPath.mockImplementation((path: string) => (path.startsWith(PROJECT) ? MYN_CONFIG : null));
    mocks.execFileAsync.mockImplementation((file: string, args: string[]) => {
      if (file === 'git') return Promise.resolve({ stdout: 'origin\n', stderr: '' });
      if (file === 'glab') {
        const cwdArg = args[1] ?? '';
        if (cwdArg.includes('state=opened')) return Promise.resolve({ stdout: '[]', stderr: '' });
        return Promise.resolve({ stdout: '[]', stderr: '' });
      }
      throw new Error(`unexpected exec: ${file}`);
    });
  });

  it('dispatches by member forge, reads the GitHub member with runGh, and never touches the project root (ac1)', async () => {
    mocks.execFileAsync.mockImplementation((file: string, args: string[], opts: { cwd?: string }) => {
      if (file === 'git') return Promise.resolve({ stdout: 'origin\n', stderr: '' });
      if (file === 'glab') {
        if (opts?.cwd === `${PROJECT}/frontend`) {
          const rows = args[1]?.includes('state=opened')
            ? [{ iid: 1, web_url: 'https://gitlab.com/eltmon/mind-your-now/-/merge_requests/1', state: 'opened', source_branch: 'feature/min-1', draft: false, detailed_merge_status: 'mergeable', approved: true, sha: 'a'.repeat(40) }]
            : [];
          return Promise.resolve({ stdout: JSON.stringify(rows), stderr: '' });
        }
        return Promise.resolve({ stdout: '[]', stderr: '' });
      }
      throw new Error(`unexpected exec: ${file} with cwd ${opts?.cwd}`);
    });
    mocks.runGh.mockImplementation((ghArgs: string[], opts: { cwd?: string }) => {
      if (opts?.cwd === `${PROJECT}/myn-skills`) {
        return Promise.resolve({
          stdout: JSON.stringify([
            {
              isCrossRepository: false, number: 2, url: 'https://github.com/eltmon/myn-skills/pull/2', state: 'OPEN',
              mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
              statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
              headRefName: 'feature/min-2', headRefOid: 'b'.repeat(40), isDraft: false,
            },
          ]),
        });
      }
      throw new Error(`unexpected runGh cwd: ${opts?.cwd}`);
    });

    const open = await listOpenPullRequestsForProject(PROJECT);

    expect(open).toEqual(expect.arrayContaining([
      expect.objectContaining({ issueId: 'MIN-1', pr: expect.objectContaining({ number: 1 }) }),
      expect.objectContaining({ issueId: 'MIN-2', pr: expect.objectContaining({ number: 2 }) }),
    ]));
    expect(open).toHaveLength(2);
    expect(mocks.runGh).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cwd: `${PROJECT}/myn-skills` }));
    const everyCwd = [
      ...mocks.execFileAsync.mock.calls.map(([, , opts]) => (opts as { cwd?: string } | undefined)?.cwd),
      ...mocks.runGh.mock.calls.map(([, opts]) => (opts as { cwd?: string } | undefined)?.cwd),
    ];
    expect(everyCwd).not.toContain(PROJECT);
  });

  it("a member's own branch_prefix governs which rows carry an issue id (ac2)", async () => {
    const deps: ProjectPrListingDeps = {
      projectConfig: () => MYN_CONFIG,
      memberRepos: (): readonly ReadySetRepo[] => [
        { repoKey: 'fe', repoPath: `${PROJECT}/frontend`, forge: 'gitlab', branchPrefix: 'mr/' },
      ],
      readMergeRequests: async (repoPath) => (repoPath === `${PROJECT}/frontend` ? [
        { iid: 3, web_url: 'https://gitlab.com/x/-/merge_requests/3', state: 'opened', source_branch: 'mr/min-3', draft: false, detailed_merge_status: 'mergeable', approved: true, sha: 'c'.repeat(40) },
        { iid: 4, web_url: 'https://gitlab.com/x/-/merge_requests/4', state: 'opened', source_branch: 'feature/min-4', draft: false, detailed_merge_status: 'mergeable', approved: true, sha: 'd'.repeat(40) },
      ] : null),
    };

    const open = await listOpenPullRequestsForProject(PROJECT, deps);

    expect(open).toEqual([expect.objectContaining({ issueId: 'MIN-3', pr: expect.objectContaining({ number: 3 }) })]);
  });

  it('an issue with an open row in two member repos returns both, the GitLab MR before the GitHub PR (ac3)', async () => {
    const repos: readonly ReadySetRepo[] = [
      { repoKey: 'fe', repoPath: `${PROJECT}/frontend`, forge: 'gitlab', branchPrefix: 'feature/' },
      { repoKey: 'skills', repoPath: `${PROJECT}/myn-skills`, forge: 'github', branchPrefix: 'feature/' },
    ];
    const deps: ProjectPrListingDeps = {
      projectConfig: () => MYN_CONFIG,
      memberRepos: () => repos,
      readMergeRequests: async (repoPath) => (repoPath === `${PROJECT}/frontend` ? [
        { iid: 5, web_url: 'https://gitlab.com/x/-/merge_requests/5', state: 'opened', source_branch: 'feature/min-5', draft: false, detailed_merge_status: 'mergeable', approved: true, sha: 'e'.repeat(40) },
      ] : null),
      readOpenPullRequests: async (repoPath) => (repoPath === `${PROJECT}/myn-skills` ? [
        {
          isCrossRepository: false, number: 6, url: 'https://github.com/eltmon/myn-skills/pull/6', state: 'OPEN',
          mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
          headRefName: 'feature/min-5', headRefOid: 'f'.repeat(40), isDraft: false,
        },
      ] : null),
    };

    const open = await listOpenPullRequestsForProject(PROJECT, deps);

    expect(open).toEqual([
      expect.objectContaining({ issueId: 'MIN-5', pr: expect.objectContaining({ number: 5 }) }),
      expect.objectContaining({ issueId: 'MIN-5', pr: expect.objectContaining({ number: 6 }) }),
    ]);
  });
});

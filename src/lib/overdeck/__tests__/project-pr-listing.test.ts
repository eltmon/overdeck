/**
 * `project-pr-listing.ts` (PAN-5789): a polyrepo project's root (MYN,
 * Auricle, botland) is a wrapper directory, not a git repo, so the listing
 * must read member repos — never the project root itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../../projects.js';
import type { GhPrRow } from '../pr-listing.js';
import type { GlabMrRow } from '../gitlab-mr-listing.js';
import type { ReadySetRepo } from '../ready-set.js';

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

// Both the `git remote` check (pr-cache-policy.js) and the `glab api` call
// (gitlab-mr-listing.js) go through `promisify(execFile)`.
vi.mock('node:child_process', () => {
  function execFile(): void {
    throw new Error('execFile callback form is not used in project-pr-listing tests');
  }
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.execFileAsync;
  return { execFile };
});

import {
  type ProjectPrListingDeps,
  projectListingRepos,
  listProjectPullRequests,
  readProjectGitHubRows,
} from '../project-pr-listing.js';

/** An open, approved, green, mergeable GitHub row. */
function ghRow(branch: string, number: number, overrides: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number, url: `https://github.com/eltmon/x/pull/${number}`, state: 'OPEN', title: `PR ${number}`,
    headRefName: branch, headRefOid: `sha-${number}`, isDraft: false, mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED', mergedAt: null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

/** A GitLab list row as `projects/:id/merge_requests` returns it. */
function mr(branch: string, iid: number, overrides: Partial<GlabMrRow> = {}): GlabMrRow {
  return {
    iid, web_url: `https://gitlab.com/eltmon/mind-your-now-api/-/merge_requests/${iid}`, state: 'opened',
    source_branch: branch, draft: false, has_conflicts: false, detailed_merge_status: 'mergeable',
    sha: `mrsha-${iid}`, title: `MR ${iid}`, merged_at: null, ...overrides,
  };
}

const POLY = { name: 'myn', path: '/repos/myn', workspace: { type: 'polyrepo' } } as ProjectConfig;
const POLY_REPOS: ReadySetRepo[] = [
  { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab', branchPrefix: 'feature/' },
  { repoKey: 'skills', repoPath: '/repos/myn/myn-skills', forge: 'github', branchPrefix: 'feature/' },
];

beforeEach(() => {
  mocks.runGh.mockReset();
  mocks.findProjectByPath.mockReset();
  mocks.execFileAsync.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('projectListingRepos', () => {
  it('polyrepo: returns member repos, none at the project path (ac1)', () => {
    const config = {
      name: 'myn', path: '/repos/myn', gitlab_repo: 'eltmon/mind-your-now',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend', branch_prefix: 'feature/' },
          { name: 'skills', path: 'myn-skills', branch_prefix: 'feature/', remote: 'github' },
        ],
      },
    } as unknown as ProjectConfig;

    const repos = projectListingRepos('/repos/myn', { projectConfig: () => config });

    expect(repos).toEqual([
      { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab', branchPrefix: 'feature/' },
      { repoKey: 'skills', repoPath: '/repos/myn/myn-skills', forge: 'github', branchPrefix: 'feature/' },
    ]);
    expect(repos.some((repo) => repo.repoPath === '/repos/myn')).toBe(false);
  });

  it('polyrepo: an empty workspace.repos falls back to the project root, which is dropped (ac1)', () => {
    expect(projectListingRepos('/repos/myn', { projectConfig: () => POLY })).toEqual([]);
  });

  it('non-polyrepo: returns one entry for the project itself (ac2)', () => {
    const config = { name: 'gl', path: '/repos/gl' } as ProjectConfig;

    const repos = projectListingRepos('/repos/gl', { projectConfig: () => config, forgeOf: () => 'gitlab' });

    expect(repos).toEqual([{ repoKey: 'gl', repoPath: '/repos/gl', forge: 'gitlab', branchPrefix: 'feature/' }]);
  });
});

describe('listProjectPullRequests', () => {
  it("'open' reads GitLab members with readMergeRequests and GitHub members with readOpenPullRequests, tags rows by repo, drops merged GitLab rows (ac3)", async () => {
    const deps: ProjectPrListingDeps = {
      projectConfig: () => POLY,
      memberRepos: () => POLY_REPOS,
      readMergeRequests: async (repoPath) => (repoPath === '/repos/myn/frontend' ? [
        mr('feature/min-1', 1),
        mr('feature/min-2', 2, { state: 'merged', merged_at: '2026-11-14T10:00:00Z' }),
      ] : null),
      readOpenPullRequests: async (repoPath) => (repoPath === '/repos/myn/myn-skills' ? [ghRow('feature/min-3', 30)] : null),
      readAllPullRequests: async () => null,
    };

    const rows = await listProjectPullRequests('/repos/myn', 'open', deps);

    expect(rows).toEqual([
      expect.objectContaining({
        repo: POLY_REPOS[0], branch: 'feature/min-1', draft: false,
        pr: expect.objectContaining({ number: 1, merged: false }),
      }),
      expect.objectContaining({
        repo: POLY_REPOS[1], branch: 'feature/min-3', draft: false,
        pr: expect.objectContaining({ number: 30, merged: false }),
      }),
    ]);
  });

  it("'all' keeps merged rows and uses readAllPullRequests instead of readOpenPullRequests (ac3)", async () => {
    const readOpenPullRequests = vi.fn(async () => null);
    const deps: ProjectPrListingDeps = {
      projectConfig: () => POLY,
      memberRepos: () => POLY_REPOS,
      readMergeRequests: async (repoPath) => (repoPath === '/repos/myn/frontend' ? [
        mr('feature/min-2', 2, { state: 'merged', merged_at: '2026-11-14T10:00:00Z' }),
      ] : null),
      readOpenPullRequests,
      readAllPullRequests: async (repoPath) => (repoPath === '/repos/myn/myn-skills' ? [
        ghRow('feature/min-4', 40, { state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z' }),
      ] : null),
    };

    const rows = await listProjectPullRequests('/repos/myn', 'all', deps);

    expect(readOpenPullRequests).not.toHaveBeenCalled();
    expect(rows.map((row) => row.pr.number).sort()).toEqual([2, 40]);
    expect(rows.find((row) => row.pr.number === 2)?.pr.merged).toBe(true);
    expect(rows.find((row) => row.pr.number === 40)?.pr.merged).toBe(true);
  });

  it("a member whose reader returns null contributes nothing, and the other member's rows still come back (ac4)", async () => {
    const deps: ProjectPrListingDeps = {
      projectConfig: () => POLY,
      memberRepos: () => POLY_REPOS,
      readMergeRequests: async () => null,
      readOpenPullRequests: async (repoPath) => (repoPath === '/repos/myn/myn-skills' ? [ghRow('feature/min-5', 50)] : null),
    };

    await expect(listProjectPullRequests('/repos/myn', 'open', deps)).resolves.toEqual([
      expect.objectContaining({ pr: expect.objectContaining({ number: 50 }) }),
    ]);
  });

  it('options.forges skips member repos on the excluded forge entirely — no readMergeRequests call (ac6)', async () => {
    const readMergeRequests = vi.fn(async () => [mr('feature/min-6', 6)]);
    const readOpenPullRequests = vi.fn(async (repoPath: string) => (repoPath === '/repos/myn/myn-skills' ? [ghRow('feature/min-7', 70)] : null));
    const deps: ProjectPrListingDeps = {
      projectConfig: () => POLY,
      memberRepos: () => POLY_REPOS,
      readMergeRequests,
      readOpenPullRequests,
    };

    const rows = await listProjectPullRequests('/repos/myn', 'open', deps, { forges: ['github'] });

    expect(readMergeRequests).not.toHaveBeenCalled();
    expect(rows).toEqual([expect.objectContaining({ pr: expect.objectContaining({ number: 70 }) })]);
  });
});

describe('readProjectGitHubRows (PAN-5791)', () => {
  const BOTLAND = { name: 'botland', path: '/repos/botland', workspace: { type: 'polyrepo' } } as ProjectConfig;
  const BOTLAND_REPOS: ReadySetRepo[] = [
    { repoKey: 'web', repoPath: '/repos/botland/web', forge: 'github', branchPrefix: 'feature/' },
    { repoKey: 'api', repoPath: '/repos/botland/api', forge: 'gitlab', branchPrefix: 'feature/' },
    { repoKey: 'infra', repoPath: '/repos/botland/infra', forge: 'github', branchPrefix: 'feature/' },
  ];
  const deps: ProjectPrListingDeps = { projectConfig: () => BOTLAND, memberRepos: () => BOTLAND_REPOS };

  it('polyrepo: reads each GitHub member repo and never the wrapper root or a GitLab member', async () => {
    const read = vi.fn(async (repoPath: string) => (
      repoPath === '/repos/botland/web' ? [ghRow('feature/bot-1', 1)] : [ghRow('feature/bot-2', 2)]
    ));

    const rows = await readProjectGitHubRows('/repos/botland', read, deps);

    expect(read.mock.calls.map(([repoPath]) => repoPath)).toEqual(['/repos/botland/web', '/repos/botland/infra']);
    expect(rows?.map((row) => row.headRefName)).toEqual(['feature/bot-1', 'feature/bot-2']);
  });

  it('answers null when one member read failed, so "failed" is never read as "no PRs"', async () => {
    const read = vi.fn(async (repoPath: string) => (repoPath === '/repos/botland/infra' ? null : [ghRow('feature/bot-1', 1)]));

    await expect(readProjectGitHubRows('/repos/botland', read, deps)).resolves.toBeNull();
  });

  it('non-polyrepo GitHub project: reads the project path itself', async () => {
    const read = vi.fn(async () => [ghRow('feature/pan-1', 1)]);

    const rows = await readProjectGitHubRows('/repos/overdeck', read, { projectConfig: () => null, forgeOf: () => 'github' });

    expect(read.mock.calls).toEqual([['/repos/overdeck']]);
    expect(rows).toHaveLength(1);
  });

  it('a project with no GitHub repo reads nothing and answers an empty list', async () => {
    const read = vi.fn(async () => [ghRow('feature/x-1', 1)]);

    await expect(readProjectGitHubRows('/repos/gl', read, { projectConfig: () => null, forgeOf: () => 'gitlab' })).resolves.toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('listProjectPullRequests — default readers never touch the polyrepo root (ac5)', () => {
  const PROJECT = '/fake/myn';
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
    mocks.findProjectByPath.mockImplementation((path: string) => (path === PROJECT ? MYN_CONFIG : null));
    mocks.execFileAsync.mockImplementation((file: string) => {
      if (file === 'git') return Promise.resolve({ stdout: 'origin\n', stderr: '' });
      if (file === 'glab') return Promise.resolve({ stdout: '[]', stderr: '' });
      throw new Error(`unexpected exec: ${file}`);
    });
    mocks.runGh.mockResolvedValue({ stdout: '[]' });
  });

  it('runs glab only with the GitLab members\' cwd, runGh only with the GitHub member\'s cwd, never with the project root', async () => {
    await listProjectPullRequests(PROJECT, 'open', {});

    const glabCwds = mocks.execFileAsync.mock.calls
      .filter(([file]) => file === 'glab')
      .map(([, , opts]) => (opts as { cwd?: string }).cwd);
    expect(glabCwds.length).toBeGreaterThan(0);
    for (const cwd of glabCwds) expect(['/fake/myn/frontend', '/fake/myn/api']).toContain(cwd);

    expect(mocks.runGh).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cwd: '/fake/myn/myn-skills' }));

    const everyCwd = [
      ...mocks.execFileAsync.mock.calls.map(([, , opts]) => (opts as { cwd?: string } | undefined)?.cwd),
      ...mocks.runGh.mock.calls.map(([, opts]) => (opts as { cwd?: string } | undefined)?.cwd),
    ];
    expect(everyCwd).not.toContain(PROJECT);
  });
});

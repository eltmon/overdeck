/**
 * PAN-5990: GitLab parity with PAN-5979. In the reaper's `requireBranchCovered`
 * mode a merged GitLab MR proves the merge only when it comes from the same
 * project, was merged into the target, and its merge commit is on the target.
 * A missing fact is a refusal. Outside that mode the MR path is unchanged.
 *
 * The repo, its bare origin and the squash merge are real git in a temp
 * directory. The forge adapter, the issue-level PR lookup and the repo
 * resolver are mocked.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repos: [] as unknown[],
  gitlabArtifact: null as null | Record<string, unknown>,
}));

vi.mock('../../../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/forge.js')>()),
  getForgeAdapter: vi.fn((forge: string) => ({
    forge,
    findMergedArtifact: async () => (forge === 'gitlab' ? mocks.gitlabArtifact : null),
  })),
}));
// A Linear-tracked issue: no issue-level GitHub PR.
vi.mock('../../../../src/lib/overdeck/pull-requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/pull-requests.js')>()),
  fetchIssuePullRequest: vi.fn(async (issueId: string) => ({ issueId, pr: null })),
}));
vi.mock('../../../../src/lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/project-repos.js')>()),
  resolveProjectReposForIssue: vi.fn(() => mocks.repos),
}));

import { verifyBranchMergedImpl } from '../../../../src/lib/lifecycle/verify-merged.js';

const ISSUE = 'ZZQ-90';
const BRANCH = 'feature/zzq-90';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
}

describe('the GitLab merged-MR proof in requireBranchCovered mode (PAN-5990)', () => {
  let root: string;
  let apiPath: string;
  let mrHead: string;
  let squashCommit: string;
  let strayCommit: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-5990-gitlab-mr-'));
    const origin = join(root, 'api-origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);

    apiPath = join(root, 'project', 'api');
    mkdirSync(apiPath, { recursive: true });
    git(apiPath, 'init', '-q', '-b', 'main');
    commitFile(apiPath, 'README.md', 'base\n', 'base');
    git(apiPath, 'remote', 'add', 'origin', origin);
    git(apiPath, 'push', '-q', 'origin', 'main');

    // The MR head pushed, then squash-merged into main.
    git(apiPath, 'checkout', '-q', '-b', BRANCH);
    commitFile(apiPath, 'api.ts', 'work\n', 'api work');
    mrHead = git(apiPath, 'rev-parse', 'HEAD');
    git(apiPath, 'push', '-q', 'origin', BRANCH);
    git(apiPath, 'checkout', '-q', 'main');
    git(apiPath, 'merge', '-q', '--squash', BRANCH);
    git(apiPath, 'commit', '-q', '-m', 'api work (!12)');
    git(apiPath, 'push', '-q', 'origin', 'main');
    squashCommit = git(apiPath, 'rev-parse', 'HEAD');
    // A commit that is not on the target, to stand in for a merge commit elsewhere.
    git(apiPath, 'checkout', '-q', '-b', 'elsewhere');
    commitFile(apiPath, 'other.txt', 'other\n', 'merged elsewhere');
    strayCommit = git(apiPath, 'rev-parse', 'HEAD');
    git(apiPath, 'checkout', '-q', 'main');

    mocks.repos = [
      { projectKey: 'zzq', projectPath: join(root, 'project'), repoKey: 'api', repoPath: apiPath, forge: 'gitlab', sourceBranch: BRANCH, targetBranch: 'main', mergeOrder: 0, required: true },
    ];
    mocks.gitlabArtifact = {
      forge: 'gitlab', created: false, url: 'https://gitlab.com/acme/api/-/merge_requests/12', id: '12',
      headSha: mrHead, baseRefName: 'main', mergeCommitOid: squashCommit, isCrossRepository: false,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts a same-project MR merged into the target whose merge commit is on the target', async () => {
    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([expect.stringContaining('MR !12 is merged')]));
  });

  it.each([
    ['comes from a fork', { isCrossRepository: true }, 'MR !12 comes from another repository (a fork)'],
    ['does not say whether it is a fork', { isCrossRepository: undefined }, 'MR !12 does not say whether it comes from another repository'],
    ['was merged into another branch', { baseRefName: 'develop' }, 'MR !12 was merged into develop, not main'],
    ['has no merge commit', { mergeCommitOid: undefined }, 'MR !12 has no merge commit'],
  ])('refuses when the merged MR %s', async (_label, patch, reason) => {
    mocks.gitlabArtifact = { ...mocks.gitlabArtifact!, ...patch };

    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain(reason);
  });

  it('refuses when the merged MR\'s merge commit is not on the target', async () => {
    mocks.gitlabArtifact = { ...mocks.gitlabArtifact!, mergeCommitOid: strayCommit };

    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain(`the merge commit ${strayCommit} of MR !12 is not on origin/main`);
  });

  it('keeps the close-out\'s head-match path when the reaper\'s mode is off', async () => {
    mocks.gitlabArtifact = { ...mocks.gitlabArtifact!, isCrossRepository: undefined, mergeCommitOid: undefined };

    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') });

    expect(result.success).toBe(true);
  });
});

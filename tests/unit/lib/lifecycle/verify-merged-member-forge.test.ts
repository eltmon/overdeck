/**
 * PAN-5964 with PAN-5979: in a multi-repo project, a GitHub member that was
 * squash-merged through its own repository's PR proves its merge through that
 * repo's forge, not `ctx.github`. In the reaper's `requireBranchCovered` mode
 * the PR counts only when it is from the same repository, based on the
 * target, and its merge commit is on the target; otherwise nothing is reaped.
 *
 * The member repo, its bare origin and the squash merge are real git in a
 * temp directory. The forge adapter, the issue-level PR lookup and the repo
 * resolver are mocked.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repos: [] as unknown[],
  githubArtifact: null as null | Record<string, unknown>,
  findMergedArtifact: vi.fn(),
}));

vi.mock('../../../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/forge.js')>()),
  getForgeAdapter: vi.fn((forge: string) => ({
    forge,
    findMergedArtifact: async (input: unknown) => {
      mocks.findMergedArtifact(forge, input);
      return forge === 'github' ? mocks.githubArtifact : null;
    },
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

const ISSUE = 'ZZQ-64';
const BRANCH = 'feature/zzq-64';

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

describe('DoD row 4 for a GitHub member of a multi-repo project (PAN-5964)', () => {
  let root: string;
  let pluginPath: string;
  let prHead: string;
  let squashCommit: string;
  let strayCommit: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-5964-member-forge-'));
    const origin = join(root, 'plugin-origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);

    pluginPath = join(root, 'project', 'openclaw-plugin');
    mkdirSync(pluginPath, { recursive: true });
    git(pluginPath, 'init', '-q', '-b', 'main');
    commitFile(pluginPath, 'README.md', 'base\n', 'base');
    git(pluginPath, 'remote', 'add', 'origin', origin);
    git(pluginPath, 'push', '-q', 'origin', 'main');

    // The member's PR head pushed, then squash-merged into its main.
    git(pluginPath, 'checkout', '-q', '-b', BRANCH);
    commitFile(pluginPath, 'plugin.ts', 'work\n', 'plugin work');
    prHead = git(pluginPath, 'rev-parse', 'HEAD');
    git(pluginPath, 'push', '-q', 'origin', BRANCH);
    git(pluginPath, 'checkout', '-q', 'main');
    git(pluginPath, 'merge', '-q', '--squash', BRANCH);
    git(pluginPath, 'commit', '-q', '-m', 'plugin work (#12)');
    git(pluginPath, 'push', '-q', 'origin', 'main');
    squashCommit = git(pluginPath, 'rev-parse', 'HEAD');
    // A commit that is not on the target, to stand in for a merge commit elsewhere.
    git(pluginPath, 'checkout', '-q', '-b', 'elsewhere');
    commitFile(pluginPath, 'other.txt', 'other\n', 'merged elsewhere');
    strayCommit = git(pluginPath, 'rev-parse', 'HEAD');
    git(pluginPath, 'checkout', '-q', 'main');

    mocks.repos = [
      { projectKey: 'zzq', projectPath: join(root, 'project'), repoKey: 'openclaw-plugin', repoPath: pluginPath, forge: 'github', sourceBranch: BRANCH, targetBranch: 'main', mergeOrder: 0, required: true },
      // A GitLab sibling with no branch for this issue.
      { projectKey: 'zzq', projectPath: join(root, 'project'), repoKey: 'api', repoPath: join(root, 'project', 'api-absent'), forge: 'gitlab', sourceBranch: BRANCH, targetBranch: 'main', mergeOrder: 1, required: true },
    ];
    const apiPath = join(root, 'project', 'api-absent');
    mkdirSync(apiPath);
    git(root, 'init', '-q', '--bare', '-b', 'main', join(root, 'api-origin.git'));
    git(apiPath, 'init', '-q', '-b', 'main');
    commitFile(apiPath, 'README.md', 'api\n', 'api base');
    git(apiPath, 'remote', 'add', 'origin', join(root, 'api-origin.git'));
    git(apiPath, 'push', '-q', 'origin', 'main');
    mocks.githubArtifact = {
      forge: 'github', created: false, url: 'https://github.com/acme/openclaw-plugin/pull/12', id: '12',
      headSha: prHead, baseRefName: 'main', mergeCommitOid: squashCommit, isCrossRepository: false,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts the member through its own repo PR when it is same-repo, on the target base and its merge commit is on the target', async () => {
    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.details).toEqual(expect.arrayContaining([
      expect.stringContaining('openclaw-plugin: PR #12 is squash-merged'),
    ]));
    // The lookup ran against the member repo, not the issue's tracker repo.
    expect(mocks.findMergedArtifact).toHaveBeenCalledWith('github', expect.objectContaining({ sourceBranch: BRANCH, targetBranch: 'main', cwd: pluginPath }));
  });

  it.each([
    ['comes from a fork', { isCrossRepository: true }, 'comes from another repository'],
    ['does not say whether it is a fork', { isCrossRepository: undefined }, 'does not say whether it comes from another repository'],
    ['was merged into another base', { baseRefName: 'develop' }, 'was merged into develop, not main'],
    ['has no merge commit', { mergeCommitOid: undefined }, 'has no merge commit'],
  ])('refuses when the merged PR %s', async (_label, patch, reason) => {
    mocks.githubArtifact = { ...mocks.githubArtifact!, ...patch };

    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain(reason);
  });

  it('refuses when the merged PR\'s merge commit is not on the target', async () => {
    mocks.githubArtifact = { ...mocks.githubArtifact!, mergeCommitOid: strayCommit };

    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain(`the merge commit ${strayCommit} of PR #12 is not on origin/main`);
  });

  it('refuses when the member branch has code after the merged PR head', async () => {
    git(pluginPath, 'checkout', '-q', BRANCH);
    commitFile(pluginPath, 'more.ts', 'post-merge work\n', 'post-merge work');
    git(pluginPath, 'checkout', '-q', 'main');

    const result = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath: join(root, 'project') }, { requireBranchCovered: true });

    expect(result.success).toBe(false);
  });
});

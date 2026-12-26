/**
 * PAN-6944: the head, sync and gate sites in cloister branch on the explicit
 * workspace layout. A members workspace (home checkout plus registered member
 * worktrees under `.members/`) reads composite heads and syncs each member
 * against its own target, and single and wrapper workspaces behave as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  workspace?: { default_branch?: string; pr_target?: string; repos?: Array<{ name: string; path: string }> };
};

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

const { computeWorkspaceRepoRoots, memberWorktreePath, resolveProjectReposForIssue, resolveWorkspaceRepoRoots } = await import('../../../src/lib/project-repos.js');
const { parseCompositeSnapshot, snapshotWorkspaceHeads } = await import('../../../src/lib/git-utils.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { syncMainAcrossWorkspaceRepos } = await import('../../../src/lib/cloister/sync-main-workspace.js');
const { ciVerdictHead8 } = await import('../../../src/lib/cloister/verified-head.js');
const { readPrHeadIdentity } = await import('../../../src/lib/cloister/workspace-pr-head-sync.js');
const { checkWorkspaceIsWorktree } = await import('../../../src/lib/cloister/workspace-worktree-check.js');
const { runContractGateCheck } = await import('../../../src/lib/work/contract-gates.js');
const { sageoxMergeGuardForIssue } = await import('../../../src/lib/sageox/merge-guard.js');
const { deriveReviewRunHead8 } = await import('../../../src/lib/cloister/review-run-head.js');
const { reviewedRepoDirs } = await import('../../../src/lib/cloister/pre-sync-bookkeeping.js');
const { appendReviewRunRecord, markLegacyReviewImportDone } = await import('../../../src/lib/cloister/review-run-records.js');

let odb: OverdeckTestDb;
let root: string;

const plainEnv = async (): Promise<NodeJS.ProcessEnv> => ({ ...process.env });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A registered checkout with one commit on `branch` and an origin URL naming `github.com/acme/<name>`. */
function initCheckout(dir: string, name: string, branch: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', 'user.email', 'test@overdeck.local');
  git(dir, 'config', 'user.name', 'Overdeck Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', `${name} base`);
  git(dir, 'remote', 'add', 'origin', `https://github.com/acme/${name}.git`);
  git(dir, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
}

function addWorktree(checkout: string, dir: string, branch: string): void {
  mkdirSync(dirname(dir), { recursive: true });
  git(checkout, 'worktree', 'add', '-q', '-b', branch, dir);
}

function commitFile(dir: string, file: string, body: string): string {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
  git(dir, 'add', file);
  git(dir, '-c', 'user.email=test@overdeck.local', '-c', 'user.name=Overdeck Test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `add ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
}

function writeMembers(issue: string, home: string, keys: string[]): void {
  mkdirSync(join(odb.home, 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath(issue), JSON.stringify({
    version: 1,
    issue,
    home,
    members: keys.map((key) => ({
      key,
      repository: `github:acme/${key}`,
      defaultBranch: key === 'service' ? 'development' : 'main',
      baseSha: 'b'.repeat(40),
      targetBranch: key === 'service' ? 'development' : 'main',
      state: 'ready',
    })),
  }));
}

/** SVC-42: home `service` (target development) plus member `deploy` (target main), both on feature/svc-42. */
function membersFixture(options: { withDeployWorktree?: boolean } = {}): { homeWs: string; deployWs: string } {
  initCheckout(join(root, 'service'), 'service', 'development');
  initCheckout(join(root, 'deploy'), 'deploy', 'main');
  const homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
  addWorktree(join(root, 'service'), homeWs, 'feature/svc-42');
  writeMembers('SVC-42', 'service', ['service', 'deploy']);
  const deployWs = memberWorktreePath(homeWs, 'deploy', 'SVC-42');
  if (options.withDeployWorktree !== false) addWorktree(join(root, 'deploy'), deployWs, 'feature/svc-42');
  return { homeWs, deployWs };
}

/** UMB-1: an umbrella project with `fe` and `api` sub-repos nested in the workspace. */
function wrapperFixture(): string {
  const ws = join(root, 'umbrella', 'workspaces', 'feature-umb-1');
  for (const repo of ['fe', 'api']) initCheckout(join(ws, repo), repo, 'main');
  return ws;
}

beforeEach(() => {
  odb = setupOverdeckTestDb();
  root = join(odb.home, 'projects');
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'development' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
    umbrella: {
      name: 'umbrella',
      path: join(root, 'umbrella'),
      issue_prefix: 'UMB',
      workspace: { repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] },
    },
  };
  mkdirSync(join(root, 'umbrella'), { recursive: true });
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

describe('snapshotWorkspaceHeads by layout', () => {
  it('returns a two-entry head map keyed service and deploy for a members workspace', async () => {
    const { homeWs, deployWs } = membersFixture();
    const anchor = await snapshotWorkspaceHeads('SVC-42', homeWs);
    const heads = parseCompositeSnapshot(anchor);
    expect([...heads.keys()]).toEqual(['service', 'deploy']);
    expect(heads.get('service')).toBe(git(homeWs, 'rev-parse', 'HEAD'));
    expect(heads.get('deploy')).toBe(git(deployWs, 'rev-parse', 'HEAD'));
  });

  it('reads each member through its own registered checkout and moves only with that member', async () => {
    const { homeWs, deployWs } = membersFixture();
    const before = parseCompositeSnapshot(await snapshotWorkspaceHeads('SVC-42', homeWs));
    const moved = commitFile(deployWs, 'deploy.txt', 'staging\n');
    const after = parseCompositeSnapshot(await snapshotWorkspaceHeads('SVC-42', homeWs));
    expect(after.get('service')).toBe(before.get('service'));
    expect(after.get('deploy')).toBe(moved);
  });

  it('refuses to snapshot when a member worktree is missing, never a partial home-only anchor', async () => {
    const { homeWs } = membersFixture({ withDeployWorktree: false });
    await expect(snapshotWorkspaceHeads('SVC-42', homeWs, plainEnv)).rejects.toThrow(/member deploy has no worktree/);
  });

  it('keeps the bare sha for a single workspace and the fe@/api@ composite for a wrapper', async () => {
    initCheckout(join(root, 'deploy'), 'deploy', 'main');
    const singleWs = join(root, 'deploy', 'workspaces', 'feature-dep-3');
    addWorktree(join(root, 'deploy'), singleWs, 'feature/dep-3');
    expect(await snapshotWorkspaceHeads('DEP-3', singleWs)).toBe(git(singleWs, 'rev-parse', 'HEAD'));

    const wrapperWs = wrapperFixture();
    const anchor = await snapshotWorkspaceHeads('UMB-1', wrapperWs, plainEnv);
    expect(anchor).toBe(`fe@${git(join(wrapperWs, 'fe'), 'rev-parse', 'HEAD')} api@${git(join(wrapperWs, 'api'), 'rev-parse', 'HEAD')}`);
  });
});

describe('composite readers by layout', () => {
  it('ciVerdictHead8 takes the home sha for members, the first sub-repo for a wrapper, and the fallback otherwise', () => {
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
    const memberRoots = computeWorkspaceRepoRoots(resolveProjectReposForIssue('SVC-42'), 'SVC-42', homeWs);
    const anchor = `service@${'1'.repeat(40)} deploy@${'2'.repeat(40)}`;
    expect(ciVerdictHead8(memberRoots, anchor as never, 'fallback')).toBe('11111111');

    const wrapperWs = join(root, 'umbrella', 'workspaces', 'feature-umb-1');
    for (const repo of ['fe', 'api']) mkdirSync(join(wrapperWs, repo, '.git'), { recursive: true });
    const wrapperRoots = computeWorkspaceRepoRoots(resolveProjectReposForIssue('UMB-1'), 'UMB-1', wrapperWs);
    expect(ciVerdictHead8(wrapperRoots, `fe@${'3'.repeat(40)} api@${'4'.repeat(40)}` as never, 'fallback')).toBe('33333333');

    const degraded = computeWorkspaceRepoRoots(resolveProjectReposForIssue('UMB-1'), 'UMB-1', join(root, 'umbrella', 'workspaces', 'empty'));
    expect(degraded[0]!.degradedPolyrepo).toBe(true);
    expect(ciVerdictHead8(degraded, undefined, 'fallback')).toBe('fallback');

    const single = computeWorkspaceRepoRoots(resolveProjectReposForIssue('DEP-3'), 'DEP-3', join(root, 'deploy', 'workspaces', 'feature-dep-3'));
    expect(ciVerdictHead8(single, 'a'.repeat(40) as never, 'fallback')).toBe('fallback');
  });

  it('deriveReviewRunHead8 digests the members composite anchor and moves when only a member moves', async () => {
    const { homeWs, deployWs } = membersFixture();
    const anchor = await snapshotWorkspaceHeads('SVC-42', homeWs);
    const digest = (value: string) => createHash('sha1').update(value).digest('hex').substring(0, 8);
    expect(await deriveReviewRunHead8('SVC-42', homeWs)).toBe(digest(anchor!));
    commitFile(deployWs, 'deploy.txt', 'staging\n');
    const moved = await snapshotWorkspaceHeads('SVC-42', homeWs);
    expect(moved).not.toBe(anchor);
    expect(await deriveReviewRunHead8('SVC-42', homeWs)).toBe(digest(moved!));
  });

  it('reviewedRepoDirs holds a reviewed members workspace to bookkeeping and never a degraded wrapper', async () => {
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
    const dirs = computeWorkspaceRepoRoots(resolveProjectReposForIssue('SVC-42'), 'SVC-42', homeWs).map((r) => r.dir);
    expect(await reviewedRepoDirs('SVC-42', homeWs)).toEqual(new Set());
    markLegacyReviewImportDone();
    appendReviewRunRecord({ issueId: 'SVC-42', runId: 'agent-svc-42-review-0000aaaa', kind: 'dispatched', mode: 'full', anchor: 'service@a deploy@b', source: 'review-dispatch' });
    expect(await reviewedRepoDirs('SVC-42', homeWs)).toEqual(new Set(dirs));
    expect(await reviewedRepoDirs('UMB-1', join(root, 'umbrella', 'workspaces', 'empty'))).toEqual(new Set());
  });

  it('readPrHeadIdentity keys members and wrapper sub-repos, and keeps a bare sha for a single root', async () => {
    const shaFor: Record<string, string> = { home: '1'.repeat(40), member: '2'.repeat(40) };
    const fakeGit = async (dir: string) => (dir.includes('.members') ? shaFor.member : shaFor.home)!;
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
    const memberRoots = computeWorkspaceRepoRoots(resolveProjectReposForIssue('SVC-42'), 'SVC-42', homeWs);
    expect(await readPrHeadIdentity('SVC-42', homeWs, { roots: memberRoots, git: fakeGit })).toBe('service@11111111 deploy@22222222');

    const wrapperWs = join(root, 'umbrella', 'workspaces', 'feature-umb-1');
    for (const repo of ['fe', 'api']) mkdirSync(join(wrapperWs, repo, '.git'), { recursive: true });
    const wrapperRoots = computeWorkspaceRepoRoots(resolveProjectReposForIssue('UMB-1'), 'UMB-1', wrapperWs);
    expect(await readPrHeadIdentity('UMB-1', wrapperWs, { roots: wrapperRoots, git: fakeGit })).toBe('fe@11111111 api@11111111');

    const single = computeWorkspaceRepoRoots(resolveProjectReposForIssue('DEP-3'), 'DEP-3', join(root, 'deploy', 'workspaces', 'feature-dep-3'));
    expect(await readPrHeadIdentity('DEP-3', 'x', { roots: single, git: fakeGit })).toBe('11111111');
  });

  it('contract gate failures label member and wrapper files by key and leave single-repo files bare', async () => {
    const gateRoots = [
      { repoKey: 'service', dir: '/w/service', targetBranch: 'development', isPolyrepo: false, layout: 'members' as const },
      { repoKey: 'fe', dir: '/w/fe', targetBranch: 'main', isPolyrepo: true },
      { repoKey: 'solo', dir: '/w/solo', targetBranch: 'main', isPolyrepo: false, layout: 'single' as const },
    ];
    const table = JSON.stringify({ gates: [{ id: 'docs', description: 'docs check', paths: ['docs/**'], command: 'true', hint: 'run the docs check' }] });
    for (const r of gateRoots) {
      mkdirSync(join(odb.home, r.repoKey, 'scripts'), { recursive: true });
      writeFileSync(join(odb.home, r.repoKey, 'scripts', 'contract-gates.json'), table);
      r.dir = join(odb.home, r.repoKey);
    }
    const failures = await runContractGateCheck(gateRoots, 'SVC-42', {
      changedFiles: async () => ['docs/a.md'],
      runGates: (async () => [{ name: 'docs', passed: false, output: 'failed' }]) as never,
      killGateGroups: () => 0,
      warn: () => {},
      log: () => {},
    });
    const triggered = failures.filter((line) => line.includes('Triggered by:'));
    expect(triggered).toEqual([
      '    Triggered by: service/docs/a.md',
      '    Triggered by: fe/docs/a.md',
      '    Triggered by: docs/a.md',
    ]);
  });
});

describe('workspace worktree check for members', () => {
  it('refuses a member on the wrong branch and names that member', async () => {
    const { homeWs, deployWs } = membersFixture();
    expect(await checkWorkspaceIsWorktree('SVC-42', homeWs)).toBeNull();
    git(deployWs, 'switch', '-q', '-c', 'other');
    const refusal = await checkWorkspaceIsWorktree('SVC-42', homeWs);
    expect(refusal?.kind).toBe('wrong-branch');
    expect(refusal?.fix).toContain(deployWs);
  });
});

describe('syncMainAcrossWorkspaceRepos by layout', () => {
  const noLog = () => {};

  it('merges each member against origin/<its own target branch>', async () => {
    const { homeWs, deployWs } = membersFixture();
    const calls: Array<[string, string]> = [];
    const result = await syncMainAcrossWorkspaceRepos(homeWs, 'SVC-42', undefined, async (dir, _id, target) => {
      calls.push([dir, target]);
      return { success: true, alreadyUpToDate: false, commitCount: 1, changedFiles: ['a.txt'] };
    }, noLog);
    expect(calls).toEqual([[homeWs, 'development'], [deployWs, 'main']]);
    expect(result.success).toBe(true);
    expect(result.changedFiles).toEqual(['service/a.txt', 'deploy/a.txt']);
    expect(result.repos?.map((repo) => repo.repoKey)).toEqual(['service', 'deploy']);
  });

  it('refuses a member on the wrong branch before syncing any member, and never switches it', async () => {
    const { homeWs, deployWs } = membersFixture();
    git(deployWs, 'switch', '-q', '-c', 'hotfix');
    const headBefore = git(deployWs, 'rev-parse', 'HEAD');
    const syncRepo = vi.fn(async () => ({ success: true }));
    const result = await syncMainAcrossWorkspaceRepos(homeWs, 'SVC-42', undefined, syncRepo, noLog);
    expect(syncRepo).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/\[deploy\].*branch hotfix, not feature\/svc-42/);
    expect(result.repos?.find((repo) => repo.repoKey === 'deploy')?.skipped).toBeUndefined();
    expect(result.repos?.find((repo) => repo.repoKey === 'service')?.skipped).toBe(true);
    expect(git(deployWs, 'branch', '--show-current')).toBe('hotfix');
    expect(git(deployWs, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(git(homeWs, 'branch', '--show-current')).toBe('feature/svc-42');
  });

  it('refuses a member on a detached HEAD', async () => {
    const { homeWs, deployWs } = membersFixture();
    git(deployWs, 'switch', '-q', '--detach');
    const syncRepo = vi.fn(async () => ({ success: true }));
    const result = await syncMainAcrossWorkspaceRepos(homeWs, 'SVC-42', undefined, syncRepo, noLog);
    expect(syncRepo).not.toHaveBeenCalled();
    expect(result.reason).toMatch(/detached HEAD/);
  });

  it('runs no branch check for a wrapper or a single workspace', async () => {
    const wrapperWs = wrapperFixture();
    const readBranch = vi.fn(async () => { throw new Error('not for this layout'); });
    const calls: Array<[string, string]> = [];
    const syncRepo = async (dir: string, _id: string, target: string) => {
      calls.push([dir, target]);
      return { success: true, changedFiles: ['x.ts'] };
    };
    const wrapper = await syncMainAcrossWorkspaceRepos(wrapperWs, 'UMB-1', undefined, syncRepo, noLog, plainEnv, readBranch);
    expect(wrapper.changedFiles).toEqual(['fe/x.ts', 'api/x.ts']);
    expect(calls).toEqual([[join(wrapperWs, 'fe'), 'main'], [join(wrapperWs, 'api'), 'main']]);

    const singleWs = join(root, 'deploy', 'workspaces', 'feature-dep-3');
    mkdirSync(singleWs, { recursive: true });
    const single = await syncMainAcrossWorkspaceRepos(singleWs, 'DEP-3', undefined, syncRepo, noLog, plainEnv, readBranch);
    expect(single.changedFiles).toEqual(['x.ts']);
    expect(readBranch).not.toHaveBeenCalled();
  });
});

describe('SageOx merge guard for members', () => {
  it('reads the member worktree that holds the PR head, against that member project', async () => {
    const { homeWs, deployWs } = membersFixture();
    const head = commitFile(deployWs, '.sageox/config.json', '{}\n');
    const members = resolveWorkspaceRepoRoots('SVC-42', homeWs).map((r) => ({
      projectKey: r.repoKey,
      projectPath: registry.projects[r.repoKey]!.path,
      config: null,
      dir: r.dir,
      targetBranch: r.targetBranch,
      gitEnv: { ...process.env },
    }));
    const deps = {
      workspacePath: () => homeWs,
      readCommitted: async () => false,
      defaultBranchTracks: async () => false,
      memberRoots: async () => members,
    };
    const verdict = await sageoxMergeGuardForIssue('SVC-42', head, 'feature/svc-42', deps);
    expect(verdict).toMatchObject({ ok: false, paths: ['.sageox/config.json'] });
    expect(verdict.ok === false && verdict.reason).toContain('deploy has not opted in');

    const missing = await sageoxMergeGuardForIssue('SVC-42', 'f'.repeat(40), null, deps);
    expect(missing.ok === false && missing.reason).toContain('is in no member worktree');
  });

  it('resolves the member roots from the registered checkouts when no seam is given', async () => {
    const { homeWs, deployWs } = membersFixture();
    const head = commitFile(deployWs, '.sageox/config.json', '{}\n');
    const verdict = await sageoxMergeGuardForIssue('SVC-42', head, 'feature/svc-42', {
      workspacePath: () => homeWs,
      readCommitted: async () => false,
      defaultBranchTracks: async () => false,
    });
    expect(verdict).toMatchObject({ ok: false, paths: ['.sageox/config.json'] });
    expect(verdict.ok === false && verdict.reason).toContain('deploy has not opted in');

    const homeHead = commitFile(homeWs, 'src/app.ts', 'export {};\n');
    expect(await sageoxMergeGuardForIssue('SVC-42', homeHead, 'feature/svc-42', {
      workspacePath: () => homeWs,
      readCommitted: async () => false,
      defaultBranchTracks: async () => false,
    })).toEqual({ ok: true });
  });
});

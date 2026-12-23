/**
 * PAN-6944: merge-set rows of a spanning issue come from its membership
 * record, member PR links are checked against the member's repository, and
 * the rebase, review-artifact and review-push sites find each member worktree
 * by exact key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';
import type { MergeSet, MergeSetRepoState } from '../../../src/lib/merge-set.js';
import type { WorkspaceRepoRoot } from '../../../src/lib/project-repos.js';

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  workspace?: { type?: 'polyrepo' | 'monorepo'; default_branch?: string; repos?: Array<{ name: string; path: string }> };
};

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', () => ({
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

// The real resolver by default; a test replaces one call to see which root it was given.
const rootEnv = vi.hoisted(() => ({ spy: null as null | ReturnType<typeof vi.fn>, actual: null as null | ((...args: never[]) => unknown) }));
vi.mock('../../../src/lib/git/trusted-git-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/git/trusted-git-env.js')>();
  rootEnv.actual = actual.workspaceRootGitEnv as never;
  rootEnv.spy = vi.fn(actual.workspaceRootGitEnv);
  return { ...actual, workspaceRootGitEnv: rootEnv.spy };
});

const {
  ensureMergeSetForIssue,
  getMergeSet,
  memberWorkspaceRoot,
  recordMemberArtifact,
  requiresMergeSet,
  upsertMergeSet,
} = await import('../../../src/lib/merge-set.js');
const { issueMembersPath, IncompleteMembershipError } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { rebaseAndPushRepos } = await import('../../../src/lib/rebase-helper.js');
const { createReviewArtifactsForIssue } = await import('../../../src/lib/review-artifacts.js');
const { pushLocalReviewBranches } = await import('../../../src/lib/cloister/review-branch-push.js');

let odb: OverdeckTestDb;
let root: string;
let homeWs: string;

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

function seedIssue(id: string): void {
  odb.raw().prepare("INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)").run(id, Date.now());
}

function row(repoKey: string, patch: Partial<MergeSetRepoState> = {}): MergeSetRepoState {
  return {
    repoKey,
    repoPath: join(root, repoKey),
    forge: 'github',
    sourceBranch: 'feature/svc-42',
    targetBranch: repoKey === 'service' ? 'development' : 'main',
    repoReview: 'pending',
    repoTests: 'pending',
    rebaseStatus: 'pending',
    repoVerification: 'pending',
    repoMerge: 'pending',
    mergeOrder: 0,
    required: true,
    ...patch,
  };
}

function storedSet(repos: MergeSetRepoState[]): MergeSet {
  return {
    issueId: 'SVC-42',
    projectKey: 'service',
    projectPath: join(root, 'service'),
    workspaceType: 'monorepo',
    status: 'reviewing',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    repos,
  };
}

function memberRoot(key: string): WorkspaceRepoRoot {
  return memberWorkspaceRoot('SVC-42', homeWs, key);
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
      workspace: { type: 'polyrepo', repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] },
    },
  };
  for (const key of Object.keys(registry.projects)) mkdirSync(join(root, key), { recursive: true });
  homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
  mkdirSync(homeWs, { recursive: true });
  seedIssue('SVC-42');
  rootEnv.spy!.mockClear();
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

describe('merge-set rows from membership (ac1)', () => {
  it('builds two required rows in record order with layout members', () => {
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const set = ensureMergeSetForIssue('SVC-42')!;
    expect(set.layout).toBe('members');
    expect(set.workspaceType).toBe('monorepo');
    expect(set.repos.map((repo) => [repo.repoKey, repo.required, repo.mergeOrder, repo.targetBranch, repo.repoPath]))
      .toEqual([['service', true, 0, 'development', join(root, 'service')], ['deploy', true, 1, 'main', join(root, 'deploy')]]);
    expect(getMergeSet('SVC-42')?.repos.map((repo) => repo.repoKey)).toEqual(['service', 'deploy']);
  });

  it('keeps the home artifact of a set stored before the attach and adds the member', () => {
    upsertMergeSet(storedSet([row('service', { artifactUrl: 'https://github.com/acme/service/pull/5', artifactId: '5', repoReview: 'passed' })]));
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const set = ensureMergeSetForIssue('SVC-42')!;
    expect(set.layout).toBe('members');
    expect(set.repos.map((repo) => [repo.repoKey, repo.artifactUrl, repo.repoReview]))
      .toEqual([['service', 'https://github.com/acme/service/pull/5', 'passed'], ['deploy', undefined, 'pending']]);
    expect(getMergeSet('SVC-42')?.repos.map((repo) => repo.repoKey)).toEqual(['service', 'deploy']);
  });

  it('orders stored rows by the record', () => {
    upsertMergeSet(storedSet([row('deploy', { mergeOrder: 0, artifactUrl: 'https://github.com/acme/deploy/pull/2' }), row('service', { mergeOrder: 1 })]));
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const set = ensureMergeSetForIssue('SVC-42')!;
    expect(set.repos.map((repo) => [repo.repoKey, repo.mergeOrder, repo.artifactUrl]))
      .toEqual([['service', 0, undefined], ['deploy', 1, 'https://github.com/acme/deploy/pull/2']]);
  });

  it('refuses a stored row whose target conflicts with the member and changes nothing', () => {
    upsertMergeSet(storedSet([row('service', { targetBranch: 'main', artifactUrl: 'https://github.com/acme/service/pull/5' })]));
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    expect(() => ensureMergeSetForIssue('SVC-42')).toThrow(IncompleteMembershipError);
    expect(getMergeSet('SVC-42')?.repos.map((repo) => [repo.repoKey, repo.targetBranch])).toEqual([['service', 'main']]);
  });

  it('refuses a stored PR link for a project that is no longer a member', () => {
    upsertMergeSet(storedSet([row('service'), row('billing', { artifactUrl: 'https://github.com/acme/billing/pull/9' })]));
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    expect(() => ensureMergeSetForIssue('SVC-42')).toThrow(/billing/);
  });
});

describe('recordMemberArtifact (ac2)', () => {
  beforeEach(() => writeMembers('SVC-42', 'service', ['service', 'deploy']));

  it('throws and records nothing for another repository', async () => {
    await expect(recordMemberArtifact('SVC-42', memberRoot('deploy'), { url: 'https://github.com/acme/other/pull/3', id: '3' }))
      .rejects.toThrow(/not a review artifact of github:acme\/deploy/);
    expect(getMergeSet('SVC-42')).toBeNull();

    ensureMergeSetForIssue('SVC-42');
    await expect(recordMemberArtifact('SVC-42', memberRoot('deploy'), { url: 'https://gitlab.com/acme/deploy/-/merge_requests/3' }))
      .rejects.toThrow(/not a review artifact/);
    await expect(recordMemberArtifact('SVC-42', memberRoot('deploy'), { url: 'https://github.com/acme/service/pull/3' }))
      .rejects.toThrow(/not a review artifact/);
    await expect(recordMemberArtifact('SVC-42', memberRoot('deploy'), { id: '3' })).rejects.toThrow(/no URL/);
    expect(getMergeSet('SVC-42')?.repos.every((repo) => repo.artifactUrl === undefined)).toBe(true);
  });

  it('records a matching link, ignoring case', async () => {
    await recordMemberArtifact('SVC-42', memberRoot('deploy'), { url: 'https://github.com/ACME/Deploy/pull/7', id: '7' });
    const deploy = getMergeSet('SVC-42')?.repos.find((repo) => repo.repoKey === 'deploy');
    expect([deploy?.artifactUrl, deploy?.artifactId]).toEqual(['https://github.com/ACME/Deploy/pull/7', '7']);
  });

  it('refuses a root that is not a member', async () => {
    const plain: WorkspaceRepoRoot = { repoKey: 'deploy', dir: homeWs, sourceBranch: 'feature/svc-42', targetBranch: 'main', isPolyrepo: false };
    await expect(recordMemberArtifact('SVC-42', plain, { url: 'https://github.com/acme/deploy/pull/7' })).rejects.toThrow(/not a member project root/);
    expect(() => memberRoot('billing')).toThrow(IncompleteMembershipError);
  });
});

describe('requiresMergeSet (ac3)', () => {
  it('is true for a spanning issue whose home is a single-repo project', () => {
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    expect(requiresMergeSet('SVC-42')).toBe(true);
    expect(requiresMergeSet('SVC-42', registry.projects.service as never)).toBe(true);
  });

  it('throws when the membership read fails', () => {
    mkdirSync(join(odb.home, 'issue-members'), { recursive: true });
    writeFileSync(issueMembersPath('SVC-42'), '{ not json');
    expect(() => requiresMergeSet('SVC-42', registry.projects.umbrella as never)).toThrow(IncompleteMembershipError);
  });

  it('is true for an umbrella project and false for an ordinary issue', () => {
    expect(requiresMergeSet('UMB-1')).toBe(true);
    expect(requiresMergeSet('UMB-1', null)).toBe(false);
    expect(requiresMergeSet('DEP-3')).toBe(false);
  });
});

describe('member roots at the rebase, review-artifact and push sites', () => {
  beforeEach(() => writeMembers('SVC-42', 'service', ['service', 'deploy']));

  it('rebase resolves each member by exact key and fails on a missing worktree', async () => {
    const set = ensureMergeSetForIssue('SVC-42')!;
    const resolveGitDir = vi.fn(async (dir: string) => { throw new Error(`no git dir for ${dir}`); });
    const result = await rebaseAndPushRepos(homeWs, { ...set, repos: [set.repos[1]!] }, { resolveGitDir });
    expect(result.success).toBe(false);
    expect(result.firstFailure?.outcome).toBe('error');
    expect(resolveGitDir).toHaveBeenCalledWith(memberRoot('deploy').dir, join(root, 'deploy'));

    const unknown = await rebaseAndPushRepos(homeWs, { ...set, repos: [row('billing')] }, { resolveGitDir });
    expect(unknown.firstFailure?.message).toMatch(/billing is not a member project/);
  });

  it('review artifacts refuse unresolvable member worktrees instead of skipping them', async () => {
    rootEnv.spy!.mockImplementation(async (_issueId: string, given: { dir: string }) => { throw new Error(`refused ${given.dir}`); });
    try {
      await expect(createReviewArtifactsForIssue('SVC-42', homeWs)).rejects.toThrow(`refused ${homeWs}`);
      expect(rootEnv.spy!.mock.calls.map(([, given]) => (given as WorkspaceRepoRoot).dir)).toEqual([homeWs, memberRoot('deploy').dir]);
      expect(getMergeSet('SVC-42')?.repos.map((repo) => repo.repoReview)).toEqual(['pending', 'pending']);
    } finally {
      rootEnv.spy!.mockImplementation(rootEnv.actual!);
    }
  });

  it('review push uses each member trusted environment and never skips a member', async () => {
    const roots = [memberRoot('service'), memberRoot('deploy')];
    const memberGitEnv = vi.fn(async (_issueId: string, given: WorkspaceRepoRoot) => ({ GIT_DIR: `${given.dir}/.git-trusted` }));
    const runGit = vi.fn(async (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
      if (options.cwd === roots[1]!.dir) throw new Error('push rejected');
      expect(args).toEqual(['push', 'origin', 'feature/svc-42']);
      expect(options.env.GIT_DIR).toBe(`${options.cwd}/.git-trusted`);
    });
    await expect(pushLocalReviewBranches('SVC-42', homeWs, { resolveRoots: () => roots, runGit, memberGitEnv })).rejects.toThrow('push rejected');
    expect(memberGitEnv.mock.calls.map(([, given]) => given.repoKey)).toEqual(['service', 'deploy']);
    expect(runGit.mock.calls.every(([args]) => args[0] === 'push')).toBe(true);
  });
});

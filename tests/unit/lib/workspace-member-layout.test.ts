/**
 * PAN-6944: the single, wrapper and members workspace layouts resolve to
 * distinct roots and merge-set layouts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  workspace?: { default_branch?: string; pr_target?: string; repos?: Array<{ name: string; path: string }> };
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

const { computeWorkspaceRepoRoots, resolveProjectReposForIssue } = await import('../../../src/lib/project-repos.js');
const { registeredCheckout } = await import('../../../src/lib/git/trusted-git-env.js');
const { getMergeSet, upsertMergeSet, buildMergeSetForIssue } = await import('../../../src/lib/merge-set.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');

let odb: OverdeckTestDb;
let root: string;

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
  for (const key of Object.keys(registry.projects)) mkdirSync(join(root, key), { recursive: true });
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
});

describe('workspace member layout', () => {
  it('single, wrapper and member layouts map to distinct roots', () => {
    const single = computeWorkspaceRepoRoots(resolveProjectReposForIssue('DEP-3'), 'DEP-3', join(root, 'deploy', 'workspaces', 'feature-dep-3'));
    expect(single.map((r) => r.layout)).toEqual(['single']);

    const wrapperWs = join(root, 'umbrella', 'workspaces', 'feature-umb-1');
    for (const repo of ['fe', 'api']) mkdirSync(join(wrapperWs, repo, '.git'), { recursive: true });
    const wrapper = computeWorkspaceRepoRoots(resolveProjectReposForIssue('UMB-1'), 'UMB-1', wrapperWs);
    expect(wrapper.map((r) => [r.repoKey, r.layout, r.isPolyrepo])).toEqual([['fe', 'wrapper', true], ['api', 'wrapper', true]]);

    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
    const members = computeWorkspaceRepoRoots(resolveProjectReposForIssue('SVC-42'), 'SVC-42', homeWs);
    expect(members.map((r) => [r.repoKey, r.layout, r.targetBranch])).toEqual([['service', 'members', 'development'], ['deploy', 'members', 'main']]);
    expect(members[0]!.dir).toBe(homeWs);
    expect(members[1]!.dir.endsWith(join('.members', 'deploy', 'feature-svc-42'))).toBe(true);
  });

  it('never substitutes the first clone for an unknown member key', () => {
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const repos = resolveProjectReposForIssue('SVC-42')!;
    expect(registeredCheckout(repos, 'deploy').repoPath).toBe(join(root, 'deploy'));
    expect(() => registeredCheckout(repos, 'billing')).toThrow(/not a member project/);
    const wrapperRepos = resolveProjectReposForIssue('UMB-1')!;
    expect(registeredCheckout(wrapperRepos, 'missing').repoKey).toBe('fe');
  });

  it('decodes stored merge sets by layout', () => {
    for (const id of ['UMB-1', 'DEP-3', 'SVC-42']) {
      odb.raw().prepare("INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)").run(id, Date.now());
    }
    const base = { projectPath: '/x', status: 'draft' as const, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', repos: [] };
    upsertMergeSet({ ...base, issueId: 'UMB-1', projectKey: 'umbrella', workspaceType: 'polyrepo' });
    upsertMergeSet({ ...base, issueId: 'DEP-3', projectKey: 'deploy', workspaceType: 'monorepo' });
    expect(getMergeSet('UMB-1')?.layout).toBe('wrapper');
    expect(getMergeSet('DEP-3')?.layout).toBe('single');

    upsertMergeSet({ ...base, issueId: 'SVC-42', projectKey: 'service', workspaceType: 'monorepo' });
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    expect(getMergeSet('SVC-42')?.layout).toBe('members');

    const built = buildMergeSetForIssue('SVC-42')!;
    expect(built.layout).toBe('members');
    expect(built.workspaceType).toBe('monorepo');
    upsertMergeSet(built);
    rmSync(issueMembersPath('SVC-42'));
    expect(() => getMergeSet('SVC-42')).toThrow(/no membership record/);
  });

  it('never marks a member root as a polyrepo sub-repo', () => {
    writeMembers('SVC-42', 'service', ['service', 'deploy']);
    const roots = computeWorkspaceRepoRoots(resolveProjectReposForIssue('SVC-42'), 'SVC-42', join(root, 'service', 'workspaces', 'feature-svc-42'));
    expect(roots.every((r) => r.isPolyrepo === false && r.layout === 'members')).toBe(true);
  });
});

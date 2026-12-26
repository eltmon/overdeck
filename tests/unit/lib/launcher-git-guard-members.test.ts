/**
 * PAN-6944: the agent git shim of an issue that spans registered projects guards every member
 * worktree. Runs the generated shim end to end against real repositories: a home project `svc`
 * with its worktree, a member `deploy` with its primary clone, a member worktree and a bare
 * remote, and an unrelated repository. The fixture root holds a space and a `$` so every baked
 * path goes through the heredoc quoting.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { GuardedRoot } from '../../../src/lib/launcher-git-guard-members.js';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string };
const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', () => ({
  // PAN-7128: the launcher reads push_policy from projects.yaml (resolveOperatorPushRepos).
  loadProjectsConfigSync: () => ({ projects: registry.projects }),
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

const { buildGitGuardLines } = await import('../../../src/lib/launcher-git-guard.js');
const { issueGuardedRoots } = await import('../../../src/lib/launcher-git-guard-members.js');
const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

let root: string;
let previousHome: string | undefined;
let svcPrimary: string;
let homeWs: string;
let deployPrimary: string;
let deployMember: string;
let unrelated: string;
let roots: GuardedRoot[];

function git(args: string[], cwd = root): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, HOME: root }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function initRepo(dir: string): void {
  git(['init', '--quiet', '-b', 'main', dir]);
  git(['commit', '--quiet', '--allow-empty', '-m', 'init'], dir);
}

function installShim(agentId: string, mode: 'default' | 'read-only', guarded?: GuardedRoot[]): string {
  execFileSync('bash', ['-ec', buildGitGuardLines(agentId, homeWs, mode, 'work', [], guarded).join('\n')], {
    cwd: root, stdio: 'ignore', env: { ...process.env, OVERDECK_HOME: root },
  });
  return join(root, 'agents', agentId, 'git-guard', 'git');
}

let shim: string;

function run(args: string[], cwd = root, guard = shim): { status: number; stderr: string } {
  const result = spawnSync(guard, args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, HOME: root, OVERDECK_PAN_GIT_OP: '' } });
  return { status: result.status ?? 1, stderr: result.stderr };
}

const commit = (dir: string, guard = shim) => run(['-C', dir, 'commit', '--quiet', '--allow-empty', '-m', 'change'], root, guard);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'git guard $members-')));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = root;

  svcPrimary = join(root, 'svc');
  initRepo(svcPrimary);
  homeWs = join(svcPrimary, 'workspaces', 'feature-svc-42');
  git(['worktree', 'add', '--quiet', '-b', 'feature/svc-42', homeWs], svcPrimary);

  deployPrimary = join(root, 'deploy');
  initRepo(deployPrimary);
  const remote = join(root, 'deploy-remote.git');
  git(['init', '--quiet', '--bare', '-b', 'main', remote]);
  git(['remote', 'add', 'fixture', remote], deployPrimary);
  git(['push', '--quiet', 'fixture', 'main'], deployPrimary);
  git(['remote', 'add', 'origin', 'https://github.com/acme/deploy.git'], deployPrimary);
  git(['remote', 'add', 'origin', 'https://github.com/acme/svc.git'], svcPrimary);
  deployMember = join(svcPrimary, 'workspaces', '.members', 'deploy', 'feature-svc-42');
  git(['worktree', 'add', '--quiet', '-b', 'feature/svc-42', deployMember], deployPrimary);

  unrelated = join(root, 'unrelated');
  initRepo(unrelated);

  roots = [
    { worktree: homeWs, commonDir: realpathSync(join(svcPrimary, '.git')), branch: 'feature/svc-42' },
    { worktree: deployMember, commonDir: realpathSync(join(deployPrimary, '.git')), branch: 'feature/svc-42' },
  ];
  shim = installShim('members-guard-test', 'default', roots);

  registry.projects = {
    svc: { name: 'svc', path: svcPrimary, issue_prefix: 'SVC', github_repo: 'acme/svc' },
    deploy: { name: 'deploy', path: deployPrimary, issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  mkdirSync(join(root, 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify({
    version: 1,
    issue: 'SVC-42',
    home: 'svc',
    members: ['svc', 'deploy'].map((key) => ({
      key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'b'.repeat(40), targetBranch: 'main', state: 'ready',
    })),
  }));
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('multi-root git guard (PAN-6944)', () => {
  it('commits in a member worktree on its issue branch and refuses another branch', () => {
    expect(commit(deployMember)).toEqual({ status: 0, stderr: '' });
    expect(commit(homeWs)).toEqual({ status: 0, stderr: '' });

    git(['switch', '--quiet', '-c', 'side'], deployMember);
    try {
      const result = commit(deployMember);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${deployMember} must be on branch feature/svc-42, but it is on branch side`);
    } finally {
      git(['switch', '--quiet', 'feature/svc-42'], deployMember);
    }
  });

  it('enforces the issue branch in the home too', () => {
    git(['switch', '--quiet', '-c', 'home-side'], homeWs);
    try {
      const result = commit(homeWs);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('must be on branch feature/svc-42');
    } finally {
      git(['switch', '--quiet', 'feature/svc-42'], homeWs);
    }
  });

  it('refuses primary, wrong branch and detached member via -C', () => {
    for (const clone of [deployPrimary, svcPrimary]) {
      const primary = commit(clone);
      expect(primary.status).not.toBe(0);
      expect(primary.stderr).toContain('another checkout of a repository this issue works in');
    }

    const toMain = run(['-C', deployMember, 'push', 'fixture', 'HEAD:main']);
    expect(toMain.status).not.toBe(0);
    expect(toMain.stderr).toContain('main is the default branch');

    const fromPrimary = run(['-C', deployPrimary, 'push', 'fixture', 'main']);
    expect(fromPrimary.status).not.toBe(0);
    expect(fromPrimary.stderr).toContain('another checkout');

    expect(run(['-C', deployMember, 'push', '--quiet', 'fixture', 'feature/svc-42']).status).toBe(0);
  });

  it('refuses a commit on a detached HEAD in a member worktree', () => {
    git(['switch', '--quiet', '--detach'], deployMember);
    try {
      const result = commit(deployMember);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('but it is on a detached HEAD');
    } finally {
      git(['switch', '--quiet', 'feature/svc-42'], deployMember);
    }
  });

  it('refuses the git dir itself and a foreign repository nested inside a guarded worktree', () => {
    expect(commit(join(deployPrimary, '.git')).stderr).toContain('another checkout');
    const nested = join(homeWs, '.tmp', 'nested');
    mkdirSync(nested, { recursive: true });
    initRepo(nested);
    const result = commit(nested);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is not that repository');
  });

  it('keeps the name-derived branch check for a .swarm item worktree of the home', () => {
    const item = join(homeWs, '.swarm', 'item-a');
    git(['worktree', 'add', '--quiet', '-b', 'feature/svc-42-item-a', item], svcPrimary);
    expect(commit(item).status).toBe(0);
    git(['switch', '--quiet', '-c', 'item-side'], item);
    const result = commit(item);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('must be on branch feature/svc-42-item-a');
  });

  it('still blocks destructive commands in a member worktree and passes reads', () => {
    expect(run(['-C', deployMember, 'reset', '--hard']).stderr).toContain('must not run git reset --hard');
    expect(run(['-C', deployMember, 'rebase', 'main']).stderr).toContain('must not run git rebase');
    expect(run(['-C', deployPrimary, 'status']).status).toBe(0);
    expect(run(['-C', deployPrimary, 'stash', 'list']).status).toBe(0);
  });

  it('passes a commit in an unrelated repository straight through', () => {
    expect(commit(unrelated)).toEqual({ status: 0, stderr: '' });
    git(['switch', '--quiet', '--detach'], unrelated);
    expect(commit(unrelated)).toEqual({ status: 0, stderr: '' });
  });

  it('read-only mode refuses writes in every member repository and allows reads and unrelated repos', () => {
    const readOnly = installShim('members-guard-ro', 'read-only', roots);
    for (const dir of [homeWs, deployMember, deployPrimary]) {
      const result = commit(dir, readOnly);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('This worker is read-only');
      expect(run(['-C', dir, 'status'], root, readOnly).status).toBe(0);
    }
    expect(commit(unrelated, readOnly).status).toBe(0);
  });
});

describe('ordinary issues keep the single-root shim', () => {
  it('generates the same shim without guarded roots, with none of the member functions', () => {
    for (const mode of ['default', 'read-only'] as const) {
      const legacy = buildGitGuardLines('ordinary', '/ws/feature-x', mode, 'work', []);
      expect(buildGitGuardLines('ordinary', '/ws/feature-x', mode, 'work', [], undefined)).toEqual(legacy);
      expect(buildGitGuardLines('ordinary', '/ws/feature-x', mode, 'work', [], [])).toEqual(legacy);
      const text = legacy.join('\n');
      for (const name of ['_overdeck_select_root', '_overdeck_check_expected_branch', '_overdeck_refuse_mutation', '_overdeck_match']) {
        expect(text).not.toContain(name);
      }
    }
  });

  it('issueGuardedRoots returns undefined for an issue without a membership record', async () => {
    await expect(issueGuardedRoots('DEP-1', join(deployPrimary, 'workspaces', 'feature-dep-1'))).resolves.toBeUndefined();
  });
});

describe('issueGuardedRoots (PAN-6944)', () => {
  it('builds the roots the shim guards from the membership record and registered checkouts', async () => {
    await expect(issueGuardedRoots('SVC-42', homeWs)).resolves.toEqual(roots);
  });
});

/**
 * PAN-6944 attach-core: member worktrees start at each project's own fetched
 * default branch, retries resume only unfinished members, racing attaches
 * create one worktree and a dry run writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  workspace?: { default_branch?: string; pr_target?: string };
};

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../src/lib/projects.js', () => ({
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

const { attachIssueMember, attachIssueMembers } = await import('../../src/lib/workspace-manager/member-attach.js');
const { createWorktree } = await import('../../src/lib/workspace-manager/worktree-ops.js');
const { issueMembersPath, readIssueMembersSync, REGISTERED_MEMBERS_FLAG } = await import('../../src/lib/workspace-manager/issue-members.js');

let root: string;
let odb: OverdeckTestDb;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

/** A bare remote whose HEAD is `defaultBranch`, plus a registered clone of it. */
async function makeProject(key: string, defaultBranch: string): Promise<{ remote: string; clone: string }> {
  const remote = join(root, 'remotes', `${key}.git`);
  const seed = join(root, 'seed', key);
  const clone = join(root, 'projects', key);
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', defaultBranch);
  await git(seed, 'init', '-q', '-b', defaultBranch);
  writeFileSync(join(seed, 'README.md'), `${key}\n`);
  await git(seed, 'add', 'README.md');
  await git(seed, 'commit', '-q', '-m', `seed ${key}`);
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', defaultBranch);
  await git(join(root, 'projects'), 'clone', '-q', remote, clone);
  return { remote, clone };
}

async function pushCommit(key: string, branch: string): Promise<string> {
  const seed = join(root, 'seed', key);
  writeFileSync(join(seed, 'CHANGE.md'), `${Date.now()}-${Math.random()}\n`);
  await git(seed, 'add', 'CHANGE.md');
  await git(seed, 'commit', '-q', '-m', 'change');
  await git(seed, 'push', '-q', 'origin', branch);
  return git(seed, 'rev-parse', 'HEAD');
}

const homeWs = () => join(root, 'projects', 'service', 'workspaces', 'feature-svc-42');
const memberWs = (key: string) => join(root, 'projects', 'service', 'workspaces', '.members', key, 'feature-svc-42');

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'member-worktrees-'));
  mkdirSync(join(root, 'projects'), { recursive: true });
  odb = setupOverdeckTestDb();
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  await makeProject('service', 'development');
  await makeProject('deploy', 'main');
  await makeProject('library', 'main');
  registry.projects = {
    service: { name: 'service', path: join(root, 'projects', 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'development' } },
    deploy: { name: 'deploy', path: join(root, 'projects', 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
    library: { name: 'library', path: join(root, 'projects', 'library'), issue_prefix: 'LIB', github_repo: 'acme/library', workspace: { default_branch: 'main' } },
  };
  const home = await createWorktree(registry.projects.service!.path, homeWs(), 'feature/svc-42', 'development');
  expect(home.success).toBe(true);
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('registered member worktrees', () => {
  it('branches from two remote defaults', async () => {
    const deployMain = await pushCommit('deploy', 'main');
    const result = await attachIssueMember('SVC-42', 'deploy');
    const serviceDev = await git(join(root, 'remotes', 'service.git'), 'rev-parse', 'development');
    expect(await git(homeWs(), 'rev-parse', 'HEAD')).toBe(serviceDev);
    expect(await git(memberWs('deploy'), 'rev-parse', 'HEAD')).toBe(deployMain);
    expect(await git(memberWs('deploy'), 'symbolic-ref', '--short', 'HEAD')).toBe('feature/svc-42');
    expect(result.members.map((m) => [m.key, m.defaultBranch, m.state])).toEqual([['service', 'development', 'ready'], ['deploy', 'main', 'ready']]);
    const record = readIssueMembersSync('SVC-42')!;
    expect(record.members[1]).toMatchObject({ key: 'deploy', defaultBranch: 'main', baseSha: deployMain, state: 'ready', repository: 'github:acme/deploy' });
  }, 60_000);

  it('honors a separate PR target', async () => {
    registry.projects.deploy!.workspace = { pr_target: 'release' };
    const deployMain = await git(join(root, 'remotes', 'deploy.git'), 'rev-parse', 'main');
    await attachIssueMember('SVC-42', 'deploy');
    expect(readIssueMembersSync('SVC-42')!.members[1]).toMatchObject({ key: 'deploy', defaultBranch: 'main', targetBranch: 'release' });
    expect(await git(memberWs('deploy'), 'rev-parse', 'HEAD')).toBe(deployMain);
  }, 60_000);

  it('retry after second fetch fails', async () => {
    const homeHead = await git(homeWs(), 'rev-parse', 'HEAD');
    const libraryClone = registry.projects.library!.path;
    await git(libraryClone, 'remote', 'set-url', 'origin', join(root, 'remotes', 'missing.git'));
    await expect(attachIssueMembers('SVC-42', ['deploy', 'library'])).rejects.toThrow(/Cannot attach library/);
    const partial = readIssueMembersSync('SVC-42')!;
    expect(partial.members.map((m) => [m.key, m.state])).toEqual([['service', 'ready'], ['deploy', 'ready'], ['library', 'preparing']]);
    expect(existsSync(memberWs('library'))).toBe(false);
    const homeEntry = JSON.stringify(partial.members[0]);
    const deployHead = await git(memberWs('deploy'), 'rev-parse', 'HEAD');

    await git(libraryClone, 'remote', 'set-url', 'origin', join(root, 'remotes', 'library.git'));
    const retried = await attachIssueMembers('SVC-42', ['deploy', 'library']);
    expect(retried.members.every((m) => m.state === 'ready')).toBe(true);
    const record = readIssueMembersSync('SVC-42')!;
    expect(JSON.stringify(record.members[0])).toBe(homeEntry);
    expect(record.members.map((m) => m.key)).toEqual(['service', 'deploy', 'library']);
    expect(await git(homeWs(), 'rev-parse', 'HEAD')).toBe(homeHead);
    expect(await git(memberWs('deploy'), 'rev-parse', 'HEAD')).toBe(deployHead);
    expect(await git(memberWs('library'), 'symbolic-ref', '--short', 'HEAD')).toBe('feature/svc-42');
  }, 60_000);

  it('racing attach creates one worktree', async () => {
    await Promise.all([attachIssueMember('SVC-42', 'deploy'), attachIssueMember('SVC-42', 'deploy')]);
    const worktrees = (await git(registry.projects.deploy!.path, 'worktree', 'list', '--porcelain'))
      .split('\n').filter((line) => line.startsWith('worktree '));
    expect(worktrees).toHaveLength(2);
    expect(readIssueMembersSync('SVC-42')!.members.filter((m) => m.key === 'deploy')).toHaveLength(1);
  }, 60_000);

  it('dry run and old overrides preserve behavior', async () => {
    const before = await git(registry.projects.deploy!.path, 'rev-parse', 'refs/remotes/origin/main');
    await pushCommit('deploy', 'main');
    const plan = await attachIssueMember('SVC-42', 'deploy', { dryRun: true });
    expect(plan.dryRun).toBe(true);
    expect(plan.members.map((m) => [m.key, m.path, m.branch, m.defaultBranch, m.targetBranch])).toEqual([
      ['service', homeWs(), 'feature/svc-42', 'development', 'development'],
      ['deploy', memberWs('deploy'), 'feature/svc-42', 'main', 'main'],
    ]);
    expect(plan.steps.join('\n')).toContain(memberWs('deploy'));
    expect(existsSync(issueMembersPath('SVC-42'))).toBe(false);
    expect(existsSync(join(root, 'projects', 'service', 'workspaces', '.members'))).toBe(false);
    expect(await git(registry.projects.deploy!.path, 'rev-parse', 'refs/remotes/origin/main')).toBe(before);

    await expect(attachIssueMember('SVC-42', 'deploy', { homeOverride: 'library' })).rejects.toThrow(/home is service/);
    await expect(attachIssueMember('SVC-42', 'deploy', { homeOverride: 'service', dryRun: true })).resolves.toMatchObject({ home: 'service' });
    vi.stubEnv(REGISTERED_MEMBERS_FLAG, '');
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(new RegExp(REGISTERED_MEMBERS_FLAG));
    expect(readFileSync(join(homeWs(), 'README.md'), 'utf-8')).toBe('service\n');
  }, 60_000);
});

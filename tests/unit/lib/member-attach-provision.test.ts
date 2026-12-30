/**
 * PAN-6944 attach-provision: each member worktree gets its own .env and its
 * own install step, run in the member worktree; a failed install stays
 * preparing and the next attach retries only the unfinished setup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

type Project = {
  name: string;
  path: string;
  issue_prefix?: string;
  github_repo?: string;
  package_manager?: 'bun' | 'npm' | 'pnpm';
  quality_gates?: Record<string, { command: string }>;
  workspace?: { default_branch?: string; env?: { template?: string } };
};

const state = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../../src/lib/overdeck/merge-sync.js', () => ({ isMergeTrainEnabledForProject: () => false }));
vi.mock('../../../src/lib/workspace/disk-cost.js', () => ({ estimateWorkspaceDiskCost: async () => ({ hostBytes: 1, stackBytes: 0 }) }));
vi.mock('../../../src/lib/disk-floor.js', () => ({ reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => {} } }) }));
vi.mock('../../../src/lib/merge-set.js', () => ({ getMergeSet: () => null }));

const { attachIssueMember } = await import('../../../src/lib/workspace-manager/member-attach.js');
const { readIssueMembersSync } = await import('../../../src/lib/workspace-manager/issue-members.js');

let root: string;
const homeWs = () => join(root, 'service', 'workspaces', 'feature-svc-42');
const memberWs = () => join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

async function makeProject(key: string, files: Record<string, string>): Promise<void> {
  const remote = join(root, 'remotes', `${key}.git`);
  const seed = join(root, 'seed', key);
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  await git(seed, 'init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(seed, name), text);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', 'seed');
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(root, 'clone', '-q', remote, join(root, key));
}

async function setup(deployFiles: Record<string, string>, deploy: Partial<Project>): Promise<void> {
  await makeProject('service', { 'README.md': 'service' });
  await makeProject('deploy', deployFiles);
  state.projects = {
    service: {
      name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service',
      workspace: { default_branch: 'main', env: { template: 'SERVICE_TOKEN=service-secret\n' } },
    },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy', ...deploy, workspace: { default_branch: 'main', ...deploy.workspace } },
  };
  await git(join(root, 'service'), 'worktree', 'add', '-q', '-b', 'feature/svc-42', homeWs(), 'origin/main');
  writeFileSync(join(homeWs(), '.env'), 'SERVICE_TOKEN=service-secret\n');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'member-provision-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  const env = {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false', npm_config_offline: 'true',
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('member attach provisioning', () => {
  it('runs the JS install in the member worktree, never its parent', async () => {
    const manifest = { name: 'deploy', version: '1.0.0', private: true, scripts: { postinstall: 'pwd > installed.txt' } };
    await setup({ 'package.json': JSON.stringify(manifest) }, { package_manager: 'npm' });
    await attachIssueMember('SVC-42', 'deploy');
    expect(readFileSync(join(memberWs(), 'installed.txt'), 'utf-8').trim()).toBe(await git(memberWs(), 'rev-parse', '--show-toplevel'));
    // PAN-8058: the install writes no lock file.
    expect(existsSync(join(memberWs(), 'package-lock.json'))).toBe(false);
    expect(existsSync(join(root, 'service', 'workspaces', '.members', 'deploy', 'package-lock.json'))).toBe(false);
    expect(existsSync(join(root, 'service', 'workspaces', 'package-lock.json'))).toBe(false);
    expect(readIssueMembersSync('SVC-42')!.members[1]!.state).toBe('ready');
  }, 60_000);

  it('keeps a member preparing after a failed install and retries only the install', async () => {
    const okFlag = join(root, 'install-ok');
    vi.stubEnv('INSTALL_OK', okFlag);
    await setup({ 'README.md': 'deploy' }, { quality_gates: { install: { command: 'if [ -f "$INSTALL_OK" ]; then pwd > installed.txt; else exit 3; fi' } } });
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(/Cannot attach deploy: its install step .* failed/);
    const partial = readIssueMembersSync('SVC-42')!.members[1]!;
    expect(partial.state).toBe('preparing');
    expect(partial.baseSha).toMatch(/^[0-9a-f]{40}$/);
    const head = await git(memberWs(), 'rev-parse', 'HEAD');

    writeFileSync(okFlag, '');
    const retried = await attachIssueMember('SVC-42', 'deploy');
    expect(retried.members[1]!.state).toBe('ready');
    expect(readIssueMembersSync('SVC-42')!.members[1]!.state).toBe('ready');
    expect(readFileSync(join(memberWs(), 'installed.txt'), 'utf-8').trim()).toBe(await git(memberWs(), 'rev-parse', '--show-toplevel'));
    expect(await git(memberWs(), 'rev-parse', 'HEAD')).toBe(head);
  }, 60_000);

  it('writes the member .env from the member project only', async () => {
    await setup({ 'README.md': 'deploy' }, { workspace: { env: { template: 'DEPLOY_TOKEN=deploy-value\n' } } });
    await attachIssueMember('SVC-42', 'deploy');
    const env = readFileSync(join(memberWs(), '.env'), 'utf-8');
    expect(env).toContain('DEPLOY_TOKEN=deploy-value');
    expect(env).not.toContain('SERVICE_TOKEN');
    expect(readFileSync(join(homeWs(), '.env'), 'utf-8')).toBe('SERVICE_TOKEN=service-secret\n');
  }, 60_000);
});

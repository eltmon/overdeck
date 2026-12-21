/**
 * PAN-6944 attach-preflight: unsupported member projects are refused before
 * any worktree or record entry exists, and a finished plan goes back to draft.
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
  merge_train?: 'enabled' | 'disabled';
  auto_merge_default?: 'auto' | 'hold';
  workspace?: { default_branch?: string; docker?: { compose_template?: string } };
};

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  trainOn: new Set<string>(),
  diskFailsFor: null as string | null,
  reserved: [] as string[],
  released: [] as string[],
  mergeSet: null as null | { repos: Array<{ repoKey: string; artifactUrl?: string }> },
}));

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
vi.mock('../../../src/lib/overdeck/merge-sync.js', () => ({
  isMergeTrainEnabledForProject: (config: Project) => state.trainOn.has(config.name),
}));
vi.mock('../../../src/lib/workspace/disk-cost.js', () => ({
  estimateWorkspaceDiskCost: async () => ({ hostBytes: 1024, stackBytes: 0 }),
}));
vi.mock('../../../src/lib/disk-floor.js', () => ({
  reserveDiskFloor: async ({ label }: { label: string }) => {
    if (state.diskFailsFor && label.endsWith(`:${state.diskFailsFor}`)) return { ok: false, error: `not enough disk for ${label}` };
    state.reserved.push(label);
    return { ok: true, reservation: { release: async () => { state.released.push(label); } } };
  },
}));
vi.mock('../../../src/lib/merge-set.js', () => ({ getMergeSet: () => state.mergeSet }));

const { attachIssueMembers, attachIssueMember } = await import('../../../src/lib/workspace-manager/member-attach.js');
const { issueMembersPath, readIssueMembersSync, REGISTERED_MEMBERS_FLAG } = await import('../../../src/lib/workspace-manager/issue-members.js');

let root: string;
const homeWs = () => join(root, 'service', 'workspaces', 'feature-svc-42');
const membersDir = () => join(root, 'service', 'workspaces', '.members');

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'member-preflight-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  mkdirSync(homeWs(), { recursive: true });
  state.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'main' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy', workspace: { default_branch: 'main' } },
    billing: { name: 'billing', path: join(root, 'billing'), issue_prefix: 'BIL', github_repo: 'acme/billing', workspace: { default_branch: 'main' } },
  };
  state.trainOn = new Set();
  state.diskFailsFor = null;
  state.reserved = [];
  state.released = [];
  state.mergeSet = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function expectNothingCreated(): void {
  expect(existsSync(issueMembersPath('SVC-42'))).toBe(false);
  expect(existsSync(membersDir())).toBe(false);
}

describe('member attach preflight', () => {
  it('refuses a compose_template member and creates nothing', async () => {
    state.projects.deploy!.workspace!.docker = { compose_template: 'compose.yml' };
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(/deploy.*compose_template/);
    await expect(attachIssueMember('SVC-42', 'deploy', { dryRun: true })).rejects.toThrow(/compose_template/);
    expectNothingCreated();
  });

  it('refuses a merge-train member before any git call', async () => {
    // deploy's path is not a repository at all: a git call would fail with a git error instead.
    state.trainOn.add('deploy');
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(/deploy merges through the merge train/);
    state.trainOn.clear();
    state.projects.deploy!.auto_merge_default = 'hold';
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(/UAT batch promotion/);
    await expect(attachIssueMember('SVC-42', 'deploy', { remote: true })).rejects.toThrow(/local workspaces only/);
    await expect(attachIssueMember('SVC-42', 'billing', { authorize: (key) => key !== 'billing' })).rejects.toThrow(/no permission for project billing/);
    expectNothingCreated();
  });

  it('reserves disk for every worktree before the first one', async () => {
    state.diskFailsFor = 'billing';
    await expect(attachIssueMembers('SVC-42', ['deploy', 'billing'])).rejects.toThrow(/Cannot attach billing: not enough disk/);
    expect(state.reserved).toEqual(['member:svc-42:deploy']);
    expect(state.released).toEqual(['member:svc-42:deploy']);
    expectNothingCreated();
  });

  it('refuses once a task was claimed or a member PR exists', async () => {
    mkdirSync(join(homeWs(), '.pan', 'continues'), { recursive: true });
    writeFileSync(join(homeWs(), '.pan', 'continues', 'SVC-42.xbrief.json'), JSON.stringify({ version: '1', issueId: 'SVC-42', items: { bump: { status: 'in_progress', claimedBy: 'agent-svc-42' } } }));
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(/frozen: task bump was already claimed/);
    rmSync(join(homeWs(), '.pan'), { recursive: true });
    state.mergeSet = { repos: [{ repoKey: 'service', artifactUrl: 'https://github.com/acme/service/pull/7' }] };
    await expect(attachIssueMember('SVC-42', 'deploy')).rejects.toThrow(/frozen: service already has PR/);
    expectNothingCreated();
  });

  it('attaches to a finished plan and marks it draft', async () => {
    for (const key of ['service', 'deploy']) {
      const remote = join(root, 'remotes', `${key}.git`);
      const seed = join(root, 'seed', key);
      mkdirSync(remote, { recursive: true });
      mkdirSync(seed, { recursive: true });
      await git(remote, 'init', '--bare', '-q', '-b', 'main');
      await git(seed, 'init', '-q', '-b', 'main');
      writeFileSync(join(seed, 'README.md'), key);
      await git(seed, 'add', '.');
      await git(seed, 'commit', '-q', '-m', 'seed');
      await git(seed, 'remote', 'add', 'origin', remote);
      await git(seed, 'push', '-q', 'origin', 'main');
      if (key === 'service') {
        rmSync(join(root, 'service'), { recursive: true });
      }
      await git(root, 'clone', '-q', remote, join(root, key));
    }
    await git(join(root, 'service'), 'worktree', 'add', '-q', '-b', 'feature/svc-42', homeWs(), 'origin/main');
    const specPath = join(homeWs(), '.overdeck', 'spec.vbrief.json');
    mkdirSync(join(homeWs(), '.overdeck'), { recursive: true });
    writeFileSync(specPath, JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'SVC-42', title: 't', status: 'proposed', items: [] } }));

    const result = await attachIssueMember('SVC-42', 'deploy');
    expect(result.members.map((m) => [m.key, m.state])).toEqual([['service', 'ready'], ['deploy', 'ready']]);
    expect(JSON.parse(readFileSync(specPath, 'utf-8')).plan.status).toBe('draft');
    expect(result.steps.join('\n')).toMatch(/run pan plan finalize again/);
    expect(readIssueMembersSync('SVC-42')!.members.map((m) => m.key)).toEqual(['service', 'deploy']);
  }, 60_000);
});

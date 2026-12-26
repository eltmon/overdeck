/**
 * PAN-6944 review-context-members: a spanning review sees every member's diff
 * with project-prefixed paths, and its approval needs the complete ordered
 * key-to-head map.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

type Project = { name: string; path: string; issue_prefix?: string; workspace?: { default_branch?: string } };
const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../../src/lib/projects.js', () => ({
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
vi.mock('../../../../src/lib/cloister/coderabbit-ingestion.js', () => ({
  fetchCodeRabbitFindings: vi.fn().mockResolvedValue([]),
}));

const { buildReviewContext } = await import('../../../../src/lib/cloister/review-context.js');
const { snapshotWorkspaceHeads } = await import('../../../../src/lib/git-utils.js');
const { reviewedHeadsToRecord } = await import('../../../../src/lib/cloister/reviewed-heads.js');
const { issueMembersPath, memberRepositoryIdentity } = await import('../../../../src/lib/workspace-manager/issue-members.js');

let root: string;
const homeWs = () => join(root, 'service', 'workspaces', 'feature-svc-42');
const memberWs = () => join(root, 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

async function makeProject(key: string): Promise<string> {
  const remote = join(root, 'remotes', `${key}.git`);
  const seed = join(root, 'seed', key);
  mkdirSync(remote, { recursive: true });
  mkdirSync(join(seed, 'src'), { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  await git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'src', 'index.ts'), `export const name = '${key}';\n`);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', 'seed');
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(root, 'clone', '-q', remote, join(root, key));
  return remote;
}

async function commitIndex(dir: string, text: string): Promise<string> {
  writeFileSync(join(dir, 'src', 'index.ts'), text);
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'change');
  return git(dir, 'rev-parse', 'HEAD');
}

function runIdFor(anchor: string): string {
  return `agent-svc-42-review-${createHash('sha1').update(anchor).digest('hex').slice(0, 8)}`;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'review-members-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  const remotes = { service: await makeProject('service'), deploy: await makeProject('deploy') };
  registry.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', workspace: { default_branch: 'main' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', workspace: { default_branch: 'main' } },
  };
  await git(join(root, 'service'), 'worktree', 'add', '-q', '-b', 'feature/svc-42', homeWs(), 'origin/main');
  mkdirSync(join(root, 'service', 'workspaces', '.members', 'deploy'), { recursive: true });
  await git(join(root, 'deploy'), 'worktree', 'add', '-q', '-b', 'feature/svc-42', memberWs(), 'origin/main');
  mkdirSync(join(root, 'home', 'issue-members'), { recursive: true });
  const base = await git(join(root, 'service'), 'rev-parse', 'origin/main');
  writeFileSync(issueMembersPath('SVC-42'), JSON.stringify({
    version: 1,
    issue: 'SVC-42',
    home: 'service',
    members: (['service', 'deploy'] as const).map((key) => ({
      key,
      repository: memberRepositoryIdentity({}, remotes[key]),
      defaultBranch: 'main',
      baseSha: base,
      targetBranch: 'main',
      state: 'ready',
    })),
  }));
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('spanning review context', () => {
  it('same filenames remain distinct', async () => {
    await commitIndex(homeWs(), "export const name = 'service v2';\n");
    await commitIndex(memberWs(), "export const name = 'deploy staging';\n");
    const manifest = await buildReviewContext({ runId: 'run-1', issueId: 'SVC-42', workspace: homeWs() });
    expect(manifest.changedFiles.map((file) => file.path).sort()).toEqual(['deploy/src/index.ts', 'service/src/index.ts']);
    expect(manifest.repos?.map((repo) => repo.repoKey)).toEqual(['service', 'deploy']);
  }, 60_000);

  it('second head change invalidates approval', async () => {
    const a = await commitIndex(homeWs(), "export const name = 'service v2';\n");
    const b = await commitIndex(memberWs(), "export const name = 'deploy staging';\n");
    const anchor = (await snapshotWorkspaceHeads('SVC-42', homeWs()))!;
    expect(anchor).toBe(`service@${a} deploy@${b}`);
    const runId = runIdFor(anchor);
    expect(reviewedHeadsToRecord({ issueId: 'SVC-42', anchor, runId })).toEqual({ heads: { service: a, deploy: b } });

    const c = await commitIndex(memberWs(), "export const name = 'deploy prod';\n");
    const moved = (await snapshotWorkspaceHeads('SVC-42', homeWs()))!;
    expect(moved).toBe(`service@${a} deploy@${c}`);
    expect(reviewedHeadsToRecord({ issueId: 'SVC-42', anchor: moved, runId })).toMatchObject({ reason: expect.stringMatching(/moved since the review read it/) });
  }, 60_000);

  it('a missing member root cannot back an approval', async () => {
    await git(join(root, 'deploy'), 'worktree', 'remove', '--force', memberWs());
    await expect(snapshotWorkspaceHeads('SVC-42', homeWs())).rejects.toThrow(/member deploy has no worktree/);
    const anchor = await snapshotWorkspaceHeads('SVC-42', homeWs()).catch(() => undefined);
    expect(reviewedHeadsToRecord({ issueId: 'SVC-42', anchor, runId: 'agent-svc-42-review-00000000' })).toEqual({ reason: 'the workspace heads could not be read' });
  }, 60_000);
});

/**
 * PAN-6944: review of an issue that spans registered projects.
 *
 * `done-member-prs`: `pan done` opens one PR per member against real local git
 * repositories and a stubbed forge adapter. A failure on the second member
 * keeps the first member's PR recorded, so a rerun reuses it and creates only
 * the missing one; every body links the canonical tracker URL without a
 * closing keyword; a member with no diff refuses before any PR opens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';
import type { CreateReviewArtifactInput, CreateReviewArtifactResult, DiscoverArtifactInput } from '../../src/lib/forge.js';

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
  loadProjectsConfigSync: () => ({ projects: registry.projects }),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));

// SVC-42 is tracked in GitHub issues of acme/service.
vi.mock('../../src/lib/tracker-utils.js', () => ({
  resolveTrackerType: () => 'github',
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'acme', repo: 'service', prefix: 'SVC', number: 42 }),
}));

/** A stub forge: open PRs keyed by repository and source branch; `failCreate` makes one repository's create throw once. */
const forge = vi.hoisted(() => ({
  prs: new Map<string, { url: string; id: string; target: string }>(),
  created: [] as Array<{ repository?: string; body?: string; targetBranch: string }>,
  failCreate: new Set<string>(),
  next: 1,
}));

vi.mock('../../src/lib/forge.js', () => ({
  getForgeAdapter: () => ({
    forge: 'github',
    async discoverArtifact(input: DiscoverArtifactInput): Promise<CreateReviewArtifactResult | null> {
      const pr = forge.prs.get(`${input.repository}:${input.sourceBranch}`);
      return pr ? { forge: 'github', created: false, url: pr.url, id: pr.id, baseRefName: pr.target } : null;
    },
    async createReviewArtifact(input: CreateReviewArtifactInput): Promise<CreateReviewArtifactResult> {
      if (forge.failCreate.delete(input.repository ?? '')) throw new Error(`forge refused the PR for ${input.repository}`);
      forge.created.push({ repository: input.repository, body: input.body, targetBranch: input.targetBranch });
      const id = String(forge.next++);
      const url = `https://github.com/${input.repository}/pull/${id}`;
      forge.prs.set(`${input.repository}:${input.sourceBranch}`, { url, id, target: input.targetBranch });
      return { forge: 'github', created: true, url, id };
    },
  }),
}));

const ghCalls = vi.hoisted(() => [] as string[][]);
vi.mock('../../src/lib/github-quota/run-gh.js', () => ({
  runGh: async (args: string[]) => { ghCalls.push(args); return { stdout: '', stderr: '' }; },
}));
vi.mock('../../src/lib/overdeck/conversation-pull-requests.js', () => ({
  linkCreatedPullRequestToIssueConversations: () => {},
}));

const { attachIssueMember } = await import('../../src/lib/workspace-manager/member-attach.js');
const { createWorktree } = await import('../../src/lib/workspace-manager/worktree-ops.js');
const { REGISTERED_MEMBERS_FLAG } = await import('../../src/lib/workspace-manager/issue-members.js');
const { computeWorkspaceRepoRoots, resolveProjectReposForIssue } = await import('../../src/lib/project-repos.js');
const { getMergeSet, upsertMergeSet, withRepoState } = await import('../../src/lib/merge-set.js');
const { openOrUpdatePullRequests } = await import('../../src/cli/commands/done.js');
const { withoutClosingKeywords } = await import('../../src/lib/work/member-prs.js');

let root: string;
let odb: OverdeckTestDb;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

async function makeProject(key: string, defaultBranch: string): Promise<void> {
  const remote = join(root, 'remotes', `${key}.git`);
  const seed = join(root, 'seed', key);
  mkdirSync(remote, { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', defaultBranch);
  await git(seed, 'init', '-q', '-b', defaultBranch);
  writeFileSync(join(seed, 'README.md'), `${key}\n`);
  await git(seed, 'add', 'README.md');
  await git(seed, 'commit', '-q', '-m', `seed ${key}`);
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', defaultBranch);
  await git(join(root, 'projects'), 'clone', '-q', remote, join(root, 'projects', key));
}

const homeWs = () => join(root, 'projects', 'service', 'workspaces', 'feature-svc-42');
const memberWs = (key: string) => join(root, 'projects', 'service', 'workspaces', '.members', key, 'feature-svc-42');

async function commitIn(dir: string, file: string): Promise<void> {
  writeFileSync(join(dir, file), `${file}\n`);
  await git(dir, 'add', file);
  await git(dir, 'commit', '-q', '-m', `change ${file}`);
}

/** The member roots of SVC-42; the stubbed forge needs no trusted git dir, so git runs with the test env. */
function memberRoots() {
  return computeWorkspaceRepoRoots(resolveProjectReposForIssue('SVC-42'), 'SVC-42', homeWs())
    .map((r) => ({ ...r, gitEnv: process.env }));
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'member-review-'));
  mkdirSync(join(root, 'projects'), { recursive: true });
  odb = setupOverdeckTestDb();
  vi.stubEnv(REGISTERED_MEMBERS_FLAG, '1');
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  forge.prs.clear();
  forge.created.length = 0;
  forge.failCreate.clear();
  forge.next = 1;
  ghCalls.length = 0;
  await makeProject('service', 'development');
  await makeProject('deploy', 'main');
  registry.projects = {
    service: { name: 'service', path: join(root, 'projects', 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'development' } },
    deploy: { name: 'deploy', path: join(root, 'projects', 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
  };
  const home = await createWorktree(registry.projects.service!.path, homeWs(), 'feature/svc-42', 'development');
  expect(home.success).toBe(true);
  await attachIssueMember('SVC-42', 'deploy');
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('done-member-prs: pan done opens one PR per member', () => {
  it('second PR failure reuses first', async () => {
    await commitIn(homeWs(), 'service.txt');
    await commitIn(memberWs('deploy'), 'deploy.txt');
    forge.failCreate.add('acme/deploy');

    await expect(openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots())).rejects.toThrow(/acme\/deploy/);
    // The service PR was recorded the moment it was created.
    const afterFailure = getMergeSet('SVC-42')!;
    expect(afterFailure.repos.find((r) => r.repoKey === 'service')?.artifactUrl).toBe('https://github.com/acme/service/pull/1');
    expect(afterFailure.repos.find((r) => r.repoKey === 'deploy')?.artifactUrl).toBeUndefined();
    expect(forge.created.map((c) => c.repository)).toEqual(['acme/service']);

    const opened = await openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots());
    expect(forge.created.map((c) => c.repository)).toEqual(['acme/service', 'acme/deploy']);
    expect(opened).toEqual([
      { repoKey: 'service', url: 'https://github.com/acme/service/pull/1', id: '1', created: false },
      { repoKey: 'deploy', url: 'https://github.com/acme/deploy/pull/2', id: '2', created: true },
    ]);
    const recorded = getMergeSet('SVC-42')!;
    expect(recorded.repos.map((r) => [r.repoKey, r.artifactUrl, r.artifactId])).toEqual([
      ['service', 'https://github.com/acme/service/pull/1', '1'],
      ['deploy', 'https://github.com/acme/deploy/pull/2', '2'],
    ]);
    expect(forge.created.map((c) => c.targetBranch)).toEqual(['development', 'main']);
    // Each run marks every PR it opened or reused ready for review.
    expect(ghCalls.filter((args) => args[1] === 'ready').map((args) => args[2])).toEqual([
      'https://github.com/acme/service/pull/1',
      'https://github.com/acme/service/pull/1',
      'https://github.com/acme/deploy/pull/2',
    ]);
  }, 60_000);

  it('links the canonical tracker URL and no closing keyword in every PR body', async () => {
    await commitIn(homeWs(), 'service.txt');
    await commitIn(memberWs('deploy'), 'deploy.txt');

    await openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots());
    expect(forge.created).toHaveLength(2);
    for (const { body } of forge.created) {
      expect(body).toContain('https://github.com/acme/service/issues/42');
      expect(body).not.toMatch(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/i);
      expect(body).not.toMatch(/(^|\s)#42\b/);
    }
  }, 60_000);

  it('neutralizes closing keywords that name an issue', () => {
    const text = withoutClosingKeywords('- [ ] Fixes #7 in deploy\n- [x] closes: acme/deploy#3\n- [ ] Resolves https://github.com/acme/service/issues/42\n- [ ] Fix the login form');
    expect(text).toBe('- [ ] Refs #7 in deploy\n- [x] Refs: acme/deploy#3\n- [ ] Refs https://github.com/acme/service/issues/42\n- [ ] Fix the login form');
  });

  it('refuses a required member with no diff before opening any PR', async () => {
    await commitIn(homeWs(), 'service.txt');

    await expect(openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots())).rejects.toThrow(/member project deploy \(into main\) of SVC-42 has no changes/);
    expect(forge.created).toEqual([]);
    expect(getMergeSet('SVC-42')?.repos.some((r) => r.artifactUrl) ?? false).toBe(false);
  }, 60_000);

  it('refuses an open member PR into another target, and one that differs from the recorded link', async () => {
    await commitIn(homeWs(), 'service.txt');
    await commitIn(memberWs('deploy'), 'deploy.txt');
    forge.prs.set('acme/deploy:feature/svc-42', { url: 'https://github.com/acme/deploy/pull/9', id: '9', target: 'release' });
    await expect(openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots())).rejects.toThrow(/pull\/9 of member deploy targets release, not main/);

    forge.prs.set('acme/deploy:feature/svc-42', { url: 'https://github.com/acme/deploy/pull/9', id: '9', target: 'main' });
    await openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots());
    forge.prs.set('acme/deploy:feature/svc-42', { url: 'https://github.com/acme/deploy/pull/10', id: '10', target: 'main' });
    await expect(openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots())).rejects.toThrow(/deploy links https:\/\/github.com\/acme\/deploy\/pull\/9, but the open PR/);
    expect(getMergeSet('SVC-42')!.repos.find((r) => r.repoKey === 'deploy')?.artifactUrl).toBe('https://github.com/acme/deploy/pull/9');
  }, 60_000);

  it('skips a member whose PR already merged when pan done runs again', async () => {
    await commitIn(homeWs(), 'service.txt');
    await commitIn(memberWs('deploy'), 'deploy.txt');
    await openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots());
    const set = getMergeSet('SVC-42')!;
    upsertMergeSet(withRepoState(set, 'service', { repoMerge: 'merged' }));
    // The service change landed: its branch now equals its target, so it has no diff left.
    await git(homeWs(), 'push', '-q', 'origin', 'HEAD:development');
    await commitIn(memberWs('deploy'), 'deploy-fix.txt');

    const opened = await openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots());
    expect(opened.map((pr) => [pr.repoKey, pr.url, pr.created])).toEqual([
      ['service', 'https://github.com/acme/service/pull/1', false],
      ['deploy', 'https://github.com/acme/deploy/pull/2', false],
    ]);
    expect(forge.created.map((c) => c.repository)).toEqual(['acme/service', 'acme/deploy']);
  }, 60_000);

  it('treats a git failure as an error, not as no changes', async () => {
    await commitIn(homeWs(), 'service.txt');
    await commitIn(memberWs('deploy'), 'deploy.txt');
    await git(memberWs('deploy'), 'remote', 'set-url', 'origin', join(root, 'remotes', 'missing.git'));

    await expect(openOrUpdatePullRequests('SVC-42', homeWs(), memberRoots())).rejects.toThrow(/git fetch origin main failed in member deploy/);
    expect(forge.created).toEqual([]);
  }, 60_000);
});

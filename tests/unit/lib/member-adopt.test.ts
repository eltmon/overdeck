/**
 * PAN-6983: the adopt door turns PRs opened by hand, on their own branches,
 * into members of a spanning issue. Real git repositories (a bare origin per
 * project with `refs/pull/<n>/head`, and a registered clone); the forge read
 * is a fixture. Adoption keeps each PR's branch and head, refuses a diverged
 * local branch, a missing home pick and two PRs for one project with nothing
 * changed, and every member site reads the adopted branch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; workspace?: { default_branch?: string } };

const state = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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
vi.mock('../../../src/lib/overdeck/merge-sync.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isMergeTrainEnabledForProject: () => false,
}));

const { adoptIssueMemberPrs, MemberAdoptError } = await import('../../../src/lib/workspace-manager/member-adopt.js');
type AdoptablePrFacts = import('../../../src/lib/workspace-manager/member-adopt.js').AdoptablePrFacts;
const { readIssueMembersSync, adoptedBranchWorkRefusal, isAdoptedBranch } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { resolveProjectReposForIssue, resolveWorkspaceRepoRoots } = await import('../../../src/lib/project-repos.js');
const { getMergeSet } = await import('../../../src/lib/merge-set.js');
const { spanningMemberRepos } = await import('../../../src/lib/overdeck/spanning-issues.js');
const { rebaseAndPushRepos } = await import('../../../src/lib/rebase-helper.js');

let odb: OverdeckTestDb;
let root: string;
const homeWs = () => join(root, 'service', 'workspaces', 'feature-svc-42');
const memberWs = (key: string) => join(root, 'service', 'workspaces', '.members', key, 'feature-svc-42');
const remote = (key: string) => join(root, 'remotes', `${key}.git`);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

/** Real git, except that a registered clone reports its GitHub origin URL (its real origin is a local bare repo). */
async function doorGit(cwd: string, args: readonly string[]): Promise<string> {
  const key = Object.entries(state.projects).find(([, config]) => config.path === cwd)?.[0];
  if (key && args[0] === 'remote' && args[1] === 'get-url') return `https://github.com/acme/${key}.git`;
  return (await execFileAsync('git', [...args], { cwd, encoding: 'utf8' })).stdout.trim();
}

const prs = new Map<string, AdoptablePrFacts>();

/** A project clone whose origin has `main` and PR `number` on `branch` (also at `refs/pull/<number>/head`). */
async function project(key: string, branch: string, number: number): Promise<void> {
  const seed = join(root, 'seed', key);
  mkdirSync(remote(key), { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remote(key), 'init', '--bare', '-q', '-b', 'main');
  await git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), key);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', 'seed');
  await git(seed, 'remote', 'add', 'origin', remote(key));
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(seed, 'checkout', '-q', '-b', branch);
  writeFileSync(join(seed, 'change.txt'), `${key} change`);
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', `${key} change`);
  await git(seed, 'push', '-q', 'origin', `${branch}:refs/heads/${branch}`, `${branch}:refs/pull/${number}/head`);
  await git(root, 'clone', '-q', remote(key), join(root, key));
  prs.set(`${key}#${number}`, {
    number, url: `https://github.com/acme/${key}/pull/${number}`, state: 'open',
    headRef: branch, headSha: await git(seed, 'rev-parse', 'HEAD'), baseRef: 'main', repository: `acme/${key}`, fromFork: false,
  });
}

function deps(overrides: Record<string, unknown> = {}) {
  return {
    readPr: async (_forge: string, repository: string, number: number) => {
      const facts = prs.get(`${repository.split('/')[1]}#${number}`);
      if (!facts) throw new Error(`no PR #${number} in ${repository}`);
      return facts;
    },
    git: doorGit,
    workAgentRunning: () => false,
    now: () => new Date('2026-12-21T12:00:00.000Z'),
    ...overrides,
  };
}

async function remoteRefs(key: string): Promise<string> {
  return git(remote(key), 'for-each-ref', '--format=%(refname) %(objectname)');
}

beforeEach(async () => {
  odb = setupOverdeckTestDb();
  root = mkdtempSync(join(tmpdir(), 'member-adopt-'));
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  state.projects = {
    service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'main' } },
    deploy: { name: 'deploy', path: join(root, 'deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy', workspace: { default_branch: 'main' } },
    billing: { name: 'billing', path: join(root, 'billing'), issue_prefix: 'BIL', github_repo: 'acme/billing', workspace: { default_branch: 'main' } },
  };
  prs.clear();
  await project('service', 'SVC-42-add-login', 11);
  await project('deploy', 'feature/SVC-42-deploy-login', 22);
  await project('billing', 'svc-42-bill', 33);
  odb.raw().prepare("INSERT OR IGNORE INTO issues (id, stage, updated_at) VALUES (?, 'open', ?)").run('SVC-42', Date.now());
});

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('adoptIssueMemberPrs (PAN-6983)', () => {
  it('adopts PRs on their own branches at their heads, and every member site reads the adopted branch', async () => {
    const before = await Promise.all(['service', 'deploy'].map(remoteRefs));

    const result = await adoptIssueMemberPrs('SVC-42', [{ project: 'deploy', pr: 22 }, { project: 'service', pr: 11 }], { deps: deps() });

    expect(result.members.map((member) => [member.key, member.isHome, member.branch, member.state])).toEqual([
      ['service', true, 'SVC-42-add-login', 'adopted'],
      ['deploy', false, 'feature/SVC-42-deploy-login', 'adopted'],
    ]);
    // The worktrees are on the PRs' own branches at the PRs' heads.
    expect(await git(homeWs(), 'branch', '--show-current')).toBe('SVC-42-add-login');
    expect(await git(homeWs(), 'rev-parse', 'HEAD')).toBe(prs.get('service#11')!.headSha);
    expect(await git(memberWs('deploy'), 'branch', '--show-current')).toBe('feature/SVC-42-deploy-login');
    expect(await git(memberWs('deploy'), 'rev-parse', 'HEAD')).toBe(prs.get('deploy#22')!.headSha);
    // Nothing was pushed, and the door's own fetch refs are gone.
    expect(await Promise.all(['service', 'deploy'].map(remoteRefs))).toEqual(before);
    expect(await git(join(root, 'deploy'), 'for-each-ref', 'refs/overdeck')).toBe('');

    const record = readIssueMembersSync('SVC-42')!;
    expect(record.home).toBe('service');
    expect(record.members.map((entry) => ({ key: entry.key, branch: entry.branch, targetBranch: entry.targetBranch, state: entry.state, adopted: entry.adopted?.number }))).toEqual([
      { key: 'service', branch: 'SVC-42-add-login', targetBranch: 'main', state: 'ready', adopted: 11 },
      { key: 'deploy', branch: 'feature/SVC-42-deploy-login', targetBranch: 'main', state: 'ready', adopted: 22 },
    ]);
    expect(record.members[1]!.baseSha).toBe(await git(remote('deploy'), 'rev-parse', 'main'));

    // memberSourceBranch at the converted sites: repos, workspace roots, merge set rows, the listings.
    const branches = ['SVC-42-add-login', 'feature/SVC-42-deploy-login'];
    expect(resolveProjectReposForIssue('SVC-42')!.map((repo) => repo.sourceBranch)).toEqual(branches);
    expect(resolveWorkspaceRepoRoots('SVC-42', homeWs()).map((root) => [root.dir, root.sourceBranch])).toEqual([[homeWs(), branches[0]], [memberWs('deploy'), branches[1]]]);
    const mergeSet = getMergeSet('SVC-42')!;
    expect(mergeSet.repos.map((repo) => [repo.repoKey, repo.sourceBranch, repo.artifactUrl])).toEqual([
      ['service', branches[0], 'https://github.com/acme/service/pull/11'],
      ['deploy', branches[1], 'https://github.com/acme/deploy/pull/22'],
    ]);
    expect(spanningMemberRepos('SVC-42').map((repo) => repo.issueBranch.branch)).toEqual(branches);

    // No work agent, no rebase, no branch deletion on adopted branches.
    expect(adoptedBranchWorkRefusal('SVC-42')).toBe('SVC-42 tracks adopted PRs on their own branches; Overdeck agents do not work on them.');
    const rebase = await rebaseAndPushRepos(homeWs(), mergeSet);
    expect(rebase.results.map((entry) => [entry.repoKey, entry.outcome, entry.message])).toEqual([
      ['service', 'blocked', 'adopted PR: Overdeck does not rebase it'],
      ['deploy', 'blocked', 'adopted PR: Overdeck does not rebase it'],
    ]);
    expect(isAdoptedBranch('SVC-42', 'feature/SVC-42-deploy-login')).toBe(true);
    expect(isAdoptedBranch('SVC-42', 'feature/svc-42')).toBe(false);
  });

  it('adds members only once the home workspace exists, and a repeat of the same picks changes nothing', async () => {
    await adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }], { deps: deps() });

    const added = await adoptIssueMemberPrs('SVC-42', [{ project: 'billing', pr: 33 }], { deps: deps() });
    expect(added.members.map((member) => [member.key, member.state])).toEqual([['billing', 'adopted']]);
    expect(readIssueMembersSync('SVC-42')!.members.map((entry) => entry.key)).toEqual(['service', 'deploy', 'billing']);

    const repeat = await adoptIssueMemberPrs('SVC-42', [{ project: 'deploy', pr: 22 }, { project: 'billing', pr: 33 }], { deps: deps() });
    expect(repeat.members.map((member) => member.state)).toEqual(['already-adopted', 'already-adopted']);

    await expect(adoptIssueMemberPrs('SVC-42', [{ project: 'deploy', pr: 23 }], { deps: deps() }))
      .rejects.toThrow('it is already a member of SVC-42; adoption never changes an existing member');
  });

  it('refuses a diverged local branch and leaves it, the record and the worktrees unchanged', async () => {
    const checkout = join(root, 'deploy');
    await git(checkout, 'branch', 'feature/SVC-42-deploy-login', 'origin/main');
    await git(checkout, 'checkout', '-q', 'feature/SVC-42-deploy-login');
    writeFileSync(join(checkout, 'local.txt'), 'unpushed');
    await git(checkout, 'add', '.');
    await git(checkout, 'commit', '-q', '-m', 'unpushed work');
    await git(checkout, 'checkout', '-q', 'main');
    const local = await git(checkout, 'rev-parse', 'feature/SVC-42-deploy-login');

    const adopt = adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }], { deps: deps() });
    await expect(adopt).rejects.toBeInstanceOf(MemberAdoptError);
    await expect(adopt).rejects.toThrow(/has commits that are not in PR #22, and they may be unpushed work; it was left unchanged/);

    expect(await git(checkout, 'rev-parse', 'feature/SVC-42-deploy-login')).toBe(local);
    expect(readIssueMembersSync('SVC-42')).toBeNull();
    expect(existsSync(homeWs())).toBe(false);
    expect(await git(join(root, 'service'), 'rev-parse', '--verify', '--quiet', 'refs/heads/SVC-42-add-login').catch(() => null)).toBeNull();
  });

  it('refuses a missing home pick and two PRs for one project with the exact texts, before any forge read', async () => {
    const readPr = vi.fn(deps().readPr);
    await expect(adoptIssueMemberPrs('SVC-42', [{ project: 'deploy', pr: 22 }, { project: 'billing', pr: 33 }], { deps: deps({ readPr }) }))
      .rejects.toThrow("SVC-42's home project service has no PR picked. Overdeck needs the home to deliver a PR: pick the home's PR, or open one in service first.");
    await expect(adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }, { project: 'deploy', pr: 23 }], { deps: deps({ readPr }) }))
      .rejects.toThrow('Pick one PR per project: deploy has #22 and #23.');
    expect(readPr).not.toHaveBeenCalled();
    expect(readIssueMembersSync('SVC-42')).toBeNull();
  });

  it('refuses a fork, a moved head, a closed PR, a lone home PR and a running work agent', async () => {
    const picks = [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }];
    const facts = prs.get('deploy#22')!;
    const withDeploy = (patch: Partial<AdoptablePrFacts>) => deps({
      readPr: async (forge: string, repository: string, number: number) => (repository === 'acme/deploy'
        ? { ...facts, ...patch }
        : deps().readPr(forge, repository, number)),
    });
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: withDeploy({ fromFork: true }) })).rejects.toThrow('comes from a fork');
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: withDeploy({ headSha: 'f'.repeat(40) }) })).rejects.toThrow('the PR moved, so adopt it again');
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: withDeploy({ state: 'closed' }) })).rejects.toThrow('was closed without merging');
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: withDeploy({ repository: 'acme/other' }) })).rejects.toThrow("not deploy's registered repository acme/deploy");
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: withDeploy({ headRef: 'x;rm -rf $HOME' }) })).rejects.toThrow('has characters Overdeck does not pass');
    await expect(adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }], { deps: deps() })).rejects.toThrow('leaves SVC-42 in one project');
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: deps({ workAgentRunning: () => true }) })).rejects.toThrow('a work agent for SVC-42 is running');
    expect(readIssueMembersSync('SVC-42')).toBeNull();
    expect(existsSync(homeWs())).toBe(false);
  });

  it('adopts a merged PR whose branch was deleted on origin, from its pull head ref', async () => {
    await git(remote('deploy'), 'update-ref', '-d', 'refs/heads/feature/SVC-42-deploy-login');
    prs.set('deploy#22', { ...prs.get('deploy#22')!, state: 'merged' });

    const result = await adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }], { deps: deps() });

    expect(result.members.find((member) => member.key === 'deploy')?.pr.state).toBe('merged');
    expect(await git(memberWs('deploy'), 'rev-parse', 'HEAD')).toBe(prs.get('deploy#22')!.headSha);
  });

  it('a dry run reads the PRs and changes nothing', async () => {
    const result = await adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }], { dryRun: true, deps: deps() });
    expect(result.dryRun).toBe(true);
    expect(result.members.map((member) => member.state)).toEqual(['planned', 'planned']);
    expect(readIssueMembersSync('SVC-42')).toBeNull();
    expect(existsSync(homeWs())).toBe(false);
  });
});

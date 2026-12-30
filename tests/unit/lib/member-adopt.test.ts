/**
 * PAN-6983: the adopt door turns PRs opened by hand, on their own branches,
 * into members of a spanning issue. Real git repositories (a bare origin per
 * project with `refs/pull/<n>/head`, and a registered clone); the forge read
 * is a fixture. Adoption keeps each PR's branch and head, refuses a diverged
 * local branch, a missing home pick and two PRs for one project with nothing
 * changed, resumes after a failure part way, and every member site reads the
 * adopted branch. The last test is the integration: three adopted members on
 * branches that are not `feature/<issue>`, merged on their forges outside
 * Overdeck, close the issue exactly once through the out-of-band sweep.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; issues_repo?: string; workspace?: { default_branch?: string } };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  /** `owner/repo:branch` of every PR merged on its forge (the closure test). */
  merged: new Set<string>(),
  lookups: [] as string[],
}));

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
vi.mock('../../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getForgeAdapter: () => ({
    forge: 'github',
    findMergedArtifact: async (input: { sourceBranch: string; repository?: string; targetBranch?: string }) => {
      const key = `${input.repository}:${input.sourceBranch}`;
      state.lookups.push(key);
      if (!state.merged.has(key)) return null;
      const number = { 'acme/service': 11, 'acme/deploy': 22, 'acme/billing': 33 }[input.repository ?? ''] ?? 0;
      return {
        forge: 'github', created: false, url: `https://github.com/${input.repository}/pull/${number}`, id: String(number),
        headSha: 'c'.repeat(40), baseRefName: input.targetBranch, isCrossRepository: false,
      };
    },
  }),
}));
vi.mock('../../../src/lib/overdeck/merge-sync.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isMergeTrainEnabledForProject: () => false,
}));

const { adoptIssueMemberPrs, MemberAdoptError } = await import('../../../src/lib/workspace-manager/member-adopt.js');
type AdoptablePrFacts = import('../../../src/lib/workspace-manager/member-adopt.js').AdoptablePrFacts;
const { issueMembersPath, readIssueMembersSync, adoptedBranchWorkRefusal, isAdoptedBranch } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { resolveProjectReposForIssue, resolveWorkspaceRepoRoots } = await import('../../../src/lib/project-repos.js');
const { getMergeSet } = await import('../../../src/lib/merge-set.js');
const { spanningMemberRepos } = await import('../../../src/lib/overdeck/spanning-issues.js');
const { pushBranches, updateBranches } = await import('../../../src/lib/rebase-helper.js');
const { issueMembersView } = await import('../../../src/dashboard/server/routes/issue-members.js');
const { loadMemberMergeAggregate } = await import('../../../src/lib/overdeck/derived-member-state.js');
const { cleanupClosedIssueWorkspaces } = await import('../../../src/lib/workspaces/closed-issue-workspaces.js');
const { resolveIssueHome, resolveIssueMembers } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { tickOutOfBandMerges, __resetOutOfBandMergeStateForTests } = await import('../../../src/lib/cloister/out-of-band-merge-sweep.js');
const { runSpanningClosure } = await import('../../../src/lib/cloister/member-closure.js');
const { PROJECTS_CONFIG_FILE, saveProjectsConfig } = await import('../../../src/lib/projects.js');
type ProjectConfig = import('../../../src/lib/projects.js').ProjectConfig;
const { issuesRepoStop } = await import('../../../src/lib/projects/issues-repo.js');
const { readTicketsMark } = await import('../../../src/lib/projects/tickets-mark.js');
const { getWorkspaceForIssue } = await import('../../../src/lib/workspaces/resolver.js');
const { readPipelineJournal } = await import('../../../src/lib/cloister/pipeline-journal.js');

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
  state.merged.clear();
  state.lookups = [];
  __resetOutOfBandMergeStateForTests();
  await project('service', 'SVC-42-add-login', 11);
  await project('deploy', 'feature/SVC-42-deploy-login', 22);
  await project('billing', 'svc-42-bill', 33);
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

    // No work agent, no update, no push, no branch deletion on adopted branches.
    expect(adoptedBranchWorkRefusal('SVC-42')).toBe('SVC-42 tracks adopted PRs on their own branches; Overdeck agents do not work on them.');
    const update = await updateBranches(homeWs(), mergeSet);
    const push = await pushBranches(homeWs(), mergeSet, update.results);
    for (const { success, results } of [update, push]) {
      expect(success).toBe(true);
      expect(results.map((entry) => [entry.repoKey, entry.outcome, entry.message])).toEqual([
        ['service', 'blocked', 'adopted PR: Overdeck does not rebase it'],
        ['deploy', 'blocked', 'adopted PR: Overdeck does not rebase it'],
      ]);
    }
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

  it('resumes after a worktree add fails part way: a repeat of the same picks finishes and links every member', async () => {
    let failOnce = true;
    const flaky = async (cwd: string, args: readonly string[]) => {
      if (failOnce && cwd === state.projects.deploy!.path && args[0] === 'worktree' && args[1] === 'add') {
        failOnce = false;
        throw new Error('disk full');
      }
      return doorGit(cwd, args);
    };
    const picks = [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }];
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: deps({ git: flaky }) })).rejects.toThrow('disk full');
    // The home finished and is recorded; deploy is not.
    expect(readIssueMembersSync('SVC-42')!.members.map((entry) => entry.key)).toEqual(['service']);
    expect(existsSync(homeWs())).toBe(true);
    expect(await git(join(root, 'deploy'), 'for-each-ref', 'refs/overdeck')).toBe('');

    const resumed = await adoptIssueMemberPrs('SVC-42', picks, { deps: deps({ git: flaky }) });
    expect(resumed.members.map((member) => [member.key, member.state])).toEqual([['service', 'already-adopted'], ['deploy', 'adopted']]);
    expect(getMergeSet('SVC-42')!.repos.map((repo) => repo.artifactUrl)).toEqual([
      'https://github.com/acme/service/pull/11',
      'https://github.com/acme/deploy/pull/22',
    ]);
    // The home workspace is registered and its journal records the adoption.
    expect(getWorkspaceForIssue('SVC-42')?.path).toBe(homeWs());
    const journaled = readPipelineJournal(homeWs()).filter((entry) => entry.type === 'members.adopted');
    expect(journaled.map((entry) => (entry.data as { members: Array<{ key: string }> }).members.map((member) => member.key))).toEqual([['service', 'deploy']]);
  });

  it('reuses a home worktree an earlier run added but did not record', async () => {
    let failOnce = true;
    const flaky = async (cwd: string, args: readonly string[]) => {
      if (failOnce && cwd === homeWs() && args[0] === 'symbolic-ref') {
        failOnce = false;
        throw new Error('interrupted');
      }
      return doorGit(cwd, args);
    };
    const picks = [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }];
    await expect(adoptIssueMemberPrs('SVC-42', picks, { deps: deps({ git: flaky }) })).rejects.toThrow('interrupted');
    expect(existsSync(homeWs())).toBe(true);
    expect(readIssueMembersSync('SVC-42')).toBeNull();

    const resumed = await adoptIssueMemberPrs('SVC-42', picks, { deps: deps({ git: flaky }) });
    expect(resumed.members.map((member) => [member.key, member.state])).toEqual([['service', 'adopted'], ['deploy', 'adopted']]);
    expect(readIssueMembersSync('SVC-42')!.members.map((entry) => entry.branch)).toEqual(['SVC-42-add-login', 'feature/SVC-42-deploy-login']);
  });

  describe('for a private ticket (PAN-8090)', () => {
    const picks = [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }];
    // The lookup of private projects reads projects.yaml of this Vitest worker's own home.
    const split = (issuesRepo?: string) => {
      const { issues_repo: _old, ...service } = state.projects.service!;
      state.projects.service = issuesRepo ? { ...service, issues_repo: issuesRepo } : service;
      mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
      saveProjectsConfig({ projects: state.projects as Record<string, ProjectConfig> });
    };
    beforeEach(() => split('acme/hidden-tickets'));
    afterEach(() => rmSync(PROJECTS_CONFIG_FILE, { force: true }));
    const writePlan = async (dir: string) => {
      mkdirSync(join(dir, '.pan', 'specs'), { recursive: true });
      writeFileSync(join(dir, '.pan', 'specs', 'plan.json'), '{}');
      return git(dir, 'status', '--porcelain', '-uall');
    };

    it('marks the home it makes and hides plan files in every repository', async () => {
      await adoptIssueMemberPrs('SVC-42', picks, { deps: deps() });
      expect(readTicketsMark(homeWs())?.repository).toBe('acme/hidden-tickets');
      expect(issuesRepoStop('SVC-42')).toBeNull();
      expect(readTicketsMark(memberWs('deploy'))).toBeNull();
      for (const dir of [homeWs(), memberWs('deploy')]) expect(await writePlan(dir)).toBe('');
    });

    it('marks a home that an earlier run added but did not record', async () => {
      await git(join(root, 'service'), 'worktree', 'add', '-q', homeWs(), 'SVC-42-add-login');
      expect(issuesRepoStop('SVC-42')).toContain('older than issues_repo');
      await adoptIssueMemberPrs('SVC-42', picks, { deps: deps() });
      expect(issuesRepoStop('SVC-42')).toBeNull();
    });

    it('gives no mark to a home workspace from before issues_repo', async () => {
      split();
      await adoptIssueMemberPrs('SVC-42', picks, { deps: deps() });
      split('acme/hidden-tickets');
      // Without its record the workspace looks like one that an adoption left part way, except for its row.
      rmSync(issueMembersPath('SVC-42'));
      await adoptIssueMemberPrs('SVC-42', picks, { deps: deps() });
      expect(readTicketsMark(homeWs())).toBeNull();
      expect(issuesRepoStop('SVC-42')).toContain('older than issues_repo');
    });
  });

  it('the GET view, the derived member state and closed-issue cleanup read the adopted branch', async () => {
    await adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }], { deps: deps() });
    const branches = ['SVC-42-add-login', 'feature/SVC-42-deploy-login'];

    const view = await issueMembersView('SVC-42', {
      resolveMembers: resolveIssueMembers, resolveHome: resolveIssueHome, mergeSet: getMergeSet, readHead: async () => null,
    } as never);
    expect(view.members.map((member) => member.branch)).toEqual(branches);

    const asked: string[] = [];
    await loadMemberMergeAggregate('SVC-42', {
      github: async () => [],
      gitlab: async () => [],
      choose: (_rows, branch) => { asked.push(branch); return null; },
    });
    expect(asked).toEqual(branches);

    const isMerged = vi.fn(async () => 'merged' as const);
    const destroy = vi.fn(async () => {});
    await cleanupClosedIssueWorkspaces({
      listProjects: () => [{ key: 'service', config: state.projects.service! }],
      isClosed: async () => true,
      dirSize: async () => 0,
      isTrackerPaused: () => false,
      now: () => new Date(),
      isDirty: async () => false,
      lostWork: async () => null,
      notClosed: async () => null,
      isMerged,
      destroy,
    });
    expect(isMerged.mock.calls.map((call) => (call as unknown[])[2])).toEqual(branches);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('integration: three adopted members merged out of band close the issue exactly once', async () => {
    await adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }, { project: 'billing', pr: 33 }], { deps: deps() });
    let trackerOpen = true;
    const transition = vi.fn(async () => { trackerOpen = false; });
    const closures: boolean[] = [];
    // The sweep's own workspace listing, workspace path and journal: only the tracker and the lifecycle body are stand-ins.
    const tick = () => tickOutOfBandMerges({
      isGitHubTracked: () => true,
      runLifecycle: async (issueId) => { closures.push(await runSpanningClosure(issueId, transition, async () => ({ open: trackerOpen }))); },
      log: () => {},
    });

    // A merged PR from feature/svc-42 does not stand in for an adopted member's PR.
    state.merged.add('acme/service:SVC-42-add-login');
    state.merged.add('acme/deploy:feature/SVC-42-deploy-login');
    state.merged.add('acme/billing:feature/svc-42');
    expect(await tick()).toEqual([]);
    expect(state.lookups).toContain('acme/billing:svc-42-bill');
    expect(state.lookups.some((lookup) => lookup.endsWith(':feature/svc-42'))).toBe(false);
    expect(transition).not.toHaveBeenCalled();

    state.merged.add('acme/billing:svc-42-bill');
    const handed = await tick();
    expect(handed).toHaveLength(1);
    expect(handed[0]).toContain('SVC-42: merged outside Overdeck (Every member PR is merged (3 of 3)');
    expect(closures).toEqual([true]);

    // Later ticks and a racing closure (a webhook for the same merge) never repeat the transition.
    expect(await tick()).toEqual([]);
    expect(await runSpanningClosure('SVC-42', transition, async () => ({ open: trackerOpen }))).toBe(false);
    expect(transition).toHaveBeenCalledTimes(1);
  });

  it('a dry run reads the PRs and changes nothing', async () => {
    const result = await adoptIssueMemberPrs('SVC-42', [{ project: 'service', pr: 11 }, { project: 'deploy', pr: 22 }], { dryRun: true, deps: deps() });
    expect(result.dryRun).toBe(true);
    expect(result.members.map((member) => member.state)).toEqual(['planned', 'planned']);
    expect(readIssueMembersSync('SVC-42')).toBeNull();
    expect(existsSync(homeWs())).toBe(false);
  });
});

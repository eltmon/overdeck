/**
 * PAN-6944 teardown-members: a spanning issue's worktrees are torn down only
 * when every member's own PR is proven merged and every worktree is clean, with
 * no commit outside its merged PR. Member worktrees go first, each through its
 * own registered clone, the home last; a failure keeps every worktree not yet
 * removed, and a retry skips the ones already gone. The membership record and
 * the merge set outlive the teardown.
 *
 * Real git: a bare remote per project, a registered clone of each, the home
 * worktree and the deploy member worktree. Each clone's origin then names its
 * GitHub repository (the member origin check), with `pushInsteadOf` sending
 * the reaper's branch delete to the bare remote. The forge, the server's
 * reviewed heads, tmux, Herdr, Docker and the reaper's own merge verifier are
 * stubbed; the membership record and the merge set are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string; workspace?: { default_branch?: string } };
type Artifact = { url: string; id: string; headSha: string; baseRefName: string };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  /** Merged PR per `owner/repo`; absent means no merged PR. */
  merged: {} as Record<string, Artifact>,
}));

const docker = vi.hoisted(() => ({
  teardownByName: vi.fn(async () => ({ networkRemoved: true })),
  stop: vi.fn(async () => ({ steps: [] as string[] })),
}));

// PAN-7304: asked once more right before the deletion.
vi.mock('../../src/lib/cloister/issue-closed.js', async (original) => ({
  ...(await original<object>()), confirmClosedForRemoval: async () => null,
}));
vi.mock('../../src/lib/projects.js', () => ({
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

vi.mock('../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/forge.js')>()),
  getForgeAdapter: (forge: string) => ({
    forge,
    findMergedArtifact: async (input: { repository?: string; targetBranch?: string }) => {
      const artifact = state.merged[input.repository ?? ''];
      if (!artifact || artifact.baseRefName !== input.targetBranch) return null;
      return { forge: 'github', created: false, ...artifact };
    },
  }),
}));

vi.mock('../../src/lib/cloister/reviewed-heads-record.js', () => ({ reviewedHeadsForMerge: async () => ({ heads: {} }) }));

// The reaper's own verifier asks GitHub and `ls-remote`s each member, so the reaper gets its success
// for a spanning issue (checked against the real verifier below); the gate re-proves every member itself.
vi.mock('../../src/lib/lifecycle/verify-merged.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/lifecycle/verify-merged.js')>()),
  verifyBranchMergedImpl: async () => ({ step: 'close-out:verify-merged', success: true, skipped: false, details: [], spanning: true }),
}));

vi.mock('../../src/lib/tmux.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../src/lib/tmux.js')>()),
    listSessionNames: () => Effect.succeed([]),
    sessionExists: () => Effect.succeed(false),
  };
});

vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));

vi.mock('../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/terminal-backends/launch.js')>()),
  closeIssuePanes: async () => [],
}));

vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/workspace-manager/docker.js')>()),
  teardownWorkspaceDockerByName: docker.teardownByName,
  stopWorkspaceDocker: docker.stop,
  getContainersReferencingWorkspacePath: async () => [],
}));

vi.mock('../../src/lib/cloister/advisory-followup-patrol.js', () => ({ flushAdvisoryFollowupsBeforeReap: async () => {} }));

const { reapIssueResidue } = await import('../../src/lib/cloister/reap-issue-residue.js');
const { removeFinishedFolders, RemovalMemory } = await import('../../src/lib/cloister/finished-folder-removal.js');
const { collectClosedIssueWorkspaces } = await import('../../src/lib/workspaces/closed-issue-workspaces.js');
const { issueRecordsFolder } = await import('../../src/lib/workspaces/kept-records.js');
const { removeWorkspace } = await import('../../src/lib/workspace-manager/remove.js');
const { teardownWorkspace } = await import('../../src/lib/lifecycle/teardown-workspace.js');
const { Effect } = await import('effect');
const { checkSpanningTeardown, removeMemberWorktrees } = await import('../../src/lib/workspace-manager/member-teardown.js');
const { getMergeSet, upsertMergeSet } = await import('../../src/lib/merge-set.js');
const { issueMembersPath, resolveIssueMembers } = await import('../../src/lib/workspace-manager/issue-members.js');

const ISSUE = 'SVC-42';
const BRANCH = 'feature/svc-42';
const PR = { service: 'https://github.com/acme/service/pull/7', deploy: 'https://github.com/acme/deploy/pull/9', library: 'https://github.com/acme/library/pull/3' } as const;
const TARGET = { service: 'development', deploy: 'main', library: 'main' } as const;
type Key = keyof typeof TARGET;

let root: string;
let odb: OverdeckTestDb;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

const clone = (key: Key) => join(root, 'projects', key);
const remote = (key: Key) => join(root, 'remotes', `${key}.git`);
const homeWs = () => join(clone('service'), 'workspaces', 'feature-svc-42');
const memberWs = (key: Key) => join(clone('service'), 'workspaces', '.members', key, 'feature-svc-42');
const worktreeOf = (key: Key) => (key === 'service' ? homeWs() : memberWs(key));

async function makeProject(key: Key): Promise<void> {
  const seed = join(root, 'seed', key);
  mkdirSync(remote(key), { recursive: true });
  mkdirSync(seed, { recursive: true });
  await git(remote(key), 'init', '--bare', '-q', '-b', TARGET[key]);
  await git(seed, 'init', '-q', '-b', TARGET[key]);
  writeFileSync(join(seed, 'README.md'), `${key}\n`);
  writeFileSync(join(seed, '.gitignore'), '.tmp/\n');
  await git(seed, 'add', 'README.md', '.gitignore');
  await git(seed, 'commit', '-q', '-m', `seed ${key}`);
  await git(seed, 'remote', 'add', 'origin', remote(key));
  await git(seed, 'push', '-q', 'origin', TARGET[key]);
  await git(join(root, 'projects'), 'clone', '-q', remote(key), clone(key));
}

/** The issue's worktree in `key`'s clone, with one commit pushed to the feature branch; returns its head. */
async function addWorktree(key: Key): Promise<string> {
  const dir = worktreeOf(key);
  mkdirSync(dirname(dir), { recursive: true });
  await git(clone(key), 'worktree', 'add', '-q', '-b', BRANCH, dir, `origin/${TARGET[key]}`);
  writeFileSync(join(dir, `${key}.txt`), `${key} change\n`);
  await git(dir, 'add', `${key}.txt`);
  await git(dir, 'commit', '-q', '-m', `${key} change`);
  await git(dir, 'push', '-q', 'origin', BRANCH);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Each clone's origin names its GitHub repository; pushes still reach the bare remote. */
async function pointOriginsAtGitHub(keys: Key[]): Promise<void> {
  for (const key of keys) {
    const url = `https://github.com/acme/${key}.git`;
    await git(clone(key), 'remote', 'set-url', 'origin', url);
    await git(clone(key), 'config', `url.${remote(key)}.pushInsteadOf`, url);
  }
}

function writeRecord(keys: Key[], heads: Record<string, string>): void {
  const path = issueMembersPath(ISSUE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    issue: ISSUE,
    home: 'service',
    members: keys.map((key) => ({
      key, repository: `github:acme/${key}`, defaultBranch: TARGET[key], baseSha: heads[`${key}-base`], targetBranch: TARGET[key], state: 'ready',
    })),
  }));
}

function seedMergeSet(keys: Key[]): void {
  const now = new Date().toISOString();
  upsertMergeSet({
    issueId: ISSUE,
    projectKey: 'service',
    projectPath: clone('service'),
    workspaceType: 'monorepo',
    layout: 'members',
    status: 'merging',
    createdAt: now,
    updatedAt: now,
    repos: keys.map((key, mergeOrder) => ({
      repoKey: key, repoPath: clone(key), forge: 'github' as const, sourceBranch: BRANCH, targetBranch: TARGET[key],
      artifactUrl: PR[key], artifactId: PR[key].split('/').pop(), repoReview: 'passed' as const, repoTests: 'passed' as const,
      rebaseStatus: 'passed' as const, repoVerification: 'passed' as const, repoMerge: 'pending' as const, mergeOrder, required: true,
    })),
  });
}

function merge(key: Key, headSha: string): void {
  state.merged[`acme/${key}`] = { url: PR[key], id: PR[key].split('/').pop()!, headSha, baseRefName: TARGET[key] };
}

/** Sets up the issue across `keys` (home first), each member's PR merged at its worktree's head. */
async function setUp(keys: Key[]): Promise<Record<string, string>> {
  const heads: Record<string, string> = {};
  for (const key of keys) {
    heads[`${key}-base`] = await git(clone(key), 'rev-parse', `origin/${TARGET[key]}`);
    heads[key] = await addWorktree(key);
  }
  await pointOriginsAtGitHub(keys);
  writeRecord(keys, heads);
  seedMergeSet(keys);
  for (const key of keys) merge(key, heads[key]!);
  return heads;
}

async function listedWorktrees(key: Key): Promise<string[]> {
  return (await git(clone(key), 'worktree', 'list', '--porcelain'))
    .split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'member-teardown-'));
  mkdirSync(join(root, 'projects'), { recursive: true });
  odb = setupOverdeckTestDb();
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_TERMINAL_PROMPT: '0' })) vi.stubEnv(name, value);
  state.merged = {};
  docker.teardownByName.mockClear();
  docker.stop.mockClear();
  for (const key of ['service', 'deploy', 'library'] as const) await makeProject(key);
  state.projects = {
    service: { name: 'service', path: clone('service'), issue_prefix: 'SVC', github_repo: 'acme/service', workspace: { default_branch: 'development' } },
    deploy: { name: 'deploy', path: clone('deploy'), issue_prefix: 'DEP', github_repo: 'acme/deploy' },
    library: { name: 'library', path: clone('library'), issue_prefix: 'LIB', github_repo: 'acme/library' },
  };
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('member teardown (PAN-6944 teardown-members)', () => {
  it('the close-out verifier marks a spanning success so the reaper runs the member gate', async () => {
    await setUp(['service', 'deploy']);
    const actual = await vi.importActual<typeof import('../../src/lib/lifecycle/verify-merged.js')>('../../src/lib/lifecycle/verify-merged.js');

    expect(await actual.verifyBranchMergedImpl({ issueId: ISSUE, projectPath: clone('service') })).toMatchObject({ success: true, spanning: true });
    delete state.merged['acme/deploy'];
    expect((await actual.verifyBranchMergedImpl({ issueId: ISSUE, projectPath: clone('service') })).spanning).toBeUndefined();
  }, 60_000);

  it('the reaper\'s branch-covered verification marks a spanning success too', async () => {
    await setUp(['service', 'deploy']);
    // Each PR landed as a fast-forward of its target. Only the verifier reads origin here, so let it reach the bare remotes.
    for (const key of ['service', 'deploy'] as const) {
      await git(worktreeOf(key), 'push', '-q', 'origin', `HEAD:${TARGET[key]}`);
      await git(clone(key), 'config', `url.${remote(key)}.insteadOf`, `https://github.com/acme/${key}.git`);
      await git(clone(key), 'fetch', '-q', 'origin');
    }
    const actual = await vi.importActual<typeof import('../../src/lib/lifecycle/verify-merged.js')>('../../src/lib/lifecycle/verify-merged.js');

    const verdict = await actual.verifyBranchMergedImpl({ issueId: ISSUE, projectPath: clone('service') }, { requireBranchCovered: true });

    expect({ success: verdict.success, spanning: verdict.spanning, error: verdict.error }).toEqual({ success: true, spanning: true, error: undefined });
  }, 60_000);

  it('pipeline files the gate tolerates do not strand the home', async () => {
    await setUp(['service', 'deploy']);
    mkdirSync(join(memberWs('deploy'), '.pan', 'test'), { recursive: true });
    writeFileSync(join(memberWs('deploy'), '.pan', 'test', 'result.json'), '{}\n');

    const actions = await reapIssueResidue(clone('service'), ISSUE);

    expect(actions).toContain(`removed member deploy worktree ${memberWs('deploy')}`);
    expect(actions).toContain(`removed workspace ${homeWs()}`);
    expect(await listedWorktrees('deploy')).toEqual([clone('deploy')]);
  }, 60_000);

  it('teardownWorkspace keeps a dirty sibling, its workspace, volumes and branches', async () => {
    await setUp(['service', 'deploy']);
    writeFileSync(join(memberWs('deploy'), 'notes.txt'), 'not committed\n');

    const steps = await Effect.runPromise(teardownWorkspace({ issueId: ISSUE, projectPath: clone('service') }, { deleteBranches: true }));

    expect(steps.find((step) => step.step === 'teardown:members')).toMatchObject({ success: false });
    expect(steps.find((step) => step.step === 'teardown:members')?.error).toMatch(/^Kept the workspace and every member worktree: uncommitted changes in member deploy/);
    expect(steps.some((step) => step.step === 'teardown:branches' || step.step === 'teardown:worktree')).toBe(false);
    expect(docker.stop).not.toHaveBeenCalled();
    expect(existsSync(homeWs())).toBe(true);
    expect(existsSync(join(memberWs('deploy'), 'notes.txt'))).toBe(true);
    expect(await git(clone('service'), 'branch', '--list', BRANCH)).toContain(BRANCH);
  }, 60_000);

  it('teardownWorkspace removes a clean member before the home', async () => {
    await setUp(['service', 'deploy']);

    const steps = await Effect.runPromise(teardownWorkspace({ issueId: ISSUE, projectPath: clone('service') }));

    const names = steps.map((step) => step.step);
    expect(steps.find((step) => step.step === 'teardown:members')).toMatchObject({ success: true, details: [`removed member deploy worktree ${memberWs('deploy')}`] });
    expect(names.indexOf('teardown:members')).toBeLessThan(names.indexOf('teardown:worktree'));
    expect(existsSync(homeWs())).toBe(false);
    expect(await listedWorktrees('deploy')).toEqual([clone('deploy')]);
    expect(await listedWorktrees('service')).toEqual([clone('service')]);
  }, 60_000);

  describe('the removal 3 days after the close (PAN-7991)', () => {
    const reasons: string[] = [];
    const pass = () => removeFinishedFolders({
      closedIssues: () => collectClosedIssueWorkspaces({ dirSize: async () => null, issueStates: async () => new Map([[ISSUE, 'closed']]) }),
      readIssue: async () => ({ state: 'closed', closedAt: new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString() }),
      commitsLost: async () => null, use: async () => null, announce: async () => true, removeNetwork: async () => undefined,
      report: async (_id, _path, reason) => { reasons.push(reason); }, memory: new RemovalMemory(),
    });
    beforeEach(() => { reasons.length = 0; });

    it('removes a member and the home, and keeps the pictures of both', async () => {
      await setUp(['service', 'deploy']);
      for (const key of ['service', 'deploy'] as const) {
        mkdirSync(join(worktreeOf(key), '.tmp'));
        writeFileSync(join(worktreeOf(key), '.tmp', `${key}.png`), key);
      }
      expect(await pass()).toEqual([`removed ${homeWs()}`]);
      expect(reasons).toEqual([]);
      expect(existsSync(memberWs('deploy'))).toBe(false);
      for (const key of ['service', 'deploy'] as const) expect(await listedWorktrees(key)).toEqual([clone(key)]);
      const kept = issueRecordsFolder(ISSUE, homeWs());
      expect(existsSync(join(kept, '.tmp', 'service.png'))).toBe(true);
      expect(existsSync(join(kept, '.members', 'deploy', '.tmp', 'deploy.png'))).toBe(true);
    }, 60_000);

    it.each<[string, () => void, string]>([
      ['a change in the member', () => writeFileSync(join(memberWs('deploy'), 'notes.txt'), 'x'), 'uncommitted changes in member deploy'],
      ['a member that is not merged', () => { delete state.merged['acme/deploy']; }, '1 of 2 member PRs merged'],
    ])('keeps every worktree with %s', async (_what, given, reason) => {
      await setUp(['service', 'deploy']);
      given();
      await pass();
      expect(reasons).toEqual([expect.stringContaining(reason)]);
      expect(existsSync(homeWs()) && existsSync(memberWs('deploy'))).toBe(true);
    }, 60_000);
  });

  it('early tracker close preserves dirty sibling', async () => {
    await setUp(['service', 'deploy']);
    writeFileSync(join(memberWs('deploy'), 'notes.txt'), 'not committed\n');

    const actions = await reapIssueResidue(clone('service'), ISSUE);

    expect(actions.join('\n')).toMatch(/skipped disk reap for SVC-42 — work kept \(uncommitted changes in member deploy .*notes\.txt\)/);
    expect(existsSync(homeWs())).toBe(true);
    expect(existsSync(join(memberWs('deploy'), 'notes.txt'))).toBe(true);
    expect(await listedWorktrees('service')).toContain(homeWs());
    expect(await listedWorktrees('deploy')).toContain(memberWs('deploy'));
    // Volumes are kept with the worktrees.
    expect(docker.teardownByName).toHaveBeenCalledWith('svc-42', { wipeVolumes: false });
  }, 60_000);

  it('clean but unmerged member keeps both worktrees', async () => {
    await setUp(['service', 'deploy']);
    delete state.merged['acme/deploy'];

    const actions = await reapIssueResidue(clone('service'), ISSUE);

    expect(actions.join('\n')).toContain('1 of 2 member PRs merged');
    expect(existsSync(homeWs())).toBe(true);
    expect(existsSync(memberWs('deploy'))).toBe(true);
    expect(docker.teardownByName).toHaveBeenCalledWith('svc-42', { wipeVolumes: false });
  }, 60_000);

  it('commit outside the merged PR keeps both worktrees', async () => {
    const heads = await setUp(['service', 'deploy']);
    // Committed and pushed after the merge: the feature branch holds it, the merged PR does not.
    writeFileSync(join(memberWs('deploy'), 'late.txt'), 'late\n');
    await git(memberWs('deploy'), 'add', 'late.txt');
    await git(memberWs('deploy'), 'commit', '-q', '-m', 'late');
    await git(memberWs('deploy'), 'push', '-q', 'origin', BRANCH);

    const gate = await checkSpanningTeardown(ISSUE, homeWs());

    expect(gate.kind).toBe('refused');
    expect(gate.kind === 'refused' && gate.reason).toContain(`member deploy (${memberWs('deploy')}) holds 1 commit(s) outside its merged PR (head ${heads.deploy!.slice(0, 12)})`);
    const actions = await reapIssueResidue(clone('service'), ISSUE);
    expect(actions.join('\n')).toContain('outside its merged PR');
    expect(existsSync(homeWs())).toBe(true);
    expect(existsSync(memberWs('deploy'))).toBe(true);
  }, 60_000);

  it('a planning note committed after the merge keeps no worktree (PAN-8279)', async () => {
    await setUp(['service', 'deploy']);
    const commitLate = async (file: string) => {
      mkdirSync(dirname(join(memberWs('deploy'), file)), { recursive: true });
      writeFileSync(join(memberWs('deploy'), file), 'late\n');
      await git(memberWs('deploy'), 'add', file);
      await git(memberWs('deploy'), 'commit', '-q', '-m', `late ${file}`);
      return git(memberWs('deploy'), 'rev-parse', 'HEAD');
    };
    await commitLate('.pan/drafts/SVC-42.md');
    expect((await checkSpanningTeardown(ISSUE, homeWs())).kind).toBe('ready');

    // Each commit is judged by itself, and only the one that needs a review is named.
    const code = await commitLate('late.txt');
    const gate = await checkSpanningTeardown(ISSUE, homeWs());
    expect(gate.kind === 'refused' && gate.reason).toContain('holds 1 commit(s) outside its merged PR');
    expect(gate.kind === 'refused' && gate.reason).toContain(code.slice(0, 12));
  }, 60_000);

  it('clean teardown leaves no stale worktree entries', async () => {
    await setUp(['service', 'deploy']);
    // Another issue's worktree beside deploy's: the teardown must not remove the shared folder.
    const sibling = join(clone('service'), 'workspaces', '.members', 'deploy', 'feature-svc-77');
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, 'keep.txt'), 'other issue\n');

    const actions = await reapIssueResidue(clone('service'), ISSUE);

    const memberAt = actions.indexOf(`removed member deploy worktree ${memberWs('deploy')}`);
    const homeAt = actions.indexOf(`removed workspace ${homeWs()}`);
    expect(memberAt).toBeGreaterThanOrEqual(0);
    expect(homeAt).toBeGreaterThan(memberAt);
    expect(existsSync(memberWs('deploy'))).toBe(false);
    expect(existsSync(homeWs())).toBe(false);
    expect(await listedWorktrees('deploy')).toEqual([clone('deploy')]);
    expect(await listedWorktrees('service')).toEqual([clone('service')]);
    expect(existsSync(join(sibling, 'keep.txt'))).toBe(true);
    expect(existsSync(join(clone('deploy'), '.git'))).toBe(true);
    expect(existsSync(join(clone('service'), '.git'))).toBe(true);
    expect(docker.teardownByName).toHaveBeenCalledWith('svc-42', { wipeVolumes: 'caches' });

    // The member identities and PR links outlive the teardown.
    expect(resolveIssueMembers(ISSUE)?.map((member) => [member.key, member.entry.repository, member.entry.targetBranch])).toEqual([
      ['service', 'github:acme/service', 'development'],
      ['deploy', 'github:acme/deploy', 'main'],
    ]);
    expect(getMergeSet(ISSUE)?.repos.map((repo) => [repo.repoKey, repo.artifactUrl])).toEqual([
      ['service', PR.service],
      ['deploy', PR.deploy],
    ]);
  }, 60_000);

  it('a failed member removal keeps the rest, and a retry finishes once', async () => {
    await setUp(['service', 'deploy', 'library']);
    // A locked worktree refuses `git worktree remove`.
    await git(clone('library'), 'worktree', 'lock', memberWs('library'));

    const first = await reapIssueResidue(clone('service'), ISSUE);

    expect(first).toContain(`removed member deploy worktree ${memberWs('deploy')}`);
    expect(first.join('\n')).toMatch(new RegExp(`kept workspace ${homeWs()} — could not remove member library worktree`));
    expect(existsSync(memberWs('deploy'))).toBe(false);
    expect(existsSync(memberWs('library'))).toBe(true);
    expect(existsSync(homeWs())).toBe(true);

    await git(clone('library'), 'worktree', 'unlock', memberWs('library'));
    const retry = await reapIssueResidue(clone('service'), ISSUE);

    expect(retry.some((line) => line.includes('member deploy'))).toBe(false);
    expect(retry).toContain(`removed member library worktree ${memberWs('library')}`);
    expect(retry).toContain(`removed workspace ${homeWs()}`);
    for (const key of ['service', 'deploy', 'library'] as const) expect(await listedWorktrees(key)).toEqual([clone(key)]);
  }, 90_000);

  it('a stale member entry is pruned on retry', async () => {
    await setUp(['service', 'deploy']);
    rmSync(memberWs('deploy'), { recursive: true, force: true });

    const removal = await removeMemberWorktrees([{ key: 'deploy', dir: memberWs('deploy'), projectPath: clone('deploy') }]);

    expect(removal).toEqual({ actions: [`pruned the stale entry of member deploy worktree ${memberWs('deploy')}`] });
    expect(await listedWorktrees('deploy')).toEqual([clone('deploy')]);
  }, 60_000);

  it('removeWorkspace refuses a dirty sibling before Docker and removes a clean issue member first', async () => {
    await setUp(['service', 'deploy']);
    const projectConfig = { name: 'service', path: clone('service') } as Parameters<typeof removeWorkspace>[0]['projectConfig'];
    writeFileSync(join(memberWs('deploy'), 'notes.txt'), 'not committed\n');

    const refused = await removeWorkspace({ projectConfig, featureName: 'svc-42' });

    expect(refused.success).toBe(false);
    expect(refused.errors[0]).toMatch(/^Kept the workspace and every member worktree: uncommitted changes in member deploy/);
    expect(docker.stop).not.toHaveBeenCalled();
    expect(existsSync(homeWs())).toBe(true);
    expect(existsSync(memberWs('deploy'))).toBe(true);

    rmSync(join(memberWs('deploy'), 'notes.txt'));
    const removed = await removeWorkspace({ projectConfig, featureName: 'svc-42' });

    expect(removed.errors).toEqual([]);
    expect(removed.steps.indexOf(`removed member deploy worktree ${memberWs('deploy')}`)).toBeLessThan(removed.steps.indexOf('Removed worktree'));
    expect(existsSync(homeWs())).toBe(false);
    expect(await listedWorktrees('deploy')).toEqual([clone('deploy')]);
    expect(await listedWorktrees('service')).toEqual([clone('service')]);
  }, 60_000);
});

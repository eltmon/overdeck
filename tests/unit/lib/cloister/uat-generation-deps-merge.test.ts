/**
 * PAN-5269: assembly must always cut a new batch head commit.
 *
 * A feature that already contains the base used to fast-forward, so the uat
 * branch pointed at the feature's existing head and GitHub ran no `uat/**`
 * push CI for it. Real git against a temp origin, no mocks.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPolyrepoCleanupGit,
  buildUatGenerationCleanupGit,
  buildUatGenerationGitDeps,
} from '../../../../src/lib/cloister/uat-generation-deps.js';
import { existsSync } from 'node:fs';
import type { ResolvedProjectRepo } from '../../../../src/lib/project-repos.js';

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd })).stdout.trim();

/**
 * Repo-local GIT_* variables (`git rev-parse --local-env-vars`). Inherited from
 * a hook or a parent git, they would point every fixture git call, and the
 * adapter's own, at the outer repository instead of the temp one.
 */
const REPO_LOCAL_GIT_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
];

let root = '';
let project = '';
let savedGitEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  // Scrubbed for the whole fixture lifetime: setup, the adapter calls, teardown.
  savedGitEnv = Object.fromEntries(REPO_LOCAL_GIT_ENV.map((name) => [name, process.env[name]]));
  for (const name of REPO_LOCAL_GIT_ENV) delete process.env[name];
  root = mkdtempSync(join(tmpdir(), 'pan-5269-'));
  const origin = join(root, 'origin.git');
  project = join(root, 'project');
  await execFileAsync('git', ['init', '--bare', '-b', 'main', origin]);
  await execFileAsync('git', ['init', '-b', 'main', project]);
  await git(project, 'config', 'user.name', 'Test');
  await git(project, 'config', 'user.email', 'test@example.com');
  await git(project, 'config', 'commit.gpgsign', 'false');
  await git(project, 'remote', 'add', 'origin', origin);
  writeFileSync(join(project, 'a.txt'), 'a\n');
  await git(project, 'add', 'a.txt');
  await git(project, 'commit', '-m', 'base');
  await git(project, 'push', 'origin', 'main');
  // The feature branches off the current main, so it already contains the base.
  await git(project, 'switch', '-c', 'feature/pan-1');
  writeFileSync(join(project, 'b.txt'), 'b\n');
  await git(project, 'add', 'b.txt');
  await git(project, 'commit', '-m', 'feature');
  await git(project, 'push', 'origin', 'feature/pan-1');
  await git(project, 'switch', 'main');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('batch assembly merge (PAN-5269)', () => {
  it('cuts a new merge commit even when the feature already contains the base', async () => {
    const deps = buildUatGenerationGitDeps(project);
    const base = await deps.fetchMain();
    const worktree = join(project, 'workspaces', 'uat-pan-train-test-1114');
    await deps.createWorktree('uat/pan-train-test-1114', worktree);

    await expect(deps.mergeBranch('feature/pan-1')).resolves.toEqual({ ok: true });

    const featureHead = await git(project, 'rev-parse', 'origin/feature/pan-1');
    const batchHead = await git(worktree, 'rev-parse', 'HEAD');
    expect(batchHead).not.toBe(featureHead);
    // Two parents: the base it was cut from, then the feature.
    expect((await git(worktree, 'rev-list', '--parents', '-n', '1', 'HEAD')).split(' ').slice(1)).toEqual([base, featureHead]);
  });
});

describe('batch assembly merge of a pinned reviewed head (PAN-5786)', () => {
  it('merges the pinned commit, not the commit the branch moved to after it', async () => {
    const reviewed = await git(project, 'rev-parse', 'feature/pan-1');
    // The work agent pushes again after the approval.
    await git(project, 'switch', 'feature/pan-1');
    writeFileSync(join(project, 'c.txt'), 'unreviewed\n');
    await git(project, 'add', 'c.txt');
    await git(project, 'commit', '-m', 'pushed after approval');
    await git(project, 'push', 'origin', 'feature/pan-1');
    await git(project, 'switch', 'main');
    const deps = buildUatGenerationGitDeps(project);
    const base = await deps.fetchMain();
    const worktree = join(project, 'workspaces', 'uat-pan-train-test-1201');
    await deps.createWorktree('uat/pan-train-test-1201', worktree);

    await expect(deps.mergeBranch('feature/pan-1', reviewed)).resolves.toEqual({ ok: true });

    expect((await git(worktree, 'rev-list', '--parents', '-n', '1', 'HEAD')).split(' ').slice(1)).toEqual([base, reviewed]);
    expect(await git(worktree, 'ls-files')).not.toContain('c.txt');
  });

  it('refuses a pin that is not a commit SHA', async () => {
    const deps = buildUatGenerationGitDeps(project);
    await deps.fetchMain();
    await deps.createWorktree('uat/pan-train-test-1202', join(project, 'workspaces', 'uat-pan-train-test-1202'));

    await expect(deps.mergeBranch('feature/pan-1', 'origin/feature/pan-1')).resolves.toEqual({ ok: false, conflict: false, reason: expect.stringContaining('not a commit SHA') });
  });
});

// PAN-5966: cleanup steps against real git. Only "already gone" is success; any
// other failure must reject, so cleanup leaves cleanedAt unset and retries.
describe('UAT cleanup git (PAN-5966)', () => {
  const remoteHas = async (branch: string) => (await git(project, 'ls-remote', '--heads', 'origin', branch)) !== '';
  const localHas = async (branch: string) => (await git(project, 'branch', '--list', branch)) !== '';

  it('deletes a uat branch locally and on origin', async () => {
    await git(project, 'branch', 'uat/pan-x-1', 'main');
    await git(project, 'push', 'origin', 'uat/pan-x-1');

    await buildUatGenerationCleanupGit(project).deleteBranch('uat/pan-x-1');

    expect(await localHas('uat/pan-x-1')).toBe(false);
    expect(await remoteHas('uat/pan-x-1')).toBe(false);
  });

  it('treats a branch already gone locally and on origin as cleaned', async () => {
    await expect(buildUatGenerationCleanupGit(project).deleteBranch('uat/never-built-1')).resolves.toBeUndefined();
  });

  it('rejects when origin cannot be reached, so the branch is retried', async () => {
    await git(project, 'branch', 'uat/pan-x-1', 'main');
    await git(project, 'remote', 'set-url', 'origin', join(root, 'gone.git'));

    await expect(buildUatGenerationCleanupGit(project).deleteBranch('uat/pan-x-1')).rejects.toThrow('git push origin --delete uat/pan-x-1 failed');
  });

  it('cleans an unrecorded leftover worktree that still has the branch checked out', async () => {
    // A failed polyrepo assembly: the fe worktree exists with the generation
    // branch checked out, but the generation never recorded fe.
    const wrapper = join(root, 'workspaces', 'uat-pan-x-1');
    await git(project, 'worktree', 'add', '-b', 'uat/pan-x-1', join(wrapper, 'fe'), 'main');
    const repos = [{ repoKey: 'fe', repoPath: project, required: true }] as unknown as ResolvedProjectRepo[];

    await buildPolyrepoCleanupGit(repos, root).removeGenerationResidue({ name: 'uat/pan-x-1', worktreePath: wrapper }, []);

    expect(await localHas('uat/pan-x-1')).toBe(false);
    expect(existsSync(wrapper)).toBe(false);
  });
});

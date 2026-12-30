/**
 * PAN-6855: merges, rebases and `git merge-tree` of an agent's branch, in a git dir and work tree that
 * only Overdeck can write.
 *
 * When both sides of a merge moved a submodule, git opens the submodule's repository: the one at its path
 * in the work tree, else `<git dir>/modules/<name>`. An agent can make either in its workspace, and git
 * fetches what that repository lacks with the upload-pack command its config names. Turning on-demand
 * fetches off stops that, but also stops a merge in a partial clone from getting its missing files, and
 * any check for a submodule can be outrun.
 *
 * So host code never merges in a workspace. It makes a git dir and an empty work tree under
 * `<OVERDECK_HOME>/host-git/private`, outside every folder an isolated agent can write, on a commit id it
 * read once. They share the repository's objects and refs, and no submodule repository can exist there.
 * Git has the settings there that it has in the workspace, folder-conditional ones included
 * (`withResolvedConfig`). The git dir is no worktree record, so `git worktree list` does not show it. The result is a commit, and
 * the workspace moves to it with `moveWorkspace`.
 *
 * A submodule both sides moved is therefore always a conflict, also where git could have fast-forwarded it.
 */
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { hostGitRoot, registeredCommonDir, withResolvedConfig } from './host-git-dir.js';
import { fetchAgain } from './fetch-again.js';
import { folderStaysLocal } from '../projects/stays-local.js';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
/** Filling a large work tree, with the fetches a partial clone needs. */
const CHECKOUT_TIMEOUT_MS = 5 * 60_000;
/** A folder this old belongs to a process that died; no merge runs this long. */
const STALE_MS = 24 * 60 * 60_000;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The workspace repository a merge is for. `env`: its trusted git environment (`trustedGitEnv`); git discovers the repository when unset. */
export interface WorkspaceRepository {
  readonly dir: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PrivateWorktree {
  /** The commit it was made on; HEAD until a merge or rebase moves it. */
  readonly head: string;
  /** The work tree; empty until `checkout`. */
  readonly dir: string;
  /** The environment every git command in `dir` must run with. */
  readonly env: NodeJS.ProcessEnv;
  /** Fetch `branch` from origin and return the commit it is at there, whatever the repository's refs say. */
  fetch(branch: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string>;
  /** Fill the work tree with `head`'s files. Needed for `git merge` and `git rebase`, not for `git merge-tree`. */
  checkout(options?: { signal?: AbortSignal }): Promise<void>;
}

async function removeStale(root: string): Promise<void> {
  for (const name of await readdir(root).catch(() => [])) {
    const info = await stat(join(root, name)).catch(() => null);
    if (info && Date.now() - info.mtimeMs > STALE_MS) await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Run `fn` with a private worktree of `workspace`'s repository at the commit `head` (a full id), and delete it afterwards. */
export async function withPrivateWorktree<T>(
  workspace: WorkspaceRepository,
  head: string,
  fn: (tree: PrivateWorktree) => Promise<T>,
): Promise<T> {
  if (!SHA.test(head)) throw new Error(`${head.slice(0, 80)} is not a full commit id`);
  const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-path', 'info/sparse-checkout'], {
    cwd: workspace.dir, encoding: 'utf8', ...(workspace.env ? { env: workspace.env } : {}),
  });
  const [gitCommonDir = '', sparsePatterns = ''] = stdout.split('\n');
  const commonDir = await realpath(await registeredCommonDir(gitCommonDir));
  const root = join(hostGitRoot(), 'private');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await removeStale(root);
  const folder = await realpath(await mkdtemp(join(root, 'tree-')));
  try {
    const gitDir = join(folder, 'git');
    const dir = join(folder, 'tree');
    await Promise.all([mkdir(gitDir), mkdir(dir)]);
    await Promise.all([
      writeFile(join(gitDir, 'HEAD'), `${head}\n`),
      writeFile(join(gitDir, 'commondir'), `${commonDir}\n`),
    ]);
    // A sparse workspace gets a sparse tree: the settings are in its environment, the patterns in this file.
    await mkdir(join(gitDir, 'info'));
    // git-config-write-ok: a file copy into the private git dir, no git command
    await copyFile(resolve(workspace.dir, sparsePatterns), join(gitDir, 'info', 'sparse-checkout')).catch(() => undefined);

    // The switch tells an agent's `git` shim that this is pan's own git (`launcher-git-guard.ts`).
    const env: NodeJS.ProcessEnv = {
      ...await withResolvedConfig(workspace.dir, workspace.env ?? process.env, commonDir),
      GIT_DIR: gitDir, GIT_WORK_TREE: dir, OVERDECK_PAN_GIT_OP: '1',
    };
    delete env.GIT_INDEX_FILE;
    const git = async (args: string[], timeout: number, signal?: AbortSignal): Promise<string> =>
      (await execFileAsync('git', args, { cwd: dir, env, encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout, ...(signal ? { signal } : {}) })).stdout.trim();
    return await fn({
      head,
      dir,
      env,
      fetch: async (branch, options = {}) => {
        // PAN-8021: this git dir is outside the folders Git's own block (`stays-local-block.ts`) names.
        if (folderStaysLocal(workspace.dir)) throw new Error(`push_policy is never for ${workspace.dir}: this project stays on this computer, so nothing fetches origin/${branch}`);
        await fetchAgain(() => git(['fetch', 'origin', branch], options.timeoutMs ?? 60_000, options.signal));
        return git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], 10_000, options.signal);
      },
      checkout: async (options = {}) => {
        await git(['reset', '--quiet', '--hard'], CHECKOUT_TIMEOUT_MS, options.signal);
      },
    });
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The commit a workspace repository is at. */
export async function readHead({ dir, env }: WorkspaceRepository): Promise<string> {
  return (await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: dir, encoding: 'utf8', timeout: 10_000, ...(env ? { env } : {}) })).stdout.trim();
}

/** The commit of the local branch `branch` in a workspace repository. */
export async function localBranchCommit({ dir, env }: WorkspaceRepository, branch: string): Promise<string> {
  return (await execFileAsync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`], { cwd: dir, encoding: 'utf8', timeout: 10_000, ...(env ? { env } : {}) })).stdout.trim();
}

/**
 * The environment for `git merge-tree` in a private tree. The work tree is empty, so git is told to read
 * `.gitattributes` (`merge=union`) from the tree's commit. Git before 2.41 ignores the variable and reads
 * only the top-level file.
 */
export function mergeTreeEnv(tree: PrivateWorktree): NodeJS.ProcessEnv {
  return { ...tree.env, GIT_ATTR_SOURCE: tree.head };
}

export type PrivateMerge =
  | { readonly kind: 'up-to-date' }
  | { readonly kind: 'merged'; /** The result; `head` descends from the workspace's head. */ readonly head: string; readonly stdout: string; readonly stderr: string }
  /** `files` is empty when git failed for another reason than a conflict. */
  | { readonly kind: 'failed'; readonly files: string[]; readonly stdout: string; readonly stderr: string };

/** Merge the commit `theirs` into a new private tree. Fills the tree, unless its head already holds `theirs`. */
export async function mergeInPrivateWorktree(
  tree: PrivateWorktree,
  theirs: string,
  options: { message: string; noFastForward?: boolean; timeoutMs?: number },
): Promise<PrivateMerge> {
  const run = (args: string[], timeout = 30_000) => execFileAsync('git', args, { cwd: tree.dir, env: tree.env, encoding: 'utf8', timeout, maxBuffer: MAX_BUFFER });
  const contained = await run(['merge-base', '--is-ancestor', theirs, tree.head]).then(() => true, (error: { code?: unknown }) => {
    if (error.code === 1) return false;
    throw error;
  });
  if (contained) return { kind: 'up-to-date' };
  await tree.checkout();
  try {
    const { stdout, stderr } = await run(['merge', ...(options.noFastForward ? ['--no-ff'] : []), '-m', options.message, theirs], options.timeoutMs ?? 120_000);
    return { kind: 'merged', head: await readHead(tree), stdout, stderr };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const files = await run(['diff', '--name-only', '--diff-filter=U', '-z']).then(({ stdout }) => stdout.split('\0').filter(Boolean), () => []);
    return { kind: 'failed', files, stdout: failure.stdout ?? '', stderr: failure.stderr || (failure.message ?? '') };
  }
}

/**
 * Move a workspace from the commit `from` to `to`, a commit made in a private tree. Uncommitted changes in
 * files the move does not touch stay. Refuses, changing nothing, when the workspace is not at `from`, when
 * a merge is in progress, or when the move would overwrite an uncommitted change.
 *
 * The files move first (`read-tree`, which refuses as `git reset --keep` does), then HEAD, and only if it is
 * still at `from`: a commit the agent makes meanwhile is kept, and the files go back. Not `git merge
 * --ff-only` or `git reset --keep`: the first obeys settings (`--squash`, `merge.autoStash`) under which it
 * succeeds without doing this, and the second drops such a commit. It opens no submodule.
 */
export async function moveWorkspace(workspace: WorkspaceRepository, from: string, to: string): Promise<void> {
  const run = (...args: string[]) => execFileAsync('git', args, {
    cwd: workspace.dir, encoding: 'utf8', timeout: CHECKOUT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, ...(workspace.env ? { env: workspace.env } : {}),
  });
  const files = (here: string, there: string) => run('read-tree', '-m', '-u', '--no-recurse-submodules', here, there);
  const moved = async () => new Error(`the workspace moved from ${from.slice(0, 12)} to ${(await readHead(workspace)).slice(0, 12)} meanwhile; nothing was changed, try again`);
  if (await readHead(workspace) !== from) throw await moved();
  if (await run('rev-parse', '--quiet', '--verify', 'MERGE_HEAD').then(() => true, () => false)) {
    throw new Error('a merge is in progress in the workspace; commit it or run git merge --abort');
  }
  // `read-tree` trusts the index's file times; this exits 1 when a file differs, which is no error here.
  await run('update-index', '-q', '--refresh').catch(() => undefined);
  await files(from, to);
  try {
    await run('update-ref', '-m', `overdeck: move to ${to.slice(0, 12)}`, 'HEAD', to, from);
  } catch (error) {
    await files(to, from);
    throw await readHead(workspace) === from ? error : await moved();
  }
}

/**
 * `git merge --no-ff <branch>` in the workspace, for a local branch: in a private tree at the workspace's
 * head, then the workspace moves to the result. Throws like a failed git command, with its output as
 * `stdout` and `stderr`, and leaves the workspace as it was.
 */
export async function mergeBranchIntoWorkspace(workspace: WorkspaceRepository, branch: string): Promise<{ stdout: string; stderr: string }> {
  const read = async (...args: string[]) =>
    (await execFileAsync('git', args, { cwd: workspace.dir, encoding: 'utf8', timeout: 30_000, ...(workspace.env ? { env: workspace.env } : {}) })).stdout.trim();
  const head = await readHead(workspace);
  const theirs = await read('rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  const into = await read('branch', '--show-current');
  return withPrivateWorktree(workspace, head, async (tree) => {
    const merge = await mergeInPrivateWorktree(tree, theirs, { message: `Merge branch '${branch}'${into ? ` into ${into}` : ''}`, noFastForward: true });
    if (merge.kind === 'up-to-date') return { stdout: 'Already up to date.\n', stderr: '' };
    if (merge.kind === 'failed') throw Object.assign(new Error(`git merge ${branch} failed`), { stdout: merge.stdout, stderr: merge.stderr });
    await moveWorkspace(workspace, head, merge.head);
    return { stdout: merge.stdout, stderr: merge.stderr };
  });
}

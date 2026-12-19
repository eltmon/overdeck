/**
 * PAN-6747: a repository nested in a workspace repository keeps its own config out of host git.
 *
 * When the index holds a gitlink whose path has a `.git`, git enters that repository with its own
 * `.git` (`GIT_DIR` is cleared for the child), so a `filter.<x>.clean` command the agent configured
 * there runs on the host. `SUBMODULE_GUARD_ENTRIES` (`git-repo-exec-guard.ts`) stops `git status`,
 * `git diff` and `git fetch`, but not `git add -A`, and an `ignore` setting in the agent's
 * `.gitmodules` outranks it (probed with git 2.43.0). So `trustedGitEnv` refuses a nested repository
 * at a path where the registered checkout has no submodule, and the pre-sync commit, conversation
 * snapshots, vault captures and edit workspaces leave nested repositories out of `git add`
 * (`nestedRepositoryExcludes`, PAN-6845).
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

import { parseGitlinks } from '../cloister/bookkeeping-paths.js';

/** Runs `git <args>` in the repository and resolves its stdout. */
export type NestedRepoGit = (args: readonly string[]) => Promise<string>;

/** A workspace repository holds a nested repository host git must not enter. */
export class NestedRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NestedRepositoryError';
  }
}

/** A setting other than these lets git enter the submodule; a quoted or commented value is refused too. */
const UNSAFE_IGNORE_SETTING = /(?:^|\])\s*ignore\s*=(?!\s*(?:all|dirty)\s*$)/im;

async function gitlinkPaths(git: NestedRepoGit): Promise<string[]> {
  return [...parseGitlinks(await git(['ls-files', '-s', '-z'])).keys()];
}

/** The index's gitlink paths that hold a `.git`. A path that is not UTF-8 cannot be looked up, so it counts as one. */
async function populatedGitlinks(dir: string, git: NestedRepoGit): Promise<string[]> {
  const populated: string[] = [];
  for (const path of await gitlinkPaths(git)) {
    if (path.includes('\uFFFD') || await lstat(join(dir, path, '.git')).then(() => true, () => false)) populated.push(path);
  }
  return populated;
}

/**
 * Whether the repository at `dir` holds a nested one at a gitlink path (a registered submodule).
 * Throws `NestedRepositoryError` when host git in `dir` could run a nested repository's config: a
 * gitlink path holds a `.git` and the registered checkout has no submodule there, or `.gitmodules`
 * (the file, else the copy in the index or HEAD, as git reads it) sets an `ignore` that outranks the
 * guard. The registered checkout's submodules come from its index (`sourceGit`), which the agent
 * cannot write, never from its files: a monorepo workspace lies inside the registered checkout.
 */
export async function assertNoUntrustedNestedRepository(dir: string, git: NestedRepoGit, sourceGit: NestedRepoGit): Promise<boolean> {
  const populated = await populatedGitlinks(dir, git);
  if (populated.length === 0) return false;
  const registered = new Set(await gitlinkPaths(sourceGit));
  for (const path of populated) {
    if (path.includes('\uFFFD') || !registered.has(path)) {
      throw new NestedRepositoryError(`it holds a nested git repository at ${path}, whose own config could run commands on the host, and the project's registered checkout has no submodule there. Remove it, or empty it with \`git submodule deinit\` if it is a submodule this branch adds`);
    }
  }
  const copies = await Promise.all([
    readFile(join(dir, '.gitmodules'), 'utf8').catch(() => ''),
    git(['show', ':.gitmodules']).catch(() => ''),
    git(['show', 'HEAD:.gitmodules']).catch(() => ''),
  ]);
  if (copies.some((text) => UNSAFE_IGNORE_SETTING.test(text))) {
    throw new NestedRepositoryError('its .gitmodules sets ignore to a value other than all or dirty, which lets host git run a submodule\'s own config. Remove that setting (in the commit too)');
  }
  return true;
}

/**
 * PAN-6850: the initialized submodules of the checkout at `dir`. Host git does not look inside one, so a
 * caller about to delete `dir` cannot tell whether it holds uncommitted work, and must keep it.
 */
export async function initializedSubmodules(dir: string, git: NestedRepoGit): Promise<string[]> {
  return populatedGitlinks(dir, git);
}

/** The largest index or untracked listing a caller's git runner should accept from `nestedRepositoryPaths`. */
export const NESTED_LIST_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Every nested repository under `dir`, relative to it: gitlinks that hold a repository, untracked ones,
 * and ones that replaced a tracked file. One that .gitignore covers is left out, as `git add` does.
 */
export async function nestedRepositoryPaths(dir: string, git: NestedRepoGit): Promise<string[]> {
  // git lists an untracked nested repository as `<path>/`, and every other untracked file by its own path.
  const untracked = (await git(['ls-files', '-o', '--exclude-standard', '-z'])).split('\0')
    .filter((path) => path.endsWith('/'))
    .map((path) => path.slice(0, -1));
  // `ls-files -o` omits a path the index holds. One replaced by a repository is listed here, as type-changed, or as
  // deleted while that repository has no commit.
  const replaced: string[] = [];
  for (const path of (await git(['diff-files', '--ignore-submodules=all', '--relative', '--name-only', '--diff-filter=TD', '-z'])).split('\0')) {
    if (path && await lstat(join(dir, path, '.git')).then(() => true, () => false)) replaced.push(path);
  }
  return [...await populatedGitlinks(dir, git), ...untracked, ...replaced];
}

/**
 * The paths on disk that git's output `path` can name under `dir`, as bytes. A name that is not UTF-8
 * reaches us with U+FFFD in place of the lost bytes, so it is matched against the folder's real names.
 */
async function pathsOnDisk(dir: string, path: string): Promise<Buffer[]> {
  let found: Buffer[] = [Buffer.from(dir)];
  for (const name of path.split('/')) {
    const next: Buffer[] = [];
    for (const parent of found) {
      const names = name.includes('\uFFFD')
        ? (await readdir(parent, { encoding: 'buffer' }).catch(() => [])).filter((entry) => entry.toString('utf8') === name)
        : [Buffer.from(name)];
      for (const entry of names) next.push(Buffer.concat([parent, Buffer.from('/'), entry]));
    }
    found = next;
  }
  return found;
}

/**
 * PAN-6850: the directories under `dir` that hold tracked files and are also repositories of their own.
 * git lists such a repository nowhere: the directory is not untracked and its files are not replaced.
 * `git add` stages the files and does not enter it, so only a caller about to delete `dir` needs this.
 */
export async function trackedDirectoryRepositories(dir: string, git: NestedRepoGit): Promise<string[]> {
  const directories = new Set<string>();
  for (const path of (await git(['ls-files', '-z'])).split('\0')) {
    for (let parent = posix.dirname(path); parent !== '.' && !directories.has(parent); parent = posix.dirname(parent)) directories.add(parent);
  }
  const found: string[] = [];
  for (const path of directories) {
    for (const onDisk of await pathsOnDisk(dir, path)) {
      if (await lstat(Buffer.concat([onDisk, Buffer.from('/.git')])).then(() => true, () => false)) found.push(path);
    }
  }
  return found;
}

/**
 * Pathspecs that keep every nested repository out of `git add -A` run in `dir`: gitlinks that hold a
 * repository (so a moved submodule pointer is not staged) and untracked ones (so none becomes a
 * gitlink). `git` must read the index that `git add` writes. The paths are relative to `dir`, as git
 * lists them, so `dir` may be a folder below the top of the repository. Throws
 * `NestedRepositoryError` for a path that is not UTF-8: no pathspec built from it would match.
 */
export async function nestedRepositoryExcludes(dir: string, git: NestedRepoGit): Promise<string[]> {
  const paths = await nestedRepositoryPaths(dir, git);
  const unnameable = paths.find((path) => path.includes('\uFFFD'));
  if (unnameable !== undefined) {
    throw new NestedRepositoryError(`it holds a nested git repository at ${unnameable}, a path that is not UTF-8, so git cannot be kept out of it`);
  }
  return paths.map((path) => `:(exclude,literal)${path}`);
}

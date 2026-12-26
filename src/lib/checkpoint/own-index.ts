/**
 * A snapshot's temporary index, made from the worktree's own index (PAN-7276).
 *
 * A new index from `git read-tree HEAD` holds no file times, so `git add -A` reads and hashes every file of
 * the folder, and a message waits for that. The worktree's own index has the times. Its copy, reset to HEAD,
 * lists exactly what a new index lists, so staged changes and conflicts are gone, but an entry that equals
 * HEAD keeps the times of its file, and `git add -A` reads only the files that changed.
 *
 * Only the copy is ever written. The original is not even opened by git.
 */
import { copyFile, lstat, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { findFolderToplevel, gitEnvForFolder } from '../git/folder-git.js';
import { readGitDirs } from '../git/git-dir-fs.js';

/** For every git that writes a temporary index: a split one would leave its shared part in the git dir. */
export const WHOLE_INDEX = ['-c', 'core.splitIndex=false'] as const;

/** The id of an empty file, in a SHA-1 and a SHA-256 repository. */
const EMPTY_FILE = /^. \d+ (?:e69de29bb2d1d6434b8b29ae775ad8c2e48c5391|473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813) /;

const logged = new Set<string>();

/** One line per folder and reason: a folder keeps its marks, and a snapshot is taken for every message. */
function logOldWay(cwd: string, reason: string, detail = ''): void {
  const key = `${cwd}\0${reason}`;
  if (logged.has(key)) return;
  logged.add(key);
  console.warn(`[checkpoint] A snapshot of ${cwd} reads every file: ${reason}${detail}`);
}

async function ownGitDir(cwd: string): Promise<string | null> {
  const pinned = await gitEnvForFolder(cwd);
  if (pinned?.GIT_DIR) return pinned.GIT_DIR;
  const top = await findFolderToplevel(cwd);
  return top === null ? null : (await readGitDirs(top))?.gitDir ?? null;
}

/**
 * Copies the index file at `from` to `to`; false when there is no plain file. An agent may be able to write
 * there, and reading a pipe would never end.
 *
 * git reads a file whose time is not before the index's own, because it can have changed since at the same size.
 * A copy with a later time than the original would hide such an edit. `utimes` rounds, so the copy gets the start
 * of the original's second.
 */
export async function copyIndex(from: string, to: string): Promise<boolean> {
  const info = await lstat(from).catch(() => null);
  if (!info?.isFile()) return false;
  await copyFile(from, to);
  const second = Math.floor(info.mtimeMs / 1000);
  await utimes(to, second, second);
  return true;
}

/**
 * Makes `tempIndex` list what HEAD holds, with the file times of the index of the worktree `cwd` is in. `git`
 * must run in `cwd` on `tempIndex`, with pathspec magic on. False when the caller has to start from a new index: `tempIndex` can then
 * hold anything.
 */
export async function seedFromOwnIndex(cwd: string, tempIndex: string, git: (args: string[], input?: string) => Promise<string>): Promise<boolean> {
  try {
    const gitDir = await ownGitDir(cwd);
    if (gitDir === null) return false; // no repository: the caller's git says so
    if (!(await copyIndex(join(gitDir, 'index'), tempIndex))) {
      logOldWay(cwd, 'its worktree has no index file');
      return false;
    }
    await git([...WHOLE_INDEX, '-c', 'core.fsmonitor=false', 'read-tree', '--reset', '--no-recurse-submodules', 'HEAD']);
    // `<mark> <mode> <id> <stage>\t<path>`, for the whole repository. The reset keeps the marks of an entry that equals
    // HEAD, and `git add` does not look at a marked file. `h` or `s`: assume-unchanged; `S`: skip-worktree.
    const entries = (await git(['ls-files', '-v', '-s', '-z', '--full-name', '--', ':/'])).split('\0').filter(Boolean);
    if (entries.some((entry) => /^[a-zS]/.test(entry))) {
      logOldWay(cwd, 'some files are marked assume-unchanged or skip-worktree');
      return false;
    }
    // The mark of `git add -N` is not in the list, and `git write-tree` leaves a marked file out. Such an entry has the
    // id of an empty file, so it can equal HEAD only for one. A new entry for each of those has no mark.
    const empty = entries.filter((entry) => EMPTY_FILE.test(entry)).map((entry) => entry.slice(2));
    if (empty.some((entry) => entry.includes('\uFFFD'))) {
      logOldWay(cwd, 'an empty file has a name that is not UTF-8');
      return false;
    }
    if (empty.length > 0) await git([...WHOLE_INDEX, 'update-index', '-z', '--index-info'], `${empty.join('\0')}\0`);
    return true;
  } catch (error) {
    logOldWay(cwd, 'its own index could not be used', `: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

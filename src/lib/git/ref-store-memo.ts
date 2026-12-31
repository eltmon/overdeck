/**
 * Keep what git said about a repository's branches until a branch moved (PAN-5972).
 *
 * The dashboard asks the same questions about each repository's issue branches every few seconds, and each
 * question starts one to six gits. The answers depend on the refs alone. Git changes a loose ref by renaming
 * a lock file into the ref's folder, so the folder's mtime moves with every change; `packed-refs` and
 * reftable's `tables.list` are replaced the same way. A few `stat` calls therefore tell whether to ask again.
 *
 * The stamp covers HEAD, the refs directly under `refs/heads` and `refs/remotes/origin`, and those under
 * `feature/`, `bypass/` and `strike/` in both, at any depth (`feature/a/b`), and the tags directly under
 * `refs/tags`. A question about any other ref must not be kept here, except with `everyOriginBranch`, which
 * covers all of `refs/remotes/origin`, at any depth (PAN-8314).
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { readGitDirs } from './git-dir-fs.js';

/** Asked again after this long whatever the stamp says. */
export const REF_ANSWER_MAX_AGE_MS = 60 * 60_000;
/** A second change in the same clock tick could leave a stamp as it was, so a ref store that changed this recently is asked again. */
const REF_STORE_SETTLE_MS = 2_000;

const BRANCH_ROOTS = ['refs/heads', 'refs/remotes/origin'];
const ISSUE_BRANCH_FOLDERS = BRANCH_ROOTS.flatMap((base) => [`${base}/feature`, `${base}/bypass`, `${base}/strike`]);
const STAMPED = [...BRANCH_ROOTS, 'refs/tags', 'packed-refs', 'reftable/tables.list'];
/** Some questions name a commit, so their number grows; the oldest answer goes first. */
const ANSWERS_KEPT_MAX = 1_000;

interface Stamp {
  text: string;
  /** When the entry, or the newest of several, changed. */
  changedAt: number;
}

async function stampOf(path: string): Promise<Stamp | null> {
  const info = await stat(path, { bigint: true }).catch(() => null);
  return info && { text: `${info.ino}:${info.size}:${info.mtimeNs}`, changedAt: Number(info.mtimeMs) };
}

/** The folders in a branch folder, by its path. A folder that comes or goes changes the mtime of the one it is in. */
const subfolders = new Map<string, { stamp: string; names: string[] }>();

/** The stamps of a branch folder and of every folder below it. */
async function stampFolderTree(path: string): Promise<Array<Stamp | null>> {
  const own = await stampOf(path);
  if (!own) return [null];
  let known = subfolders.get(path);
  if (known?.stamp !== own.text) {
    const names = (await readdir(path, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    known = { stamp: own.text, names };
    if (Date.now() - own.changedAt >= REF_STORE_SETTLE_MS) subfolders.set(path, known);
    else subfolders.delete(path);
  }
  return [own, ...(await Promise.all(known.names.map((name) => stampFolderTree(join(path, name))))).flat()];
}

/** The state of the ref store of the checkout at `repoPath`, or null when it has no readable `.git`. */
async function readRefStoreStamp(repoPath: string, folders: readonly string[]): Promise<Stamp | null> {
  const dirs = await readGitDirs(repoPath);
  if (!dirs) return null;
  const stamps = (await Promise.all([
    stampOf(join(dirs.gitDir, 'HEAD')).then((stamp) => [stamp]),
    ...STAMPED.map(async (entry) => [await stampOf(join(dirs.commonDir, entry))]),
    ...folders.map((folder) => stampFolderTree(join(dirs.commonDir, folder))),
  ])).flat();
  return {
    text: stamps.map((stamp) => stamp?.text ?? '-').join(' '),
    changedAt: Math.max(0, ...stamps.map((stamp) => stamp?.changedAt ?? 0)),
  };
}

export interface RefStoreMemo<T> {
  /** The kept answer for the checkout and `question` while no branch moved, else `load()`'s. Callers share it: do not change it. */
  (repoPath: string, question: string, load: () => Promise<T>): Promise<T>;
  clear(): void;
}

/** `keep` says which answers may be kept (default: all). A rejected load is never kept. */
export function createRefStoreMemo<T>({ keep = () => true, everyOriginBranch = false }: { keep?: (value: T) => boolean; everyOriginBranch?: boolean } = {}): RefStoreMemo<T> {
  const folders = everyOriginBranch ? [...ISSUE_BRANCH_FOLDERS.filter((folder) => folder.startsWith('refs/heads/')), 'refs/remotes/origin'] : ISSUE_BRANCH_FOLDERS;
  const answers = new Map<string, { stamp: string; at: number; value: T }>();
  const memo = async (repoPath: string, question: string, load: () => Promise<T>): Promise<T> => {
    // Taken before the load: a change during it gives the next caller another stamp.
    const stamp = await readRefStoreStamp(repoPath, folders);
    if (!stamp) return load();
    const key = `${repoPath}\0${question}`;
    const at = Date.now();
    const known = answers.get(key);
    if (known?.stamp === stamp.text && at - known.at < REF_ANSWER_MAX_AGE_MS) return known.value;
    const value = await load();
    answers.delete(key);
    if (keep(value) && at - stamp.changedAt >= REF_STORE_SETTLE_MS) {
      answers.set(key, { stamp: stamp.text, at, value });
      if (answers.size > ANSWERS_KEPT_MAX) answers.delete(answers.keys().next().value!);
    }
    return value;
  };
  memo.clear = (): void => answers.clear();
  return memo;
}

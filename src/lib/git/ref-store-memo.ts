/**
 * Keep what git said about a repository's branches until a branch moved (PAN-5972).
 *
 * The dashboard asks the same questions about each repository's issue branches every few seconds, and each
 * question starts one to six gits. The answers depend on the refs alone. Git changes a loose ref by renaming
 * a lock file into the ref's folder, so the folder's mtime moves with every change; `packed-refs` and
 * reftable's `tables.list` are replaced the same way. A few `stat` calls therefore tell whether to ask again.
 *
 * The stamp covers HEAD, the refs directly under `refs/heads` and `refs/remotes/origin`, and those directly
 * under `feature/`, `bypass/` and `strike/` in both. A question about any other ref must not be kept here.
 * A pattern such as `refs/heads/feature/*` matches no deeper name (`feature/a/b`), so those folders tell all.
 * A prefix such as `refs/heads/feature/` does match one, in a folder that is not watched: such a question
 * takes a short `maxAgeMs`.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { readGitDirs } from './git-dir-fs.js';

/** Asked again after this long whatever the stamp says, for a question the watched folders answer in full. */
export const REF_ANSWER_MAX_AGE_MS = 60 * 60_000;
/** A second change in the same clock tick could leave a stamp as it was, so a ref store that changed this recently is asked again. */
const REF_STORE_SETTLE_MS = 2_000;

const ISSUE_BRANCH_FOLDERS = ['refs/heads', 'refs/remotes/origin']
  .flatMap((base) => [base, `${base}/feature`, `${base}/bypass`, `${base}/strike`]);
const STAMPED = [...ISSUE_BRANCH_FOLDERS, 'packed-refs', 'reftable/tables.list'];

interface RefStoreStamp {
  text: string;
  /** When the newest stamped entry changed. */
  changedAt: number;
}

/** The state of the ref store of the checkout at `repoPath`, or null when it has no readable `.git`. */
async function readRefStoreStamp(repoPath: string): Promise<RefStoreStamp | null> {
  const dirs = await readGitDirs(repoPath);
  if (!dirs) return null;
  let changedAt = 0;
  const parts = await Promise.all([join(dirs.gitDir, 'HEAD'), ...STAMPED.map((entry) => join(dirs.commonDir, entry))].map(async (path) => {
    const info = await stat(path, { bigint: true }).catch(() => null);
    if (!info) return '-';
    changedAt = Math.max(changedAt, Number(info.mtimeMs));
    return `${info.ino}:${info.size}:${info.mtimeNs}`;
  }));
  return { text: parts.join(' '), changedAt };
}

export interface RefStoreMemo<T> {
  /** The kept answer for the checkout and `question` while no branch moved, else `load()`'s. Callers share it: do not change it. */
  (repoPath: string, question: string, load: () => Promise<T>): Promise<T>;
  clear(): void;
}

/** `keep` says which answers may be kept (default: all). A rejected load is never kept. */
export function createRefStoreMemo<T>({ keep = () => true, maxAgeMs = REF_ANSWER_MAX_AGE_MS }: { keep?: (value: T) => boolean; maxAgeMs?: number } = {}): RefStoreMemo<T> {
  const answers = new Map<string, { stamp: string; at: number; value: T }>();
  const memo = async (repoPath: string, question: string, load: () => Promise<T>): Promise<T> => {
    // Taken before the load: a change during it gives the next caller another stamp.
    const stamp = await readRefStoreStamp(repoPath);
    if (!stamp) return load();
    const key = `${repoPath}\0${question}`;
    const at = Date.now();
    const known = answers.get(key);
    if (known?.stamp === stamp.text && at - known.at < maxAgeMs) return known.value;
    const value = await load();
    if (keep(value) && at - stamp.changedAt >= REF_STORE_SETTLE_MS) answers.set(key, { stamp: stamp.text, at, value });
    else answers.delete(key);
    return value;
  };
  memo.clear = (): void => answers.clear();
  return memo;
}

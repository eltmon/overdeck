/**
 * Whether a working tree changed since its last checkpoint, for one `git status` (PAN-5972).
 *
 * A checkpoint starts eleven gits, and the listing and diff after it up to four more. The dashboard takes one
 * whenever an agent's activity changes, and nearly all of them recorded the files of the one before. The stamp
 * is HEAD, git's list of changed files, and the inode, size and times of each file on it: git lists every file
 * that differs from HEAD, and a further edit of a listed one changes its ctime.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { readRepoState, readRepoStateAtOnce } from '../overdeck/conversation-change-repo-state.js';

/** Above this many changed files a checkpoint is taken without asking. */
export const STAMPED_FILES_MAX = 2_000;

/** The paths in `git status --porcelain=v2 -z` output without its header records. */
function changedPaths(status: string): string[] {
  const records = status.split('\0').filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    // `1 XY sub mH mI mW hH hI path`; `2 … X<score> path` with the old path as the next record; `u … h1 h2 h3 path`; `? path`.
    const fieldsBefore = { 1: 8, 2: 9, u: 10, '?': 1 }[record[0]!];
    if (fieldsBefore === undefined) continue;
    paths.push(record.split(' ').slice(fieldsBefore).join(' '));
    if (record[0] === '2') i += 1;
  }
  return paths;
}

/**
 * The state of the working tree at `toplevel` now, or null when it cannot be told: then take the checkpoint.
 * `atOnce` when somebody waits for the answer; otherwise the `git status` takes its turn behind the background limit.
 */
export async function workingTreeStamp(toplevel: string, { atOnce = false }: { atOnce?: boolean } = {}): Promise<string | null> {
  const { head, status } = await (atOnce ? readRepoStateAtOnce(toplevel) : readRepoState(toplevel, { notBefore: Date.now() }));
  // A failed status reads as no HEAD. U+FFFD stands for bytes that are not UTF-8, so the file cannot be found by that name.
  if (!head || status.includes('\uFFFD')) return null;
  const paths = changedPaths(status);
  if (paths.length > STAMPED_FILES_MAX) return null;
  const files: string[] = [];
  for (let i = 0; i < paths.length; i += 64) {
    files.push(...await Promise.all(paths.slice(i, i + 64).map(async (path) => {
      const info = await lstat(join(toplevel, path), { bigint: true }).catch(() => null);
      return info ? `${info.ino}:${info.size}:${info.mode}:${info.mtimeNs}:${info.ctimeNs}` : 'gone';
    })));
  }
  return [head, status, ...files].join('\0');
}

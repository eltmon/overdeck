/**
 * `git worktree list --porcelain` for the board, kept while no worktree changed (PAN-5972).
 *
 * Each board read asks it once per project with an open PR on an issue branch. Git writes a worktree's branch
 * to `worktrees/<name>/HEAD` by rename, and adds or removes `<name>` itself, so the stamps of those files tell
 * whether to ask again. A worktree whose folder was deleted changes none of them (git then lists it as
 * prunable), so an answer lasts a minute at most.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { backgroundExecFile } from '../background-exec.js';
import { resolveGitCommonDir } from './git-dir-fs.js';

export const WORKTREE_LIST_MAX_AGE_MS = 60_000;
/** A second change in the same clock tick could leave a stamp as it was. */
const SETTLE_MS = 2_000;

const lists = new Map<string, { stamp: string; at: number; stdout: string }>();

async function worktreesStamp(repoPath: string): Promise<{ text: string; changedAt: number }> {
  const commonDir = await resolveGitCommonDir(repoPath);
  const folder = join(commonDir, 'worktrees');
  const names = (await readdir(folder).catch(() => [])).sort();
  const infos = await Promise.all([join(commonDir, 'HEAD'), folder, ...names.map((name) => join(folder, name, 'HEAD'))]
    .map((path) => stat(path, { bigint: true }).catch(() => null)));
  return {
    text: `${names.join('/')} ${infos.map((info) => (info ? `${info.ino}:${info.size}:${info.mtimeNs}` : '-')).join(' ')}`,
    changedAt: Math.max(0, ...infos.map((info) => Number(info?.mtimeMs ?? 0))),
  };
}

/** The porcelain worktree list. Its `HEAD <sha>` lines can be a minute old: a commit moves the branch, not `HEAD`. */
export async function gitWorktreeList(repoPath: string): Promise<string> {
  const stamp = await worktreesStamp(repoPath);
  const at = Date.now();
  const known = lists.get(repoPath);
  if (known?.stamp === stamp.text && at - known.at < WORKTREE_LIST_MAX_AGE_MS) return known.stdout;
  const { stdout } = await backgroundExecFile('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath, timeout: 15_000 });
  if (at - stamp.changedAt >= SETTLE_MS) lists.set(repoPath, { stamp: stamp.text, at, stdout });
  else lists.delete(repoPath);
  return stdout;
}

export function resetWorktreeListForTests(): void {
  lists.clear();
}

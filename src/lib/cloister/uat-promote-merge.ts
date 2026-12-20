/**
 * PAN-6876: the merge and the push of a UAT promotion, in a private tree (`git/private-worktree.ts`).
 * Split out of uat-promote.ts.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { mergeInPrivateWorktree, withPrivateWorktree, type PrivateWorktree } from '../git/private-worktree.js';

const execFileAsync = promisify(execFile);

/** Like the rest of promotion's git: a slow merge must end, and a large one must not be cut short. */
export const PROMOTE_GIT_TIMEOUT_MS = 10 * 60_000;

/**
 * PAN-6876: merge the commit `batch` into the commit `target`, always with a merge commit, and return the
 * result's id. `publish` runs while the tree still exists. The tree is a private one under
 * `<OVERDECK_HOME>/host-git`: an isolated agent can write the system temp folder, where promotion used to
 * merge, and git opens a repository it finds at a submodule's path.
 */
export async function mergeBatch(
  repoPath: string,
  { target, batch, message }: { target: string; batch: string; message: string },
  publish?: (tree: PrivateWorktree, mergeSha: string) => Promise<void>,
): Promise<string> {
  return withPrivateWorktree({ dir: repoPath }, target, async (tree) => {
    const merge = await mergeInPrivateWorktree(tree, batch, { message, noFastForward: true, timeoutMs: PROMOTE_GIT_TIMEOUT_MS });
    if (merge.kind === 'failed') {
      const why = merge.files.length > 0 ? `conflicts in ${merge.files.join(', ')}` : merge.stderr.trim();
      throw new Error(`git merge of ${batch.slice(0, 9)} into ${target.slice(0, 9)} failed: ${why}`);
    }
    const mergeSha = merge.kind === 'merged' ? merge.head : tree.head;
    await publish?.(tree, mergeSha);
    return mergeSha;
  });
}

/** Push `mergeSha` to `branch` on origin from a private tree, never forced. */
export async function pushMerge(tree: PrivateWorktree, mergeSha: string, branch: string): Promise<void> {
  await execFileAsync('git', ['push', 'origin', `${mergeSha}:refs/heads/${branch}`], {
    cwd: tree.dir, env: tree.env, maxBuffer: 16 * 1024 * 1024, timeout: PROMOTE_GIT_TIMEOUT_MS,
  });
}

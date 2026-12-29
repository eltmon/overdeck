/**
 * PAN-7304: what everything that deletes a workspace asks first.
 *
 * 1. {@link confirmClosedForRemoval} (`cloister/issue-closed.ts`), for a caller
 *    that deletes because the issue is closed: the tracker that holds the ticket
 *    says "closed" now. No answer, or a doubtful one, is not "closed".
 * 2. {@link workLostByRemoval}: no uncommitted, unpushed or precious ignored file
 *    goes with the folder, whatever the ticket says, and nobody keeps it on purpose
 *    (`pan workspace keep`, PAN-7991).
 * 3. {@link commitsLostByBranchRemoval}, before a feature branch goes: the merge
 *    covers its last commits, here and on origin.
 *
 * Only an operator's explicit wipe (`deepWipe`: reset, cancel, `pan wipe`) skips
 * them, and `pan workspace destroy`, which has its own questions. A check that
 * fails is a reason to keep.
 */
import { createHash } from 'node:crypto';

import { emitActivityEntryOncePortable } from '../activity-logger.js';
import { gitEnvForFolder } from '../git/folder-git.js';
import { readFolderKeep } from './keep-folder.js';
import { checkWorkspaceUncommittedWork } from './uncommitted-work.js';

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/**
 * Why removing the folder at `path` would lose work, or null. What the caller
 * knows about its commits:
 *
 * - `merged`: it has proven that the merge covers the feature branch (the reaper);
 * - `judged`: a strike or slot worktree, whose branch it has judged, so only a commit on no branch is lost;
 * - `{ projectPath }`: nothing, so a commit must be on origin, or a merge must cover it.
 */
export async function workLostByRemoval(
  path: string,
  issueId: string,
  commits: 'merged' | 'judged' | { projectPath: string },
  /** `tmpIsKept` (PAN-7991), with `merged`: the caller copies the files under `.tmp/` before it removes the folder. */
  options: { tmpIsKept?: boolean } = {},
): Promise<string | null> {
  try {
    if (readFolderKeep(path)) return `you keep it on purpose (pan workspace unkeep ${issueId.toUpperCase()} ends that)`;
    const work = commits === 'merged' ? await checkWorkspaceUncommittedWork(path, issueId, undefined, { oldIndexTempsAreCache: true, ...options })
      : commits === 'judged' ? await checkWorkspaceUncommittedWork(path, issueId, async (_id, dir) => (await gitEnvForFolder(dir)) ?? process.env, { heldBy: 'any-branch' })
        : await checkWorkspaceUncommittedWork(path, issueId, undefined, {
          heldBy: { mergeCovers: async () => await commitsLostByBranchRemoval(issueId, commits.projectPath) === null },
        });
    return work.clean ? null : work.reason;
  } catch (error) {
    return `uncommitted-work check failed: ${firstLine(error)}`;
  }
}

/** Why deleting `feature/<issue>` would lose commits, or null. */
export async function commitsLostByBranchRemoval(issueId: string, projectPath: string): Promise<string | null> {
  try {
    const { verifyBranchMergedImpl } = await import('../lifecycle/verify-merged.js');
    const verdict = await verifyBranchMergedImpl({ issueId, projectPath }, { requireBranchCovered: true });
    if (verdict.success && !verdict.skipped) return null;
    return verdict.error ?? 'nothing proves that its commits are merged';
  } catch (error) {
    return `could not check whether its commits are merged: ${firstLine(error)}`;
  }
}

/** One activity entry per kept folder and reason. */
export async function reportKeptWorkspace(issueId: string, path: string, reason: string): Promise<void> {
  await emitActivityEntryOncePortable({
    id: `workspace-kept:${path}:${createHash('sha1').update(reason).digest('hex').slice(0, 8)}`, source: 'cloister', level: 'warn', audience: 'feed', issueId: issueId.toUpperCase(),
    message: `Overdeck kept the workspace of ${issueId.toUpperCase()} (${path}): ${reason}`,
  }).catch(() => undefined);
}

/**
 * In-Process Rebase (PAN-632)
 *
 * Replaces spawnRebaseAgentForBranch with direct git operations via execAsync.
 * No specialist, no polling, no tmux session — just git commands.
 *
 * PAN-1249: Additive Effect variant `rebaseFeatureBranchProgram` exposed for
 * Effect-typed callers. The Promise-based `rebaseFeatureBranch` retains its
 * legacy "result-object on success-or-failure" contract used by existing
 * cloister merge plumbing.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { join } from 'path';
import { Effect } from 'effect';
import { GitError, MergeConflictError } from '../errors.js';
import { withDeftInstallLifted } from '../deft/lift.js';
import { moveWorkspace, readHead, withPrivateWorktree, type PrivateWorktree, type WorkspaceRepository } from '../git/private-worktree.js';
import type { GitEnvFor } from '../git/trusted-git-env.js';
import { commitPendingIssueArtifacts } from '../overdeck/plan-artifact-commit.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { ticketTextRefusal } from '../work/ticket-text-check.js';

const execFileAsync = promisify(execFile);

export interface RebaseResult {
  success: boolean;
  skipped?: boolean;
  conflictFiles?: string[];
  reason?: string;
  newHead?: string;
}

export interface RebaseOptions {
  /**
   * #4066 review: rebase exactly this commit, the approved head of an
   * automatic merge. The work agent's worktree must be at it, and the push has
   * a lease on it. See {@link rebaseHeadAndPush}.
   *
   * PAN-5776: a manual merge passes its reviewed PR head here too, after
   * checking the workspace is at it, so the push carries only the rebase of
   * reviewed code. Without this option the workspace HEAD is rebased and
   * pushed, whatever it holds (the approve route's pre-review rebase).
   */
  expectedHead?: string;
  /**
   * PAN-6735: resolves the trusted git environment of a worktree of the issue's repository
   * (`workspaceGitEnvFor`). Given it, every git command runs through the git dir the registered
   * checkout records for the workspace, never through its `.git` file. Without it git discovers the
   * repository from `cwd`.
   */
  gitEnvFor?: GitEnvFor;
}

function sameSha(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * PAN-5003: brings HEAD in the private tree `tree` up to `target`, the commit
 * `origin/<baseBranch>` is at.
 *
 * A branch that already merged main (conflict repair, `pan sync-main`) is
 * caught up by merging main again. A rebase would drop its merge commits and
 * replay the branch's own commits, so a conflict a merge commit resolved comes
 * back (PR #4997), or its resolution is lost. A branch without merge commits
 * is rebased. A conflict returns its files; the caller drops the tree.
 */
async function catchUpWithBase(
  tree: PrivateWorktree,
  target: string,
  baseBranch: string,
  featureBranch: string,
): Promise<{ ok: true; how: 'merge' | 'rebase' } | { ok: false; conflictFiles: string[]; reason: string }> {
  const opts = { cwd: tree.dir, encoding: 'utf-8' as const, timeout: 120_000, env: tree.env };
  const { stdout: merges } = await execFileAsync('git', ['rev-list', '--merges', '--count', `${target}..HEAD`], opts);
  const how = parseInt(merges.trim(), 10) > 0 ? 'merge' : 'rebase';
  try {
    await execFileAsync('git', how === 'merge' ? ['merge', '-m', `Merge remote-tracking branch 'origin/${baseBranch}' into ${featureBranch}`, target] : ['rebase', target], opts);
    return { ok: true, how };
  } catch (err: any) {
    let conflictFiles: string[] = [];
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], opts);
      conflictFiles = stdout.trim().split('\n').filter(Boolean);
    } catch { /* ignore */ }
    const reason = conflictFiles.length > 0
      ? `Rebase conflicts in: ${conflictFiles.join(', ')}`
      : `Rebase failed: ${err.message?.slice(0, 200) || 'unknown error'}`;
    return { ok: false, conflictFiles, reason };
  }
}

/**
 * PAN-6855: catch `head`, the commit the workspace is at, up with the base
 * branch, move the workspace to the result, and push it.
 *
 * The rebase, and the read of the commit it produced, happen in a private tree
 * (`private-worktree.ts`) under a folder no isolated agent can write. So nothing
 * the work agent commits or writes in its own worktree, during or after the
 * rebase, can become the pushed head (#4066 review) or run a command here. The
 * result is pushed from there by sha, with a lease: on the approved head
 * (`leaseHead`), so a push that landed on the PR branch meanwhile fails it,
 * else on the last fetched one.
 *
 * The workspace moves (`moveWorkspace`) before the push, because the merge's
 * local verification runs there, and only while it is still at `head`; one that
 * moved is refused and nothing is pushed. If the push fails, it moves back.
 */
async function rebaseHeadAndPush(
  workspace: WorkspaceRepository,
  head: string,
  featureBranch: string,
  baseBranch: string,
  issueId: string,
  leaseHead: string | undefined,
): Promise<RebaseResult> {
  const logPrefix = `[merge-rebase] ${issueId}`;
  // PAN-8090: before the rebase, because every rebased commit is a new one.
  const ticketText = await ticketTextRefusal(issueId, workspace.dir, workspace.env, head);
  if (ticketText) return { success: false, reason: ticketText };
  const lease = leaseHead ? `--force-with-lease=refs/heads/${featureBranch}:${leaseHead}` : '--force-with-lease';

  return withPrivateWorktree(workspace, head, async (tree): Promise<RebaseResult> => {
    const inTree = { cwd: tree.dir, encoding: 'utf-8' as const, timeout: 120_000, env: tree.env };
    const push = (sha: string) => execFileAsync('git', ['push', lease, 'origin', `${sha}:refs/heads/${featureBranch}`], inTree);

    console.log(`${logPrefix} Fetching origin/${baseBranch}...`);
    const target = await tree.fetch(baseBranch, { timeoutMs: 120_000 });
    const behind = parseInt((await execFileAsync('git', ['rev-list', '--count', `${head}..${target}`], inTree)).stdout.trim(), 10);
    // PAN-7128: Overdeck never rebases or pushes an operator-push branch; the operator brings it up to date.
    if (issuePushPolicy(issueId) === 'operator') {
      if (behind === 0) return { success: true, skipped: true, newHead: head };
      return { success: false, reason: `${featureBranch} is ${behind} commit(s) behind origin/${baseBranch}. Rebase it and push it, then merge again.` };
    }
    if (behind === 0) {
      console.log(`${logPrefix} Already up-to-date with origin/${baseBranch}`);
      // An approved head is already pushed; otherwise push the cleanup commit the caller may have made.
      if (!leaseHead) await push(head).catch(() => undefined);
      return { success: true, skipped: true, newHead: head };
    }

    console.log(`${logPrefix} ${behind} commits behind origin/${baseBranch}, catching ${head.slice(0, 8)} up in a private tree...`);
    await tree.checkout();
    const caughtUp = await catchUpWithBase(tree, target, baseBranch, featureBranch);
    if (!caughtUp.ok) {
      console.log(`${logPrefix} ${caughtUp.reason}`);
      return { success: false, conflictFiles: caughtUp.conflictFiles, reason: caughtUp.reason };
    }
    const rebased = await readHead(tree);
    console.log(`${logPrefix} ${caughtUp.how === 'merge' ? 'Merge' : 'Rebase'} successful`);

    try {
      await moveWorkspace(workspace, head, rebased);
    } catch (moveErr: any) {
      const detail = String(moveErr.stderr || moveErr.message).trim().slice(0, 300);
      return { success: false, reason: `could not move the worktree to the rebase of ${leaseHead ? 'the approved head ' : ''}${head.slice(0, 12)}; nothing was pushed: ${detail}` };
    }

    console.log(`${logPrefix} Pushing ${rebased.slice(0, 8)}...`);
    try {
      await push(rebased);
    } catch (pushErr: any) {
      // A failed push (network, or a lease a concurrent push broke) must not
      // leave the worktree at a commit that was never pushed: the next attempt
      // would refuse it. Move it back, but only from the commit this rebase put it on.
      try {
        await moveWorkspace(workspace, rebased, head);
      } catch (resetErr: any) {
        console.error(`${logPrefix} could not move the worktree back to ${head.slice(0, 12)}: ${resetErr.message?.slice(0, 200) || 'unknown'}`);
      }
      throw pushErr;
    }
    return { success: true, newHead: rebased };
  });
}

async function rebaseFeatureBranchBody(
  workspacePath: string,
  featureBranch: string,
  baseBranch: string,
  issueId: string,
  options: RebaseOptions = {},
  gitEnv?: NodeJS.ProcessEnv,
): Promise<RebaseResult> {
  const logPrefix = `[merge-rebase] ${issueId}`;
  const workspace: WorkspaceRepository = { dir: workspacePath, env: gitEnv };

  try {
    const expectedHead = options.expectedHead?.trim().toLowerCase();
    if (expectedHead) {
      if (!/^[0-9a-f]{7,64}$/.test(expectedHead)) {
        return { success: false, reason: `the approved head ${expectedHead.slice(0, 12)} is not a commit sha` };
      }
      const head = await readHead(workspace);
      if (!sameSha(head, expectedHead)) {
        return { success: false, reason: `worktree HEAD ${head.slice(0, 12)} is not the approved head ${expectedHead.slice(0, 12)}` };
      }
      return await rebaseHeadAndPush(workspace, head, featureBranch, baseBranch, issueId, head);
    }

    // Pre-flight: clean up stale git locks
    const lockFile = join(workspacePath, '.git', 'index.lock');
    if (existsSync(lockFile)) {
      try {
        const { unlinkSync } = await import('fs');
        unlinkSync(lockFile);
        console.log(`${logPrefix} Removed stale git index.lock`);
      } catch { /* non-fatal */ }
    }

    // Pre-flight: a server writer (feedback, session history, a spec
    // transition) may have dirtied .pan/continues or .pan/specs in this
    // workspace without committing it (PAN-4225) — `git rebase` below
    // refuses in place with any tracked file dirty, so commit it first.
    try {
      await commitPendingIssueArtifacts(workspacePath, issueId, gitEnv ? [{ dir: workspacePath, gitEnv }] : undefined);
    } catch (err: any) {
      console.warn(`${logPrefix} Could not commit pending plan artifacts (non-fatal): ${err?.message ?? err}`);
    }

    return await rebaseHeadAndPush(workspace, await readHead(workspace), featureBranch, baseBranch, issueId, undefined);
  } catch (err: any) {
    const reason = `Rebase error: ${err.message?.slice(0, 300) || 'unknown'}`;
    console.error(`${logPrefix} ${reason}`);
    return { success: false, reason };
  }
}

/**
 * Effect-typed variant of {@link rebaseFeatureBranch} (PAN-1249).
 *
 * Returns a typed error channel:
 * - `MergeConflictError` when rebase produced conflicts (which are then aborted)
 * - `GitError` for any other git failure (fetch / rev-list / push)
 *
 * On success resolves to the same `RebaseResult` shape.
 */
export function rebaseFeatureBranch(
  workspacePath: string,
  featureBranch: string,
  baseBranch: string,
  issueId: string,
  options: RebaseOptions = {},
): Effect.Effect<RebaseResult, GitError | MergeConflictError> {
  const wrapped: Effect.Effect<RebaseResult, GitError> = Effect.tryPromise({
    // PAN-4820: a hidden Deft install is lifted so skip-worktree files do not abort the rebase.
    // PAN-6735: a workspace that is no worktree of its registered checkout fails here, before any git.
    try: async () => {
      const gitEnv = options.gitEnvFor ? await options.gitEnvFor(workspacePath) : undefined;
      return withDeftInstallLifted(workspacePath, `origin/${baseBranch}`, (liftedEnv) =>
        rebaseFeatureBranchBody(workspacePath, featureBranch, baseBranch, issueId, options, liftedEnv), gitEnv);
    },
    catch: (cause) =>
      new GitError({
        command: ['git', 'rebase', baseBranch],
        stderr: cause instanceof Error ? cause.message : String(cause),
        exitCode: -1,
        cause,
      }),
  });
  return Effect.flatMap(wrapped, (result): Effect.Effect<RebaseResult, GitError | MergeConflictError> => {
    if (result.success) return Effect.succeed(result);
    if (result.conflictFiles && result.conflictFiles.length > 0) {
      return Effect.fail(
        new MergeConflictError({
          branch: featureBranch,
          targetBranch: baseBranch,
          conflictedFiles: result.conflictFiles,
        }),
      );
    }
    return Effect.fail(
      new GitError({
        command: ['git', 'rebase', baseBranch],
        stderr: result.reason ?? 'rebase failed',
        exitCode: 1,
      }),
    );
  });
}

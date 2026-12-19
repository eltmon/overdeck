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

import { exec } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import { GitError, MergeConflictError } from '../errors.js';
import { withDeftInstallLifted } from '../deft/lift.js';
import type { GitEnvFor } from '../git/trusted-git-env.js';
import { commitPendingIssueArtifacts } from '../overdeck/plan-artifact-commit.js';

const execAsync = promisify(exec);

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
   * automatic merge. The work agent's worktree must be at it, but the rebase
   * does not run there: the agent shares that worktree, so a commit it made
   * during or right after an in-place rebase would be read back as the
   * rebased head and pushed. The server rebases in its own detached worktree,
   * created at this commit under a temporary path no agent uses, pushes the
   * result from there by sha with a lease on this head, and always removes
   * it. See {@link rebaseApprovedHead}.
   *
   * PAN-5776: a manual merge passes its reviewed PR head here too, after
   * checking the workspace is at it, so the push carries only the rebase of
   * reviewed code. Without this option the branch is rebased in place and
   * the workspace HEAD is pushed, whatever it holds (the approve route's
   * pre-review rebase).
   */
  expectedHead?: string;
  /**
   * PAN-6735: resolves the trusted git environment of a worktree of the issue's repository
   * (`workspaceGitEnvFor`). Given it, every git command runs through the git dir the registered
   * checkout records for the workspace, and the server's temporary worktree through its own, never
   * through a `.git` file in either directory. Without it git discovers the repository from `cwd`.
   */
  gitEnvFor?: GitEnvFor;
}

function sameSha(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * PAN-5003: brings HEAD in `opts.cwd` up to `origin/<baseBranch>`.
 *
 * A branch that already merged main (conflict repair, `pan sync-main`) is
 * caught up by merging main again. A rebase would drop its merge commits and
 * replay the branch's own commits, so a conflict a merge commit resolved comes
 * back (PR #4997), or its resolution is lost. A branch without merge commits
 * is rebased. On a conflict the operation is aborted and the files returned.
 */
async function catchUpWithBase(
  baseBranch: string,
  opts: { cwd: string; encoding: 'utf-8'; timeout: number },
): Promise<{ ok: true; how: 'merge' | 'rebase' } | { ok: false; conflictFiles: string[]; reason: string }> {
  const { stdout: merges } = await execAsync(`git rev-list --merges --count origin/${baseBranch}..HEAD`, opts);
  const how = parseInt(merges.trim(), 10) > 0 ? 'merge' : 'rebase';
  try {
    await execAsync(how === 'merge' ? `git merge --no-edit origin/${baseBranch}` : `git rebase origin/${baseBranch}`, opts);
    return { ok: true, how };
  } catch (err: any) {
    let conflictFiles: string[] = [];
    try {
      const { stdout } = await execAsync('git diff --name-only --diff-filter=U', opts);
      conflictFiles = stdout.trim().split('\n').filter(Boolean);
    } catch { /* ignore */ }
    try {
      await execAsync(`git ${how} --abort`, opts);
    } catch { /* may not be mid-operation */ }
    const reason = conflictFiles.length > 0
      ? `Rebase conflicts in: ${conflictFiles.join(', ')}`
      : `Rebase failed: ${err.message?.slice(0, 200) || 'unknown error'}`;
    return { ok: false, conflictFiles, reason };
  }
}

/**
 * #4066 review: the automatic merge's rebase of its approved head.
 *
 * The rebase, and the read of the commit it produced, happen in a detached
 * worktree the server creates at `expectedHead` under a fresh temporary
 * directory. The work agent never uses that path, so nothing it commits in
 * its own worktree, during or after the rebase, can become the pushed head.
 * The rebased commit is pushed from there by sha, with a lease on the
 * approved head, so a push that landed on the PR branch meanwhile fails it.
 *
 * The work agent's worktree is then moved to the rebased commit
 * (`git reset --keep`), because the merge's local verification runs there.
 * That happens only while it is still at the approved head and before the
 * push; a worktree that moved is refused and nothing is pushed. If the push
 * fails, the worktree is moved back to the approved head. The temporary
 * worktree is removed whatever happens.
 */
async function rebaseApprovedHead(
  workspacePath: string,
  featureBranch: string,
  baseBranch: string,
  issueId: string,
  expectedHead: string,
  gitEnv: NodeJS.ProcessEnv | undefined,
  gitEnvFor: GitEnvFor | undefined,
): Promise<RebaseResult> {
  const logPrefix = `[merge-rebase] ${issueId}`;
  const inWorkspace = { cwd: workspacePath, encoding: 'utf-8' as const, timeout: 120_000, ...(gitEnv ? { env: gitEnv } : {}) };
  const workspaceHead = async (): Promise<string> =>
    (await execAsync('git rev-parse HEAD', inWorkspace)).stdout.trim();

  // It is interpolated into git commands: a sha, nothing else.
  if (!/^[0-9a-f]{7,64}$/.test(expectedHead)) {
    return { success: false, reason: `the approved head ${expectedHead.slice(0, 12)} is not a commit sha` };
  }
  let tempParent: string | null = null;
  let tempWorktree: string | null = null;
  try {
    const head = await workspaceHead();
    if (!sameSha(head, expectedHead)) {
      return {
        success: false,
        reason: `worktree HEAD ${head.slice(0, 12)} is not the approved head ${expectedHead.slice(0, 12)}`,
      };
    }

    console.log(`${logPrefix} Fetching origin/${baseBranch}...`);
    await execAsync(`git fetch origin ${baseBranch}`, inWorkspace);
    const { stdout: behindCount } = await execAsync(
      `git rev-list --count ${expectedHead}..origin/${baseBranch}`,
      inWorkspace,
    );
    if (parseInt(behindCount.trim(), 10) === 0) {
      // Nothing to rebase and nothing to push: the approved head is the head.
      console.log(`${logPrefix} Already up-to-date with origin/${baseBranch}`);
      return { success: true, skipped: true, newHead: expectedHead };
    }

    tempParent = await mkdtemp(join(tmpdir(), 'overdeck-merge-rebase-'));
    const worktree = join(tempParent, 'worktree');
    await execAsync(`git worktree add --detach "${worktree}" ${expectedHead}`, inWorkspace);
    tempWorktree = worktree;
    // PAN-6735: the temporary worktree's own git dir, found from the registered checkout; the rest
    // of the workspace environment (the Deft lift's hooks override) is kept.
    const tempEnv = gitEnvFor ? await gitEnvFor(worktree) : null;
    const inTemp = { ...inWorkspace, cwd: worktree, ...(tempEnv ? { env: { ...gitEnv, GIT_DIR: tempEnv.GIT_DIR, GIT_WORK_TREE: tempEnv.GIT_WORK_TREE } } : {}) };

    console.log(`${logPrefix} Catching approved head ${expectedHead.slice(0, 8)} up with origin/${baseBranch} in a server worktree...`);
    const caughtUp = await catchUpWithBase(baseBranch, inTemp);
    if (!caughtUp.ok) return { success: false, conflictFiles: caughtUp.conflictFiles, reason: caughtUp.reason };
    const rebased = (await execAsync('git rev-parse HEAD', inTemp)).stdout.trim();

    // Local verification runs in the work agent's worktree: move it to the
    // rebased commit, but only from the approved head.
    const now = await workspaceHead();
    if (!sameSha(now, expectedHead)) {
      return {
        success: false,
        reason: `the worktree moved to ${now.slice(0, 12)} during the rebase of the approved head ${expectedHead.slice(0, 12)}; nothing was pushed`,
      };
    }
    await execAsync(`git reset --keep ${rebased}`, inWorkspace);

    console.log(`${logPrefix} Pushing rebased approved head ${rebased.slice(0, 8)}...`);
    try {
      await execAsync(
        `git push --force-with-lease=refs/heads/${featureBranch}:${expectedHead} origin ${rebased}:refs/heads/${featureBranch}`,
        inTemp,
      );
    } catch (pushErr: any) {
      // A failed push (network, or a lease a concurrent push broke) must not
      // leave the worktree at a commit that was never pushed: the next attempt
      // would refuse it. Move it back to the approved head, but only from the
      // commit this rebase put it on.
      try {
        if (sameSha(await workspaceHead(), rebased)) {
          await execAsync(`git reset --keep ${expectedHead}`, inWorkspace);
        }
      } catch (resetErr: any) {
        console.error(`${logPrefix} could not move the worktree back to ${expectedHead.slice(0, 12)}: ${resetErr.message?.slice(0, 200) || 'unknown'}`);
      }
      throw pushErr;
    }
    return { success: true, newHead: rebased };
  } catch (err: any) {
    const reason = `Rebase error: ${err.message?.slice(0, 300) || 'unknown'}`;
    console.error(`${logPrefix} ${reason}`);
    return { success: false, reason };
  } finally {
    if (tempWorktree) {
      try {
        await execAsync(`git worktree remove --force "${tempWorktree}"`, inWorkspace);
      } catch { /* pruned below */ }
    }
    if (tempParent) {
      await rm(tempParent, { recursive: true, force: true }).catch(() => undefined);
      await execAsync('git worktree prune', inWorkspace).catch(() => undefined);
    }
  }
}

async function rebaseFeatureBranchBody(
  workspacePath: string,
  featureBranch: string,
  baseBranch: string,
  issueId: string,
  options: RebaseOptions = {},
  gitEnv?: NodeJS.ProcessEnv,
): Promise<RebaseResult> {
  const expectedHead = options.expectedHead?.trim().toLowerCase();
  if (expectedHead) return rebaseApprovedHead(workspacePath, featureBranch, baseBranch, issueId, expectedHead, gitEnv, options.gitEnvFor);

  const execOpts = { cwd: workspacePath, encoding: 'utf-8' as const, timeout: 120_000, ...(gitEnv ? { env: gitEnv } : {}) };
  const logPrefix = `[merge-rebase] ${issueId}`;

  try {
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

    // Step 1: Fetch latest base branch
    console.log(`${logPrefix} Fetching origin/${baseBranch}...`);
    await execAsync(`git fetch origin ${baseBranch}`, execOpts);

    // Step 2: Check if rebase is needed
    const { stdout: behindCount } = await execAsync(
      `git rev-list --count HEAD..origin/${baseBranch}`,
      execOpts,
    );
    const behind = parseInt(behindCount.trim(), 10);

    if (behind === 0) {
      console.log(`${logPrefix} Already up-to-date with origin/${baseBranch}`);
      // Push any cleanup commit we just made.
      try {
        await execAsync(
          `git push --force-with-lease origin HEAD:${featureBranch}`,
          execOpts,
        );
      } catch { /* up-to-date push is non-fatal */ }
      const { stdout: currentHead } = await execAsync('git rev-parse HEAD', execOpts);
      return { success: true, skipped: true, newHead: currentHead.trim() };
    }

    console.log(`${logPrefix} ${behind} commits behind origin/${baseBranch}, rebasing...`);

    // Step 4: Rebase onto base branch (or merge it, for a branch that merged main)
    const caughtUp = await catchUpWithBase(baseBranch, execOpts);
    if (!caughtUp.ok) {
      console.log(`${logPrefix} ${caughtUp.reason}`);
      return { success: false, conflictFiles: caughtUp.conflictFiles, reason: caughtUp.reason };
    }
    console.log(`${logPrefix} ${caughtUp.how === 'merge' ? 'Merge' : 'Rebase'} successful`);

    // Step 5: Push with --force-with-lease
    console.log(`${logPrefix} Pushing rebased branch...`);
    await execAsync(
      `git push --force-with-lease origin HEAD:${featureBranch}`,
      execOpts,
    );

    // Get new HEAD
    const { stdout: newHead } = await execAsync('git rev-parse HEAD', execOpts);
    console.log(`${logPrefix} Rebase complete, new HEAD: ${newHead.trim().slice(0, 8)}`);

    return { success: true, newHead: newHead.trim() };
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

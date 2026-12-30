/**
 * Merge Agent - Automatic merge conflict resolution using Claude Code
 */

import { runSpanningClosure } from './member-closure.js';
import { localBranchCommit, moveWorkspace, readHead, withPrivateWorktree, type PrivateWorktree, type WorkspaceRepository } from '../git/private-worktree.js';
import { writeFile } from 'fs/promises';
import { dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { Effect } from 'effect';
import { sandboxMountPointPaths } from '../agent-isolation/mount-point-shape.js';
import { runGh } from '../github-quota/run-gh.js';
import { killSession, listSessionNames } from '../tmux.js';
import { emitActivityEntry, emitActivityTts, type EmitActivityOptions } from '../activity-logger.js';
import { loadConfigSync } from '../config-yaml.js';
import { capturePipelineStageForIssue } from '../telemetry/pipeline.js';
import { enqueueMergedDockerCleanup } from './merged-docker-cleanup-worker.js';
import {
  completedPostMerge as _completedPostMerge,
  mergeTrainRolled as _mergeTrainRolled,
  postMergeInFlight as _postMergeInFlight,
} from './post-merge-guard.js';
import {
  ensureSyncGitQuiescent,
  probeGitOperationHeads,
  runSyncGitCommand,
  SyncGitCommandAbortError,
  SyncGitCommandTimeoutError,
} from './sync-main-git.js';
import { ticketTextRefusal } from '../work/ticket-text-check.js';
import { syncMainAcrossWorkspaceRepos, type SyncMainRepoResult, type SyncMainResult } from './sync-main-workspace.js';
import { isProjectMemoryPath, PROJECT_MEMORY_PATH } from '../state-plane.js';
import { preSyncPathspec, reviewedRepoDirs } from './pre-sync-bookkeeping.js';
import { changedGitlinks, parseGitlinks, parseRawDiffZ, pathsNeedingReview } from './bookkeeping-paths.js';
import { fetchAgain } from '../git/fetch-again.js';
import { issueStaysLocal } from '../projects/stays-local.js';
export type { SyncMainRepoResult, SyncMainResult } from './sync-main-workspace.js';

const SYNC_GIT_FETCH_TIMEOUT_MS = 60_000;
const SYNC_GIT_MERGE_TIMEOUT_MS = 120_000;
const SYNC_GIT_COMMIT_TIMEOUT_MS = 60_000;
const SYNC_GIT_STATUS_TIMEOUT_MS = 30_000;
const PRE_SYNC_LIST_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Paths that must never enter a pipeline pre-sync commit, regardless of gitignore
 * state. These are workspace-local or machine-local state files and sync-target
 * directories; committing them pollutes feature branches and main.
 */
export const AUTO_COMMIT_EXCLUDED_PATHS = [
  '.pan/kickoff.md',
  '.pan/continue.json',
  '.pan/handoff-*.md',
  '.pan/spec.vbrief.json',
  '.claude/rules/',
  '.claude/skills/',
  // PAN-1899: machine-local Overdeck files. A workspace of Overdeck itself
  // holds a config.yaml and a projects.yaml without keys (settings-copies.ts),
  // and an older workspace can still hold copies with keys (PAN-8064). None of
  // them may enter a feature branch: that was the source of the recurring
  // projects.yaml sync conflict.
  '.overdeck/',
];

const SYNC_MAIN_MAIN_PREFERRED_PATHS = [
  '.pan/continues',
  '.pan/specs',
];

export function isSyncMainMainPreferredPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return SYNC_MAIN_MAIN_PREFERRED_PATHS.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

export function isAutoCommitExcludedPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  if (isProjectMemoryPath(normalized)) return false; // PAN-3957 D17: curated facts are work product
  for (const pattern of AUTO_COMMIT_EXCLUDED_PATHS) {
    if (pattern.endsWith('/')) {
      if (normalized.startsWith(pattern) || normalized === pattern.slice(0, -1)) {
        return true;
      }
    } else if (pattern.includes('*')) {
      const regex = new RegExp(
        '^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '[^/]*') + '$'
      );
      if (regex.test(normalized)) return true;
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

function parseStatusPath(line: string): string {
  // git status --porcelain lines are "XY PATH" or "XY ORIG -> DEST" for renames.
  const body = line.slice(3);
  if (line[0] === 'R' || line[1] === 'R') {
    const parts = body.split(' -> ');
    return parts[parts.length - 1];
  }
  return body;
}

/**
 * Auto-commit non-excluded workspace changes before a sync-main merge.
 * Respects .gitignore (no -f), unstages excluded paths, and leaves excluded
 * paths dirty so the sync can proceed. Returns success=false on git errors.
 * In a `reviewed` repo (PAN-5814) it commits only review-free bookkeeping:
 * it judges what `git add -A` staged against HEAD, every submodule pointer
 * compared directly, and when any of it needs a review it unstages
 * everything and refuses.
 */
export async function autoCommitWorkspaceChangesBeforeSync(
  projectPath: string,
  issueId?: string,
  signal?: AbortSignal,
  reviewed = false,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ success: boolean; committed: boolean; reason?: string }> {
  const run = (command: string, timeout = SYNC_GIT_STATUS_TIMEOUT_MS) =>
    runSyncGitCommand(command, { cwd: projectPath, timeout, signal, env: gitEnv });
  // PAN-5814: listings of every index and tree entry outgrow exec's 1 MiB default in a large repository.
  const list = (command: string) => runSyncGitCommand(command, { cwd: projectPath, timeout: SYNC_GIT_STATUS_TIMEOUT_MS, signal, maxBuffer: PRE_SYNC_LIST_MAX_BUFFER, env: gitEnv });
  let stagedForReview = false;
  try {
    const operationHeads = await probeGitOperationHeads(projectPath, SYNC_GIT_STATUS_TIMEOUT_MS, signal, gitEnv);
    if (!operationHeads.success) return { success: false, committed: false, reason: operationHeads.reason };
    if (operationHeads.present.length > 0) {
      return { success: false, committed: false, reason: `Refusing to pre-sync commit while ${operationHeads.present[0]} exists; finish or abort the in-progress Git operation first` };
    }

    try {
      const { stdout: conflictMarkers } = await run("git grep -n -I -E '^(<<<<<<<( |$)|=======$|>>>>>>>( |$))' -- .");
      if (conflictMarkers.trim()) {
        const files = [...new Set(conflictMarkers.trim().split('\n').map((line) => line.split(':', 1)[0]))];
        return { success: false, committed: false, reason: `Refusing to pre-sync commit conflict markers in: ${files.join(', ')}` };
      }
    } catch (error: any) {
      if (error?.code !== 1) return { success: false, committed: false, reason: `Failed to scan for conflict markers: ${error.message}` };
    }

    // -uall: list untracked files individually, so a mount point inside an otherwise-untracked
    // directory is still classified instead of collapsing into one `?? dir/` line (PAN-6162).
    const { stdout: statusOut } = await run('git status --porcelain -uall --ignore-submodules=dirty');
    if (!statusOut.trim()) return { success: true, committed: false, reason: 'no uncommitted changes' };
    // PAN-6162: an isolated agent's open sandbox command leaves empty read-only mount points; never commit them.
    const mountPoints = await sandboxMountPointPaths(statusOut, projectPath, gitEnv);

    const pathspec = await preSyncPathspec(projectPath, signal, gitEnv); // PAN-6747: no nested repository
    stagedForReview = reviewed;
    await run(`git add -A -- ${pathspec}`);
    const resetPaths = AUTO_COMMIT_EXCLUDED_PATHS.map((p) => p.endsWith('/') ? p.slice(0, -1) : p).join(' ');
    // PAN-3957 D17: un-stage machine-local .overdeck/ files but keep curated facts staged.
    await run(`git reset HEAD -- ${resetPaths} ':(exclude)${PROJECT_MEMORY_PATH}'`);
    if (mountPoints.length > 0) await run(`git reset -q HEAD -- ${mountPoints.map(shellQuote).join(' ')}`);

    if (reviewed) {
      // Pointers are read from the index and HEAD directly: diff output hides some of them, depending on the git version.
      // HEAD is read without replacement refs, so the index is judged against the commit the pre-sync commit will extend.
      const pointers = changedGitlinks(parseGitlinks((await list('git --no-replace-objects ls-tree -r -z HEAD')).stdout), parseGitlinks((await list('git ls-files -s -z')).stdout));
      const code = [...new Set([...pointers, ...pathsNeedingReview(parseRawDiffZ((await list('git --no-replace-objects diff-index --cached -z --raw --no-renames --ignore-submodules=none HEAD')).stdout))])];
      if (code.length > 0) {
        await run('git reset -q');
        stagedForReview = false;
        const listed = code.slice(0, 5).join(', ') + (code.length > 5 ? `, and ${code.length - 5} more` : '');
        return { success: false, committed: false, reason: `Refusing to pre-sync commit in a reviewed workspace: ${listed} ${code.length === 1 ? 'needs' : 'need'} a new review. `
          + 'Nothing was staged. Commit them yourself (they need a new review) or discard them, then sync again' };
      }
    }

    const { stdout: diffStat } = await run('git diff --cached --stat');
    if (!diffStat.trim()) return { success: true, committed: false, reason: 'only excluded/ignored changes remain' };

    const commitMessage = issueId ? `chore: pre-sync commit before sync with main (${issueId})` : 'chore: pre-sync commit before sync with main';
    await run(`git commit -m "${commitMessage}"`, SYNC_GIT_COMMIT_TIMEOUT_MS);
    return { success: true, committed: true };
  } catch (error: any) {
    if (error instanceof SyncGitCommandAbortError || error instanceof SyncGitCommandTimeoutError) {
      await ensureSyncGitQuiescent(projectPath, false, undefined, gitEnv);
    }
    // PAN-5814: a reviewed repo's refusal leaves nothing staged, and so does a failure after `git add -A`.
    if (stagedForReview) {
      await runSyncGitCommand('git reset -q', { cwd: projectPath, timeout: SYNC_GIT_STATUS_TIMEOUT_MS, env: gitEnv }).catch(() => undefined);
    }
    const reason = error instanceof SyncGitCommandTimeoutError && error.command.startsWith('git commit ')
      ? `Auto-commit git commit timed out after ${SYNC_GIT_COMMIT_TIMEOUT_MS / 1_000}s`
      : `Failed to pre-sync commit: ${error.message}`;
    return { success: false, committed: false, reason };
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import type { StateLabel } from '../lifecycle/issue-state-write.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { writeMergedTicket, writesLabelsAtOnce } from './merged-ticket-write.js';
import { hasEpicLabel } from '../backlog/pickup.js';

import { cleanupStaleLocks } from '../git-utils.js';
import { recordFeatureRegistryLifecycle } from '../registry/feature-registry-population.js';
import { verifyMergedBeforeLifecycle, type PostMergeLifecycleOptions } from './merge-verification.js';
import { outsideGitHubEvent, withGitHubEvent } from '../github-quota/event.js';
import { releaseMergedIssueAgents } from './post-merge-agent-release.js';

/**
 * Context for a merge conflict resolution request
 */
export interface MergeConflictContext {
  projectPath: string;
  sourceBranch: string;
  targetBranch: string;
  conflictFiles: string[];
  issueId: string;
  testCommand?: string;
}

/**
 * Result of merge agent execution
 */
export interface MergeResult {
  success: boolean;
  resolvedFiles?: string[];
  failedFiles?: string[];
  testsStatus?: 'PASS' | 'FAIL' | 'SKIP';
  validationStatus?: 'PASS' | 'FAIL' | 'NOT_RUN';
  reason?: string;
  notes?: string;
  output?: string;
}

/**
 * Post-merge handoff: mark merged work as verifying on main and free runtime resources.
 *
 * Leaves the issue, workspace, xBRIEF, branches, and agent state dirs intact.
 * The explicit close-out ceremony performs final archival and destructive cleanup.
 *
 * IDEMPOTENT: Safe to call multiple times for the same issueId. Tracks completed
 * issues and returns immediately on re-entry. This is defense-in-depth against
 * the infinite loop that burned 24,626 Linear API calls (PAN-328).
 */

// PAN-1531: dropLingeringPreMergeStashes removed. The pre-merge stash kind
// is no longer created by Overdeck, so there's nothing for the post-merge
// lifecycle to clean up. Pre-existing pre-merge:* residue in refs/stash is
// expected and inert.

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export async function postMergeLifecycle(
  issueId: string,
  projectPath: string,
  sourceBranch?: string,
  options?: PostMergeLifecycleOptions,
): Promise<void> {
  // PAN-1517: postMergeLifecycle fires only when the issue's main feature branch merges to `main`.
  // Guard 1: skip if already completed in this process (PAN-3917: there is no
  // stored mergeStep to consult and no cross-process lifecycle worker left).
  if (_completedPostMerge.has(issueId)) {
    console.log(`[merge-agent] postMergeLifecycle already completed for ${issueId}, skipping`);
    return;
  }

  const inFlight = _postMergeInFlight.get(issueId);
  if (inFlight) {
    console.log(`[merge-agent] postMergeLifecycle already running for ${issueId}, joining in-flight run`);
    return inFlight;
  }

  let mergeVerified = false;
  const run = withGitHubEvent('after-merge', issueId.toUpperCase(), async () => {
    // Guard 2: closed-out is TERMINAL. Close-out flips the spec to completed/cancelled,
    // clears review status, and closes the tracker issue.
    // Re-running the handoff after that resurrects the review row and REOPENS
    // the closed issue — observed live on PAN-1190 (2026-06-11): the deacon's
    // stale-merge sweep saw the cleared row as "stale" 47 minutes after
    // close-out and the handoff reopened it into verifying-on-main forever.
    try {
      const { findSpecByIssue } = await import('../pan-dir/specs.js');
      const spec = await Effect.runPromise(findSpecByIssue(projectPath, issueId));
      if (spec && (spec.status === 'completed' || spec.status === 'cancelled')) {
        console.log(`[merge-agent] ${issueId} is closed out (spec ${spec.status}) — skipping post-merge lifecycle`);
        _completedPostMerge.add(issueId);
        return;
      }
    } catch {
      // Spec unreadable — proceed; the guard is best-effort.
    }

    const mergeVerification = await verifyMergedBeforeLifecycle(issueId, projectPath, sourceBranch, options);
    if (!mergeVerification.merged) {
      console.warn(`[merge-agent] Refusing post-merge lifecycle for ${issueId}: ${mergeVerification.reason}`);
      return;
    }
    console.log(`[merge-agent] Verified merge before lifecycle for ${issueId}: ${mergeVerification.reason}`);
    mergeVerified = true;

    // The one place the merge outcome is known for certain: the forge has been
    // asked and answered "merged". Every merge path — the MERGE door, an
    // auto-merge, an admin merge seen by the PR webhook — arrives here, and the
    // in-flight/completed guards above make it exactly once per issue.
    try {
      const { appendPipelineEntry } = await import('./pipeline-journal.js');
      const { getIssueWorkspacePath } = await import('../overdeck/issue-projects.js');
      const workspacePath = getIssueWorkspacePath(issueId);
      if (workspacePath) {
        appendPipelineEntry(workspacePath, {
          type: 'merge.completed',
          issueId: issueId.toUpperCase(),
          source: 'post-merge-lifecycle',
          data: { reason: mergeVerification.reason, ...(sourceBranch ? { sourceBranch } : {}), ...(await import('../overdeck/derived-pr-facts.js')).mergedChecksPassedAt(projectPath, sourceBranch ?? `feature/${issueId.toLowerCase()}`) },
        });
        // PAN-5218: advisory review findings the work agent never settled become a follow-up
        // issue. Never awaited: the merge has already happened, and nothing here may hold it.
        void import('./advisory-followup.js')
          .then(({ fileAdvisoryFollowups }) => outsideGitHubEvent(() => (
            withGitHubEvent('advisory', issueId.toUpperCase(), () => fileAdvisoryFollowups(issueId.toUpperCase(), workspacePath)))))
          .catch((err) => console.warn(`[merge-agent] Advisory follow-up for ${issueId} failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    } catch { /* journalling must never block the lifecycle */ }

    // PAN-5396: free the merged agents before any Docker or tracker step. A
    // failed tracker transition, or a server restart mid-lifecycle, used to
    // skip this and leave the merged work agent alive and idle.
    await releaseMergedIssueAgents(issueId, logActivity);

    // PAN-3917: nothing is stamped here. The forge already says the PR merged —
    // that IS the merge state, and every reader derives it.
    // Eager Docker cleanup must run before any fatal post-merge handoff step.
    let dockerRetryReason: string | null = null;
    try {
      const { teardownWorkspaceDockerByName } = await import('../workspace-manager/docker.js');
      // The PR merged, so the stack's caches go too (PAN-5959); a database stays for 7 days (PAN-7308).
      const teardown = await teardownWorkspaceDockerByName(issueId.toLowerCase(), { wipeVolumes: 'caches' });
      if (teardown.networkRemoved) {
        console.log(`[merge-agent] ✓ Removed Docker stack/network: ${teardown.steps.join('; ')}`);
        logActivity('docker_cleanup', `Removed Docker stack/network for ${issueId}: ${teardown.steps.join('; ')}`, issueId);
      } else {
        dockerRetryReason = teardown.steps.join('; ') || 'network remained after teardown';
      }
    } catch (err) {
      dockerRetryReason = err instanceof Error ? err.message : String(err);
    }
    if (dockerRetryReason) {
      enqueueMergedDockerCleanup(issueId, { mergeVerified: true });
      console.warn(`[merge-agent] Docker cleanup queued for retry (non-fatal): ${dockerRetryReason}`);
    }

    // PAN-3917 (D1): the post-merge deploy loop is gone. `pan reload` is the one
    // deploy path, run by the flywheel loop after an overdeck merge lands green.

    console.log(`[merge-agent] Running post-merge verify handoff for ${issueId}`);

    // PAN-5279: an open epic lands in slices. Stamping `merged` and
    // `verifying-on-main` on it would map the tracker state to done for one
    // slice, so the stale workflow labels are still removed but neither of
    // those is applied, and the epic stays open work.
    const epicSkip = await postMergeLabelSkipReason(issueId);
    if (epicSkip) {
      console.log(`[merge-agent] ${epicSkip}`);
      logActivity('labels_skipped', epicSkip, issueId);
    }

    // 1. Clean up stale workflow labels and keep the legacy merged marker for history.
    // verifying-on-main is applied next and takes precedence in canonical state mapping.
    // PAN-7541: for an ordinary GitHub ticket the next step writes these labels with its own, and this runs only when it cannot.
    const cleanUpLabels = async (): Promise<void> => {
      try {
        const { cleanupMergedLabels } = await import('../lifecycle/label-cleanup.js');
        const ghResolved = resolveGitHubIssue(issueId);
        const labelCtx = ghResolved.isGitHub
          ? { issueId, projectPath, github: { owner: ghResolved.owner, repo: ghResolved.repo, number: ghResolved.number } }
          : { issueId, projectPath };
        // PAN-1249: cleanupMergedLabels returns Effect<StepResult>; bridge to Promise.
        const labelResult = await Effect.runPromise(cleanupMergedLabels(labelCtx, { addMergedLabel: !epicSkip }));
        if (labelResult.success && !labelResult.skipped) {
          console.log(`[merge-agent] ✓ ${labelResult.details?.join('; ')}`);
          logActivity('labels_cleaned', labelResult.details?.join('; ') || 'Labels cleaned', issueId);
        } else if (labelResult.skipped) {
          console.log(`[merge-agent] Label cleanup skipped: ${labelResult.details?.join('; ')}`);
        } else {
          console.warn(`[merge-agent] Label cleanup failed (non-fatal): ${labelResult.error}`);
        }
      } catch (err) {
        console.warn(`[merge-agent] Could not clean labels: ${err}`);
      }
    };
    const inOneWrite = !epicSkip && writesLabelsAtOnce(issueId);
    if (!inOneWrite) await cleanUpLabels();

    if (!epicSkip) {
      try {
        await runSpanningClosure(issueId, () => transitionIssueToVerifyingOnMain(issueId, projectPath, inOneWrite ? cleanUpLabels : undefined));
        void recordFeatureRegistryLifecycle({ issueId, status: 'merged' });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[merge-agent] Could not transition issue to verifying_on_main: ${message}`);
        // Not announceMerge('failed'): the merge landed, only its label did not move.
        logActivity('label_transition_warn', `Merged ${issueId}, but the post-merge label transition failed: ${message}`, issueId);
        throw err;
      }
    }

    // Release verification runs asynchronously so post-merge cleanup is not
    // delayed by a slow external deploy. It reports itself through the release
    // engine's own output (git tags and GitHub releases, PAN-3917 D6).
    triggerPostMergeReleaseIfConfigured(issueId, projectPath).catch((err) => {
      console.warn(`[merge-agent] Async post-merge release trigger failed for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    });

    // 5a. Kill canonical reviewer/synthesis sessions (PAN-915).
    // Sessions persist across review rounds to preserve reviewer context, so the
    // merge is the right moment to tear them down. Issue is done — context value
    // is zero, RSS leak risk is non-zero. Resolve projectKey from the project
    // path so we don't depend on caller-supplied config.
    try {
      const { killAllReviewerSessions } = await import('./review-agent.js');
      const { resolveProjectFromIssueSync } = await import('../projects.js');
      const resolved = resolveProjectFromIssueSync(issueId);
      const projectKey = resolved?.projectKey;
      if (projectKey) {
        const { killed } = await killAllReviewerSessions(projectKey, issueId);
        if (killed.length > 0) {
          console.log(`[merge-agent] ✓ Killed ${killed.length} canonical reviewer session(s) for ${issueId}`);
          logActivity('reviewer_sessions_killed', `Killed ${killed.length} reviewer session(s) for ${issueId} on merge`, issueId);
        }
      }
    } catch (err) {
      console.warn(`[merge-agent] Could not kill canonical reviewer sessions: ${err}`);
    }

    await killPostMergeRoleSessions(issueId);

    // 3c. Create a workspace-scoped memory reset marker so old review-blocker noise stays archived but out of retrieval.
    try {
      const { createResetMarker } = await import('../memory/cli.js');
      const timestamp = new Date().toISOString();
      const marker = await createResetMarker({
        projectId: basename(projectPath),
        scope: 'workspace',
        scopeId: `feature-${issueId.toLowerCase()}`,
        reason: 'post-merge cleanup',
        fromTimestamp: timestamp,
        createdAt: timestamp,
      });
      console.log(`[merge-agent] ✓ Created memory reset marker ${marker.id} for ${marker.scope}:${marker.scopeId}`);
    } catch (err) {
      console.warn(`[merge-agent] Memory reset marker creation failed (non-fatal): ${err}`);
    }
    await maybeSpawnPostMergeKnowledgeRetro(issueId, projectPath);

    _completedPostMerge.add(issueId); void capturePipelineStageForIssue(issueId, 'merged');

    console.log(`[merge-agent] Post-merge handoff completed for ${issueId}. Awaiting close-out (verify on main).`);
    announceMerge('completed', issueId);
    logActivity('merge_complete', `Merged ${issueId}. Awaiting close-out (verify on main).`, issueId);
  }).finally(() => {
    _postMergeInFlight.delete(issueId);
    if (mergeVerified) startMergeTrainReconcile(issueId);
  });
  _postMergeInFlight.set(issueId, run);
  return run;
}

/**
 * PAN-4801: roll the merge train once per verified merge. Every merge door
 * reaches postMergeLifecycle, so this is the one call site; `mergeTrainRolled`
 * keeps it to once per issue even when a failed lifecycle runs again. It starts after the lifecycle settles (no git
 * fetch races the lifecycle's own) and is not awaited: the rebases and
 * re-reviews of N siblings must not hold a merge response or the auto-merge
 * tick. A no-op unless the merge train is enabled for the project.
 */
function startMergeTrainReconcile(issueId: string): void {
  if (_mergeTrainRolled.has(issueId)) return;
  _mergeTrainRolled.add(issueId);
  void import('./merge-train.js')
    .then(({ runMergeTrainReconcile }) => runMergeTrainReconcile(issueId))
    .catch((err) => {
      console.warn(`[merge-train] reconcile after ${issueId} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * Run the project's release after a merge, when one is configured.
 *
 * PAN-3917 (D6): ships are git tags plus GitHub releases. There is no
 * release state to read before starting or to stamp afterwards — a repeat
 * trigger is suppressed by process memory, and the release engine's own output
 * on the forge is the record.
 */
const _releaseTriggered = new Set<string>();

export async function triggerPostMergeReleaseIfConfigured(issueId: string, projectPath: string): Promise<void> {
  if (_releaseTriggered.has(issueId)) {
    console.log(`[merge-agent] Release already triggered for ${issueId} in this process, skipping`);
    return;
  }

  const { resolveProjectFromIssueSync, getProjectSync } = await import('../projects.js');
  const resolved = resolveProjectFromIssueSync(issueId);
  const project = resolved ? getProjectSync(resolved.projectKey) : null;

  if (!project?.release) {
    console.log(`[merge-agent] No release config for ${issueId}; skipping release`);
    return;
  }

  _releaseTriggered.add(issueId);
  const { runRelease } = await import('../release/release-engine.js');
  try {
    await runRelease(issueId, projectPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Release failures never fail the merge: the merge already landed.
    console.warn(`[merge-agent] Post-merge release trigger failed for ${issueId}: ${message}`);
    logActivity('release_failed', `Post-merge release trigger failed for ${issueId}: ${message}`, issueId, 'feed');
  }
}

/**
 * PAN-5279: why the post-merge label steps must not run for this issue, or
 * null when they should. Only an open issue labeled `epic` is skipped. A
 * tracker that does not answer returns null, so the merge behaves as before.
 */
export async function postMergeLabelSkipReason(
  issueId: string,
  readIssue: (issueId: string) => Promise<{ readonly open: boolean; readonly labels: readonly string[] } | null> = defaultReadTrackerIssue,
): Promise<string | null> {
  try {
    const issue = await readIssue(issueId);
    if (!issue?.open || !hasEpicLabel(issue.labels)) return null;
    return `${issueId} is an open epic: this merge is one slice, so the merged and verifying-on-main labels are not applied`;
  } catch {
    return null;
  }
}

async function defaultReadTrackerIssue(issueId: string) {
  const { readIssueFromTracker } = await import('../overdeck/derived-issue-state.js');
  return readIssueFromTracker(issueId);
}

/**
 * Exported for the test that counts its GitHub calls. With `cleanUpLabels` it also sets `merged` and takes off what that
 * step does, and calls it when GitHub did not say how the issue is now.
 */
export async function transitionIssueToVerifyingOnMain(issueId: string, projectPath: string, cleanUpLabels?: () => Promise<void>): Promise<void> {
  const [effectModule, issueLifecycleModule, githubModule, linearModule, rallyModule, errorsModule] = await Promise.all([
    import('effect'),
    import('../../dashboard/server/services/issue-lifecycle.js'),
    import('../../dashboard/server/services/github-client.js'),
    import('../../dashboard/server/services/linear-client.js'),
    import('../../dashboard/server/services/rally-client.js'),
    import('../../dashboard/server/services/typed-errors.js'),
  ]);
  const { Effect, Layer } = effectModule;
  const { IssueLifecycle, IssueLifecycleLive } = issueLifecycleModule;
  const { GitHubClient } = githubModule;
  const { LinearClientOptionalLive } = linearModule;
  const { RallyClientOptionalLive } = rallyModule;
  const { IssueNotFound } = errorsModule;
  const gh = (args: string[]) => runGh(args, { caller: 'lifecycle', cwd: projectPath, timeout: 0 });
  const githubLayer = Layer.succeed(GitHubClient, {
    // PAN-7381: read once, so that only the labels that are there are taken off.
    getIssue: (owner: string, repo: string, number: number) => Effect.tryPromise({
      try: async () => {
        const { stdout } = await gh(['issue', 'view', String(number), '--repo', `${owner}/${repo}`, '--json', 'title,state,labels']);
        const issue = JSON.parse(stdout) as { title: string; state: string; labels: Array<{ name: string }> };
        return { number, title: issue.title, body: '', state: issue.state.toUpperCase() === 'CLOSED' ? 'closed' as const : 'open' as const, labels: issue.labels.map(({ name }) => ({ id: 0, name })), htmlUrl: `https://github.com/${owner}/${repo}/issues/${number}` };
      },
      catch: () => new IssueNotFound({ id: String(number) }),
    }),
    closeIssue: (owner: string, repo: string, number: number) => Effect.promise(() => gh(['issue', 'close', String(number), '--repo', `${owner}/${repo}`]).then(() => undefined)),
    reopenIssue: (owner: string, repo: string, number: number) => Effect.promise(() => gh(['issue', 'reopen', String(number), '--repo', `${owner}/${repo}`]).then(() => undefined, () => undefined)),
    addLabel: (owner: string, repo: string, number: number, label: string) => Effect.promise(async () => {
      await gh(['issue', 'edit', String(number), '--repo', `${owner}/${repo}`, '--add-label', label]);
    }),
    removeLabel: (owner: string, repo: string, number: number, label: string) => Effect.promise(() => gh(['issue', 'edit', String(number), '--repo', `${owner}/${repo}`, '--remove-label', label]).then(() => undefined, () => undefined)),
    ensureLabel: (owner: string, repo: string, label: string, color = '0075ca', description = '') => Effect.promise(async () => {
      await gh(['label', 'create', label, '--repo', `${owner}/${repo}`, '--color', color, '--description', description, '--force']).catch(() => undefined);
      return { id: 0, name: label, color };
    }),
    ...(cleanUpLabels ? {
      writeState: (owner: string, repo: string, number: number, change: { add: readonly StateLabel[]; remove: readonly string[] }) => Effect.promise(() => writeMergedTicket(
        { issueId, owner, repo, number }, change, { oneByOne: cleanUpLabels, onMerged: (detail) => logActivity('labels_cleaned', detail, issueId) })),
    } : {}),
    addComment: () => Effect.void,
    getComments: () => Effect.succeed([]),
  });
  const layer = IssueLifecycleLive.pipe(
    Layer.provide(LinearClientOptionalLive),
    Layer.provide(githubLayer),
    Layer.provide(RallyClientOptionalLive),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const lifecycle = yield* IssueLifecycle;
      yield* lifecycle.transitionTo(issueId, 'verifying_on_main');
    }).pipe(Effect.provide(layer)),
  );
  console.log(`[merge-agent] ✓ Transitioned ${issueId} to verifying_on_main`);
}

function isPostMergeRoleSession(sessionName: string, issueLower: string): boolean {
  if ([`agent-${issueLower}-test`, `agent-${issueLower}-ship`, `agent-${issueLower}-merge`].includes(sessionName)) {
    return true;
  }
  if (sessionName.startsWith(`agent-${issueLower}-review-`)) {
    return true;
  }
  return sessionName.startsWith('specialist-')
    && sessionName.includes(`-${issueLower}-`)
    && /-(review|test|merge|ship)(?:-|$)/.test(sessionName);
}

/** Pane roles the post-merge lifecycle closes — the specialists; work/plan/strike are closed by agent id in step 3. */
const POST_MERGE_PANE_ROLES = ['review', 'test', 'uat'] as const;

async function killPostMergeRoleSessions(issueId: string): Promise<void> {
  try {
    const issueLower = issueId.toLowerCase();
    const sessions = await Effect.runPromise(listSessionNames());
    const targets = sessions.filter((session) => isPostMergeRoleSession(session, issueLower));
    for (const session of targets) {
      await Effect.runPromise(killSession(session));
    }
    if (targets.length > 0) {
      console.log(`[merge-agent] ✓ Killed ${targets.length} review/test/ship session(s) for ${issueId}`);
      logActivity('role_sessions_killed', `Killed ${targets.length} review/test/ship session(s) for ${issueId} on merge`, issueId);
    }
  } catch (err) {
    console.warn(`[merge-agent] Could not kill role sessions for ${issueId}: ${err}`);
  }

  // PAN-3947: a Herdr pane has no tmux session name, so the scan above finds
  // none of them. Close the issue's review/test/uat panes by their stamped
  // `issue` + `role` tokens. No-op on a tmux host.
  try {
    const { closeIssuePanes } = await import('../terminal-backends/launch.js');
    const closed = await closeIssuePanes(issueId, { roles: POST_MERGE_PANE_ROLES });
    if (closed.length > 0) {
      console.log(`[merge-agent] ✓ Closed ${closed.length} review/test/uat pane(s) for ${issueId}: ${closed.join(', ')}`);
      logActivity('role_sessions_killed', `Closed ${closed.length} review/test/uat pane(s) for ${issueId} on merge`, issueId);
    }
  } catch (err) {
    console.warn(`[merge-agent] Could not close role panes for ${issueId}: ${err}`);
  }
}


function isPostMergeKnowledgeRetroEnabled(): boolean {
  try {
    return loadConfigSync().config.knowledge?.postMergeAutoRetro === true;
  } catch (err) {
    console.warn(`[merge-agent] Could not read knowledge post-merge retro config: ${err}`);
    return false;
  }
}

async function maybeSpawnPostMergeKnowledgeRetro(issueId: string, projectPath: string): Promise<void> {
  if (!isPostMergeKnowledgeRetroEnabled()) return;

  try {
    const child = spawn('pan', ['knowledge', issueId, '--retro'], {
      cwd: projectPath,
      detached: true,
      stdio: 'ignore',
    });
    child.once?.('error', (err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[merge-agent] Post-merge knowledge retro spawn failed for ${issueId}: ${message}`);
      logActivity('knowledge_retro_error', `Post-merge knowledge retro spawn failed for ${issueId}: ${message}`, issueId);
    });
    child.unref();
    console.log(`[merge-agent] Spawned post-merge knowledge retro for ${issueId} (pid ${child.pid})`);
    logActivity('knowledge_retro_spawned', `Spawned post-merge knowledge retro for ${issueId}`, issueId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[merge-agent] Post-merge knowledge retro spawn failed for ${issueId}: ${message}`);
    logActivity('knowledge_retro_error', `Post-merge knowledge retro spawn failed for ${issueId}: ${message}`, issueId);
  }
}

export { resetPostMergeState } from './post-merge-guard.js';

/**
 * Get conflict files from git status (async)
 */
function isSyncGitTermination(error: unknown): boolean {
  return error instanceof SyncGitCommandAbortError || error instanceof SyncGitCommandTimeoutError;
}

async function getConflictFiles(projectPath: string, signal?: AbortSignal, gitEnv?: NodeJS.ProcessEnv): Promise<string[]> {
  try {
    const { stdout: status } = await runSyncGitCommand('git diff --name-only --diff-filter=U', {
      cwd: projectPath, timeout: SYNC_GIT_STATUS_TIMEOUT_MS, signal, env: gitEnv,
    });
    return status.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch (error) {
    if (isSyncGitTermination(error)) throw error;
    console.error('Failed to get conflict files:', error);
    return [];
  }
}

async function resolveMainPreferredSyncConflicts(
  projectPath: string,
  conflictFiles: string[],
  target: string, signal?: AbortSignal,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ success: boolean; reason?: string }> {
  if (conflictFiles.length === 0 || !conflictFiles.every(isSyncMainMainPreferredPath)) {
    return { success: false, reason: 'conflicts include non-pipeline-owned files' };
  }

  const run = (command: string, timeout = SYNC_GIT_STATUS_TIMEOUT_MS) =>
    runSyncGitCommand(command, { cwd: projectPath, timeout, signal, env: gitEnv });
  try {
    for (const path of SYNC_MAIN_MAIN_PREFERRED_PATHS) {
      await run(`git rm -r --quiet --ignore-unmatch -- ${path}`);
      await run(`git checkout ${target} -- ${path}`).catch((error) => {
        if (isSyncGitTermination(error)) throw error;
        // The path may not exist on the target branch. The preceding git rm
        // records that branch's deletion for this pipeline-owned path.
      });
      if ((await run(`git ls-files -- ${path}`)).stdout.trim()) await run(`git add -A -- ${path}`);
    }

    const remainingConflicts = await getConflictFiles(projectPath, signal, gitEnv);
    if (remainingConflicts.length > 0) {
      return { success: false, reason: `Unresolved conflicts remain: ${remainingConflicts.join(', ')}` };
    }

    await run('git commit --no-edit', SYNC_GIT_COMMIT_TIMEOUT_MS);
    return { success: true };
  } catch (error: any) {
    if (isSyncGitTermination(error)) throw error;
    return { success: false, reason: `Failed to auto-resolve pipeline-owned conflicts: ${error.message}` };
  }
}

/**
 * Log activity to the dashboard activity log (event-sourced via emitActivityEntry)
 */
function logActivity(action: string, details: string, issueId: string, audience: EmitActivityOptions['audience'] = 'timeline'): void {
  emitActivityEntry({
    source: 'ship',
    level: /fail|error/.test(action) ? 'error' : /warn|^sync_main_(blocked|conflicts)$/.test(action) ? 'warn' : 'success',
    audience,
    message: details,
    issueId,
  });
}

/**
 * Voice-worthy merge milestone announcement. Messages start with one of three
 * distinctive prefixes ("Merge started", "Merge completed", "Merge failed") so
 * pan-tts can filter merge-agent chatter and speak only these three events.
 *
 * Do not change these prefixes without updating the pan-tts filter
 * (~/Projects/pan-tts/src/pan_tts/__main__.py — ALLOWED_MERGE_PREFIXES).
 */
function announceMerge(
  status: 'started' | 'completed' | 'failed',
  issueId: string,
  extra?: string,
): void {
  const prefix = status === 'started'
    ? 'Merge started'
    : status === 'completed'
      ? 'Merge completed'
      : 'Merge failed';
  const tail = extra ? `. ${extra}` : '';
  emitActivityEntry({
    source: 'ship',
    level: status === 'failed' ? 'error' : 'success',
    audience: status === 'failed' ? 'feed' : 'timeline',
    message: `${prefix} for ${issueId}${tail}`,
    issueId,
  });
  // Upleveled TTS utterance — short, speakable, no issue prefix noise
  const ttsUtterance = status === 'started'
    ? `Starting merge for ${issueId}`
    : status === 'completed'
      ? `${issueId} merged to main`
      : `Merge failed for ${issueId}`;
  emitActivityTts({
    utterance: ttsUtterance,
    priority: status === 'failed' ? 0 : 1,
    issueId,
    source: 'merge-agent',
    eventType: `mergeOutcome.${status === 'completed' ? 'merged' : status === 'started' ? 'merging' : 'failed'}`,
  });
}

// PAN-1531: ship-role machinery (buildShipPreparationPrompt, buildShipSyncMainPrompt,
// spawnShipRoleForTask, spawnMergeAgentForBranches, spawnRebaseAgentForBranch,
// defaultWorkspaceForIssue) removed. Rebase is now performed in-process via
// rebaseFeatureBranch() in src/lib/cloister/merge-rebase.ts. See docs/MERGE-WORKFLOW.md.

/** What the sync brought in. The workspace has moved, so this is not cancelled, and a failure counts as nothing. */
async function collectSyncMergeStats(projectPath: string, from: string, to: string, gitEnv?: NodeJS.ProcessEnv): Promise<Pick<SyncMainResult, 'commitCount' | 'changedFiles'>> {
  const lines = (command: string): Promise<string[]> =>
    runSyncGitCommand(command, { cwd: projectPath, timeout: SYNC_GIT_STATUS_TIMEOUT_MS, env: gitEnv })
      .then(({ stdout }) => stdout.trim().split('\n').filter(Boolean), () => []);
  return {
    changedFiles: await lines(`git diff --name-only ${from} ${to}`),
    commitCount: (await lines(`git log ${from}..${to} --oneline`)).length,
  };
}

/**
 * Sync the latest main branch into a workspace's feature branch.
 *
 * This merges origin/main in a private tree (PAN-6855, `private-worktree.ts`) and moves
 * the workspace to the result. If conflicts arise, the workspace stays as it was and the
 * conflict details are surfaced for manual workspace resolution. The merge is never pushed — this is a local
 * workspace operation.
 *
 * Auto-commits any uncommitted changes before merging (with safety verification).
 */
async function syncMainIntoRepo(
  repoDir: string,
  issueId: string,
  targetBranch: string,
  signal: AbortSignal | undefined,
  reviewed: boolean,
  gitEnv: NodeJS.ProcessEnv,
): Promise<Omit<SyncMainRepoResult, 'repoKey' | 'skipped'>> {
  const run = (command: string, timeout = SYNC_GIT_STATUS_TIMEOUT_MS) =>
    runSyncGitCommand(command, { cwd: repoDir, timeout, signal, env: gitEnv });

  try {
    console.log(`[sync-main] Checking for uncommitted changes...`);
    logActivity('sync_main_auto_commit', `Auto-committing uncommitted changes before sync`, issueId);
    const autoCommit = await autoCommitWorkspaceChangesBeforeSync(repoDir, issueId, signal, reviewed, gitEnv);
    if (!autoCommit.success) {
      const message = autoCommit.reason || 'Failed to pre-sync commit uncommitted changes';
      console.error(`[sync-main] ${message}`);
      logActivity('sync_main_blocked', message, issueId);
      return { success: false, reason: message };
    }
    if (autoCommit.committed) console.log(`[sync-main] Auto-commit successful`);

    const { stdout: postCommitStatus } = await run(`git status --porcelain --ignore-submodules=dirty -- ${await preSyncPathspec(repoDir, signal, gitEnv)}`);
    if (postCommitStatus.trim()) {
      // PAN-6162: a mount point the pre-sync commit just unstaged is still untracked here; never abort on it.
      const mountPoints = new Set(await sandboxMountPointPaths(postCommitStatus, repoDir, gitEnv));
      const remainingNonExcluded = postCommitStatus.trim().split('\n')
        .filter((line) => !isAutoCommitExcludedPath(parseStatusPath(line)))
        .filter((line) => !mountPoints.has(parseStatusPath(line)));
      if (remainingNonExcluded.length > 0) {
        const message = 'Uncommitted changes remain after the pre-sync commit — aborting sync';
        console.error(`[sync-main] ${message}`);
        logActivity('sync_main_blocked', message, issueId);
        return { success: false, reason: message };
      }
    }

    try {
      const lockCleanup = await cleanupStaleLocks(repoDir, { signal, processProbeTimeoutMs: SYNC_GIT_STATUS_TIMEOUT_MS, ...(gitEnv.GIT_DIR ? { gitDir: gitEnv.GIT_DIR } : {}) });
      if (lockCleanup.found.length > 0) console.log(`[sync-main] Found ${lockCleanup.found.length} lock file(s)`);
      if (lockCleanup.removed.length > 0) {
        console.log(`[sync-main] Cleaned up ${lockCleanup.removed.length} stale lock file(s)`); logActivity('git_lock_cleanup', `Removed ${lockCleanup.removed.length} stale lock file(s)`, issueId, 'diagnostic');
      }
      if (lockCleanup.errors.length > 0) {
        const details = lockCleanup.errors.map(({ file, error }) => `${file}: ${error}`).join('; ');
        const message = `Cannot safely start sync: ${details}`;
        console.error(`[sync-main] ${message}`); logActivity('sync_main_blocked', message, issueId);
        return { success: false, reason: message };
      }
    } catch (lockError) {
      const cause = lockError instanceof Error ? lockError.message : String(lockError);
      const message = `Cannot verify Git lock state: ${cause}`;
      console.error(`[sync-main] ${message}`); logActivity('sync_main_blocked', message, issueId);
      return { success: false, reason: message };
    }
    const workspace = { dir: repoDir, env: gitEnv };
    const head = await readHead(workspace);
    const ticketText = await ticketTextRefusal(issueId, repoDir, gitEnv, head); // PAN-8090: with a merge on top the agent could not write them again.
    if (ticketText) return { success: false, reason: ticketText };
    return await withPrivateWorktree(workspace, head, (tree) => mergeTargetIntoRepo(workspace, head, tree, issueId, targetBranch, signal));
  } catch (error) {
    if (!isSyncGitTermination(error)) throw error;
    await ensureSyncGitQuiescent(repoDir, false, undefined, gitEnv);
    return {
      success: false,
      reason: error instanceof SyncGitCommandTimeoutError ? error.message : 'Sync-main cancelled after reaching its preparation deadline',
    };
  }
}

/** PAN-6855: the merge of `pan sync-main`, with its automatic conflict resolution, in the private tree `tree`. */
async function mergeTargetIntoRepo(
  workspace: WorkspaceRepository,
  head: string,
  tree: PrivateWorktree,
  issueId: string,
  targetBranch: string,
  signal: AbortSignal | undefined,
): Promise<Omit<SyncMainRepoResult, 'repoKey' | 'skipped'>> {
  const run = (command: string, timeout = SYNC_GIT_STATUS_TIMEOUT_MS) =>
    runSyncGitCommand(command, { cwd: tree.dir, timeout, signal, env: tree.env });

  // PAN-8021: a project that stays on this computer has only its local target branch.
  const local = issueStaysLocal(issueId);
  const source = local ? targetBranch : `origin/${targetBranch}`;
  let target: string;
  try {
    if (!local) {
      console.log(`[sync-main] Fetching ${source}...`);
      await fetchAgain(() => run(`git fetch origin ${targetBranch}`, SYNC_GIT_FETCH_TIMEOUT_MS));
    }
    target = local ? await localBranchCommit(workspace, targetBranch) : (await run('git rev-parse --verify FETCH_HEAD')).stdout.trim();
  } catch (error) {
    if (isSyncGitTermination(error)) throw error;
    return { success: false, reason: `Failed to ${local ? 'read' : 'fetch'} ${source}: ${(error as Error).message}` };
  }
  if ((await run(`git rev-list --count ${head}..${target}`)).stdout.trim() === '0') {
    console.log(`[sync-main] Already up to date`);
    logActivity('sync_main_noop', `${issueId} already up to date with ${targetBranch}`, issueId);
    return { success: true, alreadyUpToDate: true };
  }

  const finish = async (): Promise<Omit<SyncMainRepoResult, 'repoKey' | 'skipped'>> => {
    const merged = (await run('git rev-parse --verify HEAD')).stdout.trim();
    // Cancelled: do not start the move. Once started it is short, and killing it would leave half the files moved.
    if (signal?.aborted) throw new SyncGitCommandAbortError('moving the workspace');
    try {
      await moveWorkspace(workspace, head, merged);
    } catch (error) {
      const message = `Merged ${targetBranch}, but could not move the workspace to the result: ${(error as Error).message}`;
      logActivity('sync_main_blocked', message, issueId);
      return { success: false, reason: message };
    }
    return { success: true, ...await collectSyncMergeStats(workspace.dir, head, merged, workspace.env) };
  };

  await run('git reset --quiet --hard', SYNC_GIT_MERGE_TIMEOUT_MS);
  let failure: string | null = null;
  try {
    await run(`git merge -m "Merge ${local ? 'branch' : 'remote-tracking branch'} '${source}' into ${issueId}" ${target}`, SYNC_GIT_MERGE_TIMEOUT_MS);
  } catch (error) {
    if (isSyncGitTermination(error)) throw error;
    failure = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
  }
  if (failure === null) {
    const result = await finish();
    if (result.success) {
      console.log(`[sync-main] Clean merge completed`);
      logActivity('sync_main_success', `Clean merge of ${targetBranch} into ${issueId}`, issueId);
    }
    return result;
  }

  const conflictFiles = await getConflictFiles(tree.dir, signal, tree.env);
  if (conflictFiles.length === 0) {
    const message = `Merging ${source} failed: ${failure}`;
    logActivity('sync_main_blocked', message, issueId);
    return { success: false, reason: message };
  }
  const mainPreferredResolution = await resolveMainPreferredSyncConflicts(tree.dir, conflictFiles, target, signal, tree.env);
  if (mainPreferredResolution.success) {
    const result = await finish();
    if (result.success) {
      console.log(`[sync-main] Auto-resolved ${conflictFiles.length} pipeline-owned conflict(s) with ${source}`);
      logActivity('sync_main_auto_resolved_conflicts', `Auto-resolved ${conflictFiles.length} pipeline-owned conflict(s) in ${issueId} with ${source}`, issueId);
    }
    return result;
  }

  console.log(`[sync-main] ${conflictFiles.length} conflict(s); left the workspace as it was for manual resolution`);
  logActivity('sync_main_conflicts', `${conflictFiles.length} conflict(s) in ${issueId}: ${conflictFiles.join(', ')}`, issueId);
  return {
    success: false,
    conflictFiles,
    reason: `Sync-main produced ${conflictFiles.length} conflict(s) in ${issueId}: ${conflictFiles.join(', ')}. Resolve manually in the workspace, then re-run sync-main.`,
  };
}

export async function syncMainIntoWorkspace(
  projectPath: string,
  issueId: string,
  signal?: AbortSignal,
): Promise<SyncMainResult> {
  // PAN-5814: a reviewed polyrepo repo takes only review-free bookkeeping into its pre-sync commit.
  const reviewed = await reviewedRepoDirs(issueId, projectPath);
  return syncMainAcrossWorkspaceRepos(projectPath, issueId, signal,
    (dir, id, target, sig, gitEnv) => syncMainIntoRepo(dir, id, target, sig, reviewed.has(dir), gitEnv), logActivity);
}

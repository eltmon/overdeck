/**
 * Merge-ops route module — extracted from routes/workspaces.ts.
 *
 * Merge / approve / queue endpoints:
 *   POST /api/issues/:issueId/sync-main
 *   POST /api/issues/:issueId/merge
 *   POST /api/issues/:issueId/forge-approve
 *   POST /api/issues/:issueId/forge-merge
 *   POST /api/issues/:issueId/approve
 *   GET  /api/merge-queue
 *
 * Shared singletons (pending operations, project path, workspace info, readJsonBody)
 * stay owned by ../workspaces.js and are imported here.
 */
import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { hostGitEnv } from '../../../../lib/git/folder-git.js';
import { syncMainIntoWorkspace } from '../../../../lib/cloister/merge-agent.js';
import { listGitOperations } from '../../../../lib/git-activity.js';
import { extractPrefix, parseIssueId } from '../../../../lib/issue-id.js';
import { enqueueMerge, getCurrentMerge, markMergeProcessing, dequeueMerge, getAllActiveQueues } from '../../../../lib/overdeck/merge.js';
import { getPrFacts } from '../../../../lib/cloister/pr-facts.js';
import { waitForGitLab } from '../../../../lib/gitlab-quota/gate.js';
import { evaluateRepoMergeGuards } from '../../../../lib/cloister/repo-merge-guards.js';
import { acceptanceMergeRefusal } from '../../../../lib/cloister/factory-proof-load.js';
import { findProjectByTeam } from '../../../../lib/projects.js';
import { isOverdeckOwnedOnlyStatus } from '../../../../lib/state-plane.js';
import { isIntegrationPermissionError, verifyAppCanMerge, type GitHubPullRequestState } from '../../../../lib/github-app.js';
import { resolveGitHubIssue } from '../../../../lib/tracker-utils.js';
import { isAlive } from '../../../../lib/agents/liveness.js';
import { resolveIssueWorkspaceSyncTarget } from '../../../../lib/workspaces/resolver.js';
import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { reviewedHeadsForMerge } from '../../../../lib/cloister/reviewed-heads-record.js';
import { getIssueWorkspacePath } from '../../../../lib/overdeck/issue-projects.js';
import { workspaceGitEnvFor, workspaceRootGitEnv } from '../../../../lib/git/trusted-git-env.js';
import { toFeatureIdent } from '../../../../lib/workspace-config.js';
import { loadWorkspaceEnvForProject } from '../../../../lib/workspace-env.js';
import { restoreReclaimedStack } from '../../../../lib/workspace/stack-restore.js';
import { jsonResponse } from '../../http-helpers.js';
import { EventStoreService } from '../../services/domain-services.js';
import { clearManualQueueRun, clearMergeRun, getMergeRun, listMergeRuns, mergeRunInFlight, setMergeRun, setMergeQueueAdvanceHandler, type MergeRunPatch } from '../../services/merge-queue-service.js';
import { getDerivedIssueState } from '../../services/derived-issue-state.js';
import { httpHandler } from '../http-handler.js';
import { rejectUnsafeDashboardMutationRequest } from '../dashboard-auth.js';
import { INTERNAL_TOKEN_HEADER, ensureInternalToken } from '../../../../lib/internal-token.js';
import { _serverManagedMerges } from '../specialists.js';
import { completePendingOperation, getPendingOperation, getProjectPath, getWorkspaceInfoForIssue, readJsonBody, setPendingOperation } from '../workspaces.js';
import { ensurePRExists } from './ensure-pr.js';
import { buildLocalMainRecoveryError } from './git-recovery-advice.js';
import { isBranchAlreadyRebased, pushApproveMain } from './merge-branch-git.js';
import { freshMergeArtifact } from './merge-artifact.js';
import { bringMembersUpToDate, doorMemberGit, doorMergeChainRefusal, memberConflictMessage, type MemberToUpdate } from './polyrepo-member-update.js';
import { awaitPolyrepoMergeReady, disarmPolyrepoMembers, disarmPolyrepoMembersOutcome, type PolyrepoMember } from './polyrepo-merge-readiness.js';
import { mergeSetHead, mergeSetHeadChanged, resolveMergeSetMembers, unknownReviewedRepos } from './polyrepo-merge-members.js';
import { postInternalPipelineNotifyRoute } from './internal-pipeline-notify.js';
import { dirtyTreeRefusal, guardedHeadPin, manualMergeStart, polyrepoHeadMoved, polyrepoMergeHeads, polyrepoMergeStart, readRepoHeads, readWorkspaceHead, resolveMergeTarget, verifiedHeadMoved, verifiedTreeRefusal, type GitRun } from './merge-target.js';
import { activeStrikeMerge, advanceMergeQueue, ensureAgentReadyForMerge, automaticMergeHead, automaticMergeStartRefusal, busyMergeRefusal, forgeMergeGate, journalQueueDrop, manualMergeHeadMoved, mergeHeadPin, mergeTargetRefusal, mergeVerificationOptions, normalMergeEligibility, rebaseWithAgentFallback, validateStrikeMergeRequest, type TriggerMergeRequest, type TriggerMergeResult } from './merge-strike.js';
import { syncBranchSteps } from './merge-agent-sync-steps.js';
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/**
 * Progress of the merge run this process is executing. In memory only
 * (PAN-3917 FR-12): the forge owns whether the PR merged, and
 * `services/derived-issue-state.ts` answers that. Nothing here is a status.
 */
const setStatus = (issueId: string, patch: MergeRunPatch): void => {
  setMergeRun(issueId, patch);
  // Every failing exit of `triggerMerge` funnels through here, so this is the
  // one place a merge failure is known — the merge itself has ~20 refusal and
  // error returns, and none of them is the outcome on its own.
  if (patch.phase !== 'failed') return;
  const workspacePath = getIssueWorkspacePath(issueId);
  if (!workspacePath) return;
  appendPipelineEntry(workspacePath, {
    type: 'merge.failed',
    issueId: issueId.toUpperCase(),
    source: 'merge-button',
    ...(patch.notes ? { data: { reason: patch.notes } } : {}),
  });
};

const gitIn = async (args: string[], cwd: string): Promise<string> =>
  (await execFileAsync('git', args, { cwd, env: await hostGitEnv(cwd), encoding: 'utf-8' })).stdout.trim();
export const shouldBlockApproveForDirtyStatus = (status: string): boolean =>
  status.trim() !== '' && !isOverdeckOwnedOnlyStatus(status);

function parseGitHubPullRequestUrl(url?: string | null): { owner: string; repo: string; number: number } | null {
  if (!url) return null;
  const match = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2],
    number: Number.parseInt(match[3], 10),
  };
}

// Exported for unit tests covering late-success merge reconciliation guards.
export async function reconcileGitHubMergeStatus(issueId: string, prUrl: string | null | undefined): Promise<boolean> {
  if (!prUrl) return false;

  const prRef = parseGitHubPullRequestUrl(prUrl);
  if (!prRef) return false;

  try {
    const { getPullRequestState } = await import('../../../../lib/github-app.js');
    const { appCoversRepo } = await import('../../../../lib/github-app-installations.js');
    if (!(await appCoversRepo(prRef.owner, prRef.repo))) return false;

    const prState = await getPullRequestState(prRef.owner, prRef.repo, prRef.number);
    console.log(`[merge] reconcileGitHubMergeStatus: ${issueId} PR #${prRef.number} merged=${prState.merged} state=${prState.state}`);
    if (!prState.merged) return false;

    setStatus(issueId, { phase: 'merged', notes: null });
    completePendingOperation(issueId, null);
    return true;
  } catch (err: any) {
    console.warn(`[merge] Failed to reconcile PR state for ${issueId}: ${err.message}`);
    return false;
  }
}


export { buildRichPRBody, ensurePRExists } from './ensure-pr.js';

// ─── Route: POST /api/issues/:issueId/sync-main ──────────────────────────

const postWorkspaceSyncMainRoute = HttpRouter.add(
  'POST',
  '/api/issues/:issueId/sync-main',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(undefined, issuePrefix);
    const requestedWorkspacePath = new URL(request.url, 'http://localhost').searchParams.get('workspacePath') ?? undefined;

    const workspaceInfo = getWorkspaceInfoForIssue(issueId);
    if (!requestedWorkspacePath && workspaceInfo.isRemote) {
      return jsonResponse(
        {
          success: false,
          error: 'Sync with Main is not supported for remote workspaces',
        },
        { status: 400 }
      );
    }

    const target = resolveIssueWorkspaceSyncTarget(issueId, projectPath, requestedWorkspacePath);
    if (!target) {
      return jsonResponse(
        { success: false, error: 'Workspace does not exist or is not owned by this issue' },
        { status: 400 }
      );
    }

    console.log(`[sync-main] Starting sync for ${issueId} at ${target.path} (${target.branchName})`);

    const result = yield* Effect.promise(() => syncMainIntoWorkspace(target.path, issueId));

    if (result.success) {
      if (result.alreadyUpToDate) {
        return jsonResponse({
          success: true,
          alreadyUpToDate: true,
          message: 'Already up to date with main', repos: result.repos,
        });
      }
      return jsonResponse({
        success: true,
        commitCount: result.commitCount || 0,
        changedFiles: result.changedFiles || [],
        message: `Synced ${result.commitCount || 0} commit(s) from main`, repos: result.repos,
      });
    } else {
      const status = result.reason?.includes('uncommitted') ? 400 : 500;
      return jsonResponse(
        {
          success: false,
          error: result.reason || 'Sync failed',
          conflictFiles: result.conflictFiles, repos: result.repos,
        },
        { status }
      );
    }
  }))
);

// ─── Shared triggerMerge logic ────────────────────────────────────────────────

// Per-project merge queue backed by SQLite (PAN-632).
// Replaces the in-memory _mergeQueues Map — survives server restarts.

/** Dequeue the next merge after current completes (success or failure). */
function dequeueNextMerge(projectKey: string, completedIssueId?: string): void {
  void advanceMergeQueue({
    dequeue: dequeueMerge,
    getDerivedState: (issueId) => getDerivedIssueState(issueId),
    triggerMerge: (issueId) => triggerMerge(issueId),
    dropped: (issueId, reason, merged) => { clearManualQueueRun(issueId); journalQueueDrop(issueId, reason, merged); },
    log: (message) => console.log(message),
    warn: (message) => console.warn(message),
  }, projectKey, completedIssueId).catch((err: unknown) =>
    console.warn(`[merge] Queue advance failed for ${projectKey}: ${err instanceof Error ? err.message : String(err)}`),
  );
}

/** PAN-5917: issues with a `triggerMerge` call running, claimed before its first await. */
const mergesInFlight = new Set<string>();

/**
 * PAN-5917: one merge per issue at a time. The queue walk, the Merge button and
 * the auto-merge executor can overlap on an issue while its readiness is still
 * being read, before any of them claims the project's merge slot. A second call
 * runs nothing and gets the answer a merge already under way gives.
 */
export async function triggerMerge(issueId: string, request: TriggerMergeRequest = { kind: 'normal' }): Promise<TriggerMergeResult> {
  const key = issueId.toUpperCase();
  if (mergesInFlight.has(key)) {
    return request.kind === 'strike'
      ? { success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' }
      : { success: false, statusCode: 400, error: 'Merge already in progress', outcome: 'merging', deferred: true };
  }
  mergesInFlight.add(key);
  try {
    return await runMerge(issueId, request);
  } finally {
    mergesInFlight.delete(key);
  }
}

async function runMerge(issueId: string, request: TriggerMergeRequest): Promise<TriggerMergeResult> {
  // FR-9: readiness is the forge's answer — approvals, green checks, and
  // mergeability — read fresh on every attempt. Nothing is remembered between
  // attempts except the progress of a run that is currently executing.
  const derived = await getDerivedIssueState(issueId);
  const run = getMergeRun(issueId);
  if (request.kind === 'strike') {
    if (activeStrikeMerge(getCurrentMerge((extractPrefix(issueId) ?? issueId.split('-')[0]).toLowerCase()) === issueId.toUpperCase() ? issueId.toUpperCase() : null, getPendingOperation(issueId))) return { success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' };
    const projectPath = getProjectPath(undefined, extractPrefix(issueId) ?? issueId.split('-')[0]);
    const strikeError = await validateStrikeMergeRequest(issueId, request, { projectPath, git: gitIn });
    if (strikeError) {
      if (mergeRunInFlight(getMergeRun(issueId))) setStatus(issueId, { notes: strikeError });
      return { success: false, statusCode: 409, error: strikeError };
    }
  } else {
    const pendingOp = run?.phase === 'merging' ? getPendingOperation(issueId) : null;
    const ineligible = normalMergeEligibility(derived, pendingOp?.type === 'merge' && pendingOp?.status === 'running', run);
    // PAN-4540: a merge of this issue already running ran nothing for this
    // call; deferred lets an automatic merge retry instead of failing its head.
    if (ineligible) return ineligible.outcome === 'merging' ? { ...ineligible, deferred: true } : ineligible;
  }
  const approvedHead = automaticMergeHead(request);
  // PAN-6070: an automatic polyrepo merge is gated on its whole merge set, pinned to the merge-set head it was scheduled at.
  const gate = request.kind === 'normal' && approvedHead && findProjectByTeam(extractPrefix(issueId) ?? issueId.split('-')[0])?.workspace?.type === 'polyrepo'
    ? { refusal: (await waitForGitLab(async () => (await import('../../services/merge-set-gate.js')).mergeSetDoorGate(issueId, approvedHead))).refusal, facts: undefined }
    : await waitForGitLab(() => forgeMergeGate(issueId, request));
  if (gate.refusal) return { ...gate.refusal, state: derived.state, refused: true };

  if (run?.phase === 'merging') {
    const pendingOp = getPendingOperation(issueId);
    console.log(
      `[merge] Clearing a stale in-flight merge run for ${issueId} (pending op: ${pendingOp?.status ?? 'absent'})`
    );
    clearMergeRun(issueId);
  }

  if (derived.state === 'merged') {
    return { success: false, statusCode: 400, error: 'Already merged', state: 'merged' };
  }

  const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
  const projectPath = getProjectPath(undefined, issuePrefix);
  const issueLower = issueId.toLowerCase();

  // Serialize merges per project via persistent SQLite queue (PAN-632).
  // Survives server restarts — no more lost queues.
  const projectKey = issuePrefix.toLowerCase();
  const normalizedId = issueId.toUpperCase();
  const currentlyMerging = getCurrentMerge(projectKey);
  if (request.kind === 'strike' && currentlyMerging === normalizedId) return { success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' };
  const busy = busyMergeRefusal(request, currentlyMerging, normalizedId);
  if (busy) return busy;
  if (currentlyMerging && currentlyMerging !== normalizedId) {
    // Another merge is in progress — queue this one
    const position = enqueueMerge(projectKey, normalizedId);
    setStatus(issueId, { phase: 'queued', step: 'queued' });
    console.log(`[merge] Queued ${issueId} (position ${position}, waiting for ${currentlyMerging})`);
    return {
      success: true,
      statusCode: 200,
      message: `Queued for merge (position ${position}, waiting for ${currentlyMerging})`,
      outcome: 'queued',
    };
  }
  // Mark as processing IMMEDIATELY — before any async work — to prevent race conditions.
  // SQLite write is atomic — no window for concurrent calls to both pass the check.
  enqueueMerge(projectKey, normalizedId);
  markMergeProcessing(projectKey, normalizedId);

  const workspaceInfo = getWorkspaceInfoForIssue(issueId);

  // Use the actual resolved workspace path (handles legacy feature-484 naming)
  const workspacePath = request.kind === 'strike'
    ? request.workspacePath
    : (!workspaceInfo.isRemote && workspaceInfo.localPath)
      ? workspaceInfo.localPath
      : join(projectPath, 'workspaces', `feature-${issueLower}`);
  const workspaceDirName = basename(workspacePath);
  // The MERGE door: past every eligibility refusal and holding the project's
  // merge slot, this merge is genuinely starting.
  appendPipelineEntry(workspacePath, {
    type: 'merge.attempted',
    issueId: normalizedId,
    source: 'merge-button',
    data: { kind: request.kind },
  });
  const branchName = request.kind === 'strike'
    ? request.branchName
    : workspaceDirName.startsWith('feature-')
      ? `feature/${workspaceDirName.slice('feature-'.length)}`
      : `feature/${issueLower}`;
  setStatus(issueId, { phase: 'merging', step: 'validating-pr' });
  const normalizedMergeId = issueId.toUpperCase();
  _serverManagedMerges.add(normalizedMergeId);
  setPendingOperation(issueId, 'merge');
  const refuseMerge = (error: string): TriggerMergeResult => {
    setStatus(issueId, { phase: 'failed', notes: error });
    completePendingOperation(issueId, error);
    return { success: false, statusCode: 409, error };
  };
  let queueAdvanced = false, preserveQueue = false;
  const advanceQueue = (): void => {
    if (queueAdvanced) return;
    queueAdvanced = true;
    _serverManagedMerges.delete(normalizedMergeId);
    dequeueNextMerge(projectKey, normalizedId);
  };
  try {
    if (request.kind === 'normal' && workspaceInfo.isRemote && workspaceInfo.vmName) {
      console.log(
        `[merge] Remote workspace detected for ${issueId}, using review artifact merge...`
      );
      const { getMergeSet, ensureMergeSetForIssue } = await import('../../../../lib/merge-set.js');
      const { getForgeAdapter } = await import('../../../../lib/forge.js');
      const remoteMergeSet = getMergeSet(issueId) || ensureMergeSetForIssue(issueId);
      const remotePrimaryRepo = remoteMergeSet?.repos[0];
      const remoteTargetBranch = remotePrimaryRepo?.targetBranch || 'main';
      const remoteForge = remotePrimaryRepo?.forge || 'github';

      const prResult = await ensurePRExists(issueId, { targetBranch: remoteTargetBranch });
      if (!prResult.prUrl) {
        const error = `Failed to create PR: ${prResult.error || 'Unknown error'}`;
        setStatus(issueId, { phase: 'failed', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 400, error };
      }
      const { artifactUrl, artifactId } = await freshMergeArtifact(issueId, remoteMergeSet, remotePrimaryRepo, prResult.prUrl);
      const remoteTargetRefusal = mergeTargetRefusal(gate.facts, artifactUrl);
      if (remoteTargetRefusal) return refuseMerge(remoteTargetRefusal.error);

      try {
        console.log(`[merge] Merging ${remoteForge} review artifact for ${issueId}...`);
        await getForgeAdapter(remoteForge).mergeReviewArtifact({
          forge: remoteForge,
          url: artifactUrl,
          id: artifactId,
          method: 'squash',
          ...mergeHeadPin(request, approvedHead ?? gate.facts?.headSha),
        });

        setStatus(issueId, { phase: 'merged', notes: null });
        completePendingOperation(issueId, null);

        const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
        await postMergeLifecycle(issueId, projectPath);

        const remotePrNumber = prResult.prUrl.match(/\/pull\/(\d+)/)?.[1] ?? '?';
        return {
          success: true,
          statusCode: 200,
          message: `Successfully merged PR #${remotePrNumber} for ${issueId}`,
          outcome: 'merged',
          prUrl: prResult.prUrl,
          remote: true,
        };
      } catch (remoteErr: any) {
        const mergeErrorMessage = `Remote merge failed: ${remoteErr.message}`;
        console.error(`[merge] Remote merge failed for ${issueId}:`, remoteErr);
        setStatus(issueId, { phase: 'failed', notes: mergeErrorMessage });
        completePendingOperation(issueId, remoteErr.message);
        return {
          success: false,
          statusCode: 500,
          error: mergeErrorMessage,
        };
      }
    }
    const projectConfig = findProjectByTeam(issuePrefix);
    const isPolyrepo = projectConfig?.workspace?.type === 'polyrepo';
    if (!existsSync(workspacePath)) {
      const error = 'Workspace does not exist';
      const retryable = request.kind === 'normal' && !workspaceInfo.isRemote && !isPolyrepo;
      setStatus(issueId, { phase: retryable && approvedHead ? 'queued' : 'failed', notes: error });
      completePendingOperation(issueId, error);
      return { success: false, statusCode: retryable ? 500 : 400, error, ...(retryable ? { retryable: true } : {}) };
    }
    if (isPolyrepo && projectConfig?.workspace?.repos) {
      console.log(`[merge] Polyrepo detected for ${issueId}, coordinating merge set...`);
      const { upsertMergeSet, withRepoState } = await import('../../../../lib/merge-set.js');
      const { runQualityGates } = await import('../../../../lib/cloister/validation.js');
      const { getForgeAdapter } = await import('../../../../lib/forge.js');
      const { messageAgent } = await import('../../../../lib/agents.js');
      // PAN-3917: which repos still need merging is asked of the forge and git HERE, on every attempt (PAN-6070: shared with the merge-set gate).
      const preflight = await waitForGitLab(() => resolveMergeSetMembers(issueId));
      if ('missing' in preflight) {
        setStatus(issueId, { phase: 'failed', notes: preflight.missing });
        completePendingOperation(issueId, preflight.missing);
        return { success: false, statusCode: 400, error: preflight.missing };
      }
      let mergeSet = preflight.mergeSet;
      // PAN-5963 backstop: a reviewed repo outside the set would be skipped and the set called merged.
      const reviewedForSet = await reviewedHeadsForMerge(issueId);
      const unknownRepos = unknownReviewedRepos(reviewedForSet, mergeSet);
      if (unknownRepos.length > 0) return refuseMerge(`Cannot merge: the review approved ${unknownRepos.join(', ')}, which the merge set for ${issueId} does not include, so the merge would skip it`);
      // PAN-6070 review: on the preflight this merge acts on, a skipped member whose reviewed change its target lacks holds an automatic merge.
      const vanished = approvedHead && 'heads' in reviewedForSet ? await (await import('../../services/merge-set-gate.js')).vanishedReviewedChange(preflight, reviewedForSet.heads) : null;
      if (vanished) return { ...refuseMerge(`Cannot merge: ${vanished}`), refused: true };

      if (preflight.blockers.length > 0) {
        const error = preflight.blockers.join('; ');
        mergeSet = { ...mergeSet, status: 'failed', updatedAt: new Date().toISOString() };
        upsertMergeSet(mergeSet);
        setStatus(issueId, { phase: 'failed', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 409, error };
      }
      upsertMergeSet(mergeSet);
      const activeRepos = preflight.activeRepos;

      if (activeRepos.length === 0) {
        mergeSet = { ...mergeSet, status: 'merged', updatedAt: new Date().toISOString() };
        upsertMergeSet(mergeSet);
        setStatus(issueId, {
          phase: 'merged', notes: null
        });
        completePendingOperation(issueId, null);
        const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
        advanceQueue();
        await postMergeLifecycle(issueId, projectPath);
        return {
          success: true, statusCode: 200, message: `No changed repos remain for ${issueId}`,
          outcome: 'merged', repos: [],
        };
      }

      // PAN-5782, PAN-5786: each repo merges only the head the server recorded for its approval (or its checked rebase).
      const reviewed = await reviewedHeadsForMerge(issueId);
      // PAN-6070 (D6): an automatic merge whose approval is gone or changed is refused (its row blocks), not failed.
      if ('refusal' in reviewed) return approvedHead ? { ...refuseMerge(reviewed.refusal), refused: true } : refuseMerge(reviewed.refusal);
      if (approvedHead && mergeSetHead(reviewed.anchor) !== approvedHead) return { ...refuseMerge(mergeSetHeadChanged(mergeSetHead(reviewed.anchor), approvedHead)), refused: true };
      // PAN-5963: check membership again on the read the merge acts on; an approval can land between the reads.
      const unknownAfterReview = unknownReviewedRepos(reviewed, mergeSet);
      if (unknownAfterReview.length > 0) return refuseMerge(`Cannot merge: the review approved ${unknownAfterReview.join(', ')}, which the merge set for ${issueId} does not include, so the merge would skip it`);
      const agentId = `agent-${issueId.toLowerCase()}`;

      mergeSet = {
        ...mergeSet,
        status: 'merging',
        updatedAt: new Date().toISOString(),
      };
      upsertMergeSet(mergeSet);

      const mergeResults: Array<{
        repo: string;
        success: boolean;
        message: string;
        testsStatus?: string;
      }> = [];
      // PAN-5815: the door's push runs the repo's pre-push hook, which may take minutes. PAN-5814: no replace refs.
      // PAN-6735: each member's git and gh/glab run through the git dir its registered checkout records, never the member's .git file.
      const memberEnvs = new Map<string, NodeJS.ProcessEnv>();
      const memberEnv = (repoKey: string): NodeJS.ProcessEnv => {
        const env = memberEnvs.get(repoKey);
        if (!env) throw new Error(`Refused to run git in ${repoKey}: it has no trusted git environment`);
        return env;
      };
      const repoGit = (repoKey: string) => async (args: string) => doorMemberGit(join(workspacePath, repoKey), memberEnv(repoKey))(args);
      // PAN-5815: the head each repo's review approval recorded; every check of what merges compares with it.
      const reviewedHeads = new Map<string, string>();
      const doorMembers: MemberToUpdate[] = [];

      for (const repo of activeRepos) {
        const repoWorkspacePath = join(workspacePath, repo.repoKey);
        if (!existsSync(repoWorkspacePath) || !existsSync(join(repoWorkspacePath, '.git'))) {
          const error = `Workspace repo ${repo.repoKey} is missing`;
          mergeResults.push({ repo: repo.repoKey, success: false, message: error });
          continue;
        }
        try {
          memberEnvs.set(repo.repoKey, await workspaceRootGitEnv(issueId, { repoKey: repo.repoKey, dir: repoWorkspacePath }));
        } catch (envErr) {
          return refuseMerge(envErr instanceof Error ? envErr.message : String(envErr));
        }

        // PAN-5780, PAN-5782, PAN-5815, PAN-5814: every repo must be at its recorded reviewed head, or that head plus clean merges of the target and bookkeeping-only commits.
        const start = await polyrepoMergeStart(repoGit(repo.repoKey), repo, issueId, reviewed.heads);
        if ('refusal' in start) return refuseMerge(`${repo.repoKey}: ${start.refusal}`);
        reviewedHeads.set(repo.repoKey, start.reviewedHead);
        doorMembers.push({ repoKey: repo.repoKey, sourceBranch: repo.sourceBranch, targetBranch: repo.targetBranch, reviewedHead: start.reviewedHead, pushedHead: start.head, workspaceHead: start.workspace, unpushed: start.unpushed });
      }

      if (mergeResults.some(result => !result.success)) {
        const failedDetails = mergeResults.filter(r => !r.success).map(r => `${r.repo}: ${r.message}`).join('; ');
        const error = `Polyrepo merge prerequisites failed for ${issueId}: ${failedDetails}`;
        setStatus(issueId, { phase: 'failed', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 400, error, repos: mergeResults };
      }

      // PAN-5815: the door merges the target into every repo that is behind, itself; the work agent is never asked to rebase.
      setStatus(issueId, { step: 'rebasing', notes: 'Bringing every repo up to date with its target branch…' });
      const update = await bringMembersUpToDate(doorMembers, repoGit, repoKey => dirtyTreeRefusal(repoGit(repoKey), `${repoKey}'s workspace`));
      if ('refusal' in update) return refuseMerge(update.refusal);
      if ('conflicts' in update) {
        for (const { repoKey } of update.conflicts) mergeSet = withRepoState(mergeSet, repoKey, { rebaseStatus: 'failed' });
        upsertMergeSet(mergeSet);
        const conflicted = update.conflicts.map(({ repoKey, files }) => `${repoKey} (${files.slice(0, 5).join(', ') || 'unnamed paths'})`).join(', ');
        let told: string;
        try {
          told = (await ensureAgentReadyForMerge(issueId, workspacePath, memberConflictMessage(issueId, update.conflicts), { agentId })).detail;
        } catch (agentErr) {
          told = `The work agent could not be told (${agentErr instanceof Error ? agentErr.message : String(agentErr)}).`;
        }
        return refuseMerge(`Cannot merge: merging the target branch conflicts in ${conflicted}; no repo was changed. `
          + `Resolve it with \`pan sync-main ${issueId}\`, push, and re-request review. ${told}`);
      }
      for (const repo of activeRepos) mergeSet = withRepoState(mergeSet, repo.repoKey, { rebaseStatus: 'passed' });
      upsertMergeSet(mergeSet);
      if (update.merged.length > 0) console.log(`[merge] ${issueId}: merged the target branch into ${update.merged.join(', ')} and pushed`);

      // PAN-5773: each repo merges, pinned, the workspace HEAD its gates verify (re-checked after them).
      const polyHeads = await polyrepoMergeHeads(activeRepos, repo => readRepoHeads(repoGit(repo.repoKey), repo.sourceBranch, `${repo.repoKey}'s workspace`));
      if ('refusal' in polyHeads) return refuseMerge(polyHeads.refusal);
      // PAN-5815: every head that merges is checked again, after the last push, against its reviewed head.
      for (const repo of activeRepos) {
        const refusal = await doorMergeChainRefusal(repoGit(repo.repoKey), {
          repoKey: repo.repoKey, reviewedHead: reviewedHeads.get(repo.repoKey)!, head: polyHeads.heads.get(repo.repoKey)!, targetBranch: repo.targetBranch,
        });
        if (refusal) return refuseMerge(refusal);
      }
      setStatus(issueId, { phase: 'verifying', notes: null });
      // PAN-2461: gates must run with rendered placeholders and the workspace ROOT.
      // The previous call passed the repo subdir (doubling gate.path → <ws>/fe/fe)
      // and no placeholders (docker exec hit the literal "myn-{{FEATURE_FOLDER}}-fe-1").
      const featureFolder = basename(workspacePath);
      const gatePlaceholders = {
        FEATURE_NAME: featureFolder.replace(/^feature-/, ''),
        FEATURE_IDENT: toFeatureIdent(featureFolder.replace(/^feature-/, '')),
        FEATURE_FOLDER: featureFolder,
        BRANCH_NAME: `feature/${featureFolder.replace(/^feature-/, '')}`,
        COMPOSE_PROJECT: `${basename(projectPath)}-${featureFolder}`,
        DOMAIN: projectConfig?.workspace?.dns?.domain || 'localhost',
        PROJECT_NAME: basename(projectPath),
        PROJECT_PATH: projectPath,
        PROJECTS_DIR: dirname(projectPath),
        WORKSPACE_PATH: workspacePath,
      };

      for (const repo of activeRepos) {
        const repoConfig = projectConfig.workspace.repos.find(configRepo => configRepo.name === repo.repoKey);
        const gateIdentifiers = new Set<string>([
          repo.repoKey,
          repoConfig?.path || '',
        ].filter(Boolean));
        const gates = Object.fromEntries(
          Object.entries(projectConfig.quality_gates || {}).filter(
            ([, gate]) => gate.path && gateIdentifiers.has(gate.path)
          )
        );

        mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'running' });
        upsertMergeSet(mergeSet);

        if (Object.keys(gates).length === 0) {
          mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'skipped' });
          upsertMergeSet(mergeSet);
          continue;
        }

        await restoreReclaimedStack({ issueId, workspacePath, trigger: 'verification' }); // PAN-5250: container gates exec into the stack
        const gateResults = await runQualityGates(gates, workspacePath, 'pre_push', {
          placeholders: { ...gatePlaceholders, CHANGED_BASE: `origin/${repo.targetBranch}` },
          workspaceEnv: loadWorkspaceEnvForProject(projectConfig, workspacePath),
        });
        const failedGate = gateResults.find(result => !result.passed && result.required !== false);
        if (failedGate) {
          // PAN-5809: name an infra-unavailable gate's reason (e.g. its workspace container is not running).
          const error = `Polyrepo post-rebase verification failed for ${repo.repoKey} at ${failedGate.name}${failedGate.infraUnavailable && failedGate.error ? `: ${failedGate.error}` : ''}`;
          mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'failed' });
          upsertMergeSet(mergeSet);
          // PAN-6070 (D6): infrastructure that is down (a stopped container) is retried by an automatic merge.
          const retryable = !!approvedHead && !!failedGate.infraUnavailable;
          setStatus(issueId, { phase: retryable ? 'queued' : 'failed', notes: error });
          completePendingOperation(issueId, error);
          return { success: false, statusCode: 500, error, ...(retryable ? { retryable: true } : {}) };
        }

        mergeSet = withRepoState(mergeSet, repo.repoKey, { repoVerification: 'passed' });
        upsertMergeSet(mergeSet);
      }

      const polyMoved = await polyrepoHeadMoved(polyHeads.heads, repoKey => readWorkspaceHead(repoGit(repoKey)));
      if (polyMoved) return refuseMerge(polyMoved);
      // PAN-6514: re-check acceptance evidence at every repo's reviewed head before any member is armed.
      const acceptanceRefusal = await acceptanceMergeRefusal(issueId, [...reviewedHeads].map(([repoKey, sha]) => ({ repoKey, sha })));
      if (acceptanceRefusal) return { ...refuseMerge(acceptanceRefusal), refused: true };
      setStatus(issueId, { phase: 'merging' });
      // PAN-5826: merge no member until every member can merge now; on a failure, disarm and report.
      // PAN-6070: an automatic merge needs a pipeline that ran, except on a member that declares `ci: none`, as the gate allows.
      const strictPipeline = (repoKey: string) => !!approvedHead && projectConfig?.workspace?.repos?.find(configRepo => configRepo.name === repoKey)?.ci !== 'none';
      const members: PolyrepoMember[] = activeRepos.map(repo => ({
        repoKey: repo.repoKey, forge: repo.forge, artifactUrl: repo.artifactUrl, artifactId: repo.artifactId,
        cwd: join(workspacePath, repo.repoKey), env: memberEnv(repo.repoKey), head: polyHeads.heads.get(repo.repoKey), ...(strictPipeline(repo.repoKey) ? { requirePipelineRun: true } : {}),
      }));
      // PAN-6070 review: an automatic attempt checks once, unless it just pushed a target merge, which it must land in this attempt (D9).
      const notReady = await awaitPolyrepoMergeReady(members, getForgeAdapter, approvedHead && update.merged.length === 0 ? { timeoutMs: 0 } : {});
      if (notReady) {
        const disarmed = await disarmPolyrepoMembersOutcome(members, new Set(), getForgeAdapter);
        const error = `${notReady} (${disarmed.report})`;
        // PAN-6070 (D6): members still pending when the wait ran out defer an automatic merge, unless one landed (or is unknown): a half-landed set fails.
        if (!approvedHead || !notReady.startsWith('Cannot merge: after ') || disarmed.merged.length + disarmed.unknown.length > 0) return refuseMerge(error);
        setStatus(issueId, { phase: 'queued', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 409, error, deferred: true, outcome: 'queued' };
      }
      for (const repo of activeRepos) {
        const repoWorkspacePath = join(workspacePath, repo.repoKey);
        try {
          mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'merging' });
          upsertMergeSet(mergeSet);
          await getForgeAdapter(repo.forge).mergeReviewArtifact({
            forge: repo.forge,
            url: repo.artifactUrl,
            id: repo.artifactId,
            cwd: repoWorkspacePath,
            env: memberEnv(repo.repoKey),
            method: 'squash',
            matchHeadCommit: polyHeads.heads.get(repo.repoKey),
            ...(strictPipeline(repo.repoKey) ? { requirePipelineRun: true } : {}),
          });
          mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'merged' });
          upsertMergeSet(mergeSet);
          mergeResults.push({
            repo: repo.repoKey,
            success: true,
            message: `Merged via ${repo.forge}`,
          });
        } catch (mergeErr: any) {
          const error = mergeErr.message || 'Artifact merge failed';
          mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'failed' });
          upsertMergeSet(mergeSet);
          mergeResults.push({ repo: repo.repoKey, success: false, message: error });
          break;
        }
      }

      const failedRepos = mergeResults.filter(r => !r.success);

      if (failedRepos.length > 0) {
        const landed = new Set(mergeResults.filter(r => r.success).map(r => r.repo));
        const error = `Polyrepo merge failed for: ${failedRepos
          .map(r => `${r.repo} (${r.message})`)
          .join(', ')}. ${await disarmPolyrepoMembers(members, landed, getForgeAdapter)}`;
        mergeSet = {
          ...mergeSet,
          status: 'failed',
          updatedAt: new Date().toISOString(),
        };
        upsertMergeSet(mergeSet);
        setStatus(issueId, { phase: 'failed', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 500, error, repos: mergeResults };
      }

      mergeSet = {
        ...mergeSet,
        status: 'merged',
        updatedAt: new Date().toISOString(),
      };
      upsertMergeSet(mergeSet);
      setStatus(issueId, { phase: 'merged', notes: null });
      completePendingOperation(issueId, null);

      const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
      advanceQueue();
      await postMergeLifecycle(issueId, projectPath);

      return {
        success: true,
        statusCode: 200,
        message: `Polyrepo merge complete for ${issueId}`,
        outcome: 'merged',
        repos: mergeResults,
      };
    }

    // Monorepo / single-repo merge: PR-based flow
    const { getMergeSet, ensureMergeSetForIssue } = await import('../../../../lib/merge-set.js');
    const { getForgeAdapter } = await import('../../../../lib/forge.js');
    const monorepoMergeSet = getMergeSet(issueId) || ensureMergeSetForIssue(issueId);
    const primaryRepo = monorepoMergeSet?.repos[0];
    const targetBranch = primaryRepo?.targetBranch || 'main';
    const primaryForge = primaryRepo?.forge || 'github';

    // PAN-6735: git and gh in the workspace run through the git dir the registered checkout records for it.
    const gitEnvFor = workspaceGitEnvFor(issueId, primaryRepo?.repoKey);
    let wsEnv: NodeJS.ProcessEnv;
    try {
      wsEnv = await gitEnvFor(workspacePath);
    } catch (envErr) {
      return refuseMerge(envErr instanceof Error ? envErr.message : String(envErr));
    }
    const inWorkspace = (timeout: number) => ({ cwd: workspacePath, encoding: 'utf-8' as const, timeout, env: wsEnv });

    // Step 1: Ensure PR exists (creates if needed)
    const prResult = await ensurePRExists(issueId, { cwd: workspacePath, branchName, targetBranch, env: wsEnv });
    if (!prResult.prUrl) {
      const error = `Failed to create PR: ${prResult.error || 'Unknown error'}`;
      setStatus(issueId, { phase: 'failed', notes: error });
      completePendingOperation(issueId, error);
      return { success: false, statusCode: 400, error };
    }

    const { artifactUrl, artifactId } = await freshMergeArtifact(issueId, monorepoMergeSet, primaryRepo, prResult.prUrl);
    const githubPrRef = primaryForge === 'github' ? parseGitHubPullRequestUrl(artifactUrl) : null;
    const prNumber = githubPrRef ? String(githubPrRef.number) : undefined;
    if (primaryForge === 'github' && !prNumber) {
      const error = `Could not parse PR number from URL: ${artifactUrl}`;
      setStatus(issueId, { phase: 'failed', notes: error });
      completePendingOperation(issueId, error);
      return { success: false, statusCode: 400, error };
    }

    const targetRefusal = mergeTargetRefusal(gate.facts, artifactUrl);
    if (targetRefusal) return refuseMerge(targetRefusal.error);

    let preMergePrState: GitHubPullRequestState | undefined;
    // Reject stale prUrl state from cancel-flow or manual closure before rebase/merge (PAN-509).
    if (githubPrRef) {
      try {
        const { getPullRequestState } = await import('../../../../lib/github-app.js');
        const { appCoversRepo } = await import('../../../../lib/github-app-installations.js');
        if (await appCoversRepo(githubPrRef.owner, githubPrRef.repo)) {
          const prState = await getPullRequestState(githubPrRef.owner, githubPrRef.repo, githubPrRef.number);
          preMergePrState = prState;
          if (prState.state !== 'OPEN' && !prState.merged) {
            const error = `PR #${githubPrRef.number} is ${prState.state} (not OPEN). Overdeck state is out of sync — likely a cancel-flow left a stale prUrl. Re-open the work agent to create a fresh PR, or reset review state.`;
            console.error(`[merge] ${error}`);
            setStatus(issueId, { phase: 'failed', notes: error });
            completePendingOperation(issueId, error);
            return { success: false, statusCode: 409, error };
          }
          // Surface failing required checks before branch protection turns them into a generic merge error
          // (PAN-611/PAN-544).
          if (prState.checksFailed && !prState.merged) {
            const error = `GitHub PR #${githubPrRef.number} has failing required checks on HEAD ${prState.headSha.slice(0, 8)}. Fix CI before merging — see ${prState.url || 'the PR page'} for details.`;
            console.error(`[merge] ${error}`);
            setStatus(issueId, { phase: 'failed', notes: error });
            completePendingOperation(issueId, error);
            // PAN-4540: no merge ran, and the merge gate re-checks this before it re-arms the row.
            return { success: false, statusCode: 409, error, refused: true };
          }
          // Defense-in-depth: refuse to merge when the PR is CONFLICTING with its base.
          // Without this, a clean-CI-but-conflicting PR sails into the rebase/retry loop in
          // forge.ts and churns for minutes before a generic timeout. The mergeable/
          // mergeableState fields are already on prState from getPullRequestState. Writing a
          // merge_conflict blocker back into review status drops the row out of the
          // "Awaiting Merge" queue and into "Blocked from Merge" with a clear reason even if
          // the GitHub webhook that normally populates blockerReasons was delayed or dropped
          // (the reactive-only gap that let PAN-1574 show a live MERGE button). PAN-1619-followup.
          if ((prState.mergeable === false || prState.mergeableState === 'dirty') && !prState.merged) {
            const error = `GitHub PR #${githubPrRef.number} is CONFLICTING with ${prState.baseBranch}. Resolve conflicts before merging — see ${prState.url || 'the PR page'}.`;
            console.error(`[merge] ${error}`);
            setStatus(issueId, { phase: 'failed', notes: error });
            completePendingOperation(issueId, error);
            return { success: false, statusCode: 409, error, refused: true };
          }
          if (prState.merged) {
            console.log(`[merge] PR #${githubPrRef.number} for ${issueId} is already merged — running post-merge lifecycle`);
            setStatus(issueId, { phase: 'merged', notes: null });
            completePendingOperation(issueId, null);
            const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
            await postMergeLifecycle(issueId, projectPath, branchName);
            return {
              success: true,
              statusCode: 200,
              message: `PR #${githubPrRef.number} for ${issueId} was already merged`,
              outcome: 'merged',
              prUrl: prResult.prUrl,
            };
          }
        }
      } catch (prStateErr: any) {
        console.warn(`[merge] Pre-merge PR state check failed for ${issueId}: ${prStateErr.message} — proceeding (check is best-effort)`);
      }
    }

    const { postMergeLifecycle } = await import(
      '../../../../lib/cloister/merge-agent.js'
    );
    const { beginShipLog, appendShipLog } = await import('../../../../lib/cloister/ship-log.js');
    let rebaseResult: { success: boolean; reason?: string; conflictFiles?: string[]; newHead?: string; retryable?: boolean } | undefined;
    const canMergeCleanPrDirectly = preMergePrState?.mergeable === true && preMergePrState.mergeableState === 'clean' && !preMergePrState.checksFailed && !preMergePrState.checksPending && !preMergePrState.draft && !preMergePrState.merged;

    const wsGit: GitRun = args => execAsync(`git ${args}`, inWorkspace(30000));
    const manualStart = approvedHead ? null : await manualMergeStart(wsGit, branchName, gate.facts?.headSha);
    if (manualStart && 'refusal' in manualStart) return refuseMerge(manualStart.refusal);
    const startRefusal = approvedHead
      ? await automaticMergeStartRefusal(approvedHead, canMergeCleanPrDirectly ? preMergePrState!.headSha : null, workspacePath, branchName,
        async (args, cwd) => (await execFileAsync('git', args, { cwd, encoding: 'utf-8', timeout: 15_000, env: wsEnv })).stdout.trim())
      : null;
    if (startRefusal?.retryable) rebaseResult = { success: false, reason: startRefusal.reason, retryable: true };
    else if (startRefusal) return refuseMerge(startRefusal.reason);
    else if (canMergeCleanPrDirectly) {
      const moved = manualMergeHeadMoved(request, gate.facts?.headSha, preMergePrState!.headSha);
      if (moved) return refuseMerge(moved);
      console.log(`[merge] PR is CLEAN — merging directly without rebase for ${issueId}`);
      rebaseResult = { success: true, newHead: approvedHead ?? preMergePrState!.headSha };
    } else {
      const agentId = request.kind === 'strike' ? request.recoveryTarget : `agent-${issueId.toLowerCase()}`;
      const rebaseMsg = request.kind === 'strike'
        ? `STRIKE PR UPDATE REQUEST: bring ${branchName} up to date with ${targetBranch} (\`pan sync-main ${issueId}\`), resolve conflicts, run the full quality gates, and push only ${branchName}. Do NOT merge the pull request or push ${targetBranch}.`
        : `MERGE REQUESTED: The human has clicked MERGE for ${issueId}. The server could not bring ${branchName} up to date with ${targetBranch} by itself, so update it and push:\n\n${syncBranchSteps(issueId, targetBranch)}\n\nAfter pushing, the server will handle verification and merge automatically. Do NOT run gh pr merge yourself.`;

      setStatus(issueId, { step: 'rebasing' });
      console.log(`[merge] Rebasing ${branchName} onto ${targetBranch} for ${issueId} (agent=${(await isAlive(agentId)).alive ? 'running' : 'not confirmed running'})...`);
      beginShipLog(issueId);
      appendShipLog(issueId, `Ship started: rebasing ${branchName} onto ${targetBranch}…`, 'rebasing');

      // Pre-check: if origin/<branch> already contains origin/<target>, the branch
      // is already rebased — no rebase or push is needed.
      // #4066 review (R3-1): never for an automatic merge. The shortcut reads the
      // PR branch now, so a push after the start check would become the verified
      // and pinned head. `rebaseFeatureBranch` with `expectedHead` answers an
      // up-to-date approved head with the approved head itself.
      const { alreadyRebased, currentHead } = approvedHead
        ? { alreadyRebased: false, currentHead: undefined }
        : await isBranchAlreadyRebased(workspacePath, branchName, targetBranch, wsEnv);

      if (alreadyRebased && currentHead) {
        const moved = manualMergeHeadMoved(request, gate.facts?.headSha, currentHead);
        if (moved) return refuseMerge(moved);
        console.log(`[merge] ${branchName} already contains origin/${targetBranch} — skipping rebase request for ${issueId}`);
        rebaseResult = { success: true, newHead: currentHead };
      } else {
        // PAN-5780: local verification refuses a dirty tree; refuse it before the rebase pushes a head that needs a new review.
        const dirty = manualStart ? await dirtyTreeRefusal(wsGit) : null;
        if (dirty) return refuseMerge(dirty);
        rebaseResult = await rebaseWithAgentFallback({
          issueId,
          workspacePath,
          branchName,
          targetBranch,
          agentId,
          rebaseMsg,
          allowFreshStart: request.kind !== 'strike',
          liveAgentOnly: request.kind === 'strike',
          gitEnvFor,
          ...(approvedHead ? { expectedHead: approvedHead } : manualStart ? { reviewedHead: manualStart.head } : {}),
          setStatus: update => setStatus(issueId, update),
        });
      }
    }

    if (!rebaseResult) throw new Error(`Rebase escalation produced no result for ${issueId}`);
    if (!rebaseResult.success) {
      const error = rebaseResult.reason || 'Rebase failed';
      if (rebaseResult.retryable) {
        setStatus(issueId, { phase: approvedHead ? 'queued' : 'failed', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 500, error, retryable: true };
      }
      setStatus(issueId, { phase: 'failed', notes: error });
      completePendingOperation(issueId, error);

      // Post PR comment about failure
      try {
        if (artifactUrl) {
          const body = rebaseResult.conflictFiles?.length
            ? `## Merge Failed — Rebase Conflicts\n\nConflicts in: ${rebaseResult.conflictFiles.join(', ')}\n\nThe work agent has been notified to resolve conflicts.`
            : `## Merge Failed\n\n${error}`;
          await getForgeAdapter(primaryForge).commentOnArtifact({
            forge: primaryForge,
            url: artifactUrl,
            id: artifactId,
            cwd: workspacePath,
            env: wsEnv,
            body,
          });
        }
      } catch { /* non-fatal */ }

      return { success: false, statusCode: 500, error };
    }

    setStatus(issueId, { step: 'stripping-planning' });
    // Strip .planning/ artifacts before merge — these are workspace-local
    // scratch files (STATE.md, feedback/) that must never land on main (#888).
    try {
      const { stdout: hasPlanning } = await execAsync(
        'git ls-files -- .planning/ 2>/dev/null || true',
        inWorkspace(10000)
      );
      // #4066 review: stripping pushes a new head, which an automatic merge's pin refuses.
      if (hasPlanning.trim() && approvedHead) return refuseMerge(`Cannot merge automatically: ${branchName} tracks .planning/ files, which only a manual merge strips`);
      if (hasPlanning.trim()) {
        // PAN-5780: the strip commit takes the whole index, so nothing else may be staged, Overdeck's own files included.
        const staged = (await wsGit('diff --cached --name-only')).stdout.trim().split('\n').filter(Boolean);
        const dirty = staged.length ? `Cannot merge: the workspace has staged changes (${staged.slice(0, 5).join(', ')}), which the .planning/ strip commit would land unreviewed; unstage them, then merge again` : await dirtyTreeRefusal(wsGit);
        if (dirty) return refuseMerge(dirty);
        console.log(`[merge] Stripping .planning/ artifacts from ${branchName} before merge...`);
        await execAsync('git rm -r --cached .planning/', inWorkspace(10000));
        await execAsync(`git commit -m "chore: strip .planning/ before merge"`, inWorkspace(10000));
        await execAsync(`git push --force-with-lease origin HEAD:${branchName}`, inWorkspace(30000));
        // The strip is the head this manual merge now lands and pins.
        rebaseResult.newHead = (await execAsync('git rev-parse HEAD', inWorkspace(10000))).stdout.trim();
        console.log(`[merge] Stripped .planning/ from ${branchName}`);
      }
    } catch (stripErr: any) {
      console.warn(`[merge] Failed to strip .planning/ from ${branchName}: ${stripErr.message}`);
      // Non-fatal: proceed to verification. The no-planning-on-main guardrail
      // will catch any .planning/ files that slip through.
    }
    // PAN-5773: one SHA is CI-checked, verified, stamped and pinned (merge-target.ts).
    const workspaceHead = () => readWorkspaceHead(wsGit);
    const target = resolveMergeTarget(approvedHead !== null, rebaseResult.newHead, approvedHead ? null : await workspaceHead());
    if ('refusal' in target) return refuseMerge(target.refusal);
    const targetSha = target.sha;

    // Step 3: Post-rebase verification gate ensures the rebase remains valid before merging.
    setStatus(issueId, { phase: 'verifying', step: 'verifying', notes: null });

    // PAN-2487: skip redundant local gates when CI is green on this exact tip.
    // A rebase produces a new SHA and an interrupted worker has no terminal
    // result, so both cases still require local verification.
    // PAN-3917: the "fresh terminal verification" guard keyed off the record's
    // stored verification status of `running`. With no record there is no interrupted
    // marker to carry across attempts — an interrupted run simply is not green
    // on the tip, so the CI check below already refuses to skip.
    let skipLocalVerification = false;
    if (primaryForge === 'github' && artifactUrl) {
      try {
        const { parsePullRequestRef, getCiCheckRunsState, isGitHubAppConfigured } = await import('../../../../lib/github-app.js');
        const { appCoversRepo } = await import('../../../../lib/github-app-installations.js');
        if (isGitHubAppConfigured()) {
          const ref = parsePullRequestRef({ url: artifactUrl });
          if (ref && await appCoversRepo(ref.owner, ref.repo)) {
            const tipSha = targetSha;
            const ci = await getCiCheckRunsState(ref.owner, ref.repo, tipSha);
            if (ci.green && ci.total > 0) {
              skipLocalVerification = true;
              console.log(`[merge] CI is green on ${tipSha.slice(0, 8)} (${ci.successCount}/${ci.total} checks) — skipping redundant local verification for ${issueId} (PAN-2487)`);
              setStatus(issueId, { notes: `Local verification skipped: CI green on ${tipSha.slice(0, 8)} (${ci.successCount}/${ci.total} checks)` });
            } else {
              console.log(`[merge] CI on tip not green (verdict=${ci.verdict}, total=${ci.total}) — running local verification for ${issueId}`);
            }
          }
        }
      } catch (ciErr: any) {
        console.warn(`[merge] CI-state check failed (${ciErr.message?.slice(0, 120)}) — falling back to local verification for ${issueId}`);
      }
    }
    if (skipLocalVerification) appendShipLog(issueId, '✓ Local verification skipped — CI already green on this exact commit', 'verifying');
    const treeRefusal = skipLocalVerification ? null : verifiedTreeRefusal(targetSha, await workspaceHead(), 'start') ?? await dirtyTreeRefusal(wsGit, undefined, ['.planning/']); // PAN-5780: the strip leaves .planning/ untracked; it never merges
    if (treeRefusal) return refuseMerge(treeRefusal);
    const verifyResult = skipLocalVerification
      ? { outcome: 'passed' as const }
      : await (async () => {
        console.log(`[merge] Running post-rebase verification for ${issueId}...`);
        appendShipLog(issueId, 'Running post-rebase verification (full quality-gate suite)…', 'verifying');
        const { runVerificationForIssue } = await import('../../../../lib/cloister/verification-runner.js');
        return Effect.runPromise(runVerificationForIssue(issueId, workspacePath, { isRemote: false }, 'merge-verify',
          { ...mergeVerificationOptions(request), onGateLog: (line) => appendShipLog(issueId, line, 'verifying') },
        ));
      })();
    // Inlined from lib/cloister/merge-verification.ts: that helper's whole body
    // was a review-status record write (PAN-3917).
    if (verifyResult.outcome === 'deferred') {
      // PAN-5774: the executor retries an automatic merge and the queue replays a manual
      // feature merge; a manual strike ends failed (a replay would land it as a feature, PAN-4750).
      const replayed = request.kind === 'normal' && !approvedHead;
      const message = `Post-rebase verification deferred: ${verifyResult.reason} — ${approvedHead || replayed ? 'the merge is retried' : 'merge the strike again'}.`;
      appendShipLog(issueId, message, 'verifying');
      setStatus(issueId, approvedHead ? { phase: 'queued', notes: message } : replayed ? { phase: 'queued', step: 'queued', notes: message } : { phase: 'failed', notes: message });
      completePendingOperation(issueId, message);
      if (replayed) markMergeProcessing(projectKey, normalizedId, false);
      _serverManagedMerges.delete(normalizedMergeId);
      preserveQueue = replayed;
      return { success: false, statusCode: 409, error: message, ...(approvedHead || replayed ? { deferred: true, outcome: 'queued' as const } : {}) };
    }
    if (verifyResult.outcome === 'failed') {
      const error = `Post-rebase verification failed at ${verifyResult.failedCheck}`;
      console.log(`[merge] ${error}`);
      setStatus(issueId, { phase: 'failed', notes: error });
      completePendingOperation(issueId, error);

      // Post comment on PR so failure is visible
      try {
        if (artifactUrl) {
          await getForgeAdapter(primaryForge).commentOnArtifact({
            forge: primaryForge,
            url: artifactUrl,
            id: artifactId,
            cwd: workspacePath,
            env: wsEnv,
            body: `## Merge Blocked — Post-Rebase Verification Failed\n\nFailed check: ${verifyResult.failedCheck}\n\nThe branch was rebased successfully but verification failed. The work agent needs to fix the errors and resubmit.`,
          });
        }
      } catch { /* non-fatal */ }

      return { success: false, statusCode: 500, error };
    }
    // Step 5 (below): mark merged and dequeue next BEFORE the post-merge lifecycle.
    // postMergeLifecycle spawns a deploy script that may kill this server process,
    // so queue processing must happen before that point.
    const finishMerged = async (message: string): Promise<TriggerMergeResult> => {
      appendShipLog(issueId, `✓ MERGED — running post-merge cleanup (labels, docker teardown, verify-on-main)`, 'post-merge-cleanup');
      setStatus(issueId, { phase: 'merged', step: 'post-merge-cleanup', notes: null });
      completePendingOperation(issueId, null);
      // Dequeue next merge before lifecycle (which may kill the process)
      advanceQueue();
      // Post-merge lifecycle runs last — may spawn deploy script that kills this server
      await postMergeLifecycle(issueId, projectPath, branchName);
      return { success: true, statusCode: 200, message, outcome: 'merged', prUrl: prResult.prUrl };
    };
    // PAN-5771: the PR merged while verification ran (`skipMergedVerification`
    // sets `merged`). The merge happened, so finish it as one, with no stamps
    // and no second merge.
    if (verifyResult.outcome === 'skipped' && verifyResult.merged === true) {
      console.log(`[merge] PR for ${issueId} merged during post-rebase verification — running post-merge lifecycle`);
      return finishMerged(`PR for ${issueId} was already merged`);
    }
    // PAN-5771: only an explicit `passed` merges. `error` (the worker died, timed
    // out or never started), the circuit breaker's `skipped` and any outcome this
    // code does not know verified nothing, so the merge stops before it stamps a
    // success status. For an automatic merge (`approvedHead`), `error` is
    // retryable and leaves the run `queued`: the auto-merge executor retries it
    // FAILED_MERGE_MAX_RETRIES times, and once its row ends the run ends too
    // (endQueuedMergeRun). Nothing retries a manual merge (the Merge
    // button, merge-train merge-next, queue advance), so it fails now. A breaker
    // trip or an unknown outcome repeats on retry, so it always fails outright.
    if (verifyResult.outcome !== 'passed') {
      const unverified = verifyResult as { outcome: unknown; message?: string; reason?: string };
      const reason = unverified.message ?? unverified.reason ?? `unknown verification outcome ${JSON.stringify(unverified.outcome)}`;
      const error = `Merge verification could not run: ${reason}`;
      const retryable = unverified.outcome === 'error' && approvedHead !== null;
      console.log(`[merge] ${error} (${issueId})`);
      appendShipLog(issueId, `✗ ${error}`, 'verifying');
      setStatus(issueId, { phase: retryable ? 'queued' : 'failed', notes: error });
      completePendingOperation(issueId, error);
      return { success: false, statusCode: 503, error, ...(retryable ? { retryable: true } : {}) };
    }
    const movedDuringVerify = skipLocalVerification ? null : verifiedTreeRefusal(targetSha, await workspaceHead(), 'end');
    if (movedDuringVerify) return refuseMerge(movedDuringVerify);
    console.log(`[merge] Post-rebase verification passed for ${issueId}`);

    // Step 4a: Report commit statuses on the verified target (branch protection requires them).
    setStatus(issueId, { step: 'reporting-statuses' });
    let headMoved: string | null = null;
    try {
      const { getPullRequestState, reportCommitStatus } = await import('../../../../lib/github-app.js');
      const { appCoversRepo } = await import('../../../../lib/github-app-installations.js');
      if (githubPrRef && await appCoversRepo(githubPrRef.owner, githubPrRef.repo)) {
        const prState = await getPullRequestState(githubPrRef.owner, githubPrRef.repo, githubPrRef.number);
        // PAN-5773: stamp the verified target only while it is the PR head. An
        // unknown live head stamps nothing; the merge is pinned to the target.
        headMoved = verifiedHeadMoved(targetSha, prState.headSha);
        const sha = headMoved || !prState.headSha.trim() ? '' : targetSha;
        if (sha) {
          await reportCommitStatus(githubPrRef.owner, githubPrRef.repo, sha, 'success', 'overdeck/review', 'Review passed');
          // PAN-3847: the description states what backed the stamp — the merge
          // path's own post-rebase gate, not the pre-review verification run.
          await reportCommitStatus(githubPrRef.owner, githubPrRef.repo, sha, 'success', 'overdeck/test', 'Merge path: CI green');
          console.log(`[merge] Reported commit statuses on post-rebase HEAD for ${issueId} (${sha.slice(0, 8)})`);
        }
      }
    } catch (statusErr: any) {
      console.warn(`[merge] Failed to report commit statuses: ${statusErr.message}`);
    }
    if (headMoved) return refuseMerge(headMoved);
    // PAN-6514: re-check acceptance evidence at the reviewed head (never targetSha), refused so automatic merges re-arm.
    const acceptanceRefusal = await acceptanceMergeRefusal(issueId, [{ repoKey: null, sha: approvedHead ?? gate.facts?.headSha ?? null }], { strike: request.kind === 'strike' });
    if (acceptanceRefusal) return { ...refuseMerge(acceptanceRefusal), refused: true };

    // Step 4b: Merge the review artifact via the configured forge.
    setStatus(issueId, { step: 'squash-merging' });
    appendShipLog(issueId, `Verification passed — squash-merging the ${primaryForge} PR…`, 'squash-merging');
    let artifactMerged = false;
    try {
      console.log(`[merge] Merging ${primaryForge} review artifact for ${issueId}...`);
      await getForgeAdapter(primaryForge).mergeReviewArtifact({
        forge: primaryForge,
        url: artifactUrl,
        id: artifactId,
        cwd: workspacePath,
        env: wsEnv,
        method: 'squash',
        ...mergeHeadPin(request, targetSha),
      });
      artifactMerged = true;
    } catch (prMergeErr: any) {
      console.error(`[merge] Review artifact merge threw for ${issueId}:`, prMergeErr);
      try {
        const { getPullRequestState } = await import('../../../../lib/github-app.js');
        const { appCoversRepo } = await import('../../../../lib/github-app-installations.js');
        if (githubPrRef && await appCoversRepo(githubPrRef.owner, githubPrRef.repo)) {
          const prState = await getPullRequestState(githubPrRef.owner, githubPrRef.repo, githubPrRef.number);
          artifactMerged = prState.merged;
          if (artifactMerged) {
            console.log(`[merge] Race-detected: PR #${githubPrRef.number} for ${issueId} was already merged despite thrown error; proceeding`);
          }
        }
      } catch (stateCheckErr: any) {
        console.warn(`[merge] Post-error PR state check failed for ${issueId}: ${stateCheckErr.message}`);
      }

      if (!artifactMerged) {
        const error = `${primaryForge} merge failed: ${prMergeErr.message}`;
        console.error(`[merge] ${error}`);

        if (isIntegrationPermissionError(prMergeErr.message)) {
          let scopes = 'pull_requests:write, contents:write';
          try {
            const cap = await verifyAppCanMerge();
            if (cap.missing && cap.missing.length > 0) {
              scopes = cap.missing.join(', ');
            }
          } catch (permCheckErr: any) {
            console.warn(`[merge] verifyAppCanMerge failed for ${issueId}: ${permCheckErr.message}`);
          }
          const note = `GitHub App cannot merge — installation is missing ${scopes}. Grant these scopes to the overdeck-agent installation, then re-merge.`;
          setStatus(issueId, { phase: 'failed', notes: note });
          completePendingOperation(issueId, note);
          return { success: false, statusCode: 403, error: note };
        }

        const isTransient =
          prMergeErr.message?.includes('Timed out waiting for GitHub PR') ||
          prMergeErr.message?.includes('ECONNRESET') ||
          prMergeErr.message?.includes('ETIMEDOUT') ||
          prMergeErr.message?.includes('ECONNREFUSED');
        if (isTransient) {
          const reconciled = await reconcileGitHubMergeStatus(issueId, (await getDerivedIssueState(issueId)).pr?.url);
          if (reconciled) {
            artifactMerged = true;
            console.log(`[merge] Reconciliation confirmed PR merged for ${issueId} after transient error; proceeding to success path`);
          } else {
            setStatus(issueId, { phase: 'failed', notes: error });
            completePendingOperation(issueId, error);
            return { success: false, statusCode: 500, error };
          }
          // The forge is re-read on the next attempt, so nothing has to be held
          // open here while reconciliation catches up or the operator retries.
        } else {
          setStatus(issueId, { phase: 'failed', notes: error });
          completePendingOperation(issueId, error);
          return { success: false, statusCode: 500, error };
        }
      }
    }

    // Step 5: finish the merge (finishMerged, above).
    return finishMerged(`Successfully merged ${primaryForge} review artifact for ${issueId}`);
  } catch (error: any) {
    const mergeErrorMessage = `Merge pipeline error: ${error.message}`;
    console.error(`[merge] Error for ${issueId}:`, error);
    setStatus(issueId, { phase: 'failed', notes: mergeErrorMessage });
    completePendingOperation(issueId, error.message);
    return { success: false, statusCode: 500, error: error.message };
  } finally {
    if (!preserveQueue) advanceQueue();
  }
}

setMergeQueueAdvanceHandler((projectKey) => dequeueNextMerge(projectKey));

/**
 * PAN-5771/PAN-5774: the auto-merge executor's row ended (blocked, failed,
 * cancelled or gone) while a retryable stop or a deferral left the run
 * `queued`. `failed` journals `merge.failed` (and its one push); `cleared` (a
 * cancel) drops it. Any other phase, or step `queued` (the manual merge queue),
 * is not the executor's to end. Every other exit ends its own run (PAN-5774,
 * docs/MERGE-WORKFLOW.md "Ending a merge run"). Returns whether it ended it.
 */
export function endQueuedMergeRun(issueId: string, end: { failed: string } | { cleared: true }): boolean {
  const run = getMergeRun(issueId);
  if (run?.phase !== 'queued' || run.step === 'queued') return false;
  if ('failed' in end) setStatus(issueId, { phase: 'failed', notes: end.failed });
  else clearMergeRun(issueId);
  return true;
}

// ─── Route: POST /api/issues/:issueId/merge ───────────────────────────────
const postWorkspaceMergeRoute = HttpRouter.add(
  'POST',
  '/api/issues/:issueId/merge',
  httpHandler(Effect.gen(function* () {
    const refused = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    if (!/^[A-Z]+-\d+$/i.test(issueId)) {
      return jsonResponse({ error: 'Invalid issue ID format' }, { status: 400 });
    }
    const eventStore = yield* EventStoreService;

    const result = yield* Effect.promise(() => triggerMerge(issueId));
    if (result.success) {
      yield* Effect.promise(() => Effect.runPromise(eventStore.append({
        type: 'merge.ready',
        timestamp: new Date().toISOString(),
        payload: { issueId },
      })));
    }
    const { statusCode, ...body } = result;
    return jsonResponse(body, { status: statusCode });
  }))
);

// ─── Route: POST /api/issues/:issueId/forge-approve ──────────────────────
// Approves the PR/MR on GitHub/GitLab (submits an approving review).
// This is distinct from the Overdeck /approve endpoint which runs the
// full merge flow. This just clicks "Approve" on the forge.

const postForgeApproveRoute = HttpRouter.add(
  'POST',
  '/api/issues/:issueId/forge-approve',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    if (!/^[A-Z]+-\d+$/i.test(issueId)) {
      return jsonResponse({ error: 'Invalid issue ID format' }, { status: 400 });
    }

    return yield* Effect.promise(async () => {
      const { getMergeSet, upsertMergeSet, withRepoArtifactUrl, withRepoState } = await import('../../../../lib/merge-set.js');
      const { getForgeAdapter } = await import('../../../../lib/forge.js');

      let mergeSet = getMergeSet(issueId);
      if (!mergeSet) {
        return jsonResponse({ error: `No merge set found for ${issueId}` }, { status: 404 });
      }

      const results: Array<{ repoKey: string; approved: boolean; error?: string }> = [];
      for (const repo of mergeSet.repos) {
        if (repo.repoMerge === 'merged' || repo.repoMerge === 'skipped') {
          results.push({ repoKey: repo.repoKey, approved: true });
          continue;
        }

        const adapter = getForgeAdapter(repo.forge);
        const workspacePath = mergeSet.workspaceType === 'polyrepo'
          ? join(mergeSet.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`, repo.repoKey)
          : join(mergeSet.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);

        let artifactUrl = repo.artifactUrl;
        let artifactId = repo.artifactId;
        const cwd = existsSync(workspacePath) ? workspacePath : repo.repoPath;
        let env: NodeJS.ProcessEnv | undefined;
        try {
          env = await hostGitEnv(cwd);
        } catch (err: any) {
          results.push({ repoKey: repo.repoKey, approved: false, error: err.message });
          continue;
        }

        if (!artifactUrl && !artifactId) {
          try {
            const discovered = await adapter.discoverArtifact({
              sourceBranch: repo.sourceBranch,
              cwd,
              env,
            });
            if (discovered?.url || discovered?.id) {
              artifactUrl = discovered.url;
              artifactId = discovered.id;
              mergeSet = withRepoArtifactUrl(mergeSet, repo.repoKey, artifactUrl ?? '', artifactId);
              upsertMergeSet(mergeSet);
              console.log(`[forge-approve] Discovered artifact for ${issueId}/${repo.repoKey}: ${artifactUrl}`);
            } else {
              results.push({ repoKey: repo.repoKey, approved: true });
              continue;
            }
          } catch {
            results.push({ repoKey: repo.repoKey, approved: true });
            continue;
          }
        }

        try {
          await adapter.approveReviewArtifact({
            forge: repo.forge,
            url: artifactUrl,
            id: artifactId,
            cwd,
            env,
          });
          results.push({ repoKey: repo.repoKey, approved: true });
        } catch (err: any) {
          results.push({ repoKey: repo.repoKey, approved: false, error: err.message });
        }
      }

      const approvedCount = results.filter(r => r.approved).length;
      if (approvedCount > 0) {
        const { emitActivityEntry, emitActivityTts } = await import('../../../../lib/activity-logger.js');
        emitActivityEntry({
          source: 'dashboard',
          level: 'success',
          audience: 'timeline',
          message: `Merge approved for ${issueId}`,
          issueId,
        });
        emitActivityTts({
          utterance: `Merge approved for ${issueId}`,
          priority: 1,
          issueId,
          source: 'dashboard',
          eventType: 'merge.approved',
        });
      }

      const allApproved = results.every(r => r.approved);
      return jsonResponse(
        { success: allApproved, results },
        { status: allApproved ? 200 : 207 }
      );
    });
  }))
);

// ─── Route: POST /api/issues/:issueId/forge-merge ────────────────────────
// Merges the PR/MR directly on GitHub/GitLab via the forge adapter.
// This is a lightweight forge-level merge — it does NOT run Overdeck's
// full post-merge lifecycle (label cleanup, workspace teardown, etc.).

const postForgeMergeRoute = HttpRouter.add(
  'POST',
  '/api/issues/:issueId/forge-merge',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    if (!/^[A-Z]+-\d+$/i.test(issueId)) {
      return jsonResponse({ error: 'Invalid issue ID format' }, { status: 400 });
    }

    return yield* Effect.promise(async () => {
      const { getMergeSet, upsertMergeSet, withRepoArtifactUrl, withRepoState } = await import('../../../../lib/merge-set.js');
      const { getForgeAdapter } = await import('../../../../lib/forge.js');

      const { assessRepoMergeCompleteness } = await import('../../../../lib/cloister/merge-completeness.js');
      let mergeSet = getMergeSet(issueId);
      if (!mergeSet) {
        return jsonResponse({ error: `No merge set found for ${issueId}` }, { status: 404 });
      }

      // PAN-4820, PAN-4852 (AD-21), PAN-6514: this door bypasses the merge gate, so the PR
      // must pass the repository merge guards (Deft, SageOx) and the acceptance evidence check here.
      const prFacts = await waitForGitLab(() => getPrFacts(issueId));
      const guard = await evaluateRepoMergeGuards(issueId, { headSha: prFacts.headSha, headBranch: prFacts.headBranch });
      if (!guard.ok) return jsonResponse({ error: `Cannot merge: ${guard.reason}`, refused: true }, { status: 409 });
      const acceptanceRefusal = await acceptanceMergeRefusal(issueId, [{ repoKey: null, sha: prFacts.headSha }]);
      if (acceptanceRefusal) return jsonResponse({ error: acceptanceRefusal, refused: true }, { status: 409 });

      const results: Array<{ repoKey: string; merged: boolean; error?: string }> = [];
      // PAN-6735: gh/glab run git in their cwd, so they run in the registered checkout, never a workspace repo whose .git the agent may have replaced.
      const repoCwd = (repo: { repoPath: string }): string => repo.repoPath;
      // PAN-5826: stop at the first repo that does not merge, so no later repo lands without it.
      const members: PolyrepoMember[] = [];
      let stoppedAt: { repoKey: string; error: string } | null = null;
      for (const repo of mergeSet.repos) {
        if (repo.repoMerge === 'merged' || repo.repoMerge === 'skipped') {
          results.push({ repoKey: repo.repoKey, merged: true });
          if (repo.repoMerge === 'merged') members.push({ repoKey: repo.repoKey, forge: repo.forge, cwd: repo.repoPath });
          continue;
        }
        if (stoppedAt) {
          results.push({ repoKey: repo.repoKey, merged: false, error: `not attempted: ${stoppedAt.repoKey} did not merge` });
          if (repo.artifactUrl || repo.artifactId) {
            members.push({ repoKey: repo.repoKey, forge: repo.forge, artifactUrl: repo.artifactUrl, artifactId: repo.artifactId, cwd: repoCwd(repo) });
          }
          continue;
        }

        const adapter = getForgeAdapter(repo.forge);
        const cwd = repoCwd(repo);

        let artifactUrl = repo.artifactUrl;
        let artifactId = repo.artifactId;

        if (!artifactUrl && !artifactId) {
          try {
            const discovered = await waitForGitLab(() => adapter.discoverArtifact({ sourceBranch: repo.sourceBranch, cwd }));
            artifactUrl = discovered?.url;
            artifactId = discovered?.id;
          } catch {
            // The completeness assessor below fails closed when forge state is unavailable.
          }

          if (artifactUrl || artifactId) {
            mergeSet = withRepoArtifactUrl(mergeSet, repo.repoKey, artifactUrl ?? '', artifactId);
            upsertMergeSet(mergeSet);
            console.log(`[forge-merge] Discovered artifact for ${issueId}/${repo.repoKey}: ${artifactUrl}`);
          } else {
            const classification = await waitForGitLab(() => assessRepoMergeCompleteness(repo, issueId));
            if (classification.state === 'merged') {
              mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'merged' });
              results.push({ repoKey: repo.repoKey, merged: true });
            } else if (classification.state === 'no-changes') {
              mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'skipped' });
              results.push({ repoKey: repo.repoKey, merged: true });
            } else {
              mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'blocked' });
              results.push({ repoKey: repo.repoKey, merged: false, error: classification.reason });
              stoppedAt = { repoKey: repo.repoKey, error: classification.reason };
            }
            upsertMergeSet(mergeSet);
            continue;
          }
        }

        members.push({ repoKey: repo.repoKey, forge: repo.forge, artifactUrl, artifactId, cwd });
        try {
          await adapter.mergeReviewArtifact({
            forge: repo.forge,
            url: artifactUrl,
            id: artifactId,
            method: 'squash',
            cwd,
            ...guardedHeadPin(prFacts, artifactUrl), // PAN-5773: land the head the guards checked
          });
          mergeSet = withRepoState(mergeSet, repo.repoKey, { repoMerge: 'merged' });
          upsertMergeSet(mergeSet);
          results.push({ repoKey: repo.repoKey, merged: true });
        } catch (err: any) {
          results.push({ repoKey: repo.repoKey, merged: false, error: err.message });
          stoppedAt = { repoKey: repo.repoKey, error: err.message };
        }
      }

      const mergedCount = results.filter(r => r.merged).length;
      if (mergedCount > 0 && !stoppedAt) {
        const { emitActivityEntry, emitActivityTts } = await import('../../../../lib/activity-logger.js');
        emitActivityEntry({
          source: 'dashboard',
          level: 'success',
          audience: 'timeline',
          message: `Merged ${issueId} on ${mergeSet.repos[0]?.forge ?? 'forge'}`,
          issueId,
        });
        emitActivityTts({
          utterance: `${issueId} has been merged`,
          priority: 1,
          issueId,
          source: 'dashboard',
          eventType: 'forgeMerge.merged',
        });
      }

      if (stoppedAt) {
        const landed = new Set(results.filter(r => r.merged).map(r => r.repoKey));
        const report = await disarmPolyrepoMembers(members, landed, getForgeAdapter);
        const error = `Forge merge stopped at ${stoppedAt.repoKey} (${stoppedAt.error}). ${report}`;
        return jsonResponse({ success: false, error, results }, { status: 500 });
      }
      return jsonResponse({ success: true, results }, { status: 200 });
    });
  }))
);

// ─── Route: POST /api/issues/:issueId/approve ────────────────────────────

const postWorkspaceApproveRoute = HttpRouter.add(
  'POST',
  '/api/issues/:issueId/approve',
  httpHandler(Effect.gen(function* () {
    const refused = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    // FR-9: "already reviewed and green" is the forge's answer, not a record's.
    const derivedForApprove = yield* Effect.promise(() => getDerivedIssueState(issueId));
    if (derivedForApprove.state === 'ready') {
      console.log(
        `[approve] Review+test already passed for ${issueId}, forwarding to merge endpoint...`
      );
      const apiPort = process.env.API_PORT || process.env.PORT || '3011';
      try {
        const mergeRes = yield* Effect.promise(() => fetch(
          `http://localhost:${apiPort}/api/issues/${issueId}/merge`,
          // The merge route requires a credential (PAN-5717); this caller passed the same guard above.
          { method: 'POST', headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: ensureInternalToken() } }
        ));
        const mergeData = (yield* Effect.promise(() => mergeRes.json())) as any;
        return jsonResponse(mergeData, { status: mergeRes.status });
      } catch (err: any) {
        return jsonResponse(
          { error: `Failed to forward to merge: ${err.message}` },
          { status: 500 }
        );
      }
    }

    return yield* Effect.promise(async () => {
        const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
        const projectPath = getProjectPath(undefined, issuePrefix);
        const issueLower = issueId.toLowerCase();
        const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);
        const branchName = `feature/${issueLower}`;

        setPendingOperation(issueId, 'approve');

        if (!existsSync(workspacePath)) {
          completePendingOperation(issueId, 'Workspace does not exist');
          return jsonResponse({ error: 'Workspace does not exist' }, { status: 400 });
        }

        try {
          await execAsync(`git rev-parse --verify ${branchName}`, {
            cwd: projectPath,
            encoding: 'utf-8',
          });
        } catch {
          completePendingOperation(issueId, `Branch ${branchName} does not exist`);
          return jsonResponse(
            { error: `Branch ${branchName} does not exist` },
            { status: 400 }
          );
        }

        // PAN-6735: git in the workspace runs through the git dir the registered checkout records for it.
        const gitEnvFor = workspaceGitEnvFor(issueId);
        let wsEnv: NodeJS.ProcessEnv;
        try {
          wsEnv = await gitEnvFor(workspacePath);
        } catch (envErr) {
          const error = envErr instanceof Error ? envErr.message : String(envErr);
          completePendingOperation(issueId, error);
          return jsonResponse({ error }, { status: 400 });
        }

        try {
          const { stdout: status } = await execAsync(
            'git status --porcelain -uno',
            { cwd: workspacePath, encoding: 'utf-8', env: wsEnv }
          );
          // STATE-PLANE-COMMIT-POLICY rules 3/6: state-plane-only dirt is not agent work.
          if (shouldBlockApproveForDirtyStatus(status)) {
            const error = `Workspace has uncommitted changes. Please commit the changes, explicitly discard them, or surface them to the operator first:\ncd ${workspacePath}\ngit status`;
            completePendingOperation(issueId, error);
            return jsonResponse({ error }, { status: 400 });
          }
        } catch {}

        try {
          await execAsync(`git push origin ${branchName}`, {
            cwd: workspacePath,
            encoding: 'utf-8',
            env: wsEnv,
          });
        } catch (pushErr: any) {
          console.log(`Feature branch push note: ${pushErr.message}`);
        }

        // Concurrent-merge detection: warn if another push to main succeeded in the last 30s.
        // recentPushWarning is included in the success response body below (line ~4146) so
        // the caller can surface it to the operator without a separate lookup.
        const recentCutoff = new Date(Date.now() - 30_000).toISOString();
        const recentMainPushes = listGitOperations({ operation: 'push', since: recentCutoff })
          .filter((op) => op.status === 'success' && op.branch === 'main' && op.issueId !== issueId);
        const recentPushWarning = recentMainPushes.length > 0
          ? `Another workspace pushed to main ${Math.round((Date.now() - new Date(recentMainPushes[0].ts).getTime()) / 1000)}s ago — divergence possible`
          : undefined;
        if (recentPushWarning) {
          console.warn(`[approve] ${recentPushWarning} (${issueId})`);
        }

        try {
          await execAsync('git checkout main', { cwd: projectPath, encoding: 'utf-8' });
          await execAsync('git fetch origin main', { cwd: projectPath, encoding: 'utf-8' });
          // Detect local-only main commits without silently hard-resetting.
          const { stdout: divergenceRaw } = await execAsync(
            'git rev-list --left-right --count HEAD...origin/main',
            { cwd: projectPath, encoding: 'utf-8' }
          );
          const [aheadRaw = '0', behindRaw = '0'] = divergenceRaw.trim().split(/\s+/);
          const aheadCount = parseInt(aheadRaw, 10) || 0;
          const behindCount = parseInt(behindRaw, 10) || 0;
          if (aheadCount > 0) {
            const error = buildLocalMainRecoveryError(projectPath, aheadCount, behindCount);
            completePendingOperation(issueId, error);
            return jsonResponse({ error }, { status: 409 });
          }
          await execAsync('git pull origin main --ff-only', {
            cwd: projectPath,
            encoding: 'utf-8',
          });
        } catch (checkoutErr: any) {
          const error = `Failed to checkout/update main branch: ${checkoutErr.message}`;
          completePendingOperation(issueId, error);
          return jsonResponse({ error }, { status: 400 });
        }

        // Divergence preview: count how many commits main has advanced past the feature branch
        let mainAdvancedBy = 0;
        try {
          const { stdout: aheadRaw } = await execAsync(
            `git rev-list ${branchName}..main --count`,
            { cwd: projectPath, encoding: 'utf-8' }
          );
          mainAdvancedBy = parseInt(aheadRaw.trim(), 10) || 0;
          if (mainAdvancedBy > 0) {
            console.log(`[approve] main has advanced ${mainAdvancedBy} commit(s) past ${branchName}`);
          }
        } catch {}

        console.log(`[approve] Starting role pipeline for ${issueId}...`);

        // PAN-1048 R3: route through the same wrapper every other approve path
        // uses (idempotency + feedback archive + status flip
        // + pipeline event). The role agent loads roles/review.md, fans out the
        // four code-review-* convoy reviewers via Agent tool, synthesizes, and
        // posts the verdict via /api/review/:id/status. Test dispatch is NOT
        // part of the review prompt — reactive Cloister picks up the
        // review.approved lifecycle event and spawns the test role.
        let reviewResult: { success: boolean; message: string; error?: string; gated?: boolean };
        try {
          const { spawnReviewRoleForIssue } = await import('../../../../lib/cloister/review-agent.js');
          reviewResult = await Effect.runPromise(spawnReviewRoleForIssue({
            issueId,
            workspace: workspacePath,
            branch: branchName,
            prUrl: (await getDerivedIssueState(issueId)).pr?.url,
          }));
        } catch (err: any) {
          reviewResult = {
            success: false,
            message: err?.message ?? 'Failed to start review role',
            error: err?.message,
          };
        }

        if (!reviewResult.success) {
          if (reviewResult.gated) {
            console.log(`[approve] review dispatch deferred for ${issueId}: ${reviewResult.message}`);
            completePendingOperation(issueId, reviewResult.message);
            return jsonResponse({
              success: false,
              gated: true,
              message: reviewResult.message,
              pipeline: 'deferred',
              ...(recentPushWarning && { recentPushWarning }),
              ...(mainAdvancedBy > 0 && { mainAdvancedBy }),
            }, { status: 409 });
          }

          console.warn(`[approve] review role failed to start: ${reviewResult.message}`);
          console.log(`[approve] Falling back to direct merge...`);
        } else {
          console.log(
            `[approve] Pipeline started - review role will synthesize convoy findings`
          );
          completePendingOperation(issueId, null);
          return jsonResponse({
            success: true,
            message: `Approval pipeline started for ${issueId}. Role: review`,
            pipeline: 'running',
            note: 'Watch the role run for progress. Click Merge when review+test pass.',
            ...(recentPushWarning && { recentPushWarning }),
            ...(mainAdvancedBy > 0 && { mainAdvancedBy }),
          });
        }

        // Fallback (PAN-1531): direct server-side rebase via rebaseFeatureBranch.
        // The ship-role LLM agent was retired — rebase is deterministic mechanical
        // work and runs in-process. On success the workspace branch is pushed to
        // origin with --force-with-lease; the Merge button then renders because
        // the issue derives to `ready` from the forge. On conflict the operator
        // resolves manually in the workspace and re-requests review.
        console.log(`[approve] Step 3/3: Running server-side rebase for ${issueId}...`);

        try {
          const { rebaseFeatureBranch } = await import(
            '../../../../lib/cloister/merge-rebase.js'
          );
          const workspacePathForRebase = join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
          const rebaseResult = await Effect.runPromise(
            rebaseFeatureBranch(workspacePathForRebase, branchName, 'main', issueId, { gitEnvFor }),
          );

          if (!rebaseResult.success) {
            const conflictDetail = rebaseResult.conflictFiles?.length
              ? `\nConflict files: ${rebaseResult.conflictFiles.join(', ')}`
              : '';
            const error = `Rebase blocked for ${issueId}.\nReason: ${rebaseResult.reason ?? 'Unknown'}${conflictDetail}\n\nResume in workspace:\n  cd ${workspacePathForRebase}\n  git rebase origin/main\n  # resolve conflicts, then\n  git push --force-with-lease`;
            completePendingOperation(issueId, error);
            return jsonResponse({ error }, { status: 400 });
          }

          console.log(`[approve] Rebase complete for ${issueId} (${rebaseResult.skipped ? 'no-op' : 'rebased'}); ready for human Merge button`);
        } catch (rebaseError: any) {
          const error = `Server-side rebase failed: ${rebaseError.message}\n\nResolve manually:\n  cd <workspace>\n  git rebase origin/main\n  git push --force-with-lease`;
          completePendingOperation(issueId, error);
          return jsonResponse({ error }, { status: 400 });
        }

        // Push merged main with the divergence guard: if origin/main advanced past our local
        // ancestor, pushApproveMain returns a 409 with recovery steps (no stuck flag, PAN-3917).
        const pushResult = await pushApproveMain(issueId, projectPath);
        if (!pushResult.pushed) {
          completePendingOperation(issueId, pushResult.error);
          return jsonResponse({ error: pushResult.error }, { status: pushResult.httpStatus });
        }

        // Post-merge lifecycle
        const { approve: lifecycleApprove } = await import('../../../../lib/lifecycle/index.js');
        const ghResolved = resolveGitHubIssue(issueId);
        const isGitHubIssueFlag = ghResolved.isGitHub;
        const lifecycleCtx = {
          issueId,
          projectPath,
          ...(ghResolved.isGitHub
            ? {
                github: {
                  owner: ghResolved.owner,
                  repo: ghResolved.repo,
                  number: ghResolved.number,
                },
              }
            : {}),
        };

        const lifecycleResult = await Effect.runPromise(lifecycleApprove(lifecycleCtx));
        console.log(
          `[approve] Lifecycle completed for ${issueId}: ${lifecycleResult.steps
            .filter((s: any) => s.success && !s.skipped)
            .map((s: any) => s.step)
            .join(', ')}`
        );

        if (isGitHubIssueFlag) {
          try {
            await execAsync('pan sync', { encoding: 'utf-8', timeout: 30000, env: { ...process.env, OVERDECK_HERDR_SYNC_LIGHT: '1' } });
          } catch (syncError: any) {
            console.error('pan sync failed (non-fatal):', syncError.message);
          }
        }

        completePendingOperation(issueId);

        return jsonResponse({
          success: true,
          message: `Approved ${issueId}: ${lifecycleResult.steps
            .filter((s: any) => s.success && !s.skipped)
            .map((s: any) => s.step)
            .join(', ')}${isGitHubIssueFlag ? ', skills synced' : ''}`,
        });
    });
  }))
);


// ─── Route: GET /api/merge-queue ─────────────────────────────────────────────

const getMergeQueueRoute = HttpRouter.add(
  'GET',
  '/api/merge-queue',
  httpHandler(Effect.gen(function* () {
    const queues = getAllActiveQueues();
    // PAN-3917: the live step tracker used to read the merge status, step, and
    // notes off each issue's review-status record. Those were the
    // progress of a merge run this process is executing, so they are served
    // from the in-memory run map instead — one entry per run, and nothing
    // survives a restart.
    return jsonResponse({ queues, runs: listMergeRuns() });
  })),
);



export const mergeOpsRouteLayer = Layer.mergeAll(
  postWorkspaceSyncMainRoute,
  postWorkspaceMergeRoute,
  postForgeApproveRoute,
  postForgeMergeRoute,
  postWorkspaceApproveRoute,
  getMergeQueueRoute,
  postInternalPipelineNotifyRoute,
);

export default mergeOpsRouteLayer;

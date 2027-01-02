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
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { noteStrikeMergedByPerson } from '../../../../lib/cloister/strike-person-merges.js';
import { hostGitEnv } from '../../../../lib/git/folder-git.js';
import { syncMainIntoWorkspace } from '../../../../lib/cloister/merge-agent.js';
import { listGitOperations } from '../../../../lib/git-activity.js';
import { requireIssueProjectPath } from '../../../../lib/issue-home.js';
import { extractPrefix, parseIssueId } from '../../../../lib/issue-id.js';
import { issueProjectConfig } from '../../../../lib/issue-project-path.js';
import { isRallyId } from '../../../../lib/issue-id-pattern.js';
import { enqueueMerge, getCurrentMerge, markMergeProcessing, dequeueMerge, getAllActiveQueues } from '../../../../lib/overdeck/merge.js';
import { releaseMergeSlots, reserveMergeSlots, spanningMergeSlotKeys, takeMergeSlotWaiters } from '../../../../lib/overdeck/merge-slots.js';
import { getPrFacts } from '../../../../lib/cloister/pr-facts.js';
import { waitForGitLab } from '../../../../lib/gitlab-quota/gate.js';
import { evaluateRepoMergeGuards } from '../../../../lib/cloister/repo-merge-guards.js';
import { acceptanceMergeRefusal } from '../../../../lib/cloister/factory-proof-load.js';
import { getIssuePrefix, getProjectSync, resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { isOverdeckOwnedOnlyStatus } from '../../../../lib/state-plane.js';
import { isIntegrationPermissionError, verifyAppCanMerge, type GitHubPullRequestState } from '../../../../lib/github-app.js';
import { resolveGitHubIssue } from '../../../../lib/tracker-utils.js';
import { isAlive } from '../../../../lib/agents/liveness.js';
import { resolveIssueWorkspaceSyncTarget } from '../../../../lib/workspaces/resolver.js';
import { clearMergeRetryHold, MERGE_RETRY_MS, mergeRetryHold, noteMergeRetry, noteMergeSettled } from '../../../../lib/cloister/merge-retry.js';
import { MERGED_BUT, type PassingReason, passingReason, refusalData, workflowFileRefusal, workflowFilesIn, workflowRefusalNote } from '../../../../lib/cloister/merge-refusal.js';
import { recordOwedReview } from '../../../../lib/cloister/owed-review.js';
import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { getIssueWorkspacePath } from '../../../../lib/overdeck/issue-projects.js';
import { workspaceGitEnvFor } from '../../../../lib/git/trusted-git-env.js';
import { jsonResponse } from '../../http-helpers.js';
import { EventStoreService } from '../../services/domain-services.js';
import { clearManualQueueRun, clearMergeRun, getMergeRun, listMergeRuns, mergeRunInFlight, setMergeRun, setMergeQueueAdvanceHandler, type MergeRunPatch } from '../../services/merge-queue-service.js';
import { checksWaitNote, settledPullRequestState } from '../../services/merge-check-wait.js';
import { redMainHold } from '../../services/red-main.js';
import { outsideGitHubEvent, withGitHubEvent } from '../../../../lib/github-quota/event.js';
import { withNetworkLane } from '../../../../lib/network/network-call.js';
import { getDerivedIssueState } from '../../services/derived-issue-state.js';
import { getIssueStateBeforeMerge, getIssueStateForDecision, pullRequestUnknownMessage } from '../../services/issue-state-for-decision.js';
import { httpHandler } from '../http-handler.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from '../dashboard-auth.js';
import { INTERNAL_TOKEN_HEADER, ensureInternalToken } from '../../../../lib/internal-token.js';
import { _serverManagedMerges } from '../specialists.js';
import { completePendingOperation, getPendingOperation, getWorkspaceInfoForIssue, readJsonBody, setPendingOperation } from '../workspaces.js';
import { ensurePRExists } from './ensure-pr.js';
import { buildLocalMainRecoveryError } from './git-recovery-advice.js';
import { fetchAgain } from '../../../../lib/git/fetch-again.js';
import { isBranchAlreadyRebased, pushApprovedBranch, pushApproveMain } from './merge-branch-git.js';
import { operatorPushRefusal } from '../../../../lib/projects/push-policy.js';
import { issueResponsibility } from '../../../../lib/projects/responsible.js';
import { freshMergeArtifact } from './merge-artifact.js';
import { disarmPolyrepoMembers, type PolyrepoMember } from './polyrepo-merge-readiness.js';
import { runPolyrepoMerge } from './merge-ops-polyrepo.js';
import { answerLocalMerge } from './merge-stays-local.js';
import { postInternalPipelineNotifyRoute } from './internal-pipeline-notify.js';
import { dirtyTreeRefusal, guardedHeadPin, manualMergeStart, readWorkspaceHead, resolveMergeTarget, sameKnownCommit, verifiedHeadMoved, verifiedTreeRefusal, type GitRun } from './merge-target.js';
import { activeStrikeMerge, advanceMergeQueue, automaticMergeHead, automaticMergeStartRefusal, busyMergeRefusal, forgeMergeGate, journalQueueDrop, manualMergeHeadMoved, mergeHeadPin, mergeTargetRefusal, mergeVerificationOptions, normalMergeEligibility, rebaseWithAgentFallback, validateStrikeMergeRequest, type TriggerMergeRequest, type TriggerMergeResult } from './merge-strike.js';
import { syncBranchSteps } from './merge-agent-sync-steps.js';
import { setNotesAside } from './workspace-notes.js';
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/** PAN-7580: the head and the pull request of each issue's newest merge, for the entry when it is refused. */
const mergeFacts = new Map<string, { head?: string | null; prUrl?: string | null }>();
/**
 * PAN-7580: the running merges that are tried again when their failure passes by itself: a normal merge in a single
 * repository. The value is set once that happened.
 */
const triedAgain = new Map<string, { passing: PassingReason; reason: string } | null>();

/**
 * Progress of the merge run this process is executing. In memory only
 * (PAN-3917 FR-12): the forge owns whether the PR merged, and
 * `services/derived-issue-state.ts` answers that. Nothing here is a status.
 */
const setStatus = (issueId: string, patch: MergeRunPatch, workflow?: Parameters<typeof refusalData>[2], rearmed = false): void => {
  const passing = patch.phase === 'failed' && patch.notes && triedAgain.has(issueId.toUpperCase()) ? passingReason(patch.notes) : null;
  if (passing) {
    // Not a failure: `triggerMerge` turns the end of this run into a wait.
    triedAgain.set(issueId.toUpperCase(), { passing, reason: patch.notes! });
    return;
  }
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
    ...(patch.notes ? { data: { ...refusalData(patch.notes, mergeFacts.get(issueId.toUpperCase()) ?? {}, workflow), ...(rearmed ? { rearmed } : {}) } } : {}),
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


export { ensurePRExists } from './ensure-pr.js';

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

    const projectPath = requireIssueProjectPath(issueId);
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

/** The queue a merge waits in: the id's prefix. Rally's types share their project's queue, under the key `spanningMergeSlotKeys` uses for it (PAN-6605). */
function mergeQueueKey(issueId: string): string {
  const shared = isRallyId(issueId) ? resolveProjectFromIssueSync(issueId)?.projectKey : undefined;
  const config = shared ? getProjectSync(shared) : null;
  return ((config && getIssuePrefix(config)) ?? shared ?? extractPrefix(issueId) ?? issueId.split('-')[0]).toLowerCase();
}

/** Dequeue the next merge after current completes (success or failure). */
function dequeueNextMerge(projectKey: string, completedIssueId?: string, wakeWaiters = true): void {
  // The next merge is work of its own, also when this one starts it (PAN-7520).
  void outsideGitHubEvent(() => advanceMergeQueue({
    dequeue: dequeueMerge,
    listQueued: (key) => getAllActiveQueues().find((queue) => queue.projectKey === key)?.queue ?? [],
    slotBusy: (key) => getCurrentMerge(key) !== null,
    hold: async (issueId, verdict) => {
      noteMergeSettled(issueId, 'gate'); // The gate has answered.
      return mergeRetryHold(issueId) ?? (operatorMerges.has(issueId) ? null : withGitHubEvent('merge', issueId.toUpperCase(), () => redMainHold(issueId, verdict.facts?.number)));
    },
    held: (issueId, reason) => { setMergeRun(issueId, { phase: 'queued', step: 'queued', notes: reason }); },
    waiting: (issueId, verdict, unanswered) => {
      const passing = unanswered ? passingReason(unanswered) : null;
      if (passing) noteMergeRetry(issueId, { passing, reason: unanswered!, head: verdict.facts?.headSha, prUrl: verdict.facts?.url, where: 'gate' });
      else noteMergeSettled(issueId, 'gate');
      setMergeRun(issueId, { phase: 'queued', step: 'queued', notes: passing ? 'waits because GitHub does not answer' : checksWaitNote(verdict.facts?.number, verdict.facts) });
    },
    getDerivedState: (issueId) => withGitHubEvent('merge', issueId.toUpperCase(), () => getIssueStateBeforeMerge(issueId)),
    // The walk has asked for the hold itself.
    triggerMerge: (issueId) => triggerMerge(issueId, { kind: 'normal', ...(operatorMerges.has(issueId) ? {} : { byAgent: true }) }),
    dropped: (issueId, reason, merged, wait) => { clearManualQueueRun(issueId); journalQueueDrop(issueId, reason, merged, undefined, wait); },
    log: (message) => console.log(message),
    warn: (message) => console.warn(message),
  }, projectKey, completedIssueId)).catch((err: unknown) =>
    console.warn(`[merge] Queue advance failed for ${projectKey}: ${err instanceof Error ? err.message : String(err)}`),
  );
  // PAN-6944: a spanning issue blocked on this slot waits in its home project's queue.
  if (wakeWaiters) for (const home of takeMergeSlotWaiters(projectKey)) if (home !== projectKey) dequeueNextMerge(home, undefined, false);
}

/** PAN-7272: merges the operator asked for since this process started; a red main does not hold them. */
const operatorMerges = new Set<string>();

/** PAN-5917: issues with a `triggerMerge` call running, claimed before its first await. */
const mergesInFlight = new Set<string>();

/**
 * PAN-5917: one merge per issue at a time. The queue walk, the Merge button and
 * the auto-merge executor can overlap on an issue while its readiness is still
 * being read, before any of them claims the project's merge slot. A second call
 * runs nothing and gets the answer a merge already under way gives.
 */
export async function triggerMerge(issueId: string, request: TriggerMergeRequest = { kind: 'normal' }): Promise<TriggerMergeResult> {
  const here = issueResponsibility(issueId);
  if (!here.ours) return { success: false, statusCode: 409, error: here.reason, refused: true };
  const key = issueId.toUpperCase();
  if (mergesInFlight.has(key)) {
    return request.kind === 'strike'
      ? { success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' }
      : { success: false, statusCode: 400, error: 'Merge already in progress', outcome: 'merging', deferred: true };
  }
  mergesInFlight.add(key);
  try {
    const result = await withGitHubEvent('merge', key, () => withNetworkLane('foreground', () => runMerge(issueId, request)));
    return result.outcome === 'merged' ? result : waitInstead(issueId, request, result);
  } finally {
    mergesInFlight.delete(key);
    triedAgain.delete(key);
  }
}

/**
 * PAN-7580: a failure that passes by itself ends the attempt, not the merge. An automatic merge goes back to its row, a
 * manual one has kept its place in the queue. `merge.retrying` tells a person after 45 minutes, and the tries go on.
 */
function waitInstead(issueId: string, request: TriggerMergeRequest, result: TriggerMergeResult): TriggerMergeResult {
  const key = issueId.toUpperCase();
  const automatic = automaticMergeHead(request) !== null;
  // The automatic merge's own three retries would give up after three minutes.
  const passing = automatic && result.retryable && triedAgain.has(key) ? passingReason(result.error ?? '') : null;
  const wait = triedAgain.get(key) ?? (passing ? { passing, reason: result.error! } : null);
  if (!wait) return result;
  noteMergeRetry(issueId, { ...wait, ...mergeFacts.get(key), where: 'merge' });
  const note = `${wait.reason}; it is tried again in ${MERGE_RETRY_MS / 60_000} minutes`;
  console.log(`[merge] ${issueId} waits: ${note}`);
  setMergeRun(issueId, { phase: 'queued', ...(automatic ? {} : { step: 'queued' }), notes: note });
  completePendingOperation(issueId, null);
  return automatic
    ? { success: false, statusCode: 409, error: note, deferred: true, outcome: 'queued', retryAfterMs: MERGE_RETRY_MS }
    : { success: true, statusCode: 200, message: `Queued for merge: ${note}`, outcome: 'queued' };
}

async function runMerge(issueId: string, request: TriggerMergeRequest): Promise<TriggerMergeResult> {
  let projectPath: string;
  try { projectPath = requireIssueProjectPath(issueId); }
  catch (error) { return { success: false, statusCode: 409, error: error instanceof Error ? error.message : String(error), refused: true }; }
  const local = await answerLocalMerge(issueId, request, projectPath, { start: () => setPendingOperation(issueId, 'merge'), end: (error) => completePendingOperation(issueId, error) }); // PAN-8021: no forge has an answer for it.
  if (local) return local;
  // FR-9: readiness is the forge's answer — approvals, green checks, and
  // mergeability — read fresh on every attempt. Nothing is remembered between
  // attempts except the progress of a run that is currently executing.
  const derived = await getIssueStateBeforeMerge(issueId);
  const run = getMergeRun(issueId);
  if (request.kind === 'strike') {
    if (activeStrikeMerge(getCurrentMerge(mergeQueueKey(issueId)) === issueId.toUpperCase() ? issueId.toUpperCase() : null, getPendingOperation(issueId))) return { success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' };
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
  // PAN-6944: so is an issue that spans registered projects; a broken membership record throws here, before any merge.
  const { requiresMergeSet } = await import('../../../../lib/merge-set.js');
  const projectConfig = issueProjectConfig(issueId);
  const routesToSet = () => requiresMergeSet(issueId, projectConfig) || projectConfig?.workspace?.type === 'polyrepo';
  const gate = request.kind === 'normal' && approvedHead && routesToSet()
    ? { refusal: (await waitForGitLab(async () => (await import('../../services/merge-set-gate.js')).mergeSetDoorGate(issueId, approvedHead))).refusal, facts: undefined, acceptanceMode: undefined }
    : await waitForGitLab(() => forgeMergeGate(issueId, request));
  // PAN-7238: a second `pan merge` of an entry that waits in the queue changes nothing; the walk judges it.
  if (gate.refusal && request.kind === 'normal' && !approvedHead && run?.phase === 'queued' && run.step === 'queued' && run.notes) {
    // PAN-7272: an agent may have queued it. The operator has asked now, so a red main no longer holds it.
    if (!request.byAgent) operatorMerges.add(issueId.toUpperCase());
    return { success: true, statusCode: 200, message: `Already queued for merge: ${run.notes}`, outcome: 'queued' };
  }
  if (gate.refusal) return { ...gate.refusal, state: derived.state, refused: true };
  mergeFacts.set(issueId.toUpperCase(), { head: approvedHead ?? gate.facts?.headSha ?? null, prUrl: gate.facts?.url ?? derived.pr?.url ?? null });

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

  const issueLower = issueId.toLowerCase();

  // Serialize merges per project via persistent SQLite queue (PAN-632).
  // Survives server restarts — no more lost queues.
  const projectKey = mergeQueueKey(issueId);
  const normalizedId = issueId.toUpperCase();
  // PAN-7272: the operator can always merge; a merge that an agent asks for waits in the queue while main is red.
  if (request.kind === 'normal' && !approvedHead) {
    if (!request.byAgent) operatorMerges.add(normalizedId);
    else if (getCurrentMerge(projectKey) !== normalizedId) {
      // An agent never takes back what the operator asked for: that entry still waits in the queue.
      const waits = getAllActiveQueues().some((queue) => queue.projectKey === projectKey && queue.queue.includes(normalizedId));
      if (!waits) operatorMerges.delete(normalizedId);
      const hold = operatorMerges.has(normalizedId) ? null : await redMainHold(issueId, gate.facts?.number);
      if (hold) {
        enqueueMerge(projectKey, normalizedId);
        setStatus(issueId, { phase: 'queued', step: 'queued', notes: hold });
        return { success: true, statusCode: 200, message: `Queued for merge: ${hold}`, outcome: 'queued' };
      }
    }
  }
  // PAN-6944: a spanning issue takes every member project's slot in one transaction, or none.
  // A membership record that cannot be read refuses the merge before any slot is touched.
  let slotKeys: string[] | null;
  try { slotKeys = requiresMergeSet(issueId, null) ? spanningMergeSlotKeys(normalizedId, projectKey) : null; } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    setStatus(issueId, { phase: 'failed', notes: error });
    return { success: false, statusCode: 409, error };
  }
  const currentlyMerging = slotKeys ? reserveMergeSlots(normalizedId, projectKey, slotKeys).blockedBy : getCurrentMerge(projectKey);
  if (request.kind === 'strike' && currentlyMerging === normalizedId) return { success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' };
  const busy = busyMergeRefusal(request, currentlyMerging, normalizedId);
  if (busy) return busy;
  if (currentlyMerging && currentlyMerging !== normalizedId) {
    // Another merge is in progress — queue this one
    const position = enqueueMerge(projectKey, normalizedId);
    setStatus(issueId, { phase: 'queued', step: 'queued', notes: `waits for the merge of ${currentlyMerging}` });
    const blocker = getMergeRun(currentlyMerging)?.notes;
    const waitingFor = `${currentlyMerging}${blocker ? `: ${blocker}` : ''}`;
    console.log(`[merge] Queued ${issueId} (position ${position}, waiting for ${waitingFor})`);
    return {
      success: true,
      statusCode: 200,
      message: `Queued for merge (position ${position}, waiting for ${waitingFor})`,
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
  clearMergeRetryHold(issueId);
  const branchName = request.kind === 'strike'
    ? request.branchName
    : workspaceDirName.startsWith('feature-')
      ? `feature/${workspaceDirName.slice('feature-'.length)}`
      : `feature/${issueLower}`;
  setStatus(issueId, { phase: 'merging', step: 'validating-pr', notes: null });
  const normalizedMergeId = issueId.toUpperCase();
  _serverManagedMerges.add(normalizedMergeId);
  setPendingOperation(issueId, 'merge');
  const refuseMerge = (error: string, workflow?: Parameters<typeof refusalData>[2]): TriggerMergeResult => {
    setStatus(issueId, { phase: 'failed', notes: error }, workflow);
    completePendingOperation(issueId, error);
    return { success: false, statusCode: 409, error };
  };
  let queueAdvanced = false, preserveQueue = false, keepEntry = false;
  // PAN-6944: every held slot is released together; each released member slot's queue advances.
  const releaseSlots = (): void => { for (const key of slotKeys ? releaseMergeSlots(normalizedId) : []) if (key !== projectKey) dequeueNextMerge(key); };
  const advanceQueue = (): void => {
    if (queueAdvanced) return;
    queueAdvanced = true;
    _serverManagedMerges.delete(normalizedMergeId);
    releaseSlots();
    dequeueNextMerge(projectKey, keepEntry ? undefined : normalizedId);
  };
  /**
   * PAN-7238: end this attempt without a merge and let the others go on. A
   * manual merge keeps its place in the queue; an automatic one goes back to
   * its row, which moves to `rebasedHead`, the head the server pushed.
   */
  const giveSlotBack = (note: string, rebasedHead: string): TriggerMergeResult => {
    console.log(`[merge] ${issueId} gives the merge slot back: ${note}`);
    noteMergeSettled(issueId, 'any'); // It now waits for the checks of a new head.
    setStatus(issueId, { phase: 'queued', ...(approvedHead ? {} : { step: 'queued' }), notes: note, gaveSlotBack: true });
    completePendingOperation(issueId, null);
    if (approvedHead) return { success: false, statusCode: 409, error: note, deferred: true, outcome: 'queued', rebasedHead };
    markMergeProcessing(projectKey, normalizedId, false);
    keepEntry = true;
    return { success: true, statusCode: 200, message: `Queued for merge: ${note}`, outcome: 'queued' };
  };
  // PAN-8279: planning notes set aside for this attempt; they are commits again before the clean-up and before every return.
  const putNotesBack: Array<() => Promise<void>> = [];
  const returnNotes = async (): Promise<void> => { for (const putBack of putNotesBack.splice(0)) await putBack(); };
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
    // PAN-6944: one predicate for the merge-set path: an umbrella polyrepo project or an issue that spans registered projects.
    const isPolyrepo = requiresMergeSet(issueId, projectConfig);
    if (!existsSync(workspacePath)) {
      const error = 'Workspace does not exist';
      const retryable = request.kind === 'normal' && !workspaceInfo.isRemote && !isPolyrepo && projectConfig?.workspace?.type !== 'polyrepo';
      setStatus(issueId, { phase: retryable && approvedHead ? 'queued' : 'failed', notes: error });
      completePendingOperation(issueId, error);
      return { success: false, statusCode: retryable ? 500 : 400, error, ...(retryable ? { retryable: true } : {}) };
    }
    if (request.kind === 'normal' && !isPolyrepo) triedAgain.set(normalizedId, null);
    if (isPolyrepo) {
      // PAN-6944: the merge-set path lives in merge-ops-polyrepo.ts.
      return await runPolyrepoMerge({ issueId, approvedHead, workspacePath, projectPath, projectConfig: projectConfig ?? null, setStatus, refuseMerge, advanceQueue, completePendingOperation, putNotesBack, returnNotes });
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
          const prState = await settledPullRequestState(() => getPullRequestState(githubPrRef.owner, githubPrRef.repo, githubPrRef.number));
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
          // part "Ready to merge" and into "Blocked" of Work, Merge with a clear reason even if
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
    // PAN-7238: `unstable` and `blocked` name an optional check or a status this door reports itself. The gate passed,
    // so neither needs a new head, and one CI run per try would never end while other merges move main.
    const directStates = request.kind === 'normal' ? ['clean', 'unstable', 'blocked', 'has_hooks'] : ['clean'];
    const canMergeCleanPrDirectly = preMergePrState?.mergeable === true && directStates.includes(preMergePrState.mergeableState ?? '') && !preMergePrState.checksFailed && !preMergePrState.checksPending && !preMergePrState.draft && !preMergePrState.merged;

    const wsGit: GitRun = args => execAsync(`git ${args}`, inWorkspace(30000));
    const prHead = approvedHead ?? gate.facts?.headSha;
    const notesBack = prHead
      ? await setNotesAside({ issueId, dir: workspacePath, env: wsEnv, branch: branchName, targetBranch, prHead, repoKey: primaryRepo?.repoKey ?? 'the workspace' })
      : null;
    if (notesBack) putNotesBack.push(notesBack);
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
      // PAN-7580: a manual merge has asked the work agent by now, and each new try would ask it again.
      if (!approvedHead) triedAgain.delete(normalizedId);
      if (rebaseResult.retryable) {
        setStatus(issueId, { phase: approvedHead ? 'queued' : 'failed', notes: error });
        completePendingOperation(issueId, error);
        return { success: false, statusCode: 500, error, retryable: true };
      }
      setStatus(issueId, { phase: 'failed', notes: error });
      completePendingOperation(issueId, error);

      // PAN-7580: it is tried again, so the pull request need not hear of it.
      if (triedAgain.get(normalizedId)) return { success: false, statusCode: 500, error };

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
      // PAN-7128: the strip commit would be pushed, and only the operator pushes this branch.
      const stripRefusal = hasPlanning.trim() ? operatorPushRefusal(issueId) : null;
      if (stripRefusal) return refuseMerge(stripRefusal);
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
    mergeFacts.set(normalizedId, { ...mergeFacts.get(normalizedId), head: targetSha }); // PAN-7580: the head that is refused, if it is.

    // PAN-7238: the server pushed a new head, so CI starts again on it. The merge waits for that outside
    // the slot, and comes back through the whole gate, which needs the approval at the new head.
    // It waits in place, pinned to this head, when the next try could not simply land it:
    // - the PR's state is unknown (no GitHub App), or `behind` the base the forge demands: that try would
    //   push again whenever another merge moved main. For the same reason a merge gives the slot back once.
    // - acceptance evidence is enforced: it is judged at the reviewed head, and no receipt names this one.
    // - the approval cannot be carried to this head.
    const reviewedHead = approvedHead ?? gate.facts?.headSha;
    const nextTryLandsIt = preMergePrState !== undefined && preMergePrState.mergeableState !== 'behind' && !run?.gaveSlotBack && gate.acceptanceMode !== 'enforce';
    if (request.kind === 'normal' && githubPrRef && nextTryLandsIt && reviewedHead && gate.facts?.checks === 'green' && gate.facts.approvedAtHead === true && !sameKnownCommit(targetSha, reviewedHead)) {
      const checksNote = checksWaitNote(githubPrRef.number);
      setStatus(issueId, { notes: checksNote });
      const { carryApprovalAcrossCatchUp } = await import('../../../../lib/cloister/merge-approval-carry.js');
      if (await carryApprovalAcrossCatchUp({ issueId, from: reviewedHead, to: targetSha, targetBranch, cwd: workspacePath, env: wsEnv })) {
        return giveSlotBack(checksNote, targetSha);
      }
    }

    // PAN-7580: local git foresees GitHub's refusal of a workflow file. A plain failure, without `refused`: with that mark an
    // automatic merge would be armed again at the same head for as long as the gate passes.
    if (request.kind === 'normal' && githubPrRef) {
      const { workflowFilesRefused } = await import('../../../../lib/cloister/workflow-merge-check.js');
      const files = await workflowFilesRefused({
        owner: githubPrRef.owner, repo: githubPrRef.repo, head: targetSha, targetBranch,
        git: async (args) => (await execFileAsync('git', args, { cwd: workspacePath, encoding: 'utf-8', timeout: 30_000, env: wsEnv })).stdout,
      });
      if (files) return refuseMerge(workflowRefusalNote(githubPrRef.number, files), { refusedTo: 'app', files });
    }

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
      triedAgain.delete(normalizedId); // PAN-7580: whatever fails from here on, the pull request is merged.
      noteStrikeMergedByPerson(issueId, request, githubPrRef?.number ?? gate.facts?.number); // Before the lifecycle, which may end this process.
      appendShipLog(issueId, `✓ MERGED — running post-merge cleanup (labels, docker teardown, verify-on-main)`, 'post-merge-cleanup');
      setStatus(issueId, { phase: 'merged', step: 'post-merge-cleanup', notes: null });
      completePendingOperation(issueId, null);
      // Dequeue next merge before lifecycle (which may kill the process)
      advanceQueue();
      await returnNotes(); // The lifecycle may remove the workspace.
      // Post-merge lifecycle runs last — may spawn deploy script that kills this server
      try {
        await postMergeLifecycle(issueId, projectPath, branchName);
      } catch (error) {
        throw new Error(`${MERGED_BUT}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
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
      const { getPullRequestHead, reportCommitStatus } = await import('../../../../lib/github-app.js');
      const { appCoversRepo } = await import('../../../../lib/github-app-installations.js');
      if (githubPrRef && await appCoversRepo(githubPrRef.owner, githubPrRef.repo)) {
        const liveHead = await getPullRequestHead(githubPrRef.owner, githubPrRef.repo, githubPrRef.number);
        // PAN-5773: stamp the verified target only while it is the PR head. An
        // unknown live head stamps nothing; the merge is pinned to the target.
        headMoved = verifiedHeadMoved(targetSha, liveHead);
        const sha = headMoved || !liveHead.trim() ? '' : targetSha;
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
    setStatus(issueId, { step: 'squash-merging', ...(githubPrRef && !skipLocalVerification ? { notes: checksWaitNote(githubPrRef.number) } : {}) });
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

        // PAN-7580: only a merge that writes a new version of a workflow file is refused like this.
        const refusedTo = workflowFileRefusal(String(prMergeErr.message));
        if (refusedTo) {
          const files = workflowFilesIn(String(prMergeErr.message));
          const note = workflowRefusalNote(githubPrRef?.number ?? null, files);
          setStatus(issueId, { phase: 'failed', notes: note }, { refusedTo, files });
          completePendingOperation(issueId, note);
          return { success: false, statusCode: 403, error: note };
        }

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
          // The PR this merge named: the derived state may still know an earlier, merged one of the issue (PAN-7396).
          const reconciled = await reconcileGitHubMergeStatus(issueId, artifactUrl);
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
    await returnNotes();
    releaseSlots();
    if (triedAgain.get(normalizedId) && !approvedHead) {
      markMergeProcessing(projectKey, normalizedId, false);
      keepEntry = true;
    }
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
export function endQueuedMergeRun(issueId: string, end: { failed: string; rearmed?: boolean } | { cleared: true }): boolean {
  if ('cleared' in end) noteMergeSettled(issueId, 'any'); // PAN-7580: nobody wants this merge any more.
  const run = getMergeRun(issueId);
  if (run?.phase !== 'queued' || run.step === 'queued') return false;
  if ('failed' in end) setStatus(issueId, { phase: 'failed', notes: end.failed }, undefined, end.rearmed === true);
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
    if (!isRallyId(issueId) && !/^[A-Z]+-\d+$/i.test(issueId)) {
      return jsonResponse({ error: 'Invalid issue ID format' }, { status: 400 });
    }
    const eventStore = yield* EventStoreService;

    // `pan merge` names the agent it runs in (PAN-7272); the operator's shell and the Merge button name none.
    const sent = yield* readJsonBody.pipe(Effect.catch(() => Effect.succeed({})));
    const byAgent = typeof (sent as { agent?: unknown }).agent === 'string' || resolveRequestCredential(yield* HttpServerRequest.HttpServerRequest)?.kind === 'token';
    const result = yield* Effect.promise(() => triggerMerge(issueId, { kind: 'normal', ...(byAgent ? { byAgent: true } : {}) }));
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
    if (!isRallyId(issueId) && !/^[A-Z]+-\d+$/i.test(issueId)) {
      return jsonResponse({ error: 'Invalid issue ID format' }, { status: 400 });
    }

    return yield* Effect.promise(async () => {
      const { getMergeSet, memberWorkspaceRoot, mergeSetLayout, upsertMergeSet, withRepoArtifactUrl, withRepoState } = await import('../../../../lib/merge-set.js');
      const { getForgeAdapter } = await import('../../../../lib/forge.js');

      let mergeSet = getMergeSet(issueId);
      if (!mergeSet) {
        return jsonResponse({ error: `No merge set found for ${issueId}` }, { status: 404 });
      }

      // `noPullRequest`: there is nothing to approve in this repository, which is no failure.
      const results: Array<{ repoKey: string; approved: boolean; noPullRequest?: true; error?: string }> = [];
      for (const repo of mergeSet.repos) {
        if (repo.repoMerge === 'merged' || repo.repoMerge === 'skipped') {
          results.push({ repoKey: repo.repoKey, approved: true });
          continue;
        }

        const adapter = getForgeAdapter(repo.forge);
        const homeWorkspace = join(mergeSet.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
        // PAN-6944: a member's checkout is its own worktree beside the home, found by exact key.
        let workspacePath: string;
        try {
          workspacePath = mergeSetLayout(mergeSet) === 'members' ? memberWorkspaceRoot(issueId, homeWorkspace, repo.repoKey).dir
            : mergeSet.workspaceType === 'polyrepo' ? join(homeWorkspace, repo.repoKey) : homeWorkspace;
        } catch (err: any) {
          results.push({ repoKey: repo.repoKey, approved: false, error: err.message });
          continue;
        }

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
              results.push({ repoKey: repo.repoKey, approved: false, noPullRequest: true });
              continue;
            }
          } catch (err: any) {
            results.push({ repoKey: repo.repoKey, approved: false, error: `Its pull request could not be read: ${err.message}` });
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

      const allApproved = approvedCount > 0 && results.every(r => r.approved || r.noPullRequest);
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
    if (!isRallyId(issueId) && !/^[A-Z]+-\d+$/i.test(issueId)) {
      return jsonResponse({ error: 'Invalid issue ID format' }, { status: 400 });
    }
    const here = issueResponsibility(issueId);
    if (!here.ours) return jsonResponse({ error: here.reason, refused: true }, { status: 409 });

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
    const derivedForApprove = yield* Effect.promise(() => getIssueStateForDecision(issueId));
    if (derivedForApprove.prUnknown) return jsonResponse({ error: pullRequestUnknownMessage(issueId) }, { status: 503 });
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
        const projectPath = requireIssueProjectPath(issueId);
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

        const notPublished = await pushApprovedBranch(issueId, workspacePath, branchName, wsEnv);
        if (notPublished) {
          completePendingOperation(issueId, notPublished);
          return jsonResponse({ error: notPublished }, { status: 400 });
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
          await fetchAgain(() => execAsync('git fetch origin main', { cwd: projectPath, encoding: 'utf-8' }));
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
        let reviewResult: { success: boolean; message: string; error?: string; gated?: boolean; budgetHeld?: boolean };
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
          await recordOwedReview(issueId, workspacePath, reviewResult);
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

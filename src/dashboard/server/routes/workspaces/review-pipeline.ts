/**
 * Review-pipeline route module — extracted from routes/workspaces.ts (B / wave 2, seam 3a).
 *
 * Review dispatch endpoints (start / re-run the review+test pipeline):
 *   POST /api/review/:issueId/trigger
 *   POST /api/review/:issueId/request
 *
 * `startRequestReviewPipeline` is the door behind the request route, registered
 * on `cloister/request-review-pipeline.ts` so the GitHub webhook can start the
 * same pipeline for a PR opened or readied by hand (PAN-3917 W12).
 *
 * The cancel routes (purge, abort, pending) live in review-control.ts. Shared
 * singletons (pending-ops cluster, project path, readJsonBody, workspace info,
 * flyExecCmd) stay owned by ../workspaces.js.
 *
 * PAN-3917 (FR-7, FR-8): these routes dispatch; they no longer keep score. A
 * review verdict is a PR review, so every "has this been reviewed?" question
 * goes to `services/derived-issue-state.ts` and no handler writes a status
 * row. Verification writes `verification-latest.json` and a check run; its
 * failure reason reaches the operator through the pending-operation channel
 * the dashboard already streams, not through `reviewNotes`.
 */

import { exec } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import type { DerivedIssueState } from '@overdeck/contracts';

import { requireIssueProjectPath } from '../../../../lib/issue-home.js';
import { parseIssueId } from '../../../../lib/issue-id.js';
import { resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { issueResponsibility } from '../../../../lib/projects/responsible.js';
import { EventStoreService } from '../../services/domain-services.js';
import { getIssueStateForDecision, pullRequestUnknownMessage } from '../../services/issue-state-for-decision.js';
import { getCachedConflictGateMergeability } from '../../../../lib/cloister/conflict-gate.js';
import { readApprovalStandsAtHead } from '../../../../lib/cloister/merge-gate.js';
import { refuseMergedReview } from '../../../../lib/cloister/merged-review-refusal.js';
import { transitionIssueToInReview } from '../../../../lib/agents.js';
import { runVerificationForIssue } from '../../../../lib/cloister/verification-runner.js';
import { isMetadataOnlyWorkspaceDir, worktreeDoorRefusal } from '../../../../lib/cloister/workspace-worktree-check.js';
import { recordLocalReviewRequest, verifyStaysLocal } from '../../../../lib/cloister/verify-stays-local.js';
import { requireStartableIssue, separateTicketsHold } from '../../../../lib/projects/separate-tickets-hold.js';
import { issueStaysLocal } from '../../../../lib/projects/stays-local.js';
import { pushFeatureBranches, pushReviewBranch } from './review-push.js';
import { answerForLocalReview } from './review-stays-local.js';
import {
  registerGuardedReviewRequester,
  registerRequestReviewStarter,
  requestReviewPipeline,
  type GuardedReviewRequestOutcome,
  type RequestReviewSource,
  type RequestReviewStartOptions,
  type StartRequestReviewOutcome,
} from '../../../../lib/cloister/request-review-pipeline.js';
import { autoRequeueCount, MAX_AUTO_REQUEUE, setAutoRequeueCount, withWebhookBreaker } from '../../../../lib/cloister/review-request-breaker.js';
import { clearVerificationDispatchOwed } from '../../../../lib/cloister/verification-worker-supervisor.js';
import { recordReviewSkippedAsMerged } from '../../../../lib/cloister/review-merged-skip.js';
import { confirmResumedDispatch } from '../../../../lib/cloister/verification-resume-dispatch.js';
import { parseRequestedReviewMode } from './review-mode-param.js';
import {
  getDirtyWorkspaceErrorForReviewRequest,
  getResumeDispatchTreeReason,
  readLocalTreeStatus,
  TREE_STATUS_CMD,
  type TreeStatusReader,
} from './review-dirty-check.js';
import { settleEarlyReview, startEarlyReview, stopEarlyReview } from '../../../../lib/cloister/early-review.js';
import { automaticReviewHold } from '../../../../lib/cloister/automatic-review-hold.js';
import { recordOwedReview } from '../../../../lib/cloister/owed-review.js';
import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { askingForge, recordReviewPipelineFailure } from '../../../../lib/cloister/review-dispatch-failure.js';
import { commitCoveredBy } from '../../../../lib/cloister/covered-commit.js';
import { ensureReviewPullRequest, noPullRequestMessage } from './review-pull-request.js';
import { isDeftPipelineIssue } from '../../../../lib/deft/issue-pipeline.js';
import { refreshIssuePullRequestStateNow } from '../../services/issue-pr-refresh.js';
import { jsonResponse } from '../../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest } from '../dashboard-auth.js';
import { hasInternalToken, type HeaderMap } from '../origin-validation.js';
import { httpHandler } from '../http-handler.js';
import { postReviewVerdictRecordRoute } from './review-verdict-record.js';
import { applyExternalWorktreeRequest, externalWorkspaceInfo, externalWorktreeRefusal } from './review-external-worktree.js';
import { settleOperatorPush } from '../../../../lib/cloister/operator-push-observe.js';
import { issuePushPolicy } from '../../../../lib/projects/push-policy.js';
import { getReleaseSetRoute } from './release-read.js';
import { guardedReviewResponse } from './review-guarded-response.js';
import { requeueTestsForApprovedPr } from './review-requeue-tests.js';
import {
  getWorkspaceInfoForIssue,
  readJsonBody,
  setPendingOperation,
  completePendingOperation,
  clearPendingOperation,
  flyExecCmd,
  type WorkspaceInfo,
} from '../workspaces.js';

const execAsync = promisify(exec);

/** The workspace a review of the issue reads, and its branch when that is not `feature/<id>` (PAN-7003). */
function reviewWorkspaceInfo(issueId: string): WorkspaceInfo & { externalBranch?: string } {
  return externalWorkspaceInfo(issueId) ?? getWorkspaceInfoForIssue(issueId);
}

/** Safe `.message` read for caught values of unknown shape. */
const errorMessage = (e: unknown): string | undefined => e instanceof Error ? e.message : undefined;

/** PAN-5881: the dirty check's per-member `git status`, over fly ssh for a remote workspace. */
function treeStatusReader(info: WorkspaceInfo): TreeStatusReader {
  const vmName = info.isRemote ? info.vmName : undefined;
  if (!vmName) return readLocalTreeStatus;
  return async (dir) => (await execAsync(
    flyExecCmd(vmName, `cd ${dir} && ${TREE_STATUS_CMD}`),
    { encoding: 'utf-8', timeout: 30000 },
  )).stdout;
}

/**
 * A forced review request on an already-approved PR is a full rerun (reset the
 * pipeline and dispatch again) rather than a no-op. PAN-3917: "already made
 * progress past review" is now visible in the derived state — the PR carries
 * an approval, or it has moved on to ready/merged.
 */
export function shouldTreatAsRerun(derived: DerivedIssueState): boolean {
  return derived.state === 'ready'
    || derived.state === 'merged'
    || derived.pr?.reviewState === 'approved';
}

/**
 * PAN-3847 (FR-16), re-pointed for PAN-3917: a re-review request is refused
 * when the working tree is dirty (reviewers only see committed HEAD), or when
 * the PR already carries an approval that the forge has not dismissed — the
 * forge dismisses an approval when new commits land, so a standing approval
 * means there is nothing new to review.
 */
export async function reReviewGuardError(
  issueId: string,
  workspacePath: string,
  workspaceInfo: WorkspaceInfo,
  derived: DerivedIssueState | null | undefined,
  options: { ignoreContinueFile?: boolean } = {},
): Promise<{ error: string; hint: string } | null> {
  const dirtyError = await getDirtyWorkspaceErrorForReviewRequest(issueId, workspacePath, treeStatusReader(workspaceInfo), options);
  if (dirtyError) {
    return {
      error: 'working tree is dirty',
      hint: 'Commit or discard changes, push, then request review again. Reviewers only see committed HEAD.',
    };
  }
  if (derived?.pr?.reviewState === 'approved') {
    return {
      error: 'HEAD already approved',
      hint: `PR #${derived.pr.number} is approved at its current head and nothing has changed since.`,
    };
  }
  return null;
}

/**
 * The one door that starts "verify → push → review" for an issue (PAN-3917
 * W12). `POST /api/review/:issueId/request` is one caller; the GitHub webhook
 * that sees a PR opened or readied by hand is the other, so a pull request
 * gets reviewed whoever opened it. `requestReviewPipeline` coalesces, so two
 * callers for the same issue cost one run.
 *
 * It refuses an issue of another dashboard's project (PAN-7850) before anything
 * else, resolves the workspace, refuses a dirty tree (a boot-adoption `resume`
 * checks it at dispatch instead, PAN-4622), and hands the verification
 * continuation to the host-side pipeline; the already-approved branches stay
 * with the HTTP route, which owns agent re-request semantics. Both callers
 * apply the circuit breaker first (`review-request-breaker.ts`).
 */
export async function startRequestReviewPipeline(
  issueId: string,
  options: RequestReviewStartOptions = {},
): Promise<StartRequestReviewOutcome> {
  const canonicalIssueId = issueId.toUpperCase();
  const here = issueResponsibility(issueId);
  const held = here.ours ? separateTicketsHold(issueId) : here.reason;
  if (held) return { started: false, reason: 'other-home', error: held };
  const workspaceInfo = reviewWorkspaceInfo(issueId);
  const branchName = workspaceInfo.externalBranch ?? `feature/${canonicalIssueId.toLowerCase()}`;

  const externalRefusal = await externalWorktreeRefusal(issueId);
  if (externalRefusal) return { started: false, reason: 'external-worktree', error: String(externalRefusal.body.error) };

  // PAN-5932: a metadata-only dir is no workspace; adoption or `pan workspace create` stages it.
  if (!workspaceInfo.exists || isMetadataOnlyWorkspaceDir(workspaceInfo.localPath)) return { started: false, reason: 'no-workspace' };
  const workspacePath = workspaceInfo.isRemote ? workspaceInfo.remotePath! : workspaceInfo.localPath!;

  // PAN-8021: this project has no pull request of its own, so an event about one brings nothing to review.
  const staysLocal = issueStaysLocal(canonicalIssueId);
  if (staysLocal && options.source === 'webhook') return { started: false, reason: 'already-covered' };

  // PAN-7593: neither the event of a pull request nor that of its CI (`ci-test-reverify.ts`) brings a new commit.
  if (options.source === 'webhook' && !workspaceInfo.isRemote) {
    const { pr } = await getIssueStateForDecision(canonicalIssueId).catch((): Partial<DerivedIssueState> => ({}));
    const coveredBy = await commitCoveredBy(canonicalIssueId, workspacePath, pr?.reviewState);
    if (coveredBy) {
      console.log(`[request-review] ${canonicalIssueId}: no new review for ${options.note ?? 'a pull request event'}: ${coveredBy === 'verdict' ? 'this commit has its verdict' : 'this commit is being reviewed'}`);
      return { started: false, reason: 'already-covered' };
    }
  }

  const notConverging = automaticReviewHold(canonicalIssueId, workspacePath, options.source);
  if (notConverging) return { started: false, reason: 'not-converging', error: notConverging };

  // PAN-7128: an operator-push issue is reviewed only after the operator's push lands; this aligns the workspace with it.
  if (!staysLocal && issuePushPolicy(canonicalIssueId) === 'operator') {
    const push = await settleOperatorPush(canonicalIssueId, workspacePath);
    if (push.kind === 'waiting') return { started: false, reason: 'awaiting-push', error: push.message };
  }

  // PAN-4622: a resumed request was accepted already; its tree is checked at dispatch.
  // PAN-5925: Overdeck's own request skips only the issue's continue file.
  const dirtyWorkspaceError = options.resume ? null : await getDirtyWorkspaceErrorForReviewRequest(issueId, workspacePath, treeStatusReader(workspaceInfo), { ignoreContinueFile: options.overdeckInitiated === true });
  if (dirtyWorkspaceError) return { started: false, reason: 'dirty-workspace', error: dirtyWorkspaceError };

  if (requestReviewPipeline.isInFlight(canonicalIssueId)) {
    return { started: false, reason: 'already-running' };
  }

  if (!resolveProjectFromIssueSync(issueId)) return { started: false, reason: 'no-project' };
  if (await isDeftPipelineIssue(issueId)) return { started: false, reason: 'deft-pipeline' }; // PAN-4820 (AD-5)

  transitionIssueToInReview(issueId, workspacePath).catch((err: unknown) => {
    console.warn(
      `[request-review] Could not transition ${issueId} to in_review: ${errorMessage(err)}`
    );
  });

  if (options.note) console.log(`[request-review] ${canonicalIssueId}: ${options.note}`);

  // The one door every review request passes through — the HTTP route, the
  // `pan review request` / `pan done` CLI behind it, and the PR webhook. This
  // is the moment Overdeck accepts the request, so this is where it is
  // journalled; nothing downstream re-states it.
  appendPipelineEntry(workspacePath, {
    type: 'review.requested',
    issueId: canonicalIssueId,
    source: options.source ?? 'api',
    ...(options.note ? { data: { note: options.note } } : {}),
  });

  // PAN-4457: the review door — every accepted request passes through here —
  // is where the PR's existence is first certain (`pan done` opens it right
  // before calling this), so this is where the issue row's PR badge refresh
  // is triggered rather than waiting for the next tracker poll.
  if (staysLocal) await recordLocalReviewRequest(canonicalIssueId, workspacePath);
  else refreshIssuePullRequestStateNow(canonicalIssueId);

  const pushBranch = async (): Promise<void> => {
    if (staysLocal) return;
    await askingForge(() => pushReviewBranch(issueId, workspacePath, { ...workspaceInfo, remoteCommand: flyExecCmd }, branchName));
    console.log(`[request-review] Pushed verified branch ${branchName} for ${issueId}`);
  };
  /** Whether a reviewer runs now. `early`: verification still runs, so a refusal only means that review starts after it. */
  const dispatchReview = async (early: boolean): Promise<boolean> => {
    const { resolveReviewMode, spawnReviewRoleForIssue } = await import('../../../../lib/cloister/review-agent.js');
    // PAN-7593: nobody has to have run `pan done`. The webhook names a pull request, so it needs no look; mode `none` has no reviewer.
    if (!staysLocal && !workspaceInfo.isRemote && options.source !== 'webhook' && resolveReviewMode(issueId) !== 'none') {
      await ensureReviewPullRequest(canonicalIssueId, workspacePath, branchName);
    }
    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId,
      workspace: workspacePath,
      branch: branchName,
      force: true,
      ...(options.reviewMode ? { reviewMode: options.reviewMode } : {}),
      ...(options.operatorRequested ? { operatorRequested: true } : {}),
    }));

    if (result.success) {
      clearVerificationDispatchOwed(issueId); // PAN-4622: first, before anything that can stall
      console.log(`[request-review] Review role spawned for ${issueId}`);
      options.onReviewSpawned?.();
      try {
        const { initEventStore } = await import('../../event-store.js');
        const store = await initEventStore();
        await store.appendAsync({
          type: 'pipeline.review-started',
          timestamp: new Date().toISOString(),
          payload: { issueId },
        });
      } catch { /* non-fatal */ }
      return true;
    }

    if (result.gated || result.skippedAsMerged) {
      console.log(`[request-review] Review ${result.gated ? 'deferred' : 'skipped'} for ${issueId}: ${result.message}`);
      if (result.skippedAsMerged) recordReviewSkippedAsMerged(issueId, workspacePath, result.message); // PAN-5851
      if (early) return false;
      await recordOwedReview(issueId, workspacePath, result);
      completePendingOperation(issueId, result.message);
      return false;
    }

    const dispatchError = result.error || result.message || 'Failed to dispatch review';
    console.warn(`[request-review] Dispatch failed for ${issueId}: ${dispatchError}`);
    if (!early) completePendingOperation(issueId, `Dispatch failed: ${dispatchError}`);
    return false;
  };

  const verify = (onQuickChecksPassed: () => void) =>
    Effect.runPromise(runVerificationForIssue(issueId, workspacePath, workspaceInfo, 'request-review', { onQuickChecksPassed }));

  const started = requestReviewPipeline.start(canonicalIssueId, {
    verify: (onQuickChecksPassed) => staysLocal
      ? verifyStaysLocal(canonicalIssueId, workspacePath, () => verify(onQuickChecksPassed))
      : verify(onQuickChecksPassed),
    // PAN-7335: a local reviewer cannot read a remote workspace.
    earlyReview: workspaceInfo.isRemote ? undefined : {
      start: () => startEarlyReview({
        issueId: canonicalIssueId,
        workspacePath,
        // Overdeck's own second try, not somebody asking for a review.
        retry: options.source === 'deacon-lite' || options.source === 'verification-adoption',
        // A resumed request's tree is checked only after the pass (PAN-4622), and review mode `none` has no reviewer.
        mayStart: async () => !options.resume && (await import('../../../../lib/cloister/review-agent.js')).resolveReviewMode(issueId) !== 'none',
        push: pushBranch,
        dispatch: () => dispatchReview(true),
      }),
      settle: () => settleEarlyReview(canonicalIssueId, workspacePath),
      stop: () => stopEarlyReview(canonicalIssueId, workspacePath),
    },
    onVerificationFailed: (outcome) => {
      // FR-8: the detail is in `verification-latest.json` and the check run.
      console.log(`[request-review] Verification failed for ${issueId} at ${outcome.failedCheck}`);
      completePendingOperation(issueId, `Verification failed at ${outcome.failedCheck} — fix and resubmit`);
    },
    onVerificationError: (outcome) => {
      console.error(`[request-review] Verification infrastructure error for ${issueId}: ${outcome.message}`);
      completePendingOperation(issueId, `Verification infrastructure error: ${outcome.message}`);
    },
    onVerificationDeferred: (outcome) => {
      console.log(`[request-review] Verification deferred for ${issueId}: ${outcome.reason}`);
      completePendingOperation(issueId, outcome.reason);
    },
    confirmDispatch: options.resume
      ? () => confirmResumedDispatch(issueId, workspacePath, () => getResumeDispatchTreeReason(issueId, workspacePath, treeStatusReader(workspaceInfo)))
      : undefined,
    pushBranch,
    dispatchReview: async () => { await dispatchReview(false); },
    onError: (error) => { // PAN-5619: journalled, so `pan show` and deacon-lite see it
      completePendingOperation(issueId, `Review pipeline error: ${recordReviewPipelineFailure(issueId, workspacePath, error)}`);
    },
  });

  if (!started) return { started: false, reason: 'already-running' };
  const outcome: StartRequestReviewOutcome = { started: true };
  return workspaceInfo.isRemote && workspaceInfo.vmName
    ? { ...outcome, remoteVmName: workspaceInfo.vmName }
    : outcome;
}

// The webhook path reaches this door through the registry, never by importing
// a dashboard route from `src/lib/`.
registerRequestReviewStarter(withWebhookBreaker(startRequestReviewPipeline));

// ─── Route: POST /api/review/:issueId/trigger ─────────────────────────────
const postWorkspaceReviewRoute = HttpRouter.add(
  'POST',
  '/api/review/:issueId/trigger',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const requestedReviewMode = parseRequestedReviewMode(body);
    if (!requestedReviewMode.ok) {
      return jsonResponse({ error: requestedReviewMode.error }, { status: 400 });
    }
    const eventStore = yield* EventStoreService;
    // PAN-7866: deacon-lite repeats here what a budget refused (`owed-review.ts`).
    const overdeckInitiated = (body as { source?: unknown })?.source === 'deacon-lite' && hasInternalToken(request.headers as HeaderMap);

    const urlOpt = HttpServerRequest.toURL(request);
    const forceReview =
      (Option.isSome(urlOpt) && urlOpt.value.searchParams.get('force') === 'true') ||
      (body as { force?: unknown })?.force === true;

    requireStartableIssue(issueId);
    const projectPath = requireIssueProjectPath(issueId);
    const here = issueResponsibility(issueId);
    if (!here.ours) return guardedReviewResponse(issueId, { kind: 'other-home', error: here.reason });
    const issueLower = issueId.toLowerCase();
    const numericSuffix = issueLower.replace(/^[a-z]+-/, '');
    // Use numeric-suffix form (feature/1034) as canonical branch name
    const workspaceInfo = reviewWorkspaceInfo(issueId);
    const branchName = workspaceInfo.externalBranch ?? `feature/${numericSuffix}`;
    // Review runs against the local worktree only. Remote (fly.io) workspaces
    // exist for the work phase; the reap flow retires them and materializes
    // the local worktree before review (PAN-1676).
    if (workspaceInfo.isRemote) {
      return jsonResponse({
        error: `${issueId} is executing remotely on ${workspaceInfo.vmName ?? 'a fly machine'} — Overdeck reaps it automatically after the agent writes REMOTE_DONE (force it with 'pan admin remote reap --issue ${issueId}'), then review starts.`,
      }, { status: 409 });
    }
    const workspacePath = workspaceInfo.localPath || join(projectPath, 'workspaces', `feature-${numericSuffix}`);

    const derived = yield* Effect.promise(() => getIssueStateForDecision(issueId));
    if (derived.prUnknown) return jsonResponse({ success: false, error: pullRequestUnknownMessage(issueId) }, { status: 503 });

    // A reviewer asked for changes: the PR carries the feedback. Re-triggering
    // before addressing it just burns a review cycle.
    if (derived.state === 'changes-requested' && !forceReview) {
      return jsonResponse({
        success: false,
        alreadyReviewed: true,
        message: `Review requested changes on ${issueId}`,
        prUrl: derived.pr?.url,
        hint: 'Address the review feedback on the PR before requesting another review, or use force=true to override',
      });
    }

    if (derived.pr?.reviewState === 'approved' && !forceReview) {
      console.log(`[review] Skipping ${issueId}: PR already approved`);
      return jsonResponse({
        success: false,
        alreadyReviewed: true,
        message: `Review already passed for ${issueId}`,
        prUrl: derived.pr.url,
        hint: 'Issue already passed review — proceed to testing or merge',
      });
    }

    if (derived.state === 'merged') {
      console.log(`[review] Skipping ${issueId}: already merged`);
      return jsonResponse({
        success: false,
        alreadyMerged: true,
        message: `${issueId} is already merged`,
      });
    }

    const externalRefusal = yield* Effect.promise(() => externalWorktreeRefusal(issueId));
    if (externalRefusal) return jsonResponse(externalRefusal.body, { status: externalRefusal.status });
    // PAN-5932: a metadata-only dir is no workspace (git there reads the primary checkout); adopt as /request does.
    if (!workspaceInfo.exists || isMetadataOnlyWorkspaceDir(workspaceInfo.localPath)) {
      const { answerMissingWorkspace } = yield* Effect.promise(() => import('../../../../lib/cloister/pr-adoption-review.js'));
      const missing = yield* Effect.promise(() => answerMissingWorkspace(issueId.toUpperCase(), 'api', { derivedState: derived.state, workspaceExists: false }));
      return missing ? jsonResponse(missing.body, { status: missing.status }) : jsonResponse({ error: 'Workspace does not exist' }, { status: 400 });
    }
    const notWorktree = yield* Effect.promise(() => worktreeDoorRefusal(issueId, workspacePath));
    if (notWorktree) return jsonResponse(notWorktree.body, { status: notWorktree.status });

    // PAN-3847 (FR-16): refuse a re-review on a dirty tree or an unchanged,
    // already-approved HEAD — before any status reset or pending operation.
    const reReviewGuard = yield* Effect.promise(() =>
      reReviewGuardError(issueId, workspacePath, workspaceInfo, forceReview ? null : derived, { ignoreContinueFile: overdeckInitiated }));
    if (reReviewGuard) {
      console.log(`[review] Rejecting re-review for ${issueId}: ${reReviewGuard.error}`);
      return jsonResponse({ success: false, error: reReviewGuard.error, hint: reReviewGuard.hint }, { status: 409 });
    }

    if (requestedReviewMode.mode !== undefined && !resolveProjectFromIssueSync(issueId)) {
      return jsonResponse({ error: `No project configured for ${issueId}` }, { status: 500 });
    }

    // PAN-8021: this route verifies and reviews against a pull request. The other door knows how to do it without one.
    if (issueStaysLocal(issueId)) {
      return guardedReviewResponse(issueId, yield* Effect.promise(() => requestReviewGuarded(issueId, {
        source: overdeckInitiated ? 'deacon-lite' : 'api', derived, force: forceReview, reviewMode: requestedReviewMode.mode, operatorRequested: true, overdeckInitiated,
      })));
    }

    // PAN-3917: nothing to reset. There is no status row to move back to
    // `pending` — the PR is the record, and the pending-operation entry is
    // what the dashboard watches while the dispatch runs.
    setPendingOperation(issueId, 'review');

    // PAN-1765: short-circuit conflict-gated dispatches before responding so the
    // HTTP client gets a 409 with the deferral message instead of a false 200.
    // Use only the synchronous probe cache here: if a fresh cached result says
    // the branch is not mergeable, return 409 immediately. When the cache is
    // absent/stale, fall through to the background block below, which runs the
    // async probe inside spawnReviewRoleForIssue without holding the HTTP response.
    const cachedMergeability = getCachedConflictGateMergeability(issueId);
    if (cachedMergeability === 'conflicts' || cachedMergeability === 'unknown') {
      const message = cachedMergeability === 'conflicts'
        ? `Review deferred: merge conflict with main must be resolved before review dispatch`
        : `Review deferred: mergeability against main could not be verified; deferring review conservatively`;
      completePendingOperation(issueId, message);
      return jsonResponse({
        success: false,
        gated: true,
        message,
        pipeline: 'deferred',
      }, { status: 409 });
    }

    // PAN-7309: a person asked for this round (deacon-lite repeats one). Without the entry a retry of its
    // deferred verification met the hold for a repeated blocker and was dropped.
    appendPipelineEntry(workspacePath, { type: 'review.requested', issueId: issueId.toUpperCase(), source: overdeckInitiated ? 'deacon-lite' : 'api' });

    // Respond immediately
    // Run pipeline in background
    const run = async (): Promise<void> => {
          try {
            transitionIssueToInReview(issueId, workspacePath).catch((err: unknown) => {
              console.warn(`[review] Could not transition ${issueId} to in_review: ${errorMessage(err)}`);
            });

            try {
              await pushFeatureBranches(issueId, workspacePath);
            } catch (pushErr: unknown) {
              console.log(`Feature branch push note: ${errorMessage(pushErr)}`);
            }

	            // Ensure review artifacts exist so review/test agents have stable URLs.
	            let reviewTargetBranch: string | undefined;
	            let artifactUrl: string | undefined;
	            try {
	              const { createReviewArtifactsForIssue } = await import('../../../../lib/review-artifacts.js');
	              const artifactResult = await askingForge(() => createReviewArtifactsForIssue(issueId, workspacePath));
	              const primaryArtifact = artifactResult.mergeSet?.repos.find(repo => !!repo.artifactUrl);
	              reviewTargetBranch = artifactResult.mergeSet?.repos.find(repo => repo.repoMerge !== 'skipped')?.targetBranch;
	              if (primaryArtifact?.artifactUrl) {
	                artifactUrl = primaryArtifact.artifactUrl;
	                console.log(`[review] Review artifact ready for ${issueId}: ${primaryArtifact.artifactUrl}`);
	              } else {
	                throw new Error(noPullRequestMessage(issueId.toUpperCase(), workspaceInfo.externalBranch ?? `feature/${issueLower}`));
	              }
	            } catch (artifactErr: unknown) {
	              artifactUrl = derived.pr?.url;
	              // PAN-7593: without a pull request the verdict has nowhere to go.
	              if (!artifactUrl) {
	                completePendingOperation(issueId, `Review pipeline error: ${recordReviewPipelineFailure(issueId, workspacePath, artifactErr)}`);
	                return;
	              }
	              console.warn(`[review] The pull request of ${issueId} could not be updated: ${errorMessage(artifactErr)}`);
	            }

            try {
              (await Effect.runPromise(eventStore.append({
                type: 'pipeline.verification-started',
                timestamp: new Date().toISOString(),
                payload: { issueId },
              })));
            } catch { /* non-fatal */ }

            const verifyOutcome = await Effect.runPromise(runVerificationForIssue(
              issueId,
              workspacePath,
              workspaceInfo,
              'review'
            ));
            // PAN-5766: this door announces neither outcome. deacon-lite
            // announces the runner's journaled failure, and the supervisor an
            // infrastructure error, once for every door.
            if (verifyOutcome.outcome === 'failed') {
              // FR-8: the failure is already in `verification-latest.json` and
              // its check run. The operator sees it through the pending
              // operation; the per-item tier escalation is deleted (FR-14).
              completePendingOperation(issueId, `Verification failed at ${verifyOutcome.failedCheck}`);
              return;
            }
            if (verifyOutcome.outcome === 'error') {
              completePendingOperation(issueId, `Verification infrastructure error: ${verifyOutcome.message}`);
              return;
            }
            if (verifyOutcome.outcome === 'deferred') {
              console.log(`[review] Verification deferred for ${issueId}: ${verifyOutcome.reason}`);
              completePendingOperation(issueId, verifyOutcome.reason);
              return;
            }

            // PAN-1048 C1/R3: review now runs as the role primitive via spawnRun
            // (loads roles/review.md → Agent tool fans out to code-review-* sub-agents).
            // The wrapper preserves dispatchParallelReview's orchestration concerns
            // (idempotency, feedback archive, status flip,
            // pipeline event) but the review itself is no longer a detached
            // `pan review run` coordinator process.
            const { spawnReviewRoleForIssue } = await import('../../../../lib/cloister/review-agent.js');
            const reviewResult = await Effect.runPromise(spawnReviewRoleForIssue({
              issueId,
              branch: branchName,
              workspace: workspacePath,
              ...(artifactUrl ? { prUrl: artifactUrl } : {}),
              force: forceReview,
              // The Full/Quick/None menu choice applies to this run only and
              // is not persisted; later dispatches read `roles.review.mode`.
              ...(requestedReviewMode.mode ? { reviewMode: requestedReviewMode.mode } : {}),
              // #3853: this route is the dashboard's Request review / Re-run
              // review door. The operator asked for this run, so its reviewer
              // may block a head that is already approved.
              operatorRequested: true,
            }));

            if (!reviewResult.success) {
              if (reviewResult.gated) {
                console.log(`[review] review dispatch deferred for ${issueId}: ${reviewResult.message}`);
                await recordOwedReview(issueId, workspacePath, reviewResult, { force: forceReview, reviewMode: requestedReviewMode.mode });
                completePendingOperation(issueId, reviewResult.message);
                return;
              }

              console.warn(`[review] review dispatch failed: ${reviewResult.message}`);
              completePendingOperation(issueId, `Failed to start review: ${reviewResult.message}`);
              return;
            }

            console.log(`[review] Parallel review dispatched for ${issueId}`);
            completePendingOperation(issueId, null);
            try {
              (await Effect.runPromise(eventStore.append({
                type: 'pipeline.review-started',
                timestamp: new Date().toISOString(),
                payload: { issueId },
              })));
            } catch { /* non-fatal */ }
          } catch (error: unknown) {
            console.error(`[review] Error starting review:`, error);
            completePendingOperation(issueId, errorMessage(error));
          }
        };
    // PAN-7593: in the queue, so the webhook for the pull request it opens starts no second run. A person's request never waits for it.
    if (!requestReviewPipeline.hold(issueId.toUpperCase(), run)) void run();

    return jsonResponse({
      success: true,
      message: `Review pipeline starting for ${issueId}`,
      pipeline: 'verification → review → test',
      note: 'Watch the status panel for progress.',
    });
  }))
);
/**
 * The guarded review request: what `POST /api/review/:issueId/request` does
 * without `force` or `nudge`, and what every re-request that is not an
 * operator override goes through (PAN-3911: the dashboard Unpause). It refuses
 * a merged issue unless the forge reports an open follow-up PR on its branch
 * (PAN-5851), never re-reviews a head whose approval stands (it re-queues
 * the tests when the approved PR's checks are not green, and is a no-op
 * otherwise; a stale approval — the head moved, also while the forge still
 * reports the old head — is re-reviewed, PAN-4384, PAN-6527), and
 * counts review spawns against the per-issue `MAX_AUTO_REQUEUE` breaker
 * before it starts the review pipeline.
 */
export async function requestReviewGuarded(
  issueId: string,
  options: {
    message?: string;
    source: RequestReviewSource;
    derived?: DerivedIssueState;
    approvalStandsAtHead?: typeof readApprovalStandsAtHead;
    /** PAN-5925: see `RequestReviewStartOptions.overdeckInitiated`. */
    overdeckInitiated?: boolean;
    /** PAN-8021: for an issue that stays on this computer: review an approved commit again. */
    force?: boolean;
  } & Pick<RequestReviewStartOptions, 'reviewMode' | 'operatorRequested'>,
): Promise<GuardedReviewRequestOutcome> {
  const canonicalIssueId = issueId.toUpperCase();
  const here = issueResponsibility(issueId);
  const held = here.ours ? separateTicketsHold(issueId) : here.reason;
  if (held) return { kind: 'other-home', error: held };
  const derived = options.derived ?? await getIssueStateForDecision(canonicalIssueId);
  if (derived.prUnknown) return { kind: 'pull-request-unreadable', error: pullRequestUnknownMessage(canonicalIssueId) };

  const local = await answerForLocalReview(canonicalIssueId, options.force === true);
  if (local) return local;

  // PAN-5851: the cached listing can predate a follow-up PR on the branch, so only a follow-up the
  // forge positively reports lifts the refusal; the merged PR's approval says nothing about it.
  const merged = derived.state === 'merged' && !issueStaysLocal(canonicalIssueId);
  const refusal = merged ? await refuseMergedReview(canonicalIssueId) : null;
  if (refusal) {
    console.log(`[request-review] Rejecting ${issueId}: ${refusal.kind}`);
    return refusal;
  }
  const pr = merged ? undefined : derived.pr;

  // PAN-4384: GitHub does not dismiss an approval on push here, so a stale approval must not
  // short-circuit a re-request. PAN-6527: unpushed commits count only for the two agent commands.
  const includeUnpushed = options.source === 'pan-review-request' || options.source === 'pan-done';
  if (pr?.reviewState === 'approved'
    && await (options.approvalStandsAtHead ?? readApprovalStandsAtHead)(canonicalIssueId, {}, { includeUnpushed }) !== false) {
    if (pr.checks !== 'green') {
      console.log(
        `[request-review] ${issueId}: PR approved but checks ${pr.checks ?? 'unknown'} — dispatching test role`
      );

      await requeueTestsForApprovedPr(issueId, (reason) => completePendingOperation(issueId, reason));
      return { kind: 'tests-requeued' };
    }
    console.log(
      `[request-review] ${issueId}: review already passed — returning success no-op`
    );
    return { kind: 'already-passed' };
  }

  const currentCount = autoRequeueCount(canonicalIssueId);

  if (currentCount >= MAX_AUTO_REQUEUE && !options.operatorRequested) {
    console.log(
      `[request-review] Circuit breaker: ${issueId} exceeded max auto-requeues (${currentCount}/${MAX_AUTO_REQUEUE})`
    );
    return { kind: 'circuit-breaker', autoRequeueCount: currentCount };
  }

  const newCount = currentCount + 1;
  const requestNote = options.message
    ? `Agent re-review request (${newCount}/${MAX_AUTO_REQUEUE}): ${options.message}`
    : `Agent re-review request (${newCount}/${MAX_AUTO_REQUEUE})`;

  const outcome = await startRequestReviewPipeline(issueId, {
    note: requestNote,
    source: options.source,
    onReviewSpawned: () => setAutoRequeueCount(canonicalIssueId, newCount),
    ...(options.overdeckInitiated ? { overdeckInitiated: true } : {}),
    ...(options.reviewMode ? { reviewMode: options.reviewMode } : {}),
    ...(options.operatorRequested ? { operatorRequested: true } : {}),
  });

  if (!outcome.started) {
    if (outcome.reason === 'external-worktree' || outcome.reason === 'other-home') return { kind: outcome.reason, error: outcome.error };
    if (outcome.reason === 'dirty-workspace') return { kind: 'dirty-workspace', error: outcome.error };
    if (outcome.reason === 'awaiting-push') return { kind: 'awaiting-push', error: outcome.error };
    if (outcome.reason === 'not-converging') return { kind: 'not-converging', error: outcome.error };
    if (outcome.reason === 'no-project') return { kind: 'no-project', autoRequeueCount: currentCount };
    return { kind: outcome.reason };
  }

  console.log(
    `[request-review] Verification started for ${issueId}; review will dispatch after the verified branch is pushed${outcome.remoteVmName ? ` (remote: ${outcome.remoteVmName})` : ''}`
  );
  return {
    kind: 'started',
    autoRequeueCount: currentCount,
    ...(outcome.remoteVmName ? { remoteVmName: outcome.remoteVmName } : {}),
  };
}

registerGuardedReviewRequester(requestReviewGuarded);

// ─── Route: POST /api/review/:issueId/request ─────────────────────
const postWorkspaceRequestReviewRoute = HttpRouter.add(
  'POST',
  '/api/review/:issueId/request',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    const parsedIssueId = parseIssueId(issueId);
    if (!parsedIssueId) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    requireStartableIssue(issueId);
    const here = issueResponsibility(issueId);
    if (!here.ours) return guardedReviewResponse(issueId, { kind: 'other-home', error: here.reason });
    const canonicalIssueId = issueId.toUpperCase();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody;
    const { message } = body as { message?: string };
    const rawSource = (body as { source?: unknown }).source;
    const requestSource: RequestReviewSource =
      rawSource === 'pan-done' || rawSource === 'pan-review-request' || rawSource === 'pan-unpause'
        || rawSource === 'webhook' || rawSource === 'deacon-lite' || rawSource === 'remote-reap'
        ? rawSource
        : 'api';
    const eventStore = yield* EventStoreService;

    const urlOpt = HttpServerRequest.toURL(request);
    const forceReview =
      (Option.isSome(urlOpt) && urlOpt.value.searchParams.get('force') === 'true') ||
      (body as { force?: unknown })?.force === true;
    const nudgeReview =
      (Option.isSome(urlOpt) && urlOpt.value.searchParams.get('nudge') === 'true') ||
      (body as { nudge?: unknown })?.nudge === true;

    // PAN-7003: before the derived state, which reads the pull request on the recorded branch.
    const external = yield* Effect.promise(() => applyExternalWorktreeRequest(request, canonicalIssueId, body));
    if (external) return HttpServerResponse.isHttpServerResponse(external) ? external : jsonResponse(external.body, { status: external.status });

    const derived = yield* Effect.promise(() => getIssueStateForDecision(canonicalIssueId));

    // PAN-4753 WI-5: a strike-only issue gets its expedited review, not the feature pipeline.
    const { strikeReviewRequestAnswer } = yield* Effect.promise(() => import('../../services/strike-review.js'));
    const strikeAnswer = yield* Effect.promise(() => strikeReviewRequestAnswer(canonicalIssueId, { force: forceReview }));
    if (strikeAnswer) return jsonResponse(strikeAnswer.body, { status: strikeAnswer.status });
    const { answerAdoptionInFlight, answerMissingWorkspace } = yield* Effect.promise(() => import('../../../../lib/cloister/pr-adoption-review.js'));
    // PAN-4995: never verify a worktree an in-flight adoption still owns; adoption starts the review.
    const adopting = answerAdoptionInFlight(canonicalIssueId);
    if (adopting) return jsonResponse(adopting.body, { status: adopting.status });
    // PAN-4605: no workspace ⇒ adopt the open pipeline-branch PR before the
    // approved-head, nudge and circuit-breaker shortcuts below can answer.
    const requestedWorkspace = reviewWorkspaceInfo(canonicalIssueId);
    const missingWorkspace = yield* Effect.promise(() => answerMissingWorkspace(canonicalIssueId, requestSource, {
      derivedState: derived.state,
      workspaceExists: requestedWorkspace.exists && !isMetadataOnlyWorkspaceDir(requestedWorkspace.localPath),
    }));
    if (missingWorkspace) return jsonResponse(missingWorkspace.body, { status: missingWorkspace.status });

    // The operator overrides of an approved head (`force`, `nudge`); every
    // other request goes through the guard below.
    if (derived.state !== 'merged' && derived.pr?.reviewState === 'approved') {
      if (forceReview) {
        console.log(`[request-review] FORCE: full reset requested by operator for ${canonicalIssueId}`);
      } else if (nudgeReview) {
        // FR-8: "tests passed" is the PR's check state.
        if (derived.pr?.checks !== 'green') {
          return jsonResponse(
            {
              success: false,
              error: 'Cannot nudge — checks are not green',
              hint: 'Use ?force=true for a full re-review or wait for checks to complete',
            },
            { status: 400 },
          );
        }

        console.log(`[request-review] NUDGE: re-emitting test.passed for ${canonicalIssueId} without state reset`);
        yield* Effect.promise(() => Effect.runPromise(eventStore.append({
          type: 'test.passed',
          timestamp: new Date().toISOString(),
          payload: { issueId: canonicalIssueId },
        })));
        return jsonResponse({
          success: true,
          nudged: true,
          message: `Re-emitted test.passed for ${canonicalIssueId}`,
        });
      }

      if (forceReview && shouldTreatAsRerun(derived)) {
        const wsInfoRerun = reviewWorkspaceInfo(canonicalIssueId);
        // Review runs against the local worktree only (PAN-1676) — see the
        // matching guard in /api/review/:issueId/trigger.
        if (wsInfoRerun.isRemote) {
          return jsonResponse({
            success: false,
            message: `${canonicalIssueId} is executing remotely on ${wsInfoRerun.vmName ?? 'a fly machine'} — Overdeck reaps it automatically after the agent writes REMOTE_DONE (force it with 'pan admin remote reap --issue ${canonicalIssueId}'), then review starts.`,
          }, { status: 409 });
        }
        const workspacePathRerun = wsInfoRerun.localPath || join(requireIssueProjectPath(canonicalIssueId), 'workspaces', `feature-${canonicalIssueId.toLowerCase()}`);
        // PAN-5932: this path dispatches review with no verification, so it checks the worktree itself.
        const rerunNotWorktree = yield* Effect.promise(() => worktreeDoorRefusal(canonicalIssueId, workspacePathRerun));
        if (rerunNotWorktree) return jsonResponse(rerunNotWorktree.body, { status: rerunNotWorktree.status });

        const dirtyError = yield* Effect.promise(() => getDirtyWorkspaceErrorForReviewRequest(canonicalIssueId, workspacePathRerun, treeStatusReader(wsInfoRerun)));
        if (dirtyError) {
          console.log(`[request-review] Rejecting ${issueId}: dirty workspace on rerun path`);
          return jsonResponse({ success: false, error: dirtyError }, { status: 400 });
        }

        // PAN-3847 (FR-16): a forced re-review is still refused when HEAD already
        // equals the approved anchor — nothing new to review.
        const rerunGuard = yield* Effect.promise(() =>
          reReviewGuardError(canonicalIssueId, workspacePathRerun, wsInfoRerun, null));
        if (rerunGuard) {
          console.log(`[request-review] Rejecting ${issueId}: ${rerunGuard.error} on rerun path`);
          return jsonResponse({ success: false, error: rerunGuard.error, hint: rerunGuard.hint }, { status: 409 });
        }

        console.log(`[request-review] ${issueId}: forcing full review/test rerun from an approved PR`);
        setPendingOperation(issueId, 'review');

        (async () => {
          try {
            // Resolve workspace info locally — outer scope vars (workspacePath, branchName)
            // are declared after the early return below and must not be relied on here.
            const branchNameRerun = wsInfoRerun.externalBranch ?? `feature/${canonicalIssueId.toLowerCase()}`;

            transitionIssueToInReview(issueId, workspacePathRerun).catch((err: unknown) => {
              console.warn(`[request-review] Could not transition ${issueId} to in_review: ${errorMessage(err)}`);
            });

            try {
              await pushFeatureBranches(issueId, workspacePathRerun);
            } catch (pushErr: unknown) {
              console.log(`[request-review] Feature branch push note: ${errorMessage(pushErr)}`);
            }

            const { spawnReviewRoleForIssue } = await import('../../../../lib/cloister/review-agent.js');
            const result = await Effect.runPromise(spawnReviewRoleForIssue({
              issueId,
              workspace: workspacePathRerun,
              branch: branchNameRerun,
              ...(derived.pr?.url ? { prUrl: derived.pr.url } : {}),
              force: true,
              // #3853: an operator forced this re-review of an approved PR.
              operatorRequested: true,
            }));

            if (result.success) {
              // FR-7: the verdict lands as a PR review; nothing to record here.
              console.log(`[request-review] Review role spawned for ${issueId}`);
              completePendingOperation(issueId, null);
            } else if (result.gated) {
              console.log(`[request-review] Review deferred for ${issueId}: ${result.message}`);
              await recordOwedReview(issueId, workspacePathRerun, result, { force: true });
              completePendingOperation(issueId, result.message);
            } else {
              const errorMsg = result.error || result.message || 'Failed to dispatch review';
              console.error(`[request-review] Dispatch failed for ${issueId}: ${errorMsg}`);
              completePendingOperation(issueId, errorMsg);
            }
          } catch (error: unknown) {
            console.error(`[request-review] Error:`, error);
            completePendingOperation(issueId, errorMessage(error) || 'Unknown error');
          }
        })();

        return jsonResponse({
          success: true,
          rerun: true,
          message: `Re-running review & test pipeline for ${issueId}`,
        });
      }
    }

    // PAN-5925: only a deacon-lite request with the internal token is Overdeck's own.
    const overdeckInitiated = requestSource === 'deacon-lite' && hasInternalToken(request.headers as HeaderMap);
    const guarded = yield* Effect.promise(() => requestReviewGuarded(issueId, {
      source: requestSource,
      derived,
      force: forceReview,
      ...(message ? { message } : {}),
      ...(overdeckInitiated ? { overdeckInitiated: true } : {}),
    }));

    return guardedReviewResponse(issueId, guarded);
  }))
);

export const reviewPipelineRouteLayer = Layer.mergeAll(
  postWorkspaceReviewRoute,
  postWorkspaceRequestReviewRoute,
  postReviewVerdictRecordRoute,
  getReleaseSetRoute,
);

export default reviewPipelineRouteLayer;

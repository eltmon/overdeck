/**
 * deacon-lite's seventh recovery routine (PAN-4221).
 *
 * A dashboard restart while a detached verification worker runs kills the
 * push-and-dispatch continuation that lived in the dead process. The worker
 * still journals `verification.passed`, and `recoverStalledReviews` skips
 * every `verification.*` tail on purpose (PAN-3705), so the review was never
 * recovered — a green PR could sit forever (PAN-4198..4201 sat ~15 hours on
 * 2026-09-25). This routine recovers only a `verification.passed` tail whose
 * `source` is `request-review`: a `review` (dashboard /trigger) or
 * `merge-verify` pass belongs to a different door and is left alone.
 * PAN-4622: a `review.resume-declined` tail (boot adoption took the pass but
 * the head moved or the tree was dirty at dispatch) is the same undispatched
 * review and is recovered the same way. PAN-5925: the re-request carries the
 * internal token, so the door lets it past the issue's own uncommitted
 * continue file (and nothing else), and a refusal is announced once per tail.
 * PAN-6062: a live review pane counts only if its dispatch stamp
 * (`reviewDispatchedAt`) is at or after the tail. A dispatch interrupted
 * before the stamp leaves a pane that no recovery owned, so it no longer
 * blocks this routine; and every gate that leaves an aged tail alone logs
 * why, once per tail. PAN-7335: a review that started beside its verification
 * counts from its own start, and its verdict that waited for a pass nobody
 * settled is recorded here. PAN-7866: an issue whose review a budget hold
 * refuses is skipped until the hold is resolved, and a `review.budget-refused`
 * tail (`owed-review.ts`) is an undispatched review of any door. PAN-8523: no
 * review is requested for a closed ticket, or while the tracker does not say.
 * See docs/PIPELINE-GATES.md.
 */
import { existsSync } from 'node:fs';

import { emitActivityEntry } from '../activity-logger.js';
import { getIssuePause } from '../agents/agent-state.js';
import { getAgentState } from '../agents/agent-state-read.js';
import { liveAgentInventory } from '../terminal-backends/inventory.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import { withExternalReviewCheckouts } from '../workspace-manager/issue-members.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import { currentEarlyReview, reviewStepBehindPass } from './early-review.js';
import { pendingHeldVerdict, recordHeldVerdict } from './held-review-verdict.js';
import { owedReviewRequest } from './owed-review.js';
import { lastPipelineEntry, readPipelineJournal } from './pipeline-journal.js';
import { reviewBudgetHold } from './review-budget.js';
import { thenRequestReview } from './review-dispatch-failure.js';
import { reviewConfigError } from './review-settings.js';
import { isVerificationWorkerActive } from './verification-worker-supervisor.js';
import { readPrimaryHead8 } from './verified-head.js';
import { automaticStart } from './automatic-start.js';

export const UNDISPATCHED_REVIEW_MIN_AGE_MS = 5 * 60_000;
export const UNDISPATCHED_REVIEW_COOLDOWN_MS = 60 * 60_000; // matches STALLED_REVIEW_COOLDOWN_MS
export const UNDISPATCHED_REVIEW_ATTEMPT_CAP = 3; // matches SYNTHESIS_REDISPATCH_CAP

const lastUndispatchedRecoveryAt = new Map<string, number>();
/** Issues already warned that they hit the attempt cap — warn once, not every tick. */
const loggedAttemptCapReached = new Set<string>();
/**
 * PAN-5925: issue → the journal tail (`at`) whose refused re-request was
 * already announced. A refusal journals nothing, so the attempt cap never
 * counts it; announcing once per tail keeps it from repeating silently.
 */
const announcedRefusalTail = new Map<string, string>();
/**
 * PAN-6062: `<issue>|<tail at>|<gate>` keys of skips already logged, so each
 * gate that leaves an aged tail alone says so once per tail, not every tick.
 */
const loggedSkips = new Set<string>();

/** Test seam: clear the per-issue cooldown and cap-warning state between test cases. */
export function __resetUndispatchedReviewStateForTests(): void {
  lastUndispatchedRecoveryAt.clear();
  loggedAttemptCapReached.clear();
  announcedRefusalTail.clear();
  loggedSkips.clear();
}

function logSkip(issueId: string, tailAt: string, gate: string, detail: string): void {
  const key = `${issueId}|${tailAt}|${gate}`;
  if (loggedSkips.has(key)) return;
  loggedSkips.add(key);
  console.log(`[deacon-lite] ${issueId}: undispatched review tail from ${tailAt} left alone — ${detail}`);
}

/**
 * PAN-6062: a live reviewer pane is the review in progress only when its
 * dispatch stamp is at or after the tail. The dispatch stamps the state after
 * the pane is launched, so a dispatch interrupted in between (a dashboard
 * restart mid-resume) leaves a pane with no stamp or an older cycle's stamp,
 * and nothing else recovers it: `recoverSilentReviewers` needs a current one.
 */
function dispatchedForTail(agentId: string, tailAtMs: number): boolean {
  let stamp: string | undefined;
  try {
    stamp = getAgentState(agentId)?.reviewDispatchedAt;
  } catch {
    return true; // An unreadable state file is indeterminate: treat the pane as the live review.
  }
  const stampMs = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(stampMs) && stampMs >= tailAtMs;
}

/**
 * Deacon-lite `review.requested` entries since the last `review.requested`
 * from any other source — the count `UNDISPATCHED_REVIEW_ATTEMPT_CAP` bounds,
 * so an hourly re-verify that keeps coming back gated does not loop forever.
 * A request that its budget refused only waited (PAN-7866), so it is not counted.
 */
function deaconLiteRequestAttempts(workspacePath: string): number {
  const entries = readPipelineJournal(workspacePath);
  let count = 0;
  let refused = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === 'review.budget-refused') refused = true;
    if (entry.type !== 'review.requested') continue;
    if (entry.source !== 'deacon-lite') break;
    if (!refused) count++;
    refused = false;
  }
  return count;
}

/**
 * Re-request a review for every workspace whose journal tail is a
 * `request-review` `verification.passed`, or a review declined or refused after
 * one, with nobody left to dispatch it:
 * no active verification worker, no live `agent-<issue>-review` parent or
 * `agent-<issue>-review-*` lane dispatched since the tail, the issue unpaused, review mode not `none`,
 * and the primary repo's current head still matching the head the pass
 * stamped. `requestReviewThroughRoute` re-verifies against current main and
 * journals `review.requested` itself, so this routine does not.
 */
export async function recoverUndispatchedReviews(now = Date.now(), tick?: DeaconTickContext): Promise<string[]> {
  const actions: string[] = [];
  // An unreadable inventory is indeterminate: recover nobody rather than risk
  // re-requesting a review whose reviewer is actually alive.
  const inventory = await (tick?.getInventory() ?? liveAgentInventory());
  if (inventory === null) return actions;
  const livePaneIds = inventory.panes.map((pane) => pane.agentId);

  let workspaces: ReturnType<typeof listOurWorkspaces>;
  try {
    workspaces = tick?.getWorkspaces() ?? listOurWorkspaces();
  } catch (err) {
    console.error('[deacon-lite] Could not list workspaces for undispatched-review recovery:', err);
    return actions;
  }

  for (const workspace of withExternalReviewCheckouts(workspaces)) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;

    const last = lastPipelineEntry(workspace.path);
    const undispatchedPass = last?.type === 'verification.passed' && last.source === 'request-review';
    if (!last || !(undispatchedPass || last.type === 'review.resume-declined' || last.type === 'review.budget-refused')) continue;

    const at = Date.parse(last.at);
    if (Number.isNaN(at) || now - at < UNDISPATCHED_REVIEW_MIN_AGE_MS) continue;

    const lastRecovery = lastUndispatchedRecoveryAt.get(issueId);
    if (lastRecovery !== undefined && now - lastRecovery < UNDISPATCHED_REVIEW_COOLDOWN_MS) continue;

    const head = last.data?.['head'];
    if (typeof head !== 'string' || head.length === 0) {
      logSkip(issueId, last.at, 'head', 'the tail names no verified head');
      continue;
    }

    if (isVerificationWorkerActive(issueId)) {
      logSkip(issueId, last.at, 'worker', 'a verification worker is still active');
      continue;
    }

    // PAN-7335: a review that started beside this verification was dispatched before the tail.
    const early = undispatchedPass ? await currentEarlyReview(issueId, workspace.path) : null;
    if (early && pendingHeldVerdict(readPipelineJournal(workspace.path), early)) {
      if (getIssuePause(issueId).status !== 'unpaused') continue;
      lastUndispatchedRecoveryAt.set(issueId, now);
      if (await recordHeldVerdict(early)) actions.push(`recoverUndispatchedReviews: recorded the ${issueId} review verdict that waited for verification`);
      continue;
    }
    const step = early ? await reviewStepBehindPass(issueId, workspace.path, last) : null;
    if (step) {
      logSkip(issueId, last.at, 'review-step', `its review started before the pass and got as far as ${step.type}, which recoverStalledReviews judges`);
      continue;
    }
    const dispatchedSince = early ? Math.min(at, Date.parse(early.startedAt)) : at;

    // A live parent (quick mode writes no `review.dispatched`, so the tail
    // stays `verification.passed` for a healthy quick reviewer's whole life)
    // or any live sub-reviewer lane dispatched since the tail means the
    // review is not actually undispatched.
    const parentId = `agent-${issueId.toLowerCase()}-review`;
    const reviewerPrefix = `${parentId}-`;
    const liveReviewer = livePaneIds.find((agentId) =>
      (agentId === parentId || agentId.startsWith(reviewerPrefix)) && dispatchedForTail(agentId, dispatchedSince));
    if (liveReviewer) {
      logSkip(issueId, last.at, 'reviewer', `reviewer pane ${liveReviewer} is live and was dispatched after the tail`);
      continue;
    }

    const pause = getIssuePause(issueId);
    if (pause.status !== 'unpaused') {
      logSkip(issueId, last.at, 'pause', `the issue is ${pause.status}`);
      continue;
    }

    // PAN-7866: waiting for budget is not a failed attempt, so it never reaches "giving up".
    const budgetHold = reviewBudgetHold(issueId);
    if (budgetHold) {
      logSkip(issueId, last.at, 'budget', budgetHold);
      continue;
    }

    const attempts = deaconLiteRequestAttempts(workspace.path);
    if (attempts >= UNDISPATCHED_REVIEW_ATTEMPT_CAP) {
      if (!loggedAttemptCapReached.has(issueId)) {
        loggedAttemptCapReached.add(issueId);
        const message = `${issueId}: ${attempts} deacon-lite review requests already sent for this verification.passed tail — giving up`;
        console.warn(`[deacon-lite] ${message}`);
        emitActivityEntry({ source: 'review', level: 'warn', audience: 'feed', needsYou: true, message: thenRequestReview(message, issueId), issueId });
      }
      continue;
    }

    // PAN-8154: resolveReviewMode throws on it, which would end this pass for every other issue.
    const configError = reviewConfigError(issueId);
    if (configError) {
      logSkip(issueId, last.at, 'config', configError);
      continue;
    }

    const { resolveReviewMode } = await import('./review-agent.js');
    const configuredMode = resolveReviewMode(issueId);
    const owed = owedReviewRequest(last, configuredMode);
    if ((owed?.reviewMode ?? configuredMode) === 'none') {
      logSkip(issueId, last.at, 'mode', 'review mode is none');
      continue;
    }

    // The wrapper-repo HEAD never matches on polyrepo; compare the same
    // primary-repo sha the runner stamped `data.head` with (verified-head.ts).
    const verifiedHead8 = await readPrimaryHead8(issueId, workspace.path);
    if (verifiedHead8 !== head) {
      logSkip(issueId, last.at, 'head-moved', `the primary head is ${verifiedHead8 ?? 'unreadable'}, not the verified ${head}`);
      continue;
    }

    // PAN-8523: asked last, so that only a review that is about to start costs a question. No
    // cooldown and no attempt for an answer that holds it: a reopened ticket is served next pass.
    const start = await automaticStart(issueId, { kind: 'review', id: issueId, label: `Review ${issueId}`, issueId }, at);
    if (start === 'closed') logSkip(issueId, last.at, 'closed', 'the ticket is closed');
    if (start === 'unknown') logSkip(issueId, last.at, 'tracker-silent', 'the tracker does not say whether the ticket is open; the next pass asks again');
    if (start !== 'go') continue;

    // The cooldown starts BEFORE the request so a refused or unreachable
    // route is not retried every tick.
    lastUndispatchedRecoveryAt.set(issueId, now);

    const { requestReviewThroughRoute } = await import('./review-request-route.js');
    const outcome = await requestReviewThroughRoute(issueId, {
      message: last.type === 'review.budget-refused' ? 'the budget that refused the review allows it now' : 'a dashboard restart during verification left the review undispatched',
      source: 'deacon-lite',
      ...(owed ? { owed } : {}),
    });
    if (outcome.requested) {
      actions.push(`recoverUndispatchedReviews: re-requested the undispatched ${issueId} review`);
    } else if (outcome.noReviewNeeded) {
      console.log(`[deacon-lite] ${issueId}: undispatched review not re-requested — ${outcome.reason}`);
    } else {
      console.warn(`[deacon-lite] ${issueId}: could not re-request the undispatched review — ${outcome.reason}`);
      // PAN-5925: a refusal (a dirty tree, say) journals nothing, so the
      // attempt cap never counts it and the sweep would retry hourly with
      // only a console line. Announce it once per tail. An unreachable
      // dashboard is transient and stays a console line.
      if (!outcome.unreachable && announcedRefusalTail.get(issueId) !== last.at) {
        announcedRefusalTail.set(issueId, last.at);
        const message = `${issueId}: the review route refused deacon-lite's re-request of the undispatched review — ${outcome.reason}`;
        // The details keep the whole reason: a long one, with the path of the workspace, is cut in the message.
        emitActivityEntry({ source: 'review', level: 'warn', audience: 'feed', needsYou: true, message: thenRequestReview(message, issueId, outcome.buttonOnly), details: outcome.reason, issueId });
        actions.push(`recoverUndispatchedReviews: ${message}`);
      }
    }
  }

  return actions;
}

/**
 * Deacon-lite (PAN-3917 W4): the surviving watcher.
 *
 * Replaces the 3,400-line `deacon.ts` (~60 awaited patrol routines writing to
 * the record plane) with a handful of routines that only observe and
 * nudge/notify — never reconcile a stored copy. Four of them recover from
 * the pipeline journal: `recoverStalledReviews`, `recoverUndispatchedReviews`
 * (PAN-4221, in undispatched-review-recovery.ts), `recoverSilentReviewers`
 * (PAN-4433, in silent-reviewer-recovery.ts) and `retryDeferredHandoffs`
 * (PAN-4155, in deferred-handoff.ts). The last, `reapFinishedRemoteAgents`
 * (PAN-4295, in remote-reap-routine.ts), hands finished Fly remote agents to
 * review. `resumeCrashedWorkAgents` (PAN-5354, in crashed-work-resume.ts)
 * resumes a work agent that `reconcileAgentLiveness` confirmed dead with no
 * recorded stop. `settleDeadAgentStates` (PAN-6068, in dead-agent-settle.ts)
 * records a launch stuck at `starting` as failed, and moves a dead non-work
 * agent's `running` row to `stopped`. `reconcileBudgetLaunches` (PAN-7866, in
 * budget-reconcile.ts) settles the budget reservations of workers and
 * specialists that finished or died, and `requestBudgetCheckpoints` (in
 * budget-checkpoint.ts) asks live workers to report when the time budget is used
 * up. `watchFlywheelLoop` (PAN-5667, in flywheel-watchdog.ts)
 * wakes a Flywheel loop whose tick timer died and resumes one a host reboot
 * stopped. `watchStartableOrderItems` (PAN-6956, in flywheel-startable-watch.ts)
 * tells a ticking loop about an order-book item it left startable for 30 minutes,
 * then raises a needs-you row when it misses it again. Every routine's action lines go to deacon.log. `reapClosedIssueAgents`
 * (the closed-issue reaper) runs beside the patrol as a single-flight pass,
 * started by each tick and never awaited — a first pass after a deacon
 * restart revisits every closed issue and can take tens of minutes (PAN-6066).
 * `runAutoCloseOutPass` (PAN-4547, in auto-close-out-patrol.ts) also runs beside
 * it: it closes out a `verifying-on-main` issue whose Definition of Done passes
 * once `close_out.auto_delay_minutes` have passed since its merge went live.
 * Both start only when it is known what changed at GitHub (PAN-7441).
 * See docs/PIPELINE-GATES.md and the PAN-3917 PRD ("The patrol loop",
 * FR-11, D1/D4/D5/D6/D7).
 *
 * No heartbeat file, no patrol-result aggregation, no firing budgets, no
 * invariant checker. Status is in-memory only (see getDeaconLiteStatus
 * below) and is lost on process restart by design. The forked deacon child
 * relays each completed tick to its parent through setPatrolRunObserver
 * (PAN-3922), so the dashboard process can project the child's status.
 */
import { existsSync } from 'node:fs';

import { emitActivityEntry } from '../activity-logger.js';
import { getIssuePause, type AgentState } from '../agents/agent-state.js';
import { listAgentStates } from '../agents.js';
import { isAlive, isConfirmedDead } from '../agents/liveness.js';
import { liveAgentInventory } from '../terminal-backends/inventory.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';
import { readRecordedAgentStopAt } from '../overdeck/event-reads.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import { withExternalReviewCheckouts } from '../workspace-manager/issue-members.js';
import { reconcileClosedIssueAgents } from './closed-issue-reaper.js';
import { checkApiErrorAgents } from './deacon-api-recovery.js';
import { whenGitHubKnown } from '../github-state/local-state.js';
import { heldStartPass } from '../network/start-hold.js';
import { automaticStart } from './automatic-start.js';
import { appendPipelineEntry, lastPipelineEntry, lastPipelineStep, readPipelineJournal } from './pipeline-journal.js';
import { checkStuckWorkAgents, __resetStuckWorkAgentCooldownForTests } from './stuck-work-nudge.js';
import { isRepeatedPipelineFailure, REVIEW_PIPELINE_FAILURE_SOURCE, REVIEW_RETRY_MIN_AGE_MS, REVIEW_RETRY_PAUSE_MS, thenRequestReview } from './review-dispatch-failure.js';
import { deferralRetryRefusals, deferredVerificationRetryReason, openVerificationDeferral } from './deferred-verification.js';
import { classifyInFlightDeferredRun, escalateVerificationDeferral, surfaceVerificationDeferrals } from './deferred-verification-patrol.js';
import { watchUndeliveredFeedback } from './undelivered-feedback-patrol.js';
import { deliverWaitingFeedback } from './waiting-feedback.js';
import { surfaceVerificationFailures } from './verification-failure-patrol.js';
import { retryDeferredHandoffs } from './deferred-handoff.js';
import { replayDeferredReviewVerdict } from './deferred-verdict-replay.js';
import { recoverUndispatchedReviews } from './undispatched-review-recovery.js';
import { reviewStepBehindPass } from './early-review.js';
import { recoverSilentReviewers } from './silent-reviewer-recovery.js';
import { remindReviewersWithoutVerdict } from './reviewer-reminder.js';
import { reapFinishedRemoteAgents } from './remote-reap-routine.js';
import { createDeaconTickContext, type DeaconTickContext } from './deacon-tick-context.js';
import { releaseHeldCodeRabbitFeedback } from './coderabbit-held-release.js';
import { recoverAdvisoryFollowups } from './advisory-followup-patrol.js';
import { resumeCrashedWorkAgents } from './crashed-work-resume.js';
import { requestBudgetCheckpoints } from './budget-checkpoint.js';
import { reconcileBudgetLaunches } from './budget-reconcile.js';
import { settleDeadAgentStates } from './dead-agent-settle.js';
import { recoverNeverStartedWorkAgents } from './never-started-recovery.js';
import { watchFlywheelLoop } from './flywheel-watchdog.js';
import { watchStartableOrderItems } from './flywheel-startable-watch.js';
import { runAutoCloseOutPass } from './auto-close-out-patrol.js';
import { productionAutoCloseOutDeps } from './auto-close-out-deps.js';
import { logDeaconEvent } from '../persistent-logger.js';
import { reconcileReleaseWaits } from '../orders/release-reconcile.js';

export { checkStuckWorkAgents, __resetStuckWorkAgentCooldownForTests };
export { checkApiErrorAgents, retryDeferredHandoffs, recoverUndispatchedReviews, recoverSilentReviewers, resumeCrashedWorkAgents, settleDeadAgentStates, recoverNeverStartedWorkAgents };

// ============================================================================
// reconcileAgentLiveness (FR-11): compare the live backend inventory against
// the dashboard's in-memory cache and correct the cache side only, via the
// same notifier seam deacon.ts used to wire to the server's event-sourced
// read model (src/dashboard/server/main.ts). Never writes a record or a
// state file itself. Each confirmed death is reported once per launch
// generation (PAN-4300); see `reportedDeadAgents`. The next routine,
// `resumeCrashedWorkAgents` (PAN-5354), decides whether to resume it.
// ============================================================================

type AgentStoppedNotifier = (agentId: string) => void;
type AgentStatusChangedNotifier = (
  state: AgentState,
  previousStatus?: AgentState['status'],
  hasLiveTmuxSession?: boolean,
) => void;

let agentStoppedNotifier: AgentStoppedNotifier | null = null;
let agentStatusChangedNotifier: AgentStatusChangedNotifier | null = null;

/** Registered by the dashboard server layer (main.ts) to project a confirmed-dead agent into its own read model. */
export function setAgentStoppedNotifier(fn: AgentStoppedNotifier | null): void {
  agentStoppedNotifier = fn;
}

/** Registered by the dashboard server layer (main.ts) to project a status change into its own read model. */
export function setAgentStatusChangedNotifier(fn: AgentStatusChangedNotifier | null): void {
  agentStatusChangedNotifier = fn;
}

/**
 * PAN-4300: agents this process already accounted for, keyed by id, valued
 * by launch generation: reported dead, or skipped because their stop was
 * already recorded (PAN-5074). This routine writes no state.json (the
 * supervisor's exit appends `agent.stopped` only, and a work agent keeps
 * `running` for resumeCrashedWorkAgents), so without this the same death was
 * reported on every 60s tick — ~50k events/day. `settleDeadAgentStates`
 * (PAN-6068) later moves a dead non-work agent's row to `stopped`.
 * In memory by design; across a deacon child restart the event log answers
 * instead (`recordedStopAt`).
 */
const reportedDeadAgents = new Map<string, string>();

/**
 * PAN-5074: when this process last saw each `running` agent alive (epoch ms).
 * A death report older than that is from before the agent came back.
 */
const lastSeenAliveAt = new Map<string, number>();

function launchGeneration(agent: AgentState): string {
  return `${agent.startedAt}|${agent.lastResumeAt ?? ''}`;
}

/**
 * PAN-5074: when the agent's end is already recorded, its epoch ms, else
 * null. Since PAN-3917 a deliberate stop (planning finalize, an operator stop
 * or pause) is recorded only as an event and leaves `state.json` at
 * `running`, so the label `listAgentStates` filters on says nothing about a
 * death (PAN-4210). A death this deacon (or the one before a restart) already
 * reported for this launch counts too, unless the agent was seen alive since.
 * A failed read returns null, which reports the death as before.
 */
function recordedStopAt(agent: AgentState): number | null {
  try {
    return readRecordedAgentStopAt(agent, { reports: { notBefore: lastSeenAliveAt.get(agent.id) } });
  } catch (err) {
    console.error(`[deacon-lite] Failed to read the lifecycle events of ${agent.id}:`, err);
    return null;
  }
}

function markSeenAlive(agentId: string): void {
  reportedDeadAgents.delete(agentId);
  lastSeenAliveAt.set(agentId, Date.now());
}

export function __resetReportedDeadAgentsForTests(): void {
  reportedDeadAgents.clear();
  lastSeenAliveAt.clear();
}

export async function reconcileAgentLiveness(tick?: DeaconTickContext): Promise<string[]> {
  const actions: string[] = [];
  const runningAgents = tick?.getAgentStatesFiltered({ status: 'running' }) ?? listAgentStates({ status: 'running' });
  // PAN-3917: the evidence is the SELECTED backend's inventory. Under Herdr no
  // agent has a tmux session, so the tmux liveness oracle would declare every
  // one of them dead and this routine would blank the dashboard's cache.
  const inventory = await (tick?.getInventory() ?? liveAgentInventory());
  if (inventory === null) return actions;
  const liveIds = new Set(inventory.panes.map((pane) => pane.agentId));

  const runningIds = new Set(runningAgents.map((agent) => agent.id));
  for (const id of reportedDeadAgents.keys()) {
    if (!runningIds.has(id)) reportedDeadAgents.delete(id);
  }
  for (const id of lastSeenAliveAt.keys()) {
    if (!runningIds.has(id)) lastSeenAliveAt.delete(id);
  }

  for (const agent of runningAgents) {
    if (liveIds.has(agent.id)) {
      markSeenAlive(agent.id);
      continue;
    }
    // Absence from the inventory is not yet a death: on tmux it can be a probe
    // that failed, and on Herdr the agent may still run in the tmux session it
    // had before the host switched (review of #4018, L1) — the Herdr inventory
    // lists Herdr panes only. The oracle gets the final word on both, so this
    // never marks stopped an agent `resumeAgent` refuses as healthy. An
    // indeterminate verdict leaves the cache as it is.
    const verdict = await isAlive(agent.id);
    if (verdict.alive) {
      markSeenAlive(agent.id);
      continue;
    }
    if (!isConfirmedDead(verdict)) continue;
    const generation = launchGeneration(agent);
    if (reportedDeadAgents.get(agent.id) === generation) continue;
    // PAN-5074: an agent that ended normally is not a death.
    const stoppedAt = recordedStopAt(agent);
    if (stoppedAt !== null) {
      reportedDeadAgents.set(agent.id, generation);
      actions.push(`reconcileAgentLiveness: ${agent.id} already recorded stopped at ${new Date(stoppedAt).toISOString()}; not reported dead`);
      continue;
    }
    const reason = `absent from the ${inventory.backend} inventory; ${verdict.reason}`;

    if (agentStoppedNotifier) {
      try {
        agentStoppedNotifier(agent.id);
        reportedDeadAgents.set(agent.id, generation);
        actions.push(`reconcileAgentLiveness: corrected cache for ${agent.id} (confirmed dead: ${reason})`);
      } catch (err) {
        console.error(`[deacon-lite] Failed to notify cache correction for ${agent.id}:`, err);
      }
    }
  }

  return actions;
}

// ============================================================================
// reapClosedIssueAgents (D4): keep closed-issue-reaper.ts as-is — it reads
// the tracker only.
// ============================================================================

export const reapClosedIssueAgents = reconcileClosedIssueAgents;

// ============================================================================
// recoverStalledReviews: the review recovery routine, driven by the pipeline
// journal. A dashboard restart mid-convoy used to lose the convoy with nothing
// left to re-dispatch from, and a dead reviewer pane blocked re-dispatch
// forever (PAN-3939). The journal says what Overdeck last DID for an issue; if
// that was "reviewers exist" and no reviewer pane does, the convoy is gone.
//
// When every lane of the run already wrote its report, there is no lane to
// relaunch; what is missing is the synthesis (#4134). The synthesis parent is
// re-dispatched only when no verdict is journaled for that run AND the liveness
// oracle confirms the parent dead — "unknown" is never death.
//
// ACCEPTED v1 GAPS — stated, not built:
//   - A convoy where some reviewers posted a verdict and one died is not
//     recovered: the last entry is then `review.verdict`.
//     `review.dispatched.data.reviewers` carries enough to count verdicts
//     later, when that case is worth the code.
//   - A quick-mode review writes no `review.dispatched` entry (there is no
//     convoy), so a dead quick reviewer is not recovered here either.
//   - Any issue whose LAST entry is `verification.*` is skipped here, and that
//     is wider than it sounds: a `verification.passed` with nothing after it
//     means the review was never dispatched (the runner died while pushing, or
//     the review spawn came back gated) — the PAN-3705 shape itself. It stays
//     unrecovered by THIS routine on purpose: the same skip is what stops it
//     from re-running verification every hour for an agent that owes rework,
//     and the runner may still legitimately be mid-push when the tick fires.
//     A `request-review` `verification.passed` tail — a dashboard restart
//     killed the push-and-dispatch continuation, not an agent owing rework —
//     is recovered by `recoverUndispatchedReviews` below (PAN-4221).
//     A `verification.deferred` tail (a gate's container was down, PAN-5760)
//     IS recovered here: nobody owes rework, so the review is re-requested
//     through the route, at most `VERIFICATION_DEFERRAL_CAP` deferrals in a
//     row at one head. A `merge-verify` deferral is not (the merge door
//     reports it as a failed merge). Each retry the route refuses is
//     journaled (`verification.retry-refused`, PAN-5762), which is also the
//     durable cooldown; the `DEFERRAL_RETRY_REFUSAL_CAP`th is escalated
//     (`verification.deferral-escalated`), and that tail ends it.
// ============================================================================

const STALLED_REVIEW_MIN_AGE_MS = REVIEW_RETRY_MIN_AGE_MS;
const STALLED_REVIEW_COOLDOWN_MS = REVIEW_RETRY_PAUSE_MS; // one re-dispatch per issue per hour

const lastReviewRedispatchAt = new Map<string, number>();

/**
 * PAN-5762: a deferred verification's retry the review route refused (circuit
 * breaker, dirty workspace, no project). After this many refusals of one
 * deferral, deacon-lite stops asking and escalates it to the operator.
 */
export const DEFERRAL_RETRY_REFUSAL_CAP = 2;
/** issueId -> pausedAt of the pause already logged, so a hold logs once, not every tick. */
const loggedPausedSkip = new Map<string, string>();

/** Test seam: clear the per-issue re-dispatch cooldown between test cases. */
export function __resetStalledReviewCooldownForTests(): void {
  lastReviewRedispatchAt.clear();
  loggedUnknownSynthesisLiveness.clear();
  synthesisRecoveryInFlight.clear();
  loggedPausedSkip.clear();
}

/**
 * The LAST entry overall decides — never the last `review.` one. A
 * `verification.failed` written after `review.requested` means the work agent
 * owes rework, and re-dispatching there would re-run verification every hour
 * forever. A `verification.deferred` one means the stack was down: that is
 * retried, a bounded number of times (PAN-5760).
 */
function stalledReviewReason(type: string, workspacePath: string): string | null {
  if (type === 'review.dispatch-failed') return failedDispatchRetryReason(workspacePath);
  if (type === 'verification.deferred' || type === 'verification.retry-refused') {
    // PAN-5762: a refused retry leaves the deferral open; it decides.
    const entries = readPipelineJournal(workspacePath);
    const open = openVerificationDeferral(entries);
    if (!open || open.escalation || deferralRetryRefusals(entries, open.deferral.at).settled) return null;
    return deferredVerificationRetryReason(entries, open.deferral);
  }
  if (type === 'review.dispatched' || type === 'review.redispatched') {
    return 'reviewers were dispatched but none is live and no verdict was posted';
  }
  if (type === 'review.requested') {
    return 'the review was requested but the pipeline never dispatched reviewers';
  }
  return null;
}

/**
 * PAN-5619: a review-request pipeline that threw is retried ONCE (after the
 * usual age and cooldown), so a transient failure gets another try. When the
 * retry fails with the same error at the same head, the failure is
 * deterministic: it was reported (journal, needs-you), and by default it waits
 * until someone asks for review again. One more try after an update or a restart
 * is not built yet. A forge that did not answer refused
 * nothing, so that is tried again each time (PAN-7593). Other `review.dispatch-failed`
 * writers (a rejected reviewer kickoff, a conflict nobody can resolve) are
 * dead ends and are never retried here.
 */
function failedDispatchRetryReason(workspacePath: string): string | null {
  const entries = readPipelineJournal(workspacePath);
  const last = lastPipelineStep(entries);
  if (!last || last.source !== REVIEW_PIPELINE_FAILURE_SOURCE) return null;
  if (isRepeatedPipelineFailure(entries, last)) return null;
  const error = String(last.data?.['error'] ?? 'unknown error');
  return last.data?.['noAnswer'] === true ? `the forge did not answer (${error}); trying again` : `the review pipeline failed (${error}); retrying once`;
}

/**
 * Whether a review verdict is already journaled for `runId`. The run id embeds
 * the reviewed head, so a verdict carrying it covers this head. A verdict with
 * no run id (an older writer) counts when it landed after the run's last
 * dispatch — a verdict must never be re-synthesized over.
 */
function verdictJournaledForRun(workspacePath: string, runId: string): boolean {
  let dispatchedAt = Number.NEGATIVE_INFINITY;
  const entries = readPipelineJournal(workspacePath);
  for (const entry of entries) {
    if (entry.type === 'review.dispatched' && entry.data?.['runId'] === runId) {
      dispatchedAt = Math.max(dispatchedAt, Date.parse(entry.at));
    }
  }
  return entries.some((entry) => {
    if (entry.type !== 'review.verdict') return false;
    const verdictRunId = entry.data?.['runId'];
    if (verdictRunId !== undefined) return verdictRunId === runId;
    return Date.parse(entry.at) >= dispatchedAt;
  });
}

type SynthesisGate =
  | { action: 'redispatched'; outcome: string }
  | { action: 'cool-down' }
  | { action: 'retry' }
  | { action: 'skip' };

/** Synthesis re-dispatches allowed per run before recovery gives up on it. */
const SYNTHESIS_REDISPATCH_CAP = 3;
/** How long an indeterminate liveness probe waits before the next one. */
const SYNTHESIS_UNKNOWN_BACKOFF_MS = 5 * 60_000;
/** Issues whose current indeterminate-liveness streak was already logged. */
const loggedUnknownSynthesisLiveness = new Set<string>();
/** Issues with a synthesis recovery in flight: an overlapping patrol tick does nothing. */
const synthesisRecoveryInFlight = new Set<string>();

/**
 * The synthesis step of a convoy whose lanes all reported (#4134). Re-runs it
 * only when no verdict is journaled for the run, the run has not used up its
 * re-dispatches, and the parent is CONFIRMED dead. An indeterminate probe
 * backs off a few minutes, not the full cooldown. `redispatchReviewSynthesis`
 * re-checks liveness, the run, the head and the operator gates under the
 * per-issue lock.
 */
async function recoverDeadSynthesis(issueId: string, workspacePath: string, runId: string, now: number): Promise<SynthesisGate> {
  if (verdictJournaledForRun(workspacePath, runId)) return { action: 'cool-down' };
  const attempts = readPipelineJournal(workspacePath).filter((entry) => entry.type === 'review.redispatched'
    && entry.data?.['via'] === 'synthesis-recovery' && entry.data?.['runId'] === runId).length;
  if (attempts >= SYNTHESIS_REDISPATCH_CAP) {
    // Journaled once: `review.synthesis-gave-up` is the tail from now on, and
    // stalledReviewReason ignores it, so this issue is not patrolled again.
    const message = `${issueId}: review synthesis for run ${runId} died ${attempts} times after recovery — giving up`;
    console.warn(`[deacon-lite] ${message}`);
    emitActivityEntry({ source: 'review', level: 'warn', audience: 'feed', needsYou: true, message: thenRequestReview(message, issueId), issueId });
    appendPipelineEntry(workspacePath, {
      type: 'review.synthesis-gave-up', issueId, source: 'deacon-lite', data: { runId, attempts },
    });
    return { action: 'cool-down' };
  }

  const parentId = `agent-${issueId.toLowerCase()}-review`;
  const verdict = await isAlive(parentId);
  if (!isConfirmedDead(verdict) && !verdict.alive) {
    if (!loggedUnknownSynthesisLiveness.has(issueId)) {
      loggedUnknownSynthesisLiveness.add(issueId);
      console.warn(`[deacon-lite] ${issueId}: liveness of ${parentId} is unknown — synthesis recovery waits for a definite answer`);
    }
    return { action: 'retry' };
  }
  loggedUnknownSynthesisLiveness.delete(issueId);
  if (verdict.alive) return { action: 'cool-down' };

  // An overlapping tick that got this far finds the first one in flight, or
  // its cooldown, and does nothing.
  const lastRedispatch = lastReviewRedispatchAt.get(issueId);
  if (synthesisRecoveryInFlight.has(issueId)
    || (lastRedispatch !== undefined && now - lastRedispatch < STALLED_REVIEW_COOLDOWN_MS)) {
    return { action: 'skip' };
  }
  synthesisRecoveryInFlight.add(issueId);
  // The cooldown starts BEFORE the relaunch, so no tick can act while it runs.
  lastReviewRedispatchAt.set(issueId, now);
  try {
    const { redispatchReviewSynthesis } = await import('./review-synthesis-recovery.js');
    const result = await redispatchReviewSynthesis(issueId, { workspace: workspacePath, runId, source: 'deacon-lite' });
    if (!result.success) {
      // One attempt per cooldown window: a spawn that failed is not retried
      // every tick. A hold logs once where it is decided.
      if (!result.held) console.warn(`[deacon-lite] Synthesis recovery declined for ${issueId}: ${result.message}`);
      return { action: 'cool-down' };
    }
    return { action: 'redispatched', outcome: result.message };
  } finally {
    synthesisRecoveryInFlight.delete(issueId);
  }
}

/** PAN-8523: may a review that stalled at `tailAt` be started now? Logs a closed or silent ticket once per tail. */
async function mayStartAgain(issueId: string, tailAt: string, kind: 'review' | 'stack'): Promise<boolean> {
  const label = kind === 'stack' ? `Rebuild the stack of ${issueId} and verify it` : `Review ${issueId}`;
  const start = await automaticStart(issueId, { kind, id: issueId, label, issueId }, Date.parse(tailAt));
  const key = `${start}:${tailAt}`;
  if ((start === 'closed' || start === 'unknown') && loggedPausedSkip.get(issueId) !== key) {
    loggedPausedSkip.set(issueId, key);
    const why = start === 'closed' ? 'the ticket is closed' : 'the tracker does not say whether the ticket is open; the next pass asks again';
    console.log(`[deacon-lite] ${issueId}: not re-dispatching its stalled review — ${why}`);
  }
  return start === 'go';
}

/**
 * PAN-3911: a `review.halted` tail is a review an issue pause stopped. While
 * the issue stays paused (or its pause cannot be read) it holds. Once the pause
 * is gone, by whatever door (`pan unpause` whose re-request failed, `pan start
 * --force`, dashboard Start with `clearGates`, an unpause while the dashboard
 * was down), the review is owed: re-request a fresh one through the guarded
 * review route. The route journals `review.requested`, which ends the halt;
 * the cooldown keeps a refused request from repeating every tick.
 */
async function rerequestHaltedReview(issueId: string, haltedAt: string, now: number): Promise<string | null> {
  if (getIssuePause(issueId).status !== 'unpaused') return null;
  const lastRedispatch = lastReviewRedispatchAt.get(issueId);
  if (lastRedispatch !== undefined && now - lastRedispatch < STALLED_REVIEW_COOLDOWN_MS) return null;
  if (!(await mayStartAgain(issueId, haltedAt, 'review'))) return null;
  lastReviewRedispatchAt.set(issueId, now);

  const { requestReviewThroughRoute } = await import('./review-request-route.js');
  const outcome = await requestReviewThroughRoute(issueId, {
    message: 'an issue pause halted this review and has since been cleared',
    source: 'deacon-lite',
  });
  if (outcome.requested) return `recoverStalledReviews: re-requested the halted ${issueId} review`;
  if (outcome.noReviewNeeded) console.log(`[deacon-lite] ${issueId}: halted review not re-requested — ${outcome.reason}`);
  else console.warn(`[deacon-lite] ${issueId}: could not re-request the halted review — ${outcome.reason}`);
  return null;
}

/**
 * PAN-5762: the review route refused deacon-lite's retry of a deferred
 * verification. Without this the deferral stayed the journal's tail and was
 * re-asked every hour as a no-op, never reaching the cap. Each refusal is
 * journaled as `verification.retry-refused` (naming the deferral), so the
 * count and the cooldown survive a deacon restart. A route that says no
 * review is needed settles the deferral (`settled: true`): it is not asked
 * again. "Already running" counts as a refusal: the deferral is still the
 * open entry, so that run has not started. An unreachable dashboard is not a
 * refusal. The `DEFERRAL_RETRY_REFUSAL_CAP`th refusal escalates instead: the
 * escalation entry ends the retries, and deacon-lite tells the operator.
 */
function refusedDeferralRetry(
  issueId: string,
  workspacePath: string,
  refused: { reason: string; noReviewNeeded?: boolean; unreachable?: boolean },
): string | null {
  if (refused.unreachable) return null;
  const entries = readPipelineJournal(workspacePath);
  const open = openVerificationDeferral(entries);
  // The deferral was superseded while the route answered: nothing to record.
  if (!open || open.escalation) return null;
  const deferredAt = open.deferral.at;
  if (refused.noReviewNeeded) {
    appendPipelineEntry(workspacePath, {
      type: 'verification.retry-refused', issueId, source: 'deacon-lite',
      data: { deferredAt, settled: true, refusal: refused.reason },
    });
    return null;
  }
  const refusals = deferralRetryRefusals(entries, deferredAt).count + 1;
  if (refusals < DEFERRAL_RETRY_REFUSAL_CAP) {
    appendPipelineEntry(workspacePath, {
      type: 'verification.retry-refused', issueId, source: 'deacon-lite',
      data: { deferredAt, refusals, refusal: refused.reason },
    });
    return `recoverStalledReviews: ${issueId}'s deferred-verification retry was refused (${refused.reason}); ${refusals}/${DEFERRAL_RETRY_REFUSAL_CAP}`;
  }
  escalateVerificationDeferral(workspacePath, issueId, open, 'retry-refused', refused.reason);
  return `recoverStalledReviews: ${issueId}'s deferred-verification retry was refused ${refusals} times (${refused.reason}) — escalated to the operator`;
}

export async function recoverStalledReviews(now = Date.now(), tick?: DeaconTickContext): Promise<string[]> {
  const actions: string[] = [];
  // An unreadable inventory is indeterminate: re-dispatch nobody rather than
  // relaunch a convoy that is alive.
  const inventory = await (tick?.getInventory() ?? liveAgentInventory());
  if (inventory === null) return actions;
  const livePaneIds = inventory.panes.map((pane) => pane.agentId);

  let workspaces: ReturnType<typeof listOurWorkspaces>;
  try {
    workspaces = tick?.getWorkspaces() ?? listOurWorkspaces();
  } catch (err) {
    console.error('[deacon-lite] Could not list workspaces for stalled-review recovery:', err);
    return actions;
  }

  for (const workspace of withExternalReviewCheckouts(workspaces)) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;

    const tail = lastPipelineEntry(workspace.path);
    if (!tail) continue;
    const last = await reviewStepBehindPass(issueId, workspace.path, tail) ?? tail; // PAN-7335
    if (last.type === 'review.halted') {
      const action = await rerequestHaltedReview(issueId, last.at, now);
      if (action) actions.push(action);
      continue;
    }
    // PAN-4263: a review verdict a transient forge failure kept off the PR.
    // A paused issue holds it like every other review recovery.
    if (last.type === 'review.verdict-deferred') {
      if (getIssuePause(issueId).status !== 'unpaused') continue;
      const action = await replayDeferredReviewVerdict(issueId, workspace.path, last, now);
      if (action) actions.push(action);
      continue;
    }
    const reason = stalledReviewReason(last.type, workspace.path);
    if (!reason) continue;
    const deferralTail = last.type === 'verification.deferred' || last.type === 'verification.retry-refused';
    const at = Date.parse(last.at);
    if (Number.isNaN(at) || now - at < STALLED_REVIEW_MIN_AGE_MS) continue;
    // PAN-5762: a journaled refusal is the cooldown that survives a restart.
    if (last.type === 'verification.retry-refused' && now - at < STALLED_REVIEW_COOLDOWN_MS) continue;

    // An operator issue pause holds the whole issue, reviewers included
    // (PAN-3911). An unreadable pause is a hold too. getIssuePause never throws.
    const pause = getIssuePause(issueId);
    if (pause.status !== 'unpaused') {
      const key = pause.status === 'paused' ? `paused:${pause.pausedAt ?? ''}` : `unknown:${pause.reason}`;
      if (loggedPausedSkip.get(issueId) !== key) {
        loggedPausedSkip.set(issueId, key);
        const why = pause.status === 'paused'
          ? `is paused (${pause.agentId}${pause.pausedReason ? `: ${pause.pausedReason}` : ''})`
          : `has an unreadable pause state (${pause.agentId}: ${pause.reason})`;
        console.log(`[deacon-lite] ${issueId} ${why} — not re-dispatching its stalled review`);
      }
      continue;
    }

    // Only SUB-reviewers count as "the convoy is alive". The synthesis parent's
    // id is exactly `agent-<issue>-review`, so a prefix without the trailing
    // dash would let a live parent mask four dead lanes — the PAN-3939 wedge.
    const reviewerPrefix = `agent-${issueId.toLowerCase()}-review-`;
    if (livePaneIds.some((agentId) => agentId.startsWith(reviewerPrefix))) continue;

    const lastRedispatch = lastReviewRedispatchAt.get(issueId);
    if (lastRedispatch !== undefined && now - lastRedispatch < STALLED_REVIEW_COOLDOWN_MS) continue;
    // The in-memory map dies with the deacon child; our own journal entry is
    // the cooldown that survives a restart (PAN-3914).
    if (last.type === 'review.redispatched' && now - at < STALLED_REVIEW_COOLDOWN_MS) continue;

    // PAN-7396: a low-data start leaves reviews that stalled before it, and the stack a deferred verification rebuilds, to the operator.
    if (!(await mayStartAgain(issueId, last.at, deferralTail ? 'stack' : 'review'))) continue;

    // Cheapest first: relaunching missing lanes against the existing run reuses
    // the parent's own state.json, which survives a server restart, so nothing
    // re-verifies. Only a parent with no run state at all needs the full door,
    // and it goes through the guarded route: deacon-lite runs in the deacon
    // child, where no in-process review starter is registered (PAN-4623).
    let via = 'convoy-recovery';
    let outcome: string;
    let journalData: Record<string, unknown> = { reason };
    try {
      // PAN-5619: a failed review-request pipeline started no run, so any saved
      // parent state belongs to an earlier round. Relaunching its lanes would
      // not review this head: re-request through the door instead. A deferred
      // verification (PAN-5760) started no run either.
      const failedPipeline = last.type === 'review.dispatch-failed' || deferralTail;
      const { recoverMissingConvoyReviewers } = await import('./review-convoy.js');
      const recovery = failedPipeline ? null : await recoverMissingConvoyReviewers(issueId, { source: 'deacon-lite' });
      outcome = recovery?.message ?? reason;
      if (!recovery || (!recovery.success && /no review parent state|missing workspace\/runId/i.test(recovery.message))) {
        // The cooldown starts BEFORE the request so a refused or unreachable
        // route is not retried every tick.
        lastReviewRedispatchAt.set(issueId, now);
        const { requestReviewThroughRoute } = await import('./review-request-route.js');
        const requested = await requestReviewThroughRoute(issueId, {
          message: `deacon-lite: ${reason}`,
          source: 'deacon-lite',
        });
        if (!requested.requested) {
          if (requested.noReviewNeeded) console.log(`[deacon-lite] ${issueId}: stalled review not re-requested — ${requested.reason}`);
          else console.warn(`[deacon-lite] ${issueId}: could not re-request the stalled review — ${requested.reason}`);
          if (deferralTail) {
            const action = refusedDeferralRetry(issueId, workspace.path, requested);
            if (action) actions.push(action);
          }
          continue;
        }
        if (deferralTail && requested.alreadyRunning) {
          // PAN-5762: a run is in flight, yet the deferral is still the open
          // entry. PAN-5766: when that run is the deferring one, still
          // rebuilding the stack, it is waited for, not counted. A newer run
          // that has not started, or a rebuild past its grace, is counted, so
          // a stuck run cannot keep this asking every hour.
          const inFlight = classifyInFlightDeferredRun(issueId, workspace.path, now);
          console.warn(`[deacon-lite] ${issueId}: deferred verification not retried — ${inFlight.reason}`);
          if (inFlight.kind !== 'rebuilding') {
            const action = refusedDeferralRetry(issueId, workspace.path, { reason: inFlight.reason });
            if (action) actions.push(action);
          }
          continue;
        }
        via = 'request-review';
        outcome = `re-requested review (${reason})`;
        if (!recovery) {
          // PAN-5619: journal nothing here. The door already wrote
          // `review.requested`, and a retry that fails again must leave its
          // own `review.dispatch-failed` (or `verification.deferred`) as the
          // tail, in either order, so the repeat check sees it and stops. The
          // cooldown above is in memory.
          const after = deferralTail ? 'a deferred verification' : 'a failed review pipeline';
          actions.push(`recoverStalledReviews: re-requested ${issueId} after ${after} — ${reason}`);
          continue;
        }
      } else if (!recovery.success) {
        // Nothing was launched: do not journal a re-dispatch that never happened.
        console.warn(`[deacon-lite] Stalled-review recovery declined for ${issueId}: ${recovery.message}`);
        if (recovery.budgetHeld) lastReviewRedispatchAt.set(issueId, now); // PAN-7866: ask again after the cooldown, not every minute
        continue;
      } else if (recovery.stale) {
        // PAN-5519: the saved run reviews an earlier head or already has its
        // verdict. Relaunch nothing; the review request door opens the next run.
        lastReviewRedispatchAt.set(issueId, now);
        console.log(`[deacon-lite] ${issueId}: stalled review not re-dispatched — ${recovery.message}`);
        continue;
      } else if (!recovery.launched) {
        // Nothing to relaunch, so no lane re-dispatch to journal or report
        // (PAN-3914). When every lane of the run has its report on disk, the
        // synthesis may be what died (#4134).
        if (!recovery.allReported || !recovery.runId) {
          // Some lane is still live without a report. Cool down so the next
          // tick does not re-probe the same convoy. A confirmed-dead parent is
          // a stall that synthesis recovery takes over only once every report
          // lands: say so, once per cooldown. A live or indeterminate parent
          // may still be waiting on its lanes, so it stays quiet.
          lastReviewRedispatchAt.set(issueId, now);
          const parentId = `agent-${issueId.toLowerCase()}-review`;
          if (isConfirmedDead(await isAlive(parentId))) {
            console.warn(`[deacon-lite] ${issueId}: no review lane to relaunch, no verdict posted, and the synthesis parent ${parentId} is dead — synthesis is re-dispatched once every lane has its report (#4134)`);
          }
          continue;
        }
        const synthesis = await recoverDeadSynthesis(issueId, workspace.path, recovery.runId, now);
        if (synthesis.action !== 'redispatched') {
          // Cool down so the next tick does not re-probe the same convoy. An
          // indeterminate probe must not buy the wedge an extra hour, but must
          // not re-probe (and rewrite the parent's state.json) every minute
          // either: it backs off a few minutes.
          if (synthesis.action === 'cool-down') lastReviewRedispatchAt.set(issueId, now);
          if (synthesis.action === 'retry') {
            lastReviewRedispatchAt.set(issueId, now - STALLED_REVIEW_COOLDOWN_MS + SYNTHESIS_UNKNOWN_BACKOFF_MS);
          }
          continue;
        }
        via = 'synthesis-recovery';
        outcome = synthesis.outcome;
        journalData = {
          reason: 'every lane reported but the synthesis parent died before posting a verdict',
          runId: recovery.runId,
        };
      }
    } catch (err) {
      console.error(`[deacon-lite] Stalled-review recovery failed for ${issueId}:`, err);
      continue;
    }

    lastReviewRedispatchAt.set(issueId, now);
    appendPipelineEntry(workspace.path, {
      type: 'review.redispatched',
      issueId,
      source: 'deacon-lite',
      data: { ...journalData, via },
    });
    actions.push(`recoverStalledReviews: re-dispatched ${issueId} via ${via} — ${outcome}`);
  }

  return actions;
}

// ============================================================================
// The patrol loop
// ============================================================================

/**
 * PAN-5354: every action line a routine returns goes to deacon.log. These
 * lines used to be dropped, so a confirmed death or a recovery left no trace.
 */
function logActions(actions: readonly string[]): void {
  for (const action of actions) logDeaconEvent(`[deacon-lite] ${action}`);
}

let currentRoutine: { name: string; startedAt: number } | null = null;

function elapsedSeconds(startedAt: number): number {
  return Math.round((Date.now() - startedAt) / 1000);
}

/** PAN-6066: run one routine, log its lines, and log its duration when it outlasts the interval. */
async function runRoutine(name: string, run: () => Promise<readonly string[]>): Promise<void> {
  const startedAt = Date.now();
  currentRoutine = { name, startedAt };
  try {
    logActions(await run());
  } finally {
    if (currentRoutine?.startedAt === startedAt && currentRoutine.name === name) currentRoutine = null;
    if (Date.now() - startedAt > DEACON_LITE_INTERVAL_MS) {
      logDeaconEvent(`[deacon-lite] ${name} took ${elapsedSeconds(startedAt)}s, longer than the ${DEACON_LITE_INTERVAL_MS / 1000}s patrol interval`);
    }
  }
}

/** PAN-7866: a budget ledger that cannot be read must not end the patrol for the routines below. */
function runBudgetRoutine(name: string, run: () => Promise<string[]>): Promise<void> {
  return runRoutine(name, () => run().catch((err: unknown) => [`${name} failed: ${err instanceof Error ? err.message : String(err)}`]));
}

export async function runDeaconLite(): Promise<void> {
  // D7 keeps DeaconPauseToggle / pan admin cloister pause — honor it here so
  // a manual "run patrol now" and the interval both respect it. Host hygiene
  // is unaffected (FR-11 runs it outside deacon-lite).
  if (isDeaconGloballyPaused()) return;
  // PAN-6441: shared reads of agent states, inventory and workspaces, with
  // states and inventory refreshed after each routine that writes agent state
  // or starts agents (deacon-tick-context.ts).
  const tick = createDeaconTickContext();
  const inventory = () => tick.getInventory();
  const workspaces = () => tick.getWorkspaces();
  // PAN-5667: first, so slow routines below never delay the Flywheel's wake-up.
  await runRoutine('watchFlywheelLoop', watchFlywheelLoop);
  await runRoutine('watchStartableOrderItems', watchStartableOrderItems);
  await runRoutine('checkStuckWorkAgents', () => checkStuckWorkAgents(Date.now(), tick));
  // PAN-6944: release waits run beside the patrol (remote tag reads) on the tick's agent read; a pass skips while one runs.
  void reconcileReleaseWaits(undefined, tick.getAgentStatesFiltered({ role: 'work' })).then(logActions);
  await runRoutine('checkApiErrorAgents', () => checkApiErrorAgents(tick));
  await runRoutine('reconcileAgentLiveness', () => reconcileAgentLiveness(tick));
  // PAN-6792: a live pane whose launcher died mid-kickoff. Shares the tick's
  // first agent and inventory reads; dead panes stay the next two routines'.
  let neverStartedActions: readonly string[] = [];
  await runRoutine('recoverNeverStartedWorkAgents', async () => (neverStartedActions = await recoverNeverStartedWorkAgents(Date.now(), {
    liveAgentInventory: inventory,
    listAgents: () => tick.getAgentStates(),
  })));
  if (neverStartedActions.length > 0) tick.refreshAgents();
  // PAN-5354: resume a work agent the liveness pass above confirmed dead.
  await runRoutine('resumeCrashedWorkAgents', () => resumeCrashedWorkAgents(Date.now(), {
    liveAgentInventory: inventory,
    listRunningAgents: () => tick.getAgentStatesFiltered({ status: 'running' }),
  }));
  tick.refreshAgents();
  // PAN-6068: after both, so a dead `running` work agent stays the resume routine's.
  await runRoutine('settleDeadAgentStates', () => settleDeadAgentStates(Date.now(), {
    liveAgentInventory: inventory,
    listAgents: () => [...tick.getAgentStates()],
    notifyStatusChanged: (state, previousStatus) => agentStatusChangedNotifier?.(state, previousStatus, false),
  }));
  tick.refreshAgents();
  // PAN-7866: give back the budget of workers and specialists that finished or died.
  await runBudgetRoutine('reconcileBudgetLaunches', reconcileBudgetLaunches);
  await runBudgetRoutine('requestBudgetCheckpoints', requestBudgetCheckpoints);
  // PAN-6066: the reaper runs beside the patrol, never in it. A first pass
  // after a deacon restart revisits every closed issue and took ~40 minutes,
  // holding every routine below (deferred hand-off retries among them).
  whenGitHubKnown(() => void runClosedIssueReapPass());
  // PAN-4547: automatic close-out, also beside the patrol (a close-out tears down a workspace).
  whenGitHubKnown(() => void runAutoCloseOutPass(productionAutoCloseOutDeps({ listWorkspaces: workspaces }), logActions));
  await runRoutine('recoverStalledReviews', () => recoverStalledReviews(Date.now(), tick));
  tick.refreshAgents();
  // PAN-5762: after the retry pass, so a refusal escalated there is announced this tick.
  await runRoutine('surfaceVerificationDeferrals', () => surfaceVerificationDeferrals(Date.now(), tick));
  // PAN-5766: the verification worker journals failures it cannot announce.
  await runRoutine('surfaceVerificationFailures', () => surfaceVerificationFailures(Date.now(), tick));
  // PAN-8472: feedback that waited for memory, before the watch of what reached nobody.
  await runRoutine('deliverWaitingFeedback', () => deliverWaitingFeedback(tick));
  tick.refreshAgents();
  // PAN-7274: feedback that reached nobody: the Flywheel first, then the operator, until it is settled.
  await runRoutine('watchUndeliveredFeedback', () => watchUndeliveredFeedback(Date.now(), tick));
  await runRoutine('recoverUndispatchedReviews', () => recoverUndispatchedReviews(Date.now(), tick));
  tick.refreshAgents();
  // PAN-4433: re-dispatch a reviewer that was dispatched but never produced output.
  await runRoutine('recoverSilentReviewers', () => recoverSilentReviewers(Date.now(), {
    listReviewStates: () => tick.getAgentStatesFiltered({ role: 'review' }),
  }));
  // PAN-7335: one reminder for a reviewer that ended its turn without a verdict.
  await runRoutine('remindReviewersWithoutVerdict', () => remindReviewersWithoutVerdict(Date.now(), tick));
  // PAN-4155: re-send a planning hand-off a spawn guardrail refused.
  await runRoutine('retryDeferredHandoffs', () => retryDeferredHandoffs(Date.now(), {
    liveAgentInventory: inventory,
    listWorkspaces: workspaces,
  }));
  // PAN-4295: hand finished Fly remote agents to review (the PAN-1676 patrol call the Cut dropped).
  await runRoutine('reapFinishedRemoteAgents', reapFinishedRemoteAgents);
  // PAN-6464: release held threads once the run ends, leaving merged PRs to the filer.
  await runRoutine('releaseHeldCodeRabbitFeedback', () => releaseHeldCodeRabbitFeedback(Date.now(), { listWorkspaces: workspaces }));
  // PAN-5218: file advisory follow-ups the post-merge kick missed (restart, or a relay that finished after the merge).
  await runRoutine('recoverAdvisoryFollowups', () => recoverAdvisoryFollowups(Date.now(), { listWorkspaces: workspaces }));
}

// ============================================================================
// Loop control + in-memory status. No heartbeat file, no patrol-result
// aggregation — just enough to answer "is it running and did it last run
// cleanly" (see module docstring).
// ============================================================================

export const DEACON_LITE_INTERVAL_MS = 60_000; // the 60s cadence runScheduledPatrol used

export interface PatrolRunReport {
  at: string;
  error: string | null;
}

let deaconLiteInterval: ReturnType<typeof setInterval> | null = null;
let lastRunAt: string | null = null;
let lastRunError: string | null = null;
let patrolRunObserver: ((report: PatrolRunReport) => void) | null = null;
let patrolInFlight: Promise<void> | null = null;
let closedIssueReap: { promise: Promise<void>; startedAt: number } | null = null;

/** Registered by the deacon child to relay each completed tick to its parent process (PAN-3922). */
export function setPatrolRunObserver(fn: ((report: PatrolRunReport) => void) | null): void {
  patrolRunObserver = fn;
}

/** PAN-6066: start a reaper pass, or join the one already running. */
export function runClosedIssueReapPass(): Promise<void> {
  if (closedIssueReap) {
    if (Date.now() - closedIssueReap.startedAt > DEACON_LITE_INTERVAL_MS) {
      logDeaconEvent(`[deacon-lite] reapClosedIssueAgents still running: ${elapsedSeconds(closedIssueReap.startedAt)}s`);
    }
    return closedIssueReap.promise;
  }
  const startedAt = Date.now();
  const promise: Promise<void> = reapClosedIssueAgents()
    .then(logActions)
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[deacon-lite] reapClosedIssueAgents failed:', err);
      logDeaconEvent(`[deacon-lite] reapClosedIssueAgents failed: ${message}`);
    })
    .finally(() => {
      if (closedIssueReap?.promise === promise) closedIssueReap = null;
      if (Date.now() - startedAt > DEACON_LITE_INTERVAL_MS) {
        logDeaconEvent(`[deacon-lite] reapClosedIssueAgents took ${elapsedSeconds(startedAt)}s, longer than the ${DEACON_LITE_INTERVAL_MS / 1000}s patrol interval`);
      }
    });
  closedIssueReap = { promise, startedAt };
  return promise;
}

/** Test seam: forget an in-flight reaper pass between test cases. */
export function __resetClosedIssueReapForTests(): void {
  closedIssueReap = null;
}

/**
 * PAN-5001: a patrol can outlast the 60s interval (the closed-issue reaper
 * waits on GitHub per issue). A tick or manual request that arrives while one
 * is running joins it instead of starting an overlapping sweep that repeats the
 * same tracker reads.
 */
export function runDeaconLitePatrol(): Promise<void> {
  if (patrolInFlight) {
    if (currentRoutine && Date.now() - currentRoutine.startedAt > DEACON_LITE_INTERVAL_MS) {
      logDeaconEvent(`[deacon-lite] patrol still running: ${currentRoutine.name} has run ${elapsedSeconds(currentRoutine.startedAt)}s`);
    }
    return patrolInFlight;
  }
  const patrol: Promise<void> = runDeaconLitePatrolOnce().finally(() => {
    if (patrolInFlight === patrol) patrolInFlight = null;
  });
  patrolInFlight = patrol;
  return patrolInFlight;
}

async function runDeaconLitePatrolOnce(): Promise<void> {
  try {
    await heldStartPass(runDeaconLite);
    lastRunAt = new Date().toISOString();
    lastRunError = null;
  } catch (err) {
    lastRunAt = new Date().toISOString();
    lastRunError = err instanceof Error ? err.message : String(err);
    console.error('[deacon-lite] run error:', err);
  }

  if (patrolRunObserver) {
    try {
      patrolRunObserver({ at: lastRunAt, error: lastRunError });
    } catch (err) {
      console.error('[deacon-lite] patrol run observer failed:', err);
    }
  }
}

export function startDeaconLite(): void {
  if (deaconLiteInterval) return;
  void runDeaconLitePatrol();
  deaconLiteInterval = setInterval(() => { void runDeaconLitePatrol(); }, DEACON_LITE_INTERVAL_MS);
  deaconLiteInterval.unref?.();
}

export function stopDeaconLite(): void {
  if (!deaconLiteInterval) return;
  clearInterval(deaconLiteInterval);
  deaconLiteInterval = null;
  // A restarted loop must not join a patrol left over from the stopped one.
  patrolInFlight = null;
  // PAN-6066 D10: nor a reaper pass left over from the stopped one.
  closedIssueReap = null;
}

export function isDeaconLiteRunning(): boolean {
  return deaconLiteInterval !== null;
}

export interface DeaconLiteStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastRunError: string | null;
}

export function getDeaconLiteStatus(): DeaconLiteStatus {
  return { running: isDeaconLiteRunning(), intervalMs: DEACON_LITE_INTERVAL_MS, lastRunAt, lastRunError };
}

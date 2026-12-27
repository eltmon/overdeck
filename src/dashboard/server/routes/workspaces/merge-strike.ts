import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { Effect } from 'effect';

import { messageAgent, spawnAgent } from '../../../../lib/agents.js';
import { isAlive, isConfirmedDead } from '../../../../lib/agents/liveness.js';
import {
  clearYieldForResume,
  decideResumeGate,
  getAgentResumeGateBlockReason,
  getAgentState,
  saveAgentStateSync,
} from '../../../../lib/agents/agent-state.js';
import { getWorkAgentLifecycleState } from '../../../../lib/work-agent-lifecycle.js';
import { evaluateIssueMergeGate } from '../../../../lib/cloister/merge-gate.js';
import { raiseDeftDriftDecision } from '../../../../lib/deft/merge-guard.js';
import { getIssueWorkspacePath } from '../../../../lib/overdeck/issue-projects.js';
import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { CI_PENDING_REASON, type MergeReadiness, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { VerificationRunnerOptions } from '../../../../lib/cloister/verification-types.js';
import type { DerivedIssueState } from '@overdeck/contracts';
import { rebaseFeatureBranch } from '../../../../lib/cloister/merge-rebase.js';
import type { GitEnvFor } from '../../../../lib/git/trusted-git-env.js';
import type { MergeRunPatch, MergeRunPhase } from '../../services/merge-queue-service.js';
import { agentPushRefusal } from './merge-agent-push.js';
import { paceByRepositories } from '../../../../lib/github-state/repository-watch.js';
import { POLYREPO_READY_POLL_MS } from './polyrepo-merge-readiness.js';
import { sameKnownCommit, WORKSPACE_REMEDY, type GitRun } from './merge-target.js';
import { operatorPushRefusal } from '../../../../lib/projects/push-policy.js';
import { type PassingReason, passingReason, refusalData } from '../../../../lib/cloister/merge-refusal.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface StrikeMergeRequest {
  kind: 'strike'; markerHead: string; workspacePath: string; branchName: string; recoveryTarget: string;
  /** Automatic strike merge (PAN-4753 WI-6): the approved head the executor scheduled. */
  expectedHeadSha?: string;
  /** PAN-4750: the operator clicked Merge; the only merge that skips head approval. */
  operatorStarted?: true;
}
/**
 * `expectedHeadSha` (#3983): the auto-merge executor's scheduled head, which
 * marks the merge automatic. The merge is refused unless the PR is still at it
 * and its approval names it; the server merges that commit or its own rebase
 * of it, pinned by sha, and never another push. An automatic merge is never
 * put on the project merge queue (#4066 review): when another merge holds the
 * slot it is deferred, and the executor re-runs every check on its next try.
 */
/** `byAgent` (PAN-7272): an agent asked for this merge, so it waits while main is red. */
export type TriggerMergeRequest = { kind: 'normal'; expectedHeadSha?: string; byAgent?: true } | StrikeMergeRequest;

/** How often the wait for a work agent's rebase asks the remote for a push made in another clone. */
const REBASE_FETCH_INTERVAL_MS = 60_000;

/** The approved head an automatic merge is bound to, or null for a manual merge. */
export function automaticMergeHead(request: TriggerMergeRequest): string | null {
  return request.expectedHeadSha || null;
}

/**
 * PAN-4750: head approval is required unless the operator started a strike
 * merge. A strike PR is authored as the operator, who cannot approve it, so
 * their click is the approval. An automatic merge always needs it.
 */
export function requiresHeadApproval(request: TriggerMergeRequest): boolean {
  return !(request.kind === 'strike' && request.operatorStarted === true && !request.expectedHeadSha);
}

/**
 * Another issue's merge holds the project slot. The queue replays an entry as a
 * plain `triggerMerge(issueId)`, so only a manual normal merge may wait on it.
 * #4066 review: an automatic merge would start with none of its pin or policy
 * checks; the executor retries with every check. PAN-4750: a strike would be
 * replayed as a feature merge and dropped, so the operator retries instead.
 */
export function busyMergeRefusal(
  request: TriggerMergeRequest,
  currentlyMerging: string | null | undefined,
  issueId: string,
): TriggerMergeResult | null {
  if (!currentlyMerging || currentlyMerging === issueId) return null;
  if (automaticMergeHead(request)) {
    return { success: false, statusCode: 409, error: `Another merge (${currentlyMerging}) is in progress; the automatic merge retries on the executor's next tick`, deferred: true, outcome: 'queued' };
  }
  if (request.kind === 'strike') {
    return { success: false, statusCode: 409, error: `Another merge (${currentlyMerging}) is in progress; merge the strike again when it finishes` };
  }
  return null;
}

/** The merge gate as the strike/normal merge doors call it. */
export type MergeGateCall = (
  issueId: string,
  options?: { preferBranch?: string; requireApprovalAtHead?: boolean },
) => Promise<MergeGateVerdict>;

export function mergeVerificationOptions(
  request: TriggerMergeRequest,
): Pick<VerificationRunnerOptions, 'syncTargetBranch' | 'skipPlanChecklist'> {
  return {
    syncTargetBranch: false,
    ...(request.kind === 'strike' ? { skipPlanChecklist: true } : {}),
  };
}

/**
 * PAN-3120: resume the work agent for a merge-requested rebase and narrate it to
 * the operator (Awaiting Merge tracker + ship log), so a scheduler-yielded agent
 * shows as "Preparing work agent" rather than a silent step or a dead end.
 * Status writes go through the caller's `setStatus` to keep this module free of
 * the workspaces-route import cycle.
 */
export async function prepareWorkAgentForRebase(opts: {
  issueId: string;
  workspacePath: string;
  agentId: string;
  rebaseMsg: string;
  allowFreshStart?: boolean;
  scopeNote: string;
  setStatus: (update: MergeRunPatch) => void;
  deferFailureStatus?: boolean;
}): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
  const { appendShipLog } = await import('../../../../lib/cloister/ship-log.js');
  opts.setStatus({ step: 'preparing-work-agent', notes: `Preparing work agent ${opts.agentId} to rebase ${opts.scopeNote}…` });
  appendShipLog(opts.issueId, `Preparing work agent ${opts.agentId} for rebase…`, 'rebasing');
  try {
    const recovery = await ensureAgentReadyForMerge(opts.issueId, opts.workspacePath, opts.rebaseMsg, {
      agentId: opts.agentId,
      ...(opts.allowFreshStart === undefined ? {} : { allowFreshStart: opts.allowFreshStart }),
    });
    opts.setStatus({ step: 'rebasing', notes: `${recovery.detail} Waiting for ${opts.scopeNote} to be rebased and pushed.` });
    appendShipLog(opts.issueId, `✓ ${recovery.detail}`, 'rebasing');
    console.log(`[merge] ${recovery.detail}`);
    return { ok: true, detail: recovery.detail };
  } catch (prepError) {
    const message = prepError instanceof Error ? prepError.message : String(prepError);
    const error = `Work agent ${opts.agentId} could not be prepared for the rebase: ${message}`;
    opts.setStatus(opts.deferFailureStatus
      ? { notes: error }
      : { phase: 'failed', notes: error });
    appendShipLog(opts.issueId, `✗ ${error}`, 'rebasing');
    return { ok: false, error };
  }
}

export interface TriggerMergeResult {
  success: boolean;
  statusCode: number;
  error?: string;
  retryable?: boolean;
  deferred?: boolean;
  /**
   * PAN-4540: the merge gate refused before any merge command ran. The
   * auto-merge executor records it as `blocked` (re-armed once the gate
   * passes), never as a `failed` merge.
   */
  refused?: boolean;
  /** PAN-7580: how long a deferred automatic merge waits for its next try, when that is not the usual minute. */
  retryAfterMs?: number;
  /** PAN-7238: the head the server pushed for an automatic merge that waits for its checks. */
  rebasedHead?: string;
  message?: string;
  /** The issue's derived pipeline state at the moment the merge was refused. */
  state?: DerivedIssueState['state'];
  /** Phase of THIS merge run (in-memory), never a stored pipeline status. */
  outcome?: MergeRunPhase;
  prUrl?: string;
  remote?: boolean;
  repos?: Array<{ repo: string; success: boolean; message: string; testsStatus?: string }>;
  testsStatus?: string;
  note?: string;
  mergeResult?: unknown;
}

export function activeStrikeMerge(currentMerge: string | null, pendingOperation?: { type: string; status: string } | null): boolean {
  return currentMerge !== null || (pendingOperation?.type === 'merge' && pendingOperation.status === 'running');
}
export interface MergeEligibilityResult {
  success: false; statusCode: number; error: string; state?: DerivedIssueState['state']; outcome?: MergeRunPhase;
}

/** PAN-7580: which pull request a dropped entry was about, and for what it had waited since when. */
export interface QueueDropFacts { head?: string | null; prUrl?: string | null; passing?: PassingReason; since?: number }

export interface MergeQueueAdvanceDeps {
  /** Removes `completedIssueId` from the queue, when given. */
  dequeue: (projectKey: string, completedIssueId?: string) => string | null;
  /** The entries that wait, in queue order. */
  listQueued: (projectKey: string) => readonly string[];
  /** PAN-7238: a merge holds the project's slot now. */
  slotBusy?: (projectKey: string) => boolean;
  /** PAN-7238: the entry keeps its place and waits; `verdict` says for what. */
  waiting?: (issueId: string, verdict: MergeGateVerdict) => void;
  /** PAN-7272: why a ready entry must wait although nothing is wrong with it, or null. It then waits without a limit. */
  hold?: (issueId: string, verdict: MergeGateVerdict) => Promise<string | null>;
  /** PAN-7272: the entry is held now, for this reason. */
  held?: (issueId: string, reason: string) => void;
  /** The issue's derived pipeline state — approvals, checks, and mergeability. */
  getDerivedState: (issueId: string) => Promise<DerivedIssueState>;
  /**
   * The merge gate over the forge's PR facts (`cloister/merge-gate.ts`): the
   * CI test job in a `verification.tests: ci` project (#4021) and a failed
   * required UAT at the head (#4036), on top of FR-9.
   */
  checkMergeGate?: (issueId: string, options?: { fresh?: boolean }) => Promise<MergeGateVerdict>;
  triggerMerge: (issueId: string) => Promise<Pick<TriggerMergeResult, 'success' | 'deferred' | 'error' | 'state'>>;
  /**
   * PAN-5774: an entry was dropped from the queue; end any run waiting on it.
   * PAN-5876: `reason` is why, and `merged` says the issue is already merged.
   */
  dropped?: (issueId: string, reason: string, merged: boolean, wait?: QueueDropFacts) => void;
  log: (message: string) => void;
  warn: (message: string) => void;
}

/** What `evaluateIssueMergeGate` answers, narrowed to what the merge doors read. */
export interface MergeGateVerdict extends MergeReadiness {
  facts?: { headBranch: string | null } & Partial<Pick<PrFacts, 'headSha' | 'url' | 'number' | 'open' | 'draft' | 'changesRequested' | 'approvedAtHead' | 'mergeable' | 'checks' | 'pendingChecks' | 'merged' | 'error'>>;
  /** PAN-4820: Deft-hidden files edited outside any commit. */
  deftDrift?: string[];
  /** PAN-6514: the acceptance evidence decision, when the project's mode is not `disabled`. */
  acceptance?: { mode: string };
}

/**
 * Advance a project's merge queue: drop entries that cannot start, let those
 * that wait for the forge keep their place, and trigger the first ready one.
 *
 * PAN-3328: the queue used to advance by handing its single head entry to
 * `triggerMerge()` and stopping. `triggerMerge()` rejects an issue whose PR is
 * not approved-green-mergeable *before* it ever claims the queue, so a dead head
 * bounced on every advance and was never removed. One such row wedged the whole
 * queue permanently: 12 entries stacked up behind it over 26 days with every
 * `started_at` still NULL, and live work parked silently forever. Walking past
 * unstartable heads is what makes the queue self-draining; a dropped issue
 * re-enqueues itself if it becomes mergeable later.
 *
 * #4016: every entry passes the same gate. The queue used to turn an entry
 * into a strike landing whenever `origin/strike/<issue>` existed and skip the
 * gate for it, so a strike branch merged without approval or green checks.
 * Only `triggerMerge` enqueues, and only for a normal merge; since PAN-3973 a
 * strike opens its own PR that the operator merges, so the queue no longer
 * looks for strike branches at all.
 */
export async function advanceMergeQueue(
  deps: MergeQueueAdvanceDeps,
  projectKey: string,
  completedIssueId?: string,
): Promise<void> {
  // PAN-5916: one walk per project, claimed before the first await. The running
  // walk goes on with the queue, so this call only removes the entry that completed.
  if (walkingQueues.has(projectKey)) {
    deps.dequeue(projectKey, completedIssueId);
    return;
  }
  walkingQueues.add(projectKey);
  try {
    await walkMergeQueue(deps, projectKey, completedIssueId);
  } finally {
    walkingQueues.delete(projectKey);
  }
}

/** PAN-5916: projects whose merge queue is being walked, the pauses between its passes included. */
const walkingQueues = new Set<string>();

/** How long a queued entry may wait in all: a CI run takes 25 minutes at the median, 38 at most (PAN-7238). */
export const QUEUED_CHECKS_TIMEOUT_MS = 60 * 60_000;
/** Checks that never start, or mergeability the forge never computes, end sooner. */
export const QUEUED_FORGE_TIMEOUT_MS = 10 * 60_000;

/**
 * The waits of queued entries, by project and issue. `since` is when the entry
 * began to wait at this head, `reasonSince` when it began to wait for this
 * reason: the limit of a reason never counts the time spent on another one.
 * In memory: after a restart the wait starts again.
 */
interface QueuedWait { head: string | null; since: number; limit: number; reasonSince: number; verdict: MergeGateVerdict }
const queuedWaits = new Map<string, QueuedWait>();

/**
 * PAN-7238: walk the queue from the front, over and over, until an entry
 * starts or none is left. An entry that waits for the forge keeps its place and
 * never stops the walk, so a ready one behind it merges first. The merge that
 * starts ends the walk; its end advances the queue, again from the front.
 */
async function walkMergeQueue(
  deps: MergeQueueAdvanceDeps,
  projectKey: string,
  completedIssueId?: string,
): Promise<void> {
  deps.dequeue(projectKey, completedIssueId);
  const pace = paceByRepositories();
  try {
    for (;;) {
      const urls: Array<string | null | undefined> = [];
      const waiting = await passMergeQueue(deps, projectKey, urls);
      if (waiting === 0) return;
      // Each waiting entry costs a forge read, so more of them are read less often.
      await pace.wait(urls, POLYREPO_READY_POLL_MS * waiting);
    }
  } finally {
    pace.stop();
  }
}

/** A held entry waits for another pull request, so it is read once a minute, not every 10 seconds. */
const HELD_ENTRY_PACE = 6;

/** One pass over the queue. Returns how many entries wait (their pull requests in `waitingUrls`), or 0 when the walk is over. */
async function passMergeQueue(deps: MergeQueueAdvanceDeps, projectKey: string, waitingUrls: Array<string | null | undefined>): Promise<number> {
  const checkMergeGate = deps.checkMergeGate ?? ((issueId, options) => evaluateIssueMergeGate(issueId, {}, options));
  // `seen` guarantees that a pass ends even if a dropped entry keeps coming back.
  const seen = new Set<string>();
  let waiting = 0;
  // An entry that was cancelled or completed takes its wait with it.
  const waitKey = (issueId: string) => `${projectKey}:${issueId}`;
  const listed = new Set(deps.listQueued(projectKey).map(waitKey));
  for (const key of queuedWaits.keys()) if (key.startsWith(`${projectKey}:`) && !listed.has(key)) queuedWaits.delete(key);
  for (;;) {
    // A merge that holds the slot advances the queue when it ends.
    if (deps.slotBusy?.(projectKey)) return 0;
    const issueId = deps.listQueued(projectKey).find((id) => !seen.has(id));
    if (!issueId) return waiting;
    seen.add(issueId);

    const ineligible = normalMergeEligibility(await deps.getDerivedState(issueId));
    let verdict = ineligible ? null : await checkMergeGate(issueId, { fresh: true });
    const wait = queuedWaits.get(waitKey(issueId));
    // PAN-5915: a failed forge read is no answer, so a wait goes on with the last real one.
    const readError = verdict && wait ? failedGateRead(verdict) : null;
    if (readError !== null && wait) verdict = wait.verdict;
    // The entry may have left the queue during the reads (it completed, a
    // cancel, an operator): then it is neither started nor dropped here.
    const leftQueue = (): boolean => {
      if (deps.listQueued(projectKey).includes(issueId)) return false;
      deps.log(`[merge] ${issueId} left the ${projectKey} merge queue while its readiness was checked`);
      queuedWaits.delete(waitKey(issueId));
      return true;
    };
    if (leftQueue()) continue;

    let waitedFor: Pick<QueueDropFacts, 'passing' | 'since'> = {};
    let unstartable = ineligible ?? (verdict ? mergeGateRefusal(verdict) : null);
    const limit = verdict ? forgeWaitLimit(verdict) : null;
    if (verdict && limit !== null) {
      const head = verdict.facts?.headSha ?? null;
      const now = Date.now();
      const since = wait?.head === head ? wait.since : now;
      const reasonSince = wait?.head === head && wait.limit === limit ? wait.reasonSince : now;
      // PAN-7580: without an answer from the forge nobody knows whether it may merge, so it waits for as long as that lasts.
      const unanswered = Boolean(verdict.facts?.error && passingReason(verdict.facts.error));
      const overall = !unanswered && now - since >= QUEUED_CHECKS_TIMEOUT_MS;
      if (unanswered || (!overall && now - reasonSince < limit)) {
        if (!wait) deps.log(`[merge] ${issueId}: ${verdict.reason}; it keeps its place in the queue for up to ${limit / 60_000} minutes`);
        queuedWaits.set(waitKey(issueId), { head, since, limit, reasonSince, verdict });
        deps.waiting?.(issueId, verdict);
        waiting += 1;
        waitingUrls.push(verdict.facts?.url);
        continue;
      }
      waitedFor = { passing: checksStillRunning(verdict) || verdict.facts?.checks === 'none' ? 'checks' : 'not-yet', since: overall ? since : reasonSince };
      // PAN-5876: a wait that ran out names its bound, so the journal says why it stopped.
      const suffix = readError === null ? '' : ` (the last forge read failed: ${readError})`;
      unstartable = { success: false, statusCode: 400, error: `Cannot merge: after ${(overall ? QUEUED_CHECKS_TIMEOUT_MS : limit) / 60_000} minutes, ${verdict.reason}${suffix}` };
    }
    const hold = !unstartable && verdict ? await deps.hold?.(issueId, verdict) : null;
    // The hold reads the forge too, so the entry may have been cancelled meanwhile.
    if (leftQueue()) continue;
    if (hold) {
      // Its wait for the forge is over; the time under the hold must not count as one.
      queuedWaits.delete(waitKey(issueId));
      deps.held?.(issueId, hold);
      waiting += HELD_ENTRY_PACE;
      waitingUrls.push(verdict?.facts?.url);
      continue;
    }
    if (!unstartable) {
      queuedWaits.delete(waitKey(issueId));
      deps.log(`[merge] Dequeuing next merge: ${issueId}`);
      void startQueuedMerge(deps, projectKey, issueId);
      return 0;
    }
    queuedWaits.delete(waitKey(issueId));
    deps.warn(`[merge] Dropped ${issueId} from the ${projectKey} merge queue: ${unstartable.error}`);
    deps.dropped?.(issueId, unstartable.error, ineligible?.state === 'merged' || verdict?.facts?.merged === true,
      { head: verdict?.facts?.headSha ?? null, prUrl: verdict?.facts?.url ?? null, ...waitedFor });
    deps.dequeue(projectKey, issueId);
  }
}

/**
 * A merge that took the slot removes its own entry when it ends. One refused
 * before that would stay queued and be tried again on every walk, so it is
 * dropped with its reason.
 */
async function startQueuedMerge(deps: MergeQueueAdvanceDeps, projectKey: string, issueId: string): Promise<void> {
  try {
    const result = await deps.triggerMerge(issueId);
    if (result.success || result.deferred || !deps.listQueued(projectKey).includes(issueId)) return;
    const reason = result.error ?? 'the merge was refused';
    deps.warn(`[merge] Dropped ${issueId} from the ${projectKey} merge queue: ${reason}`);
    deps.dropped?.(issueId, reason, result.state === 'merged');
    deps.dequeue(projectKey, issueId);
  } catch (err) {
    deps.warn(`[merge] Queue error for ${issueId}: ${err}`);
  }
}

/** Test seam: forget every wait. */
export function _resetQueuedWaitsForTests(): void {
  queuedWaits.clear();
}

/** The gate refuses only because CI on the head is still running (PAN-5876). */
export function checksStillRunning(verdict: MergeGateVerdict): boolean {
  return !verdict.ready && verdict.facts?.checks === 'pending' && (verdict.reason ?? '').startsWith(CI_PENDING_REASON);
}

/**
 * How long the entry may wait for the forge to answer, or null when the refusal
 * is final. A head the merge door just pushed has no checks yet, GitHub computes
 * mergeability again after every merge, and a read can fail: none of these
 * means "not ready".
 */
function forgeWaitLimit(verdict: MergeGateVerdict): number | null {
  if (checksStillRunning(verdict)) return QUEUED_CHECKS_TIMEOUT_MS;
  const facts = verdict.facts;
  if (verdict.ready || !facts) return null;
  if (facts.error) return QUEUED_FORGE_TIMEOUT_MS;
  if (facts.open !== true || facts.draft || facts.changesRequested) return null;
  if (facts.checks === 'none') return QUEUED_FORGE_TIMEOUT_MS;
  return facts.checks === 'green' && facts.mergeable === null ? QUEUED_FORGE_TIMEOUT_MS : null;
}

/** PAN-5915: why the gate could not read the forge, or null when it read it. */
function failedGateRead(verdict: MergeGateVerdict): string | null {
  if (verdict.ready || (verdict.facts && !verdict.facts.error)) return null;
  return verdict.facts?.error ?? verdict.reason ?? 'no PR facts';
}

/**
 * PAN-5876: a dropped queue entry ends that merge request, so the journal says
 * so; a run the dashboard restart killed is closed here too. An issue already
 * merged gets nothing: its `merge.completed` is the post-merge lifecycle's.
 */
export function journalQueueDrop(
  issueId: string,
  reason: string,
  merged: boolean,
  workspacePathFor: (issueId: string) => string | null | undefined = getIssueWorkspacePath,
  wait: QueueDropFacts = {},
): void {
  if (merged) return;
  const workspacePath = workspacePathFor(issueId);
  if (!workspacePath) return;
  appendPipelineEntry(workspacePath, {
    type: 'merge.failed',
    issueId: issueId.toUpperCase(),
    source: 'merge-queue',
    data: {
      ...refusalData(reason, wait),
      ...(wait.passing ? { passing: wait.passing, since: new Date(wait.since ?? Date.now()).toISOString() } : {}),
    },
  });
}

/**
 * #4016/#4021/#4036: `triggerMerge`'s gate over the forge's PR facts, for
 * every merge, strike or normal — approval, green checks, the CI test job in a
 * `verification.tests: ci` project, and no failed required UAT at the head.
 *
 * #3983: this is the only readiness check a merge gets. The gate proves the
 * approval on the exact head (a GitHub review of it, or a verdict marker
 * naming it), which the derived issue state cannot see.
 *
 * #4066 review: the gate is bound to the PR the merge lands. A strike is gated
 * on its `strike/<issue>` PR and a normal merge on `feature/<issue>`, the
 * branch `triggerMerge` lands, so an approved strike PR can never stand in for
 * an unreviewed feature PR. Asking for the branch also skips the 60 s PR-facts
 * cache, so the head an automatic merge is checked against is read now. The
 * passing verdict's PR is returned so the caller can refuse to merge any other.
 */
export async function forgeMergeGate(
  issueId: string,
  request: TriggerMergeRequest = { kind: 'normal' },
  gate: MergeGateCall = (id, options) => evaluateIssueMergeGate(id, {}, options),
): Promise<{ refusal: MergeEligibilityResult | null; facts?: MergeGateVerdict['facts']; acceptanceMode?: string }> {
  const expectedBranch = request.kind === 'strike' ? request.branchName : `feature/${issueId.toLowerCase()}`;
  const verdict = await gate(issueId, {
    preferBranch: expectedBranch,
    ...(requiresHeadApproval(request) ? {} : { requireApprovalAtHead: false }),
  });
  if (verdict.deftDrift?.length) raiseDriftDecision(issueId, verdict.deftDrift);
  const refusal = mergeGateRefusal(verdict, expectedBranch, automaticMergeHead(request) ?? undefined);
  return refusal ? { refusal } : { refusal: null, facts: verdict.facts, acceptanceMode: verdict.acceptance?.mode };
}

/** PAN-4820 (AD-18): surface Deft drift in Needs-you. A journal failure never blocks the gate's answer. */
function raiseDriftDecision(issueId: string, paths: string[]): void {
  const workspacePath = getIssueWorkspacePath(issueId);
  if (!workspacePath) return;
  try {
    raiseDeftDriftDecision(workspacePath, issueId, paths);
  } catch (err) {
    console.warn(`[merge] Could not raise the Deft drift decision for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** {@link forgeMergeGate}'s refusal alone, for the doors that do not merge. */
export async function forgeMergeGateRefusal(
  issueId: string,
  request: TriggerMergeRequest = { kind: 'normal' },
  gate?: MergeGateCall,
): Promise<MergeEligibilityResult | null> {
  return (await forgeMergeGate(issueId, request, gate)).refusal;
}

function normalizePrUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * #4066 review: refuse a merge whose forge artifact is not the PR the gate
 * passed. `ensurePRExists` can reuse a remembered URL or open a new PR, and
 * neither was what the gate judged.
 */
export function mergeTargetRefusal(
  gateFacts: MergeGateVerdict['facts'],
  artifactUrl: string | null | undefined,
): MergeEligibilityResult | null {
  const gated = gateFacts?.url ?? null;
  if (gated && artifactUrl && normalizePrUrl(gated) === normalizePrUrl(artifactUrl)) return null;
  return {
    success: false,
    statusCode: 409,
    error: `Cannot merge: the merge gate passed ${gated ?? 'no pull request'}, but the merge would land ${artifactUrl ?? 'no pull request'}`,
  };
}

/**
 * #3983: the forge-merge pin for an automatic merge, `{}` for a manual one.
 * `verifiedHead` is the commit the server verified for this merge: the
 * approved head itself on the direct path, or the server's own rebase of it
 * (`rebaseFeatureBranch` with `expectedHead`). It is never read back from the
 * work agent's worktree, which the agent may have moved. A push after that
 * fails the merge instead of landing unseen code.
 */
export function automaticMergePin(
  request: TriggerMergeRequest,
  verifiedHead?: string | null,
): { matchHeadCommit?: string } {
  const approved = automaticMergeHead(request);
  if (!approved) return {};
  return { matchHeadCommit: verifiedHead ?? approved };
}

/**
 * #4066 review: the head a merge is pinned to. An automatic merge is pinned as
 * {@link automaticMergePin} says. A manual merge (the Merge button, the merge
 * train, the queue) is pinned to the head the server merges: the head the
 * merge gate passed, or the commit the merge's own rebase or `.planning/`
 * strip produced. A push that lands after that fails the merge instead of
 * landing code the gate never saw. PAN-4750 review: an operator-started strike
 * merge is pinned the same way.
 */
export function mergeHeadPin(
  request: TriggerMergeRequest,
  head?: string | null,
): { matchHeadCommit?: string } {
  if (automaticMergeHead(request)) return automaticMergePin(request, head);
  return head ? { matchHeadCommit: head } : {};
}

/**
 * #4066 review: a manual merge about to land the PR's live head as it is (the
 * direct path, or a branch already up to date) refuses when that head is not
 * the one the merge gate passed: a push landed in between. Null when the heads
 * agree, either is unknown, or the merge is automatic. PAN-4750 review: a
 * manual strike merge is checked too.
 */
export function manualMergeHeadMoved(
  request: TriggerMergeRequest,
  gatedHead: string | null | undefined,
  liveHead: string | null | undefined,
): string | null {
  if (automaticMergeHead(request) || !gatedHead || !liveHead) return null;
  if (sameCommit(liveHead, gatedHead)) return null;
  return `Cannot merge: the PR head moved to ${liveHead.slice(0, 12)} after the merge gate passed ${gatedHead.slice(0, 12)}; merge again to check the new head`;
}

/**
 * #4066 review: an automatic merge may only start from the approved head. The
 * worktree the server rebases and the PR branch on the forge must both be at
 * it, or a commit made or pushed after the approval would be rebased and
 * merged unreviewed.
 */
export function automaticRebaseStartRefusal(
  expectedHeadSha: string,
  heads: { worktree: string | null; remote: string | null },
): string | null {
  if (!heads.worktree || !sameCommit(heads.worktree, expectedHeadSha)) {
    return `Cannot merge automatically: the worktree HEAD ${heads.worktree?.slice(0, 12) ?? 'unknown'} is not the approved head ${expectedHeadSha.slice(0, 12)}`;
  }
  if (!heads.remote || !sameCommit(heads.remote, expectedHeadSha)) {
    return `Cannot merge automatically: the PR branch is at ${heads.remote?.slice(0, 12) ?? 'unknown'}, not the approved head ${expectedHeadSha.slice(0, 12)}`;
  }
  return null;
}

/**
 * A reason an automatic merge may not start. `retryable` when a git read
 * failed (a transient fetch or rev-parse failure): the executor retries it
 * instead of failing the head for good. A head that was read and differs is
 * a hard refusal.
 */
export interface AutomaticMergeStartRefusal {
  reason: string;
  retryable?: true;
}

/**
 * #4066 review: where an automatic merge may start. On the direct path
 * (`directHead`, the live PR head the forge reported) the PR must be at the
 * approved head, and the merge is then pinned to it. Otherwise the server
 * rebases, so the worktree and `origin/<branch>` must both be at it.
 */
export async function automaticMergeStartRefusal(
  approvedHead: string,
  directHead: string | null,
  workspacePath: string,
  branchName: string,
  git: (args: string[], cwd: string) => Promise<string> = async (args, cwd) =>
    (await execFileAsync('git', args, { cwd, encoding: 'utf-8', timeout: 15_000 })).stdout.trim(),
): Promise<AutomaticMergeStartRefusal | null> {
  if (directHead !== null) {
    return sameCommit(directHead, approvedHead)
      ? null
      : { reason: `Cannot merge automatically: the PR head is ${directHead.slice(0, 12)}, not the approved head ${approvedHead.slice(0, 12)}` };
  }
  let unreadable: string | null = null;
  const read = async (args: string[]): Promise<string | null> => {
    try {
      return (await git(args, workspacePath)) || null;
    } catch (error) {
      unreadable ??= `git ${args.join(' ')} failed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
      return null;
    }
  };
  await read(['fetch', 'origin', branchName]);
  const worktree = await read(['rev-parse', 'HEAD']);
  const remote = await read(['rev-parse', `origin/${branchName}`]);
  if (unreadable) return { reason: `Cannot merge automatically yet: ${unreadable}`, retryable: true };
  const refusal = automaticRebaseStartRefusal(approvedHead, { worktree, remote });
  return refusal ? { reason: refusal } : null;
}

/** True when two SHAs (full or abbreviated) name the same commit. */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * The merge gate's refusal, or null when it lets the merge through.
 *
 * `expectedBranch` pins the PR the gate judged: a strike landing must be
 * gated on the `strike/<issue>` PR, never on the issue's feature PR.
 */
export function mergeGateRefusal(
  gate: MergeGateVerdict,
  expectedBranch?: string,
  expectedHeadSha?: string,
): MergeEligibilityResult | null {
  if (!gate.ready) {
    return { success: false, statusCode: 400, error: `Cannot merge: ${gate.reason ?? 'the merge gate refused'}` };
  }
  if (expectedBranch && gate.facts?.headBranch !== expectedBranch) {
    return {
      success: false,
      statusCode: 400,
      error: `Cannot merge: the open pull request is on ${gate.facts?.headBranch ?? 'no branch'}, not ${expectedBranch}`,
    };
  }
  const liveHead = gate.facts?.headSha ?? null;
  if (expectedHeadSha && (!liveHead || !sameCommit(liveHead, expectedHeadSha))) {
    return {
      success: false,
      statusCode: 409,
      error: `Cannot merge: the PR head is ${liveHead?.slice(0, 12) ?? 'unknown'}, not ${expectedHeadSha.slice(0, 12)} as scheduled`,
    };
  }
  return null;
}

/**
 * What the derived issue state alone refuses: an issue already merged, or a
 * merge of it already running.
 *
 * #3983: approval, green checks and mergeability are the merge gate's
 * (`forgeMergeGateRefusal`), not `DerivedIssueState.state === 'ready'`. The
 * derived state reads approval only from the forge's `reviewDecision`, which
 * is empty in a repo without required reviews, so it refused every PR
 * approved by a verdict marker, from the Merge button and auto-merge alike.
 */
export function normalMergeEligibility(
  derived: DerivedIssueState | null,
  activelyMerging = false,
  run?: { phase: MergeRunPhase } | null,
): MergeEligibilityResult | null {
  if (derived?.state === 'merged') {
    return { success: false, statusCode: 400, error: 'Already merged', state: 'merged' };
  }
  if (run?.phase === 'merging' && activelyMerging) {
    return { success: false, statusCode: 400, error: 'Merge already in progress', outcome: 'merging' };
  }
  return null;
}

/**
 * Validate a strike landing against git, which owns it. The marker HEAD the
 * caller recorded must still be `origin/strike/<issue>`, and the workspace and
 * branch identity must match — a stale signal or a moved branch aborts.
 */
export async function validateStrikeMergeRequest(
  issueId: string,
  request: StrikeMergeRequest,
  deps: { projectPath: string; git: (args: string[], cwd: string) => Promise<string> },
): Promise<string | null> {
  const issueLower = issueId.toLowerCase();
  const expectedBranch = `strike/${issueLower}`;
  const expectedWorkspace = `${deps.projectPath}/workspaces/feature-${issueLower}-strike`;
  if (request.branchName !== expectedBranch || request.workspacePath !== expectedWorkspace || request.recoveryTarget !== `strike-${issueLower}`) return `Strike request identity does not match ${expectedWorkspace} on ${expectedBranch}`;
  try {
    const root = await deps.git(['rev-parse', '--show-toplevel'], request.workspacePath);
    const branch = await deps.git(['branch', '--show-current'], request.workspacePath);
    await deps.git(['fetch', 'origin', expectedBranch], request.workspacePath);
    const remoteHead = await deps.git(['rev-parse', `origin/${expectedBranch}`], request.workspacePath);
    if (root !== expectedWorkspace || branch !== expectedBranch) return 'Strike workspace or branch identity changed before landing';
    if (remoteHead !== request.markerHead) return `Stale strike signal: recorded HEAD ${request.markerHead} differs from origin/${expectedBranch} at ${remoteHead}`;
  } catch (error) {
    return `Could not validate strike branch: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

/**
 * PAN-3120: clear whatever gate would stop THIS merge from reaching the work
 * agent. The preemptive scheduler yields idle work agents to free slots, so the
 * agent a merge needs is routinely paused by the system itself — and a paused
 * agent silently diverts `messageAgent` into a mail queue nothing drains, which
 * the merge then waits 30 minutes on. Returns a human-readable note when a gate
 * was cleared so the operator sees why the agent came back.
 */
async function clearMergePreparationGate(agentId: string): Promise<string | null> {
  const state = getAgentState(agentId);
  if (!state) return null;
  const decision = decideResumeGate(getAgentResumeGateBlockReason(state), 'merge-preparation');
  if (decision.decision === 'block') throw new Error(decision.reason);
  if (decision.decision !== 'proceed') return null;

  if (decision.clearYield) {
    clearYieldForResume(agentId);
    return `cleared scheduler yield (${state.pausedReason ?? 'yielded'})`;
  }
  if (decision.clearStoppedByUser) {
    delete state.stoppedByUser;
    saveAgentStateSync(state);
    return 'cleared operator-stop gate for the requested merge';
  }
  return null;
}

/** A message diverted to the mail queue never reaches the agent — treat it as a failure, not a resume. */
function assertDelivered(agentId: string, outcome: { delivered: boolean; queuedToMail?: boolean; reason?: string }): void {
  if (outcome.delivered) return;
  throw new Error(
    `Merge preparation request for ${agentId} was not delivered${outcome.reason ? ` (${outcome.reason})` : ''}` +
    `${outcome.queuedToMail ? ' — it went to the mail queue, so no rebase would ever happen' : ''}.`,
  );
}

export async function ensureAgentReadyForMerge(issueId: string, workspacePath: string, rebaseMsg: string, options?: { agentId?: string; allowFreshStart?: boolean }): Promise<{ recovered: boolean; agentId: string; detail: string }> {
  const agentId = options?.agentId ?? `agent-${issueId.toLowerCase()}`;
  const gateNote = await clearMergePreparationGate(agentId);
  const gateSuffix = gateNote ? ` (${gateNote})` : '';
  const lifecycle = await getWorkAgentLifecycleState(agentId);
  if (lifecycle.hasLiveTmuxSession) {
    assertDelivered(agentId, await messageAgent(agentId, rebaseMsg));
    return { recovered: true, agentId, detail: `Work agent already running; sent merge preparation request${gateSuffix}.` };
  }
  const agentState = getAgentState(agentId);
  if (agentState) try {
    assertDelivered(agentId, await messageAgent(agentId, rebaseMsg));
    const updatedLifecycle = await getWorkAgentLifecycleState(agentId);
    const verb = updatedLifecycle.canResumeSession ? 'Resumed' : 'Restarted';
    return { recovered: true, agentId, detail: `${verb} work agent and sent merge preparation request${gateSuffix}.` };
  } catch (error) {
    if (!lifecycle.canStartFresh) throw error;
  }
  if (options?.allowFreshStart === false || !lifecycle.canStartFresh) throw new Error(lifecycle.reason || `Work agent ${agentId} cannot be resumed or started for merge preparation.`);
  const state = await spawnAgent({ issueId, workspace: workspacePath, role: 'work', prompt: rebaseMsg, startedBy: 'merge-strike' });
  return { recovered: true, agentId, detail: `Started fresh work agent ${state.id} and sent merge preparation request.` };
}

export interface RebaseEscalationResult {
  success: boolean;
  reason?: string;
  conflictFiles?: string[];
  newHead?: string;
  retryable?: boolean;
}

export async function rebaseWithAgentFallback(options: {
  issueId: string;
  workspacePath: string;
  branchName: string;
  targetBranch: string;
  agentId: string;
  rebaseMsg: string;
  allowFreshStart: boolean;
  /**
   * Hand the request only to an agent the liveness oracle confirms is running
   * now; never resume one that has exited or whose state cannot be told. A
   * finished strike sits idle at its prompt and still takes a PR update
   * request, but once its session has exited, resuming it would revive an
   * agent whose contract ended with the PR URL.
   */
  liveAgentOnly?: boolean;
  /**
   * #4066 review: an automatic merge's approved head. The server rebases
   * exactly that commit (`rebaseFeatureBranch` with `expectedHead`) and never
   * hands the rebase to the work agent: whatever the agent pushed would be
   * merged as `newHead` without a review.
   */
  expectedHead?: string;
  /**
   * PAN-5776: a manual merge's reviewed PR head, which the workspace was
   * checked to be at (`manualMergeStart`). The server rebases exactly that
   * commit in its own worktree and pushes only the result, so a commit the
   * work agent makes in the shared workspace meanwhile is never pushed. Unlike
   * `expectedHead`, a failed server rebase still goes to the work agent, but
   * only while the workspace is still at this head: the merge lands what the
   * agent pushes, so it must start from reviewed code. PAN-5780: the push must
   * also be this head rebased and nothing more (`agentPushRefusal`).
   */
  reviewedHead?: string;
  /** PAN-6735: the trusted git environment of a worktree of the issue's repository (`workspaceGitEnvFor`). */
  gitEnvFor?: GitEnvFor;
  setStatus: (update: MergeRunPatch) => void;
}): Promise<RebaseEscalationResult> {
  const { issueId, workspacePath, branchName, targetBranch, agentId, rebaseMsg, allowFreshStart, liveAgentOnly, expectedHead, reviewedHead, gitEnvFor, setStatus } = options;
  const pinnedHead = expectedHead ?? reviewedHead;
  let serverRebaseReason: string | undefined;
  let conflictFiles: string[] = [];
  let gitEnv: NodeJS.ProcessEnv | undefined;
  if (gitEnvFor && existsSync(workspacePath)) {
    try {
      gitEnv = await gitEnvFor(workspacePath);
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : String(error), conflictFiles: [], retryable: false };
    }
  }
  const inWorkspace = (timeout: number) => ({ cwd: workspacePath, encoding: 'utf-8' as const, timeout, ...(gitEnv ? { env: gitEnv } : {}) });

  if (existsSync(workspacePath)) {
    try {
      const result = await Effect.runPromise(rebaseFeatureBranch(
        workspacePath, branchName, targetBranch, issueId, { ...(pinnedHead ? { expectedHead: pinnedHead } : {}), ...(gitEnvFor ? { gitEnvFor } : {}) },
      ));
      console.log(`[merge] Server-side rebase completed for ${issueId}`);
      return { success: true, newHead: result.newHead };
    } catch (error: unknown) {
      const detail = error as { conflictedFiles?: unknown; message?: unknown; stderr?: unknown };
      conflictFiles = Array.isArray(detail.conflictedFiles)
        ? detail.conflictedFiles.filter((file): file is string => typeof file === 'string')
        : [];
      const message = (error instanceof Error ? error.message : typeof detail.message === 'string' ? detail.message : undefined)
        || (typeof detail.stderr === 'string' ? detail.stderr : undefined);
      serverRebaseReason = conflictFiles.length > 0
        ? `Rebase conflicts in: ${conflictFiles.join(', ')}`
        : message || 'Server-side rebase failed';
      if (!expectedHead) console.warn(`[merge] ${serverRebaseReason} — escalating to the work agent for ${issueId}`);
    }
  }

  // PAN-7128: only the operator rebases and pushes an operator-push branch, so the refusal (for example
  // "<branch> is N commit(s) behind origin/<base>. Rebase it and push it, then merge again.") goes to the
  // operator and the work agent is never asked to update and push it.
  const policyRefusal = operatorPushRefusal(issueId);
  if (policyRefusal) {
    const reason = serverRebaseReason ?? policyRefusal;
    console.log(`[merge] ${reason} (${issueId})`);
    return { success: false, reason, conflictFiles, retryable: false };
  }

  if (expectedHead) {
    const reason = `${serverRebaseReason ?? 'the workspace is missing'}; an automatic merge is rebased by the server only, `
      + 'so merge it by hand once the branch is up to date';
    console.log(`[merge] ${reason} (${issueId})`);
    return { success: false, reason, conflictFiles, retryable: false };
  }

  // PAN-5776: a conflict, fetch or push failure leaves the workspace at the
  // reviewed head. A workspace that moved off it (a commit made after the
  // start check) would have the agent push commits nobody reviewed.
  if (reviewedHead) {
    const head = (await execAsync('git rev-parse HEAD', inWorkspace(10000)).catch(() => ({ stdout: '' }))).stdout.trim();
    if (!sameKnownCommit(head, reviewedHead)) {
      const reason = `Cannot merge: the workspace HEAD moved to ${head ? head.slice(0, 12) : 'unknown'} from the reviewed PR head ${reviewedHead.slice(0, 12)} `
        + `during the merge, so the work agent would push commits nobody reviewed. ${WORKSPACE_REMEDY}`;
      console.log(`[merge] ${reason} (${issueId})`);
      return { success: false, reason, conflictFiles, retryable: false };
    }
  }

  // Positive evidence only: an indeterminate probe (a Herdr socket that does
  // not answer, a failed ps) is not "live", or the resume path below would
  // revive an exited strike.
  const verdict = liveAgentOnly ? await isAlive(agentId) : null;
  if (verdict && !verdict.alive) {
    const state = verdict.reason === 'runtime-indeterminate' ? 'cannot be confirmed running' : 'has exited';
    const agentReason = `${agentId} ${state}, so no agent can update ${branchName}; `
      + `update its pull request by hand or run \`pan strike ${issueId}\` again`;
    console.log(`[merge] ${agentReason} — not resuming it`);
    return {
      success: false,
      reason: serverRebaseReason ? `${serverRebaseReason}; ${agentReason}` : agentReason,
      conflictFiles,
      retryable: false,
    };
  }

  try {
    const preparation = await prepareWorkAgentForRebase({
      issueId, workspacePath, agentId, rebaseMsg, allowFreshStart, scopeNote: branchName, setStatus,
      deferFailureStatus: true,
    });
    if (!preparation.ok) throw new Error(preparation.error);
    const { stdout: headBefore } = await execAsync(
      `git rev-parse origin/${branchName} 2>/dev/null || echo NONE`,
      inWorkspace(10000)
    );
    const timeoutMs = 30 * 60 * 1000;
    const startTime = Date.now();
    let lastFetchAt = startTime;
    let newHead: string | null = null;
    let agentStopped = false;

    while (Date.now() - startTime < timeoutMs) {
      if (!agentStopped) await new Promise(resolve => setTimeout(resolve, 5000));
      try {
        // PAN-7396: the agent's own push moves this ref here at once. The fetch is for a push from elsewhere,
        // also one made just before the agent stopped.
        if (agentStopped || Date.now() - lastFetchAt >= REBASE_FETCH_INTERVAL_MS) {
          lastFetchAt = Date.now();
          await execAsync(`git fetch origin ${branchName}`, inWorkspace(15000));
        }
        const { stdout: headNow } = await execAsync(`git rev-parse origin/${branchName}`, inWorkspace(5000));
        if (headNow.trim() !== headBefore.trim()) {
          newHead = headNow.trim();
          console.log(`[merge] Work agent pushed rebased branch for ${issueId} (new HEAD: ${newHead.slice(0, 8)})`);
          break;
        }
      } catch { /* fetch failed, retry */ }
      if (agentStopped) break;
      // PAN-5652: the liveness oracle, never tmux has-session (false for every
      // Herdr agent). Only a confirmed death ends the wait; a probe that cannot
      // answer is not one.
      if (isConfirmedDead(await isAlive(agentId))) {
        console.log(`[merge] Work agent ${agentId} stopped during rebase`);
        agentStopped = true;
      }
    }

    // PAN-5780: the merge lands this push, so it must be the reviewed head rebased and nothing more.
    if (newHead) {
      const git: GitRun = args => execAsync(`git ${args}`, inWorkspace(30000));
      const refusal = reviewedHead
        ? await agentPushRefusal(git, { reviewedHead, newHead, targetBranch })
        : `Cannot merge: there is no reviewed head to compare the work agent's push ${newHead.slice(0, 12)} with; merge again`;
      if (!refusal) return { success: true, newHead };
      console.log(`[merge] ${refusal} (${issueId})`);
      return { success: false, reason: refusal, conflictFiles: [], retryable: false };
    }
    if (isConfirmedDead(await isAlive(agentId))) {
      const agentReason = `Work agent ${agentId} stopped before completing the rebase onto ${targetBranch}`;
      return {
        success: false,
        reason: serverRebaseReason ? `${serverRebaseReason}; ${agentReason}` : agentReason,
        conflictFiles,
        retryable: conflictFiles.length === 0,
      };
    }
    return {
      success: false,
      reason: `Work agent did not push the rebased branch within ${timeoutMs / 60000} minutes`,
      conflictFiles,
      retryable: conflictFiles.length === 0,
    };
  } catch (error: unknown) {
    const agentReason = error instanceof Error ? error.message : `Work agent ${agentId} could not be prepared for merge`;
    return {
      success: false,
      reason: serverRebaseReason ? `${serverRebaseReason}; ${agentReason}` : agentReason,
      conflictFiles,
      retryable: conflictFiles.length === 0,
    };
  }
}

import { emitActivityTts } from '../../../lib/activity-logger.js';
import { passingReason } from '../../../lib/cloister/merge-refusal.js';
import { MERGE_RETRY_MS, noteMergeRetry, noteMergeSettled } from '../../../lib/cloister/merge-retry.js';
import { BATCH_ROUTE_REASON } from '../../../lib/cloister/merge-route.js';
import {
  getActionableAutoMerge,
  getLatestAutoMerge,
  listActiveAutoMerges,
  listDuePendingAutoMerges,
  markBlocked,
  markFailed,
  markMerged,
  markMergeRefused,
  markMergeRetriesExhausted,
  requeueAtHead,
  requeueToPending,
  transitionToMerging,
  type PendingAutoMerge,
} from '../../../lib/overdeck/merge-sync.js';
import type { AutoMergeEligibility } from '../../../lib/cloister/auto-merge-eligibility.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { isShutdownDrainingSync } from '../../../lib/shutdown/drain-record.js';
import { CHECKS_WAIT_LIMIT_MS, CHECKS_WAIT_OVER, approvedAfterScheduling } from '../../../lib/cloister/auto-merge-config.js';
import { deftAutoMergeHold } from '../../../lib/deft/policy.js';
import { releaseAutoMergeHold } from '../../../lib/cloister/factory-release-store.js';
import { forgeUnfinished, forgetPrFacts, type MergeReadiness, type PrFacts } from '../../../lib/cloister/pr-facts.js';
import { checksWaitNote } from './merge-check-wait.js';
import { getMergeRun, setMergeRun } from './merge-queue-service.js';
import { knownRedMainHold, redMainHold, redMainRepairUnknown } from './red-main.js';
import { previewIssueMergeGate } from '../../../lib/cloister/preview-gate.js';
import { withGitHubEvent, type GitHubWork } from '../../../lib/github-quota/event.js';
import { decisionAnswer, decisionRead } from '../../../lib/github-state/decision-read.js';
import { createLookAgain } from '../../../lib/github-state/look-again.js';
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { automaticMergeEligibility, automaticMergeGate, routesToMergeSet, type AutomaticMergeOptions } from './merge-set-gate.js';

export const AUTO_MERGE_EXECUTOR_INTERVAL_MS = 30_000;

/**
 * Consecutive retryable merge failures before the circuit breaker trips.
 * PAN-3917: was `FAILED_MERGE_MAX_RETRIES` in the deleted `cloister/deacon-merge.ts`.
 */
export const FAILED_MERGE_MAX_RETRIES = 3;

/**
 * Retries consumed by the current executor process, per issue.
 *
 * This is the state of a retry loop this process is running, not a fact about
 * the issue — the forge cannot answer "how many times have we tried". It used
 * to live on the review-status record as `mergeRetryCount`; keeping it in
 * memory means a restart starts the budget over, which is the correct behavior
 * for a circuit breaker whose whole purpose is to stop a hot loop.
 *
 * PAN-5771: the budget belongs to one head. A count recorded against another
 * head reads as zero, and a merge clears it, so an old head's failures never
 * block a new head's first attempt.
 */
const mergeRetryCounts = new Map<string, { issueId: string; headSha: string | undefined; count: number }>();

function readMergeRetryCount(issueId: string, headSha?: string): number {
  const recorded = mergeRetryCounts.get(issueId.toUpperCase());
  return recorded && recorded.headSha === headSha ? recorded.count : 0;
}

function writeMergeRetryCount(issueId: string, count: number, headSha?: string): void {
  if (count === 0) mergeRetryCounts.delete(issueId.toUpperCase());
  else mergeRetryCounts.set(issueId.toUpperCase(), { issueId, headSha, count });
}

/**
 * PAN-5774: issues whose merge this executor saw deferred, keyed upper-cased,
 * holding the row's own issue id. A deferral consumes no retry budget, so
 * without this the end-of-tick sweep would never visit the run it left `queued`.
 */
const deferredMerges = new Map<string, string>();

/** Test seam: forget every retry budget and deferral. */
export function _resetMergeRetryCountsForTests(): void {
  mergeRetryCounts.clear();
  deferredMerges.clear();
  checkWaits.clear();
}

interface MergeResult {
  success: boolean;
  error?: string;
  message?: string;
  statusCode?: number;
  outcome?: string;
  retryable?: boolean;
  deferred?: boolean;
  /** PAN-4540: the merge gate inside `triggerMerge` refused; no merge ran. */
  refused?: boolean;
  /** PAN-7580: the pause before the next try, when it is not the usual minute. */
  retryAfterMs?: number;
  /** PAN-7238: the head the server pushed; the row waits for its checks there. */
  rebasedHead?: string;
}

/** What the executor reads of the gate's facts; the checks tell a wait from a refusal. */
type GateFacts = Pick<PrFacts, 'headSha'> & Partial<Pick<PrFacts, 'number' | 'approvedAtHead' | 'approvedAt' | 'open' | 'draft' | 'changesRequested' | 'checks' | 'pendingChecks' | 'mergeable' | 'error'>>;

export interface AutoMergeExecutorDeps {
  /** PAN-7580: the row waits for an answer of GitHub, and got one. */
  noteRetry?: typeof noteMergeRetry;
  noteAnswered?: typeof noteMergeSettled;
  now?: () => Date;
  /** PAN-5342: true while `pan shutdown` drains; the tick then does nothing. */
  isDraining?: () => boolean;
  listEntries?: () => PendingAutoMerge[];
  /** A strike row passes `preferBranch: strike/<id>` (PAN-4753 WI-6). */
  isEligible?: (issueId: string, options?: AutomaticMergeOptions) => Promise<AutoMergeEligibility>;
  /** PAN-4820: the Deft human-merge hold; `deftAutoMergeHold` by default. */
  deftHold?: (issueId: string) => Promise<string | null>;
  /** PAN-6518: the release hold of the issue's project; `releaseAutoMergeHold` by default. */
  releaseHold?: (issueId: string) => Promise<string | null>;
  /** The one merge gate (#4040); `automaticMergeGate` (the merge-set gate for a polyrepo issue, PAN-6070) by default. */
  mergeGate?: (issueId: string, options?: AutomaticMergeOptions) => Promise<MergeReadiness & { facts: GateFacts }>;
  /** PAN-7368: the issue merges as a merge set; `routesToMergeSet` by default. */
  isMergeSet?: (issueId: string, options: AutomaticMergeOptions) => boolean;
  hasPendingDeploy?: () => Promise<boolean>;
  transition?: (id: number) => boolean;
  markBlocked?: (id: number, reason: string) => boolean;
  /** PAN-4540: a `merging` row whose merge the gate inside triggerMerge refused. */
  markRefused?: (id: number, reason: string) => boolean;
  markMergeRetriesExhausted?: (id: number, reason: string) => boolean;
  markMerged?: (id: number) => boolean;
  markFailed?: (id: number, reason: string) => boolean;
  requeueToPending?: (id: number, nextScheduledMergeAt: string) => boolean;
  /** PAN-7238: requeue bound to the head the server pushed. */
  requeueAtHead?: (id: number, nextScheduledMergeAt: string, headSha: string) => boolean;
  /** PAN-7389: drops the cached PR facts of an issue whose head the server pushed; `forgetPrFacts` by default. */
  forgetFacts?: (issueId: string) => void;
  /** PAN-7272: why no automatic merge of this PR may start now, or null; `redMainHold` by default. */
  redMainHold?: (issueId: string, prNumber: number | null | undefined) => Promise<string | null>;
  /** PAN-7272: the red-main patrol has not looked at the project since the start; `redMainRepairUnknown` by default. */
  redMainRepairUnknown?: (issueId: string) => boolean;
  /** PAN-7238: shows what a waiting row waits for on its merge run. */
  noteWait?: (issueId: string, note: string) => void;
  /** PAN-7272: shows the hold; the row has no merge run yet. */
  noteHold?: (issueId: string, note: string) => void;
  mergeIssue?: (issueId: string, headSha: string, kind: PendingAutoMerge['kind']) => Promise<MergeResult>;
  /**
   * #3983: the tracker's live answer for the issue; null when no tracker
   * answered. `readIssueFromTracker` by default.
   */
  readTrackerIssue?: (issueId: string) => Promise<{ open: boolean } | null>;
  /** The cached tracker row, consulted when the live read gets no answer. */
  cachedTrackerIssue?: (issueId: string) => Promise<{ open: boolean } | null> | { open: boolean } | null;
  getMergeRetryCount?: (issueId: string, headSha?: string) => number;
  setMergeRetryCount?: (issueId: string, count: number, headSha?: string) => void;
  announceFailure?: (issueId: string, reason: string) => void;
  /** PAN-5771: the issue's newest auto-merge row, any status (the end-of-tick sweep). */
  latestEntry?: (issueId: string) => PendingAutoMerge | null;
  /** PAN-5771: end a merge run this executor left `queued` once its row ended. */
  endQueuedRun?: (issueId: string, end: { failed: string; rearmed?: boolean } | { cleared: true }) => Promise<boolean> | boolean;
  log?: (message: string) => void;
}

const REQUEUE_BACKOFF_MS = 60_000;

/** Since when a due row waits for the checks of its head, by row id. In memory: a restart starts it again. */
const checkWaits = new Map<number, { headSha: string; since: number }>();

/** Step `validating-pr`: `queued` is the manual queue's, and `endQueuedMergeRun` leaves it alone. */
function defaultNoteHold(issueId: string, note: string): void {
  // The operator may have started this merge, or cancelled the row, while the hold was read.
  const phase = getMergeRun(issueId)?.phase;
  if (phase === 'merging' || phase === 'verifying' || getActionableAutoMerge(issueId)?.status !== 'pending') return;
  setMergeRun(issueId, { phase: 'queued', step: 'validating-pr', notes: note });
}

function defaultNoteWait(issueId: string, note: string): void {
  if (getMergeRun(issueId)?.phase === 'queued') setMergeRun(issueId, { notes: note });
}

let timer: ReturnType<typeof setInterval> | null = null;
let activeTick: Promise<void> | null = null;

/** True when two SHAs (full or abbreviated) name the same commit. */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

async function defaultReadTrackerIssue(issueId: string): Promise<{ open: boolean } | null> {
  const { readIssueFromTracker } = await import('./derived-issue-state.js');
  return readIssueFromTracker(issueId);
}

async function defaultCachedTrackerIssue(issueId: string): Promise<{ open: boolean } | null> {
  try {
    const { getSharedIssueService } = await import('./issue-service-singleton.js');
    return getSharedIssueService().getTrackerIssue(issueId);
  } catch {
    return null;
  }
}

/** True when the tracker (live, else cached) says the issue is closed. */
async function trackerIssueClosed(
  issueId: string,
  deps: AutoMergeExecutorDeps,
  log: (message: string) => void,
): Promise<boolean> {
  let live: { open: boolean } | null = null;
  try {
    live = await (deps.readTrackerIssue ?? defaultReadTrackerIssue)(issueId);
  } catch (error) {
    log(`[auto-merge] live tracker read for ${issueId} failed: ${errorMessage(error)}`);
  }
  if (live) return !live.open;
  return (await (deps.cachedTrackerIssue ?? defaultCachedTrackerIssue)(issueId))?.open === false;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function failureReason(result: MergeResult): string {
  return result.error ?? result.message ?? `merge returned status ${result.statusCode ?? 'unknown'}`;
}

async function defaultMergeIssue(issueId: string, headSha: string, kind: PendingAutoMerge['kind']): Promise<MergeResult> {
  const { triggerMerge } = await import('../routes/workspaces/merge-ops.js');
  if (kind === 'strike') {
    // PAN-4753 WI-6: an automatic strike merge, pinned to the approved head;
    // `expectedHeadSha` keeps the head-approval rule (PAN-4750).
    const { buildStrikeMergeRequest } = await import('./strike-merge.js');
    const built = await buildStrikeMergeRequest(issueId, { expectedHeadSha: headSha });
    // 404: no strike workspace, nothing ran (blocked, re-armable). 409: the
    // fetch of the strike branch failed, which is usually transient: retry it
    // under the circuit breaker instead of failing the head for good.
    if (!built.ok) {
      return built.status === 404
        ? { success: false, error: built.error, statusCode: 404, refused: true }
        : { success: false, error: built.error, statusCode: built.status, retryable: true };
    }
    return triggerMerge(issueId, built.request);
  }
  // #3983: pin the merge to the head this row was scheduled for.
  return triggerMerge(issueId, { kind: 'normal', expectedHeadSha: headSha });
}

/** PAN-4753 R5: due strike rows first, then by due time and id (as `listDuePendingAutoMerges` sorts). */
function dueOrder(a: PendingAutoMerge, b: PendingAutoMerge): number {
  return Number(b.kind === 'strike') - Number(a.kind === 'strike')
    || a.scheduledMergeAt.localeCompare(b.scheduledMergeAt) || a.id - b.id;
}

async function defaultEndQueuedRun(issueId: string, end: { failed: string; rearmed?: boolean } | { cleared: true }): Promise<boolean> {
  const { endQueuedMergeRun } = await import('../routes/workspaces/merge-ops.js');
  return endQueuedMergeRun(issueId, end);
}

/**
 * PAN-5771: the one exit point for merge runs this executor left `queued`.
 *
 * A retryable merge stop leaves the issue's merge run `queued` and its retry
 * count above zero while the row waits for the next attempt. A deferred one
 * (PAN-5774: the head moved during post-rebase verification) leaves it
 * `queued` too, recorded in `deferredMerges`. Every way the row
 * can end — blocked (eligibility, a Deft hold, the gate, a moved head, a closed
 * issue), refused, failed, retries exhausted, or cancelled by the operator
 * between ticks — leaves that run behind. After every tick, each such issue
 * whose newest row is no longer `pending` or `merging` gets its run ended:
 * `failed` with the row's reason for a blocked or failed row, `cleared` for a
 * cancel (an operator choice, not a failure) or a missing row. Its retry count
 * goes too.
 */
async function settleEndedRuns(deps: AutoMergeExecutorDeps): Promise<void> {
  const log = deps.log ?? console.log;
  // The row's own issue id (as stored) is what the row lookup matches.
  const waiting = new Map(deferredMerges);
  for (const [key, { issueId }] of mergeRetryCounts) waiting.set(key, issueId);
  for (const [key, issueId] of waiting) {
    try {
      const latest = (deps.latestEntry ?? getLatestAutoMerge)(issueId);
      if (latest && (latest.status === 'pending' || latest.status === 'merging')) continue;
      mergeRetryCounts.delete(key);
      deferredMerges.delete(key);
      const end = latest && (latest.status === 'blocked' || latest.status === 'failed')
        // A blocked row is armed again once the gate passes, so nobody has to act on it (PAN-7580).
        ? { failed: latest.failureReason ?? `Auto-merge for ${issueId} ${latest.status}`, ...(latest.status === 'blocked' ? { rearmed: true } : {}) }
        : { cleared: true as const };
      if (await (deps.endQueuedRun ?? defaultEndQueuedRun)(issueId, end)) {
        log(`[auto-merge] ended the queued merge run for ${issueId}: its auto-merge row is ${latest?.status ?? 'gone'}`);
      }
    } catch (error) {
      log(`[auto-merge] could not settle the merge run for ${issueId}: ${errorMessage(error)}`);
    }
  }
}

function defaultAnnounceFailure(issueId: string, reason: string): void {
  emitActivityTts({
    utterance: `${issueId} auto-merge failed: ${reason}`,
    priority: 1,
    issueId,
    source: 'dashboard',
    eventType: 'auto-merge-failed',
  });
}

export async function tickAutoMergeExecutor(deps: AutoMergeExecutorDeps = {}): Promise<void> {
  if ((deps.isDraining ?? isShutdownDrainingSync)()) return; // PAN-5342
  try {
    await processDueEntries(deps);
  } finally {
    await settleEndedRuns(deps);
  }
}

/** PAN-4753 WI-6: a strike row is read, gated and judged on its own branch. */
function gateOptions(entry: PendingAutoMerge): AutomaticMergeOptions {
  return { ...(entry.kind === 'strike' ? { preferBranch: `strike/${entry.issueId.toLowerCase()}` } : {}), whileChecksRun: true };
}

function headMoved(entry: PendingAutoMerge, facts: GateFacts): boolean {
  return Boolean(entry.headSha && facts.headSha && !sameCommit(entry.headSha, facts.headSha));
}

/**
 * The gate's answer for a row. The cached facts may still name the head before
 * the one the merge door has just pushed and bound the row to (PAN-7238), so
 * another head than the row's is believed only from an uncached read.
 */
async function askGate(deps: AutoMergeExecutorDeps, entry: PendingAutoMerge, options: AutomaticMergeOptions) {
  const gate = deps.mergeGate ?? automaticMergeGate;
  const answer = await gate(entry.issueId, options);
  return headMoved(entry, answer.facts) ? gate(entry.issueId, { ...options, fresh: true }) : answer;
}

/**
 * PAN-7396: the gate over what the local state knows, for a look. Undefined when there is none: then every look asks the
 * forge. In the pulse lane: a merge waits for it, and it reads once per change of the PR, so low-data mode lets it through.
 */
function lookGate(deps: AutoMergeExecutorDeps): NonNullable<AutoMergeExecutorDeps['mergeGate']> | undefined {
  if (deps.mergeGate || !gitHubLocalState()) return undefined;
  return (issueId, options) => withNetworkLane('pulse', () => automaticMergeGate(issueId, options, { singlePrGate: previewIssueMergeGate }));
}

const waitingMergeSets = createLookAgain(2 * 60_000);

/** PAN-7396: GitHub gave no answer about a due row. That is no refusal: the row keeps its place, and says why it waits. */
function waitForAnswer(deps: AutoMergeExecutorDeps, entry: PendingAutoMerge, now: () => Date): void {
  deferredMerges.set(entry.issueId.toUpperCase(), entry.issueId);
  (deps.noteHold ?? defaultNoteHold)(entry.issueId, 'waits because GitHub does not answer');
  // PAN-7580: a person hears of it after 45 minutes.
  (deps.noteRetry ?? noteMergeRetry)(entry.issueId, { passing: 'no-answer', reason: 'GitHub does not answer', head: entry.headSha, where: 'gate' }, now().getTime());
}

/** PAN-7580: a reason that passes by itself does not end the row. Returns whether it is one. */
function tryAgainLater(deps: AutoMergeExecutorDeps, entry: PendingAutoMerge, reason: string, nowDate: Date): boolean {
  const passing = passingReason(reason);
  if (!passing) return false;
  deferredMerges.set(entry.issueId.toUpperCase(), entry.issueId);
  (deps.requeueToPending ?? requeueToPending)(entry.id, new Date(nowDate.getTime() + MERGE_RETRY_MS).toISOString());
  (deps.noteRetry ?? noteMergeRetry)(entry.issueId, { passing, reason, head: entry.headSha, where: 'gate' }, nowDate.getTime());
  return true;
}

/**
 * PAN-7396: a due row that still waits, by what is known already: for checks it
 * was seen waiting for, or for a red main that nothing moved since. It stays
 * where it is without a forge read. Anything else is asked from the forge.
 */
async function stillWaits(deps: AutoMergeExecutorDeps, entry: PendingAutoMerge, now: () => Date): Promise<boolean> {
  const options = gateOptions(entry);
  const look = lookGate(deps);
  if (!look) return false;
  if ((deps.isMergeSet ?? routesToMergeSet)(entry.issueId, options)) {
    // Its gate reads every member, so a merge set that was seen waiting is not asked at every tick.
    const waits = checkWaits.has(entry.id) || deferredMerges.has(entry.issueId.toUpperCase());
    if (waits && !waitingMergeSets.due(String(entry.id))) return true;
    waitingMergeSets.looked(String(entry.id));
    return false;
  }
  const { ready, facts } = await look(entry.issueId, options);
  if (facts.error || windowRestart(entry, facts, now())) return false;
  if (!ready) {
    const wait = checkWaits.get(entry.id);
    if (facts.approvedAtHead === false || !forgeUnfinished(facts) || !wait || wait.headSha !== entry.headSha || now().getTime() - wait.since >= CHECKS_WAIT_LIMIT_MS) return false;
    (deps.noteWait ?? defaultNoteWait)(entry.issueId, checksWaitNote(facts.number, facts));
    return true;
  }
  const held = deps.redMainHold ? null : await knownRedMainHold(entry.issueId, facts.number);
  if (!held) return false;
  deferredMerges.set(entry.issueId.toUpperCase(), entry.issueId);
  (deps.noteHold ?? defaultNoteHold)(entry.issueId, held);
  return true;
}

/**
 * Why the row's 5 minutes no longer count, or null. A new head (#3983) and an
 * approval that was withdrawn and given again (PAN-7368) each get a window of
 * their own: blocking the row lets the scheduler arm a new one.
 */
function windowRestart(entry: PendingAutoMerge, facts: GateFacts, now: Date): string | null {
  if (headMoved(entry, facts)) {
    return `${entry.issueId} PR head moved from ${entry.headSha!.slice(0, 12)} to ${facts.headSha!.slice(0, 12)} since the auto-merge was scheduled`;
  }
  if (approvedAfterScheduling(facts.approvedAt, entry, now.getTime())) {
    return `${entry.issueId} was approved again at ${facts.approvedAt}, after the auto-merge was scheduled`;
  }
  return null;
}

const mergeOf = (entry: PendingAutoMerge): GitHubWork => ({ kind: 'merge', subject: entry.issueId.toUpperCase() });

/**
 * PAN-7368: a row inside its window is checked too, so that the dashboard shows
 * at once when it will not merge. Only what the forge clearly says ends it: a
 * failed read changes nothing before the row is due. A merge set is left to
 * the due tick: its gate reads every member and git, and its window starts at green.
 */
async function endBrokenWindows(deps: AutoMergeExecutorDeps, entries: readonly PendingAutoMerge[], now: () => Date): Promise<void> {
  const log = deps.log ?? console.log;
  for (const entry of entries) {
    try {
      const options = gateOptions(entry);
      if ((deps.isMergeSet ?? routesToMergeSet)(entry.issueId, options)) continue;
      const judge = ({ ready, reason, facts }: MergeReadiness & { facts: GateFacts }): string | null => {
        const refused = !ready && !facts.error && (facts.approvedAtHead === false || facts.changesRequested || facts.draft
          || facts.checks === 'red' || facts.mergeable === false);
        return windowRestart(entry, facts, now()) ?? (refused ? `${entry.issueId} is not ready to merge: ${reason ?? 'the merge gate refused it'}` : null);
      };
      const look = lookGate(deps);
      let ended = judge(await (look ? look(entry.issueId, options) : askGate(deps, entry, options)));
      // PAN-7396: the local state finds it, the forge itself ends it.
      if (ended && look) ended = judge(await decisionRead(mergeOf(entry), () => askGate(deps, entry, { ...options, fresh: true })));
      if (ended) (deps.markBlocked ?? markBlocked)(entry.id, ended);
    } catch (error) {
      log(`[auto-merge] could not check ${entry.issueId} inside its window: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function processDueEntries(deps: AutoMergeExecutorDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const nowDate = now();
  const injected = deps.listEntries?.();
  await endBrokenWindows(deps, (injected ?? listActiveAutoMerges())
    .filter((entry) => entry.status === 'pending' && entry.headSha && Date.parse(entry.scheduledMergeAt) > nowDate.getTime()), now);
  const entries = injected
    ? injected
      .filter((entry) => entry.status === 'pending' && Date.parse(entry.scheduledMergeAt) <= nowDate.getTime())
      .sort(dueOrder)
    : listDuePendingAutoMerges(nowDate.toISOString());

  if (entries.length === 0) return;

  // PAN-4753 D4: the merge train switch no longer pauses this executor — off
  // means every ready PR merges on its own. `OVERDECK_DISABLE_AUTO_MERGE=1`
  // (checked in startAutoMergeExecutor) is the switch that stops every merge.
  const log = deps.log ?? console.log;
  // PAN-3917 D1: there is no deploy queue to defer to — the post-merge deploy
  // patrol and its pending-deploy file are gone.
  if (deps.hasPendingDeploy && await deps.hasPendingDeploy()) {
    log(`[auto-merge] deploy in progress, deferring ${entries.length} merge(s) before preparation`);
    return;
  }

  // PAN-7520: a due row is one piece of work, from its first live read to the end of its merge.
  for (const entry of entries) await withGitHubEvent('merge', entry.issueId.toUpperCase(), () => processDueEntry(deps, entry, now, nowDate, log));
}

async function processDueEntry(
  deps: AutoMergeExecutorDeps, entry: PendingAutoMerge, now: () => Date, nowDate: Date, log: (message: string) => void,
): Promise<void> {
  // #4066 review: an automatic merge is bound to the head it was scheduled
  // for. A row without one (written before heads were recorded) cannot be
  // pinned, so it never merges; the operator re-schedules it.
  if (!entry.headSha) {
    if (!(deps.markBlocked ?? markBlocked)(entry.id, `${entry.issueId} auto-merge has no scheduled PR head to pin; re-schedule it`)) {
      log(`[auto-merge] lost block race for ${entry.issueId} (#${entry.id}), skipping`);
    }
    return;
  }

  if (await stillWaits(deps, entry, now)) return;

  // PAN-4753 WI-6: a strike row is read, gated and judged on its own branch.
  // PAN-7368: `whileChecksRun`, or a row that waits for its checks is refused here before it can wait below.
  const options = gateOptions(entry);
  const eligibility = await decisionAnswer(mergeOf(entry), () => (deps.isEligible ?? automaticMergeEligibility)(entry.issueId, options), (answer) => !answer.eligible);
  if (!eligibility) {
    waitForAnswer(deps, entry, now);
    return;
  }
  if (!eligibility.eligible) {
    // PAN-7272: right after a start nobody knows yet whether it repairs a red main, and a blocked row waits a second cooldown.
    if (eligibility.reason === BATCH_ROUTE_REASON && (deps.redMainRepairUnknown ?? redMainRepairUnknown)(entry.issueId)) return;
    if (!(deps.markBlocked ?? markBlocked)(entry.id, eligibility.reason)) {
      log(`[auto-merge] lost block race for ${entry.issueId} (#${entry.id}), skipping`);
    }
    return;
  }

  // PAN-4820: a Deft issue whose policy requires a human merge is never merged automatically.
  const hold = await (deps.deftHold ?? deftAutoMergeHold)(entry.issueId);
  if (hold) {
    if (!(deps.markBlocked ?? markBlocked)(entry.id, hold)) {
      log(`[auto-merge] lost block race for ${entry.issueId} (#${entry.id}), skipping`);
    }
    return;
  }

  // PAN-6518: a failed release holds automatic promotion; the row stays pending and retries next tick.
  const releaseHold = await (deps.releaseHold ?? releaseAutoMergeHold)(entry.issueId);
  if (releaseHold) {
    log(`[auto-merge] ${entry.issueId} waits: ${releaseHold}`);
    return;
  }

  // FR-9/D3: the merge gate is the forge — approvals (a forge review or a
  // trusted verdict marker), green checks, and mergeability (#4040, #3983).
  // Re-read on every tick, because a push or a failing check between
  // scheduling and the cooldown expiring must stop the merge.
  const gate = await decisionAnswer(mergeOf(entry), () => askGate(deps, entry, options), (answer) => !answer.ready);
  if (!gate) {
    waitForAnswer(deps, entry, now);
    return;
  }
  (deps.noteAnswered ?? noteMergeSettled)(entry.issueId, 'gate');
  const gateFacts: GateFacts = gate.facts;
  // The current time: an earlier merge of this tick can take minutes, and an approval given meanwhile is not in the future.
  const restart = windowRestart(entry, gateFacts, now());
  let waitedOut = false;
  if (!gate.ready && !restart && gateFacts.approvedAtHead !== false && forgeUnfinished(gateFacts)) {
    const wait = checkWaits.get(entry.id);
    const since = wait?.headSha === entry.headSha ? wait.since : nowDate.getTime();
    if (nowDate.getTime() - since < CHECKS_WAIT_LIMIT_MS) {
      checkWaits.set(entry.id, { headSha: entry.headSha, since });
      (deps.noteWait ?? defaultNoteWait)(entry.issueId, checksWaitNote(gateFacts.number, gateFacts));
      return;
    }
    waitedOut = true;
  }
  checkWaits.delete(entry.id);
  if (!gate.ready || restart) {
    const reason = restart ?? `${entry.issueId} ${waitedOut ? CHECKS_WAIT_OVER : 'is not ready to merge'}: ${gate.reason ?? 'the merge gate refused it'}`;
    if (!(deps.markBlocked ?? markBlocked)(entry.id, reason)) {
      log(`[auto-merge] lost block race for ${entry.issueId} (#${entry.id}), skipping`);
    }
    return;
  }

  // PAN-7272: the row keeps its place and its head, and merges once main is green.
  const redHold = await (deps.redMainHold ?? redMainHold)(entry.issueId, gateFacts.number);
  if (redHold) {
    deferredMerges.set(entry.issueId.toUpperCase(), entry.issueId);
    (deps.noteHold ?? defaultNoteHold)(entry.issueId, redHold);
    return;
  }

  // #3983: the merge gate never reads the tracker. A closed issue is not
  // merged: ask the tracker itself, falling back to the cached row.
  if (await trackerIssueClosed(entry.issueId, deps, log)) {
    if (!(deps.markBlocked ?? markBlocked)(entry.id, `${entry.issueId} is closed in the tracker`)) {
      log(`[auto-merge] lost block race for ${entry.issueId} (#${entry.id}), skipping`);
    }
    return;
  }

  if (!(deps.transition ?? transitionToMerging)(entry.id)) {
    log(`[auto-merge] lost transition race for ${entry.issueId} (#${entry.id}), skipping`);
    return;
  }

  try {
    const result = await (deps.mergeIssue ?? defaultMergeIssue)(entry.issueId, entry.headSha, entry.kind);
    if (result.success) {
      if (result.outcome === 'merged') {
        (deps.markMerged ?? markMerged)(entry.id);
        (deps.setMergeRetryCount ?? writeMergeRetryCount)(entry.issueId, 0, entry.headSha);
      } else {
        // Reviewer P1: triggerMerge() returns success=true with outcome='queued'
        // when another merge is already in progress. The row was just transitioned
        // to 'merging'; without recovery it stays there forever (cancel breaks, no
        // completion record). Revert to 'pending' with a short backoff so the next
        // tick re-evaluates eligibility and retries.
        const retryAt = new Date(nowDate.getTime() + REQUEUE_BACKOFF_MS).toISOString();
        const requeued = (deps.requeueToPending ?? requeueToPending)(entry.id, retryAt);
        if (requeued) {
          log(`[auto-merge] merge for ${entry.issueId} accepted as ${result.outcome ?? 'queued'}; requeued for ${retryAt}`);
        } else {
          log(`[auto-merge] failed to requeue ${entry.issueId} (#${entry.id}) after non-terminal status ${result.outcome ?? 'queued'}`);
        }
      }
      return;
    }

    const reason = failureReason(result);
    // PAN-7580: the gate inside the merge got no answer. That is no refusal.
    if (result.refused && tryAgainLater(deps, entry, reason, nowDate)) return;
    // PAN-4540: `failed` means a merge command ran and failed, and a failed
    // row is never re-armed at the same head. A gate refusal inside
    // triggerMerge ran nothing, so it is `blocked`, which the scheduler
    // re-arms once the gate passes again.
    if (result.refused) {
      if (!(deps.markRefused ?? markMergeRefused)(entry.id, `${entry.issueId} is not ready to merge: ${reason}`)) {
        log(`[auto-merge] lost block race for refused merge of ${entry.issueId} (#${entry.id}), skipping`);
      }
      return;
    }
    if (result.deferred) {
      deferredMerges.set(entry.issueId.toUpperCase(), entry.issueId);
      const retryAt = new Date(nowDate.getTime() + (result.retryAfterMs ?? REQUEUE_BACKOFF_MS)).toISOString();
      const requeued = result.rebasedHead
        ? (deps.requeueAtHead ?? requeueAtHead)(entry.id, retryAt, result.rebasedHead)
        : (deps.requeueToPending ?? requeueToPending)(entry.id, retryAt);
      // The facts from before the push name the old head, and the eligibility would refuse it.
      if (result.rebasedHead) (deps.forgetFacts ?? forgetPrFacts)(entry.issueId);
      log(requeued
        ? `[auto-merge] merge deferred for ${entry.issueId}; requeued without consuming retry budget for ${retryAt}`
        : `[auto-merge] failed to requeue deferred merge for ${entry.issueId} (#${entry.id})`);
      return;
    }
    if (result.retryable) {
      const retryCount = (deps.getMergeRetryCount ?? readMergeRetryCount)(entry.issueId, entry.headSha);
      if (retryCount >= FAILED_MERGE_MAX_RETRIES) {
        const blockedReason = `Auto-merge for ${entry.issueId} blocked: ${reason} (retried ${retryCount} times — fix the underlying cause and re-schedule)`;
        const blocked = (deps.markMergeRetriesExhausted ?? markMergeRetriesExhausted)(entry.id, blockedReason);
        if (blocked) {
          (deps.announceFailure ?? defaultAnnounceFailure)(entry.issueId, blockedReason);
        } else {
          log(`[auto-merge] lost circuit-breaker block race for ${entry.issueId} (#${entry.id}), skipping announcement`);
        }
      } else {
        const nextRetryCount = retryCount + 1;
        (deps.setMergeRetryCount ?? writeMergeRetryCount)(entry.issueId, nextRetryCount, entry.headSha);
        const retryAt = new Date(nowDate.getTime() + REQUEUE_BACKOFF_MS).toISOString();
        const requeued = (deps.requeueToPending ?? requeueToPending)(entry.id, retryAt);
        log(requeued
          ? `[auto-merge] retryable merge failure for ${entry.issueId}; requeued attempt ${nextRetryCount}/${FAILED_MERGE_MAX_RETRIES} for ${retryAt}`
          : `[auto-merge] failed to requeue retryable merge for ${entry.issueId} (#${entry.id})`);
      }
      return;
    }
    (deps.markFailed ?? markFailed)(entry.id, reason);
    (deps.announceFailure ?? defaultAnnounceFailure)(entry.issueId, reason);
  } catch (error) {
    const reason = errorMessage(error);
    if (tryAgainLater(deps, entry, reason, nowDate)) return;
    (deps.markFailed ?? markFailed)(entry.id, reason);
    (deps.announceFailure ?? defaultAnnounceFailure)(entry.issueId, reason);
  }
}

function runTick(deps: AutoMergeExecutorDeps): void {
  if (activeTick) {
    (deps.log ?? console.log)('[auto-merge] previous tick still running, skipping tick');
    return;
  }

  activeTick = tickAutoMergeExecutor(deps).catch((error) => {
    console.warn('[auto-merge] tick failed:', error);
  }).finally(() => {
    activeTick = null;
  });
}

export function startAutoMergeExecutor(deps: AutoMergeExecutorDeps = {}): boolean {
  if (process.env.OVERDECK_DISABLE_AUTO_MERGE === '1') return false;
  // fix10: a peer dashboard shares the primary's database and forge. It must
  // not merge, and must not start the post-merge work a merge sets off.
  if (isPeerDashboardProcess()) return false;
  if (timer) return false;

  timer = setInterval(() => runTick(deps), AUTO_MERGE_EXECUTOR_INTERVAL_MS);
  return true;
}

export function stopAutoMergeExecutor(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

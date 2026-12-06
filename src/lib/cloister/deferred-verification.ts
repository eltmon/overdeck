/**
 * PAN-5760: a verification that could not run.
 *
 * A required gate whose container is down (`infraUnavailable`, PAN-2461) says
 * nothing about the code. The runner journals `verification.deferred` instead
 * of `verification.failed`, so readers can tell "the stack was down" from
 * "the work agent owes rework". deacon-lite re-requests a deferred review-door
 * verification (`recoverStalledReviews`); the runner restores a reclaimed
 * stack at the start of every run (PAN-5623).
 *
 * The retry is bounded. The third consecutive review-door deferral at the same
 * PR head means the stack will not start, and deacon-lite stops re-requesting.
 * A new PR head, or any verification that reaches a verdict, starts the count
 * over.
 *
 * PAN-5762: the runner only journals. It runs in the detached verification
 * worker, which has no activity store, so anything it announced was dropped.
 * deacon-lite (`surfaceVerificationDeferrals`, in
 * deferred-verification-patrol.ts) reads the journal every tick and does the
 * telling: one activity entry per deferral, and at the cap a
 * `verification.deferral-escalated` journal entry plus a needs-you activity
 * entry. The same entry records a retry the review route keeps refusing.
 * Derived attention, the Flywheel board and phone push all read the
 * escalation from the journal through `verificationDeferralNeedsYou`.
 */
// Type-only at load: the Flywheel board (pure, no I/O) imports the counter.
import type { PipelineJournalEntry } from './pipeline-journal.js';

/** Consecutive deferrals at one head before retries stop and the operator is told. */
export const VERIFICATION_DEFERRAL_CAP = 3;

/**
 * The verification source whose deferral deacon-lite never retries. The merge
 * door reports a deferral as a failed merge (see the runner), and a review
 * request is the wrong door for a merge that is already approved.
 */
export const MERGE_VERIFY_SOURCE = 'merge-verify';

const VERIFICATION_OUTCOMES: ReadonlySet<string> = new Set([
  'verification.passed',
  'verification.failed',
  'verification.deferred',
]);

/**
 * How many `verification.deferred` entries end the journal's verification
 * history, all at the head of the newest one. Only verification outcomes
 * count: the `review.requested`, `verification.started` and `stack.*` entries
 * of each retry sit between the deferrals and do not break the run. A pass, a
 * failure, or a deferral at another head ends it. Merge-door deferrals are
 * skipped: deacon-lite never retries them, so they are not part of the run.
 */
export function consecutiveVerificationDeferrals(entries: readonly PipelineJournalEntry[]): number {
  let count = 0;
  let head: unknown;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!VERIFICATION_OUTCOMES.has(entry.type)) continue;
    if (entry.type !== 'verification.deferred') break;
    if (entry.source === MERGE_VERIFY_SOURCE) continue;
    const entryHead = entry.data?.['head'];
    if (count === 0) head = entryHead;
    else if (entryHead !== head) break;
    count += 1;
  }
  return count;
}

export interface VerificationDeferralInput {
  readonly issueId: string;
  readonly workspacePath: string;
  /** The runner's log prefix: `request-review`, `review` or `merge-verify`. */
  readonly source: string;
  readonly failedCheck: string;
  readonly reason: string;
  /** The PR head identity (`readPrHeadIdentity`), never the workspace head. */
  readonly head: string | undefined;
  /**
   * PAN-5950: whether this run rebuilds the stack after journaling the
   * deferral. Journaled before the rebuild starts, so it is the decision, not
   * the outcome. Absent on entries written before PAN-5950, which always rebuilt.
   */
  readonly stackRebuild?: StackRebuildDecision;
}

/** PAN-5950: `rebuilding` when the gate found its stack broken, `not-needed` otherwise. */
export type StackRebuildDecision = 'rebuilding' | 'not-needed';

/** PAN-5950: the operator's fix for a stack an automatic rebuild (which keeps volumes) cannot repair. */
export function wipeVolumesHint(issueId: string): string {
  return `If a damaged volume keeps the stack from starting, \`pan workspace rebuild ${issueId} --wipe-volumes\` rebuilds it clean; `
    + "that deletes the workspace's volumes, including its database data.";
}

/**
 * Journal one deferral and return the consecutive count, this deferral
 * included. Never throws. It tells no one: the worker that calls it has no
 * activity store (PAN-5762), so deacon-lite announces it from the journal.
 */
export async function recordVerificationDeferral(input: VerificationDeferralInput): Promise<number> {
  const issueId = input.issueId.toUpperCase();
  const { appendPipelineEntry, readPipelineJournal } = await import('./pipeline-journal.js');
  appendPipelineEntry(input.workspacePath, {
    type: 'verification.deferred',
    issueId,
    source: input.source,
    data: {
      failedCheck: input.failedCheck,
      reason: input.reason,
      ...(input.head ? { head: input.head } : {}),
      ...(input.stackRebuild ? { stackRebuild: input.stackRebuild } : {}),
    },
  });
  return consecutiveVerificationDeferrals(readPipelineJournal(input.workspacePath));
}

/**
 * Why deacon-lite should re-request a deferred verification, or null when it
 * must not: the deferral came from the merge door, or the cap is reached. The
 * caller applies the usual age, pause, live-reviewer and cooldown checks.
 */
export function deferredVerificationRetryReason(entries: readonly PipelineJournalEntry[], last: PipelineJournalEntry): string | null {
  if (last.type !== 'verification.deferred' || last.source === MERGE_VERIFY_SOURCE) return null;
  const count = consecutiveVerificationDeferrals(entries);
  if (count >= VERIFICATION_DEFERRAL_CAP) return null;
  const failedCheck = typeof last.data?.['failedCheck'] === 'string' ? last.data['failedCheck'] : 'a gate';
  return `verification could not run (${failedCheck}: its container was not running); retrying (deferral ${count}/${VERIFICATION_DEFERRAL_CAP})`;
}

// ─── PAN-5762: the open deferral and its escalation ─────────────────────────

/**
 * Entries that end an open deferral. A newer verification run (started,
 * passed, failed or deferred) replaces it; an operator abort ends its retries
 * (deacon-lite never recovers an aborted review). Stack housekeeping and the
 * retry's own `review.requested` do not.
 */
const DEFERRAL_SUPERSEDERS: ReadonlySet<string> = new Set([
  'verification.started',
  'verification.passed',
  'verification.failed',
  'verification.deferred',
  'review.aborted',
]);

/** Why deacon-lite told the operator: the cap, or a retry the review route kept refusing. */
export type VerificationDeferralEscalationCause = 'cap' | 'retry-refused';

export interface OpenVerificationDeferral {
  /** The newest `verification.deferred` entry; nothing has superseded it. */
  readonly deferral: PipelineJournalEntry;
  /** `consecutiveVerificationDeferrals` over the same journal. */
  readonly count: number;
  /** True for a merge-door deferral: never retried, never escalated. */
  readonly mergeDoor: boolean;
  /** The newest `verification.deferral-escalated` entry whose `deferredAt` names this deferral, or null. */
  readonly escalation: PipelineJournalEntry | null;
}

/**
 * The deferral that still holds the issue, or null. Pure. A deferral holds
 * until a newer verification run or a `review.aborted` entry.
 */
export function openVerificationDeferral(entries: readonly PipelineJournalEntry[]): OpenVerificationDeferral | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!DEFERRAL_SUPERSEDERS.has(entry.type)) continue;
    if (entry.type !== 'verification.deferred') return null;
    // Only an escalation that names this deferral counts: one written for an
    // earlier deferral that landed after this one (a race) is ignored.
    let escalation: PipelineJournalEntry | null = null;
    for (let later = index + 1; later < entries.length; later += 1) {
      const candidate = entries[later];
      if (candidate.type === 'verification.deferral-escalated' && candidate.data?.['deferredAt'] === entry.at) escalation = candidate;
    }
    return {
      deferral: entry,
      count: consecutiveVerificationDeferrals(entries),
      mergeDoor: entry.source === MERGE_VERIFY_SOURCE,
      escalation,
    };
  }
  return null;
}

/** True when a review-door deferral at or past the cap has not been escalated yet. */
export function verificationDeferralNeedsEscalation(open: OpenVerificationDeferral | null): boolean {
  return open !== null && !open.mergeDoor && open.escalation === null && open.count >= VERIFICATION_DEFERRAL_CAP;
}

/**
 * PAN-5762: whether a deferred verification needs the operator. True while a
 * review-door deferral holds the issue and it either reached the cap or
 * deacon-lite escalated it (a refused retry). Derived attention, the Flywheel
 * board and deacon-lite all ask this, so they cannot disagree. Pure.
 */
export function verificationDeferralNeedsYou(entries: readonly PipelineJournalEntry[]): boolean {
  const open = openVerificationDeferral(entries);
  if (!open || open.mergeDoor) return false;
  return open.escalation !== null || open.count >= VERIFICATION_DEFERRAL_CAP;
}

/** The operator sentence for an escalation entry. */
export function verificationDeferralNeedsYouReason(issueId: string, escalation: PipelineJournalEntry): string {
  const data = escalation.data ?? {};
  const check = typeof data['failedCheck'] === 'string' ? data['failedCheck'] : 'a gate';
  const head = typeof data['head'] === 'string' ? ` at ${data['head']}` : '';
  const reason = typeof data['reason'] === 'string' ? data['reason'] : 'its container was not running';
  if (data['cause'] === 'retry-refused') {
    const refusal = typeof data['refusal'] === 'string' ? data['refusal'] : 'the review route refused it';
    return `the deferred verification for ${issueId} cannot be retried: ${refusal}. ${check} could not run${head} (${reason}). `
      + 'Fix what the route refused, then request review again.';
  }
  const count = typeof data['deferrals'] === 'number' ? data['deferrals'] : VERIFICATION_DEFERRAL_CAP;
  const wipe = data['stackRebuild'] === 'rebuilding' ? ` ${wipeVolumesHint(issueId)}` : '';
  return `the stack for ${issueId} will not start: ${check} could not run ${count} times${head} (${reason}). `
    + `Verification is not retried until the stack is fixed and review is requested again.${wipe}`;
}

/** PAN-5762: deacon-lite's refused retries of one deferral, read from the journal. */
export interface DeferralRetryRefusals {
  /** `verification.retry-refused` entries naming the deferral. */
  readonly count: number;
  /** The route said no review is needed: never ask again for this deferral. */
  readonly settled: boolean;
}

/**
 * The refused retries journaled for the deferral stamped `deferredAt`. Pure.
 * Kept in the journal, not in memory, so a deacon restart (every reload)
 * neither forgets the count nor re-opens a settled deferral.
 */
export function deferralRetryRefusals(entries: readonly PipelineJournalEntry[], deferredAt: string): DeferralRetryRefusals {
  let count = 0;
  let settled = false;
  for (const entry of entries) {
    if (entry.type !== 'verification.retry-refused' || entry.data?.['deferredAt'] !== deferredAt) continue;
    if (entry.data?.['settled'] === true) settled = true;
    else count += 1;
  }
  return { count, settled };
}

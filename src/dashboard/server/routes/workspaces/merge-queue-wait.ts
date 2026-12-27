/** How long an entry of the merge queue waits, and for what (`merge-strike.ts` walks the queue). */
import { CI_PENDING_REASON, type MergeReadiness, type PrFacts } from '../../../../lib/cloister/pr-facts.js';

/** What `evaluateIssueMergeGate` answers, narrowed to what the merge doors read. */
export interface MergeGateVerdict extends MergeReadiness {
  facts?: { headBranch: string | null } & Partial<Pick<PrFacts, 'headSha' | 'url' | 'number' | 'open' | 'draft' | 'changesRequested' | 'approvedAtHead' | 'mergeable' | 'checks' | 'pendingChecks' | 'merged' | 'error'>>;
  /** PAN-4820: Deft-hidden files edited outside any commit. */
  deftDrift?: string[];
  /** PAN-6514: the acceptance evidence decision, when the project's mode is not `disabled`. */
  acceptance?: { mode: string };
}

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
export interface QueuedWait {
  head: string | null; since: number; limit: number; reasonSince: number; verdict: MergeGateVerdict;
  /** PAN-7580: since when the forge gives no answer. That time counts against no limit. */
  silentSince?: number;
}

/** The wait once the forge answers again: the time without an answer counts against no limit (PAN-7580). */
export function withoutSilence({ silentSince, ...wait }: QueuedWait, now: number): QueuedWait {
  const silent = silentSince === undefined ? 0 : now - silentSince;
  return { ...wait, since: wait.since + silent, reasonSince: wait.reasonSince + silent };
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
export function forgeWaitLimit(verdict: MergeGateVerdict): number | null {
  if (checksStillRunning(verdict)) return QUEUED_CHECKS_TIMEOUT_MS;
  const facts = verdict.facts;
  if (verdict.ready || !facts) return null;
  if (facts.error) return QUEUED_FORGE_TIMEOUT_MS;
  if (facts.open !== true || facts.draft || facts.changesRequested) return null;
  if (facts.checks === 'none') return QUEUED_FORGE_TIMEOUT_MS;
  return facts.checks === 'green' && facts.mergeable === null ? QUEUED_FORGE_TIMEOUT_MS : null;
}

/** PAN-5915: why the gate could not read the forge, or null when it read it. */
export function failedGateRead(verdict: MergeGateVerdict): string | null {
  if (verdict.ready || (verdict.facts && !verdict.facts.error)) return null;
  return verdict.facts?.error ?? verdict.reason ?? 'no PR facts';
}

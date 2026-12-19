/**
 * PAN-6698 D-9: when a wait is over, and how. Pure: the wait routes judge the
 * dashboard's state with these, and `pan pr wait` / `pan ci wait` judge their
 * one direct read with them when the dashboard is not running.
 */
import type { PullRequestSnapshot } from '@overdeck/contracts';

export const PR_WAIT_CONDITIONS = ['checks', 'review', 'merged', 'mergeable'] as const;
export type PrWaitCondition = (typeof PR_WAIT_CONDITIONS)[number];

export function isPrWaitCondition(value: unknown): value is PrWaitCondition {
  return typeof value === 'string' && (PR_WAIT_CONDITIONS as readonly string[]).includes(value);
}

export type WaitReason =
  | 'checks-green' | 'checks-red' | 'closed-unmerged' | 'merged' | 'approved' | 'changes-requested'
  | 'conflicting' | 'mergeable' | 'ci-success' | 'ci-failure' | 'ci-superseded';

export interface WaitOutcome {
  /** `superseded` (CI only): the commit got no verdict of its own because a newer commit replaced its run. */
  outcome: 'success' | 'failure' | 'superseded';
  reason: WaitReason;
  /** `superseded` only: the newer CI head to wait on instead. */
  supersededBy?: string;
}

const met = (reason: WaitReason): WaitOutcome => ({ outcome: 'success', reason });
const failed = (reason: WaitReason): WaitOutcome => ({ outcome: 'failure', reason });

/** The outcome of a PR wait, or null while it must go on. Judges the PR's current head, so a push keeps a `checks` wait going. */
export function prWaitOutcome(
  until: PrWaitCondition,
  pr: Pick<PullRequestSnapshot, 'state' | 'checks' | 'reviewState' | 'mergeable'>,
): WaitOutcome | null {
  const finished: WaitOutcome | null = pr.state === 'closed' ? failed('closed-unmerged') : pr.state === 'merged' ? failed('merged') : null;
  switch (until) {
    case 'checks':
      if (pr.state === 'closed') return finished;
      if (pr.checks === 'green') return met('checks-green');
      return pr.checks === 'red' ? failed('checks-red') : finished;
    case 'review':
      if (pr.state === 'closed') return finished;
      if (pr.reviewState === 'approved') return met('approved');
      return pr.reviewState === 'changes-requested' ? failed('changes-requested') : finished;
    case 'merged':
      return pr.state === 'merged' ? met('merged') : finished;
    case 'mergeable':
      if (finished) return finished;
      if (pr.mergeable === null) return null;
      return pr.mergeable ? met('mergeable') : failed('conflicting');
  }
}

export interface CiJudgement {
  /** The commit waited on. */
  sha: string;
  /** Its suites that decide CI; empty while CI has not started for it. */
  ciSuites: ReadonlyArray<{ status: string; conclusion: string | null }>;
  /** When the commit was first seen (ms). */
  firstSeenAt: number;
  /** The branch's CI head, when known, and when it was first seen (ms). */
  head: { sha: string; firstSeenAt: number } | null;
  /**
   * True when GitHub was read after the last change to these suites. A cancelled
   * run counts as replaced or as failed only after that, and so does success
   * where no workflow identifies CI: both need the full, current list.
   */
  confirmed: boolean;
  /** False when the repository has no CI workflow file, so every Actions suite decides. */
  hasCiWorkflow: boolean;
}

/** A commit whose CI has not started this long after a newer head's first suite never gets one (D-9). */
export const CI_NEVER_STARTED_MS = 10 * 60_000;

const PASSING = new Set(['success', 'neutral', 'skipped']);

/** The outcome of a CI wait on one commit, or null while it must go on. */
export function ciWaitOutcome(judgement: CiJudgement, nowMs: number): WaitOutcome | null {
  const { sha, ciSuites, head } = judgement;
  const newerHead = head && head.sha !== sha && head.firstSeenAt > judgement.firstSeenAt ? head : null;
  const superseded = (): WaitOutcome => ({ outcome: 'superseded', reason: 'ci-superseded', supersededBy: newerHead!.sha });

  if (ciSuites.length === 0) {
    return newerHead && nowMs - newerHead.firstSeenAt >= CI_NEVER_STARTED_MS ? superseded() : null;
  }
  const conclusions = ciSuites.filter((suite) => suite.status === 'completed').map((suite) => suite.conclusion?.toLowerCase() ?? '');
  if (conclusions.some((conclusion) => conclusion !== '' && conclusion !== 'cancelled' && !PASSING.has(conclusion))) return failed('ci-failure');
  if (conclusions.includes('cancelled')) {
    if (newerHead) return superseded();
    return judgement.confirmed ? failed('ci-failure') : null;
  }
  if (conclusions.length < ciSuites.length || conclusions.includes('')) return null;
  return judgement.hasCiWorkflow || judgement.confirmed ? met('ci-success') : null;
}

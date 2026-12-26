/**
 * PAN-7338: splits the time from the start of a pull request to its merge into
 * the nine steps of `DELIVERY_STEPS`. Pure, no I/O.
 *
 * A moment belongs to the first step that covers it, so the steps never
 * overlap and add up to exactly merge minus start. A step whose source, or a
 * source above it, is unknown is null: without the lines above, "first match
 * wins" cannot be decided. An unknown gate log is the exception. It hides only
 * the split into running and waiting; their sum stays known.
 */
import type { DeliveryStep } from '@overdeck/contracts';

export type Interval = readonly [startMs: number, endMs: number];

/** Each source is null when it is unknown; an empty list means that nothing happened. */
export interface StepSources {
  reviewer: Interval[] | null;
  author: { model: Interval[]; tool: Interval[]; gateCommand: Interval[] } | null;
  journal: { verification: Interval[]; reviewWait: Interval[] } | null;
  gateLog: { ran: Interval[]; waited: Interval[] } | null;
  ci: { running: Interval[]; queued: Interval[] } | null;
}

/** Sorted, without overlaps or empty intervals. */
function mergeIntervals(intervals: Interval[]): Interval[] {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of intervals.filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const totalMs = (intervals: Interval[]): number => intervals.reduce((sum, [start, end]) => sum + end - start, 0);

export function splitSteps(
  startMs: number,
  mergedMs: number,
  sources: StepSources,
): { steps: Record<DeliveryStep, number | null>; gateMs: number | null } {
  let covered: Interval[] = [];
  /** Cover the intervals and return how much time that added. */
  const add = (...lists: Interval[][]): number => {
    const before = totalMs(covered);
    const clipped = lists.flat().map(([start, end]): Interval => [Math.max(start, startMs), Math.min(end, mergedMs)]);
    covered = mergeIntervals([...covered, ...clipped]);
    return totalMs(covered) - before;
  };
  const { reviewer, author, journal, gateLog, ci } = sources;

  const reviewerMs = add(reviewer ?? []);
  const modelMs = add(author?.model ?? []);
  const toolMs = add(author?.tool ?? []);
  const loggedRunMs = add(gateLog?.ran ?? []);
  const waitingMs = add(gateLog?.waited ?? []);
  const otherGateMs = add(author?.gateCommand ?? [], journal?.verification ?? []);
  const ciRunningMs = add(ci?.running ?? []);
  const runnerWaitMs = add(ci?.queued ?? []);
  const reviewWaitMs = add(journal?.reviewWait ?? []);
  const stillMs = Math.max(0, mergedMs - startMs) - totalMs(covered);

  const authorKnown = reviewer !== null && author !== null;
  const gatesKnown = authorKnown && journal !== null;
  const splitKnown = gatesKnown && gateLog !== null;
  const ciKnown = gatesKnown && ci !== null;
  return {
    gateMs: gatesKnown ? loggedRunMs + waitingMs + otherGateMs : null,
    steps: {
      reviewer: reviewer !== null ? reviewerMs : null,
      model: authorKnown ? modelMs : null,
      tool: authorKnown ? toolMs : null,
      gateRunning: splitKnown ? loggedRunMs + otherGateMs : null,
      gateWaiting: splitKnown ? waitingMs : null,
      ciRunning: ciKnown ? ciRunningMs : null,
      runnerWait: ciKnown ? runnerWaitMs : null,
      reviewWait: ciKnown ? reviewWaitMs : null,
      still: ciKnown ? stillMs : null,
    },
  };
}

const VERIFICATION_ENDS = new Set(['verification.passed', 'verification.failed']);
const REVIEW_WAIT_ENDS = new Set(['review.verdict', 'verification.failed', 'review.aborted']);

/**
 * The verifications and the waits for a review in an issue's journal entries,
 * which must be in time order. A second start while one is open changes
 * nothing, and an interval still open at the merge ends there.
 */
export function journalIntervals(
  entries: ReadonlyArray<{ at: string; type: string }>,
  mergedMs: number,
): { verification: Interval[]; reviewWait: Interval[] } {
  const between = (start: string, ends: ReadonlySet<string>): Interval[] => {
    const intervals: Interval[] = [];
    let openedAt: number | null = null;
    for (const entry of entries) {
      const at = Date.parse(entry.at);
      if (!(at < mergedMs)) continue;
      if (entry.type === start) openedAt ??= at;
      else if (openedAt !== null && ends.has(entry.type)) {
        intervals.push([openedAt, at]);
        openedAt = null;
      }
    }
    if (openedAt !== null) intervals.push([openedAt, mergedMs]);
    return intervals;
  };
  return {
    verification: between('verification.started', VERIFICATION_ENDS),
    reviewWait: between('review.requested', REVIEW_WAIT_ENDS),
  };
}

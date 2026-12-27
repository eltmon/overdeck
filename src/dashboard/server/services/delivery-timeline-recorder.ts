/**
 * PAN-7338: the queue that builds the delivery timeline of each merge in the
 * background, one at a time.
 *
 * A new merge (`queueDeliveryTimeline`, from `refreshOnPipelineJournalEntry`)
 * goes first and starts at once when nothing runs. Past merges, given at the
 * start, run newest first, one start every 5 minutes. In the first 10 minutes
 * nothing is built, because everything else asks GitHub then too; a merge that
 * comes in joins the past ones (PAN-7437). The reads of a past merge wait for
 * room in the budget for looks (PAN-7573). A build that answers `retry` or fails
 * is tried again after 30 minutes until its merge is 7 days old, when its
 * events are gone.
 *
 * A leaf module: `issue-pr-refresh.ts` imports it, so it imports no builder.
 */
import { outsideGitHubEvent, withGitHubEvent } from '../../../lib/github-quota/event.js';

export interface MergeRef {
  /** Upper-case issue id. */
  issueId: string;
  /** Time of the `merge.completed` journal entry, epoch ms. */
  at: number;
  /** The merged branch, when the entry names it. */
  branch: string | null;
}
export type BuildOutcome = 'recorded' | 'skipped' | 'retry';

export interface DeliveryTimelineRecorderDeps {
  /** `isNew`: the merge has just happened, so its reads belong to it. */
  build(merge: MergeRef, isNew: boolean): Promise<BuildOutcome>;
  /** Merges without a timeline from before the start. */
  pastMerges(): MergeRef[];
  now?: () => number;
}

const START_QUIET_MS = 10 * 60_000;
const BACKFILL_SPACING_MS = 5 * 60_000;
const RETRY_AFTER_MS = 30 * 60_000;
const MAX_MERGE_AGE_MS = 7 * 24 * 60 * 60_000;

/** Null until the recorder starts, and on a peer dashboard. */
let enqueue: ((merge: MergeRef) => void) | null = null;
let listPending: (() => string[]) | null = null;

export function startDeliveryTimelineRecorder(deps: DeliveryTimelineRecorderDeps): void {
  const now = deps.now ?? Date.now;
  const fresh: MergeRef[] = [];
  let past: MergeRef[] = [];
  /** The issue of each merge that is queued, running or waiting for a retry. */
  const known = new Map<string, string>();
  let running = false;
  const quietUntil = now() + START_QUIET_MS;
  let nextPastStart = quietUntil;
  let spacingTimer: ReturnType<typeof setTimeout> | null = null;
  const keyOf = (merge: MergeRef) => `${merge.issueId}:${merge.at}`;
  const isYoung = (merge: MergeRef) => now() - merge.at < MAX_MERGE_AGE_MS;

  const addPast = (merges: MergeRef[]): void => {
    past = [...past, ...merges].sort((a, b) => b.at - a.at);
  };

  const run = async (merge: MergeRef, isNew: boolean): Promise<void> => {
    running = true;
    let outcome: BuildOutcome;
    try {
      // Nothing of the merge waits for it: an event of its own (PAN-7552). Nobody waits for a past one, so its reads are looks.
      outcome = await (isNew ? withGitHubEvent('after-merge', `${merge.issueId.toUpperCase()} timeline`, () => deps.build(merge, true))
        : outsideGitHubEvent(() => deps.build(merge, false)));
    } catch (error) {
      console.warn(`[delivery-timelines] ${merge.issueId}: ${error instanceof Error ? error.message : String(error)}`);
      outcome = 'retry';
    }
    running = false;
    if (outcome === 'retry' && isYoung(merge)) {
      setTimeout(() => {
        if (isYoung(merge)) addPast([merge]);
        else known.delete(keyOf(merge));
        startNext();
      }, RETRY_AFTER_MS).unref();
    } else {
      known.delete(keyOf(merge));
    }
    startNext();
  };

  const startNext = (): void => {
    if (running) return;
    const next = fresh.shift();
    if (next) {
      void run(next, true);
      return;
    }
    if (past.length === 0 || spacingTimer) return;
    const waitMs = nextPastStart - now();
    if (waitMs > 0) {
      spacingTimer = setTimeout(() => {
        spacingTimer = null;
        startNext();
      }, waitMs);
      spacingTimer.unref();
      return;
    }
    nextPastStart = now() + BACKFILL_SPACING_MS;
    void run(past.shift()!, false);
  };

  const accept = (merge: MergeRef): boolean => {
    const isNew = !known.has(keyOf(merge));
    known.set(keyOf(merge), merge.issueId);
    return isNew;
  };

  listPending = () => [...known.values()];
  enqueue = (merge) => {
    if (!accept(merge)) return;
    if (now() < quietUntil) addPast([merge]);
    else fresh.push(merge);
    startNext();
  };
  try {
    addPast(deps.pastMerges().filter(accept));
  } catch (error) {
    console.warn('[delivery-timelines] could not list past merges:', error);
  }
  startNext();
}

/** From `refreshOnPipelineJournalEntry`. Ignores other entries, and does nothing before the start. Never throws. */
export function queueDeliveryTimeline(entry: { type: string; issueId: string; at?: string; data?: Record<string, unknown> }): void {
  if (!enqueue || entry.type !== 'merge.completed') return;
  const merge = mergeRefOf(entry);
  if (merge) enqueue(merge);
}

/** PAN-7371: the issue of each merge whose timeline is still to be built, once per merge; empty before the start. */
export function pendingDeliveryTimelineIssues(): string[] {
  return listPending?.() ?? [];
}

/** The merge a `merge.completed` entry reports; null when it has no issue or no valid time. */
export function mergeRefOf(entry: { issueId: string; at?: string; data?: Record<string, unknown> }): MergeRef | null {
  const at = Date.parse(entry.at ?? '');
  if (!entry.issueId || !Number.isFinite(at)) return null;
  const branch = entry.data?.['sourceBranch'];
  return { issueId: entry.issueId.toUpperCase(), at, branch: typeof branch === 'string' && branch !== '' ? branch : null };
}

export function _resetDeliveryTimelineRecorderForTests(): void {
  enqueue = null;
  listPending = null;
}

/**
 * PAN-7616: how long an issue was in each step, from its journal entries and its derived state. Pure.
 *
 * | Entry | Opens | Only when |
 * |---|---|---|
 * | `planning.started` (event) | `plan` | nothing or `start` is open |
 * | `planning.finalized` | `start` | nothing or `plan` is open |
 * | `handoff.started` | `build` | nothing, `plan` or `start` is open |
 * | `review.requested` | `review` | not merged |
 * | `review.verdict` | `tests` when approved, `build` when changes are requested | not merged |
 * | `review.approval-carried` | `tests` | not merged |
 * | `merge.completed`, the first | `restart` | always |
 * | `close-out.deploy-observed` | `closing` | `restart` is open |
 * | `issue.done` (event `issue.statusChanged`) | nothing, ends the last span | always |
 * | `reopen.reset` | nothing, drops all spans | always |
 *
 * An entry that names the open step changes nothing. `verification.failed` is not in the table: the pull request stays
 * in review while the agent repairs it. The derived state says which step is the present one, and the journal when it
 * began; where they disagree the present span has no known begin.
 */
import type { DerivedIssueState, IssueStep, IssueStepSpan } from '@overdeck/contracts';

import type { DeliveryStart } from './delivery-timelines.js';

const STEP_ENTRY_TYPES = [
  'planning.started', 'planning.finalized', 'handoff.started', 'review.requested', 'review.verdict', 'review.approval-carried',
  'merge.completed', 'close-out.deploy-observed', 'issue.done', 'reopen.reset',
] as const;
type StepEntryType = typeof STEP_ENTRY_TYPES[number];

/** What the table needs of an entry. */
export interface StepEntry {
  /** Epoch ms. */
  readonly at: number;
  readonly type: StepEntryType;
  readonly approved?: boolean;
  readonly checksPassedAt?: number;
}

/** The entry as the table reads it, or null when it is not in the table. */
export function stepEntry(entry: { at: string; type: string; data?: Record<string, unknown> }): StepEntry | null {
  const at = Date.parse(entry.at);
  const type = STEP_ENTRY_TYPES.find((known) => known === entry.type);
  if (!type || !Number.isFinite(at)) return null;
  if (type === 'review.verdict') {
    const verdict = entry.data?.['verdict'];
    return verdict === 'APPROVED' || verdict === 'CHANGES_REQUESTED' ? { at, type, approved: verdict === 'APPROVED' } : null;
  }
  const passedAt = type === 'merge.completed' ? entry.data?.['checksPassedAt'] : undefined;
  return { at, type, ...(typeof passedAt === 'number' ? { checksPassedAt: passedAt } : {}) };
}

type Span = { -readonly [K in keyof IssueStepSpan]: IssueStepSpan[K] };

/** The step the issue is in now. `open` is the last one the journal opened. */
export function presentStep(state: DerivedIssueState, open: IssueStep | null): IssueStep | null {
  if (state.mergedSlice) return null;
  switch (state.state) {
    case 'closed': case 'backlog': case 'parked':
      return null;
    case 'planned':
      return state.plan === 'planning' ? 'plan' : 'start';
    case 'working':
      // A live planner makes the state `working`.
      return state.plan === 'planning' ? 'plan' : 'build';
    case 'in-review': case 'changes-requested':
      if (state.state === 'in-review' && state.pr?.approvedAtHead) return state.pr.checksPassedAt === undefined ? 'tests' : 'merge';
      if (open === 'review' || open === 'build') return open;
      return state.state === 'in-review' ? 'review' : 'build';
    case 'ready':
      return 'merge';
    case 'merged':
      if (state.closeOut) return state.closeOut.status === 'not-live' ? 'restart' : 'closing';
      return open === 'restart' ? 'restart' : 'closing';
  }
}

/** The first span after the plan and the wait for a start. */
const firstAfterStart = (spans: readonly IssueStepSpan[]) => spans.find(({ step }) => step !== 'plan' && step !== 'start');

/** Whether the first build has its time; a build after a review is a later round. */
export const firstBuildKnown = (spans: readonly IssueStepSpan[]) => firstAfterStart(spans)?.step === 'build';

class Spans {
  list: Span[] = [];
  open: Span | null = null;

  enter(step: IssueStep, at: number): void {
    if (this.open?.step === step) return;
    this.end(at);
    this.open = { step, from: at };
    this.list.push(this.open);
  }

  end(at: number): void {
    if (this.open) this.open.to = at;
    this.open = null;
  }

  dropOpen(): void {
    this.list = this.list.filter((span) => span !== this.open);
    this.open = null;
  }

  /** A review or a merge comes while no build is open: nobody wrote down when the work began, so the open `plan` or `start` has no known end. */
  startNotKnown(): void {
    if (this.open?.step === 'plan' || this.open?.step === 'start') this.dropOpen();
  }

  /** A verdict without a request before it: the review was, but nobody knows since when. */
  reviewNotKnown(at: number): void {
    this.startNotKnown();
    if (firstAfterStart(this.list) === undefined) this.list.push({ step: 'review', from: null, to: at });
  }

  /** The open `tests` span is the wait for the merge from the moment the tests passed. */
  testsPassed(at: number): void {
    if (at <= this.open!.from!) this.open!.step = 'merge';
    else this.enter('merge', at);
  }
}

/**
 * The spans of an issue, oldest first. With `state` they end in the present step, or in none when the issue is closed
 * or not in the pipeline. Without it (a finished issue, for the usual times) the journal alone speaks.
 */
export function issueSpans(entries: readonly StepEntry[], state?: DerivedIssueState): IssueStepSpan[] {
  const spans = new Spans();
  let merged = false;
  let deployed = false;
  let done = false;
  const seen = new Set<string>();

  for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
    const { at, type } = entry;
    if (seen.has(`${at} ${type}`)) continue;
    seen.add(`${at} ${type}`);
    const open = spans.open?.step ?? null;
    done = type === 'issue.done';
    switch (type) {
      case 'planning.started':
        if (!open || open === 'start') spans.enter('plan', at);
        break;
      case 'planning.finalized':
        if (!open || open === 'plan') spans.enter('start', at);
        break;
      case 'handoff.started':
        if (!open || open === 'plan' || open === 'start') spans.enter('build', at);
        break;
      case 'review.requested':
        if (merged) break;
        spans.startNotKnown();
        spans.enter('review', at);
        break;
      case 'review.verdict':
        if (merged) break;
        spans.reviewNotKnown(at);
        spans.enter(entry.approved ? 'tests' : 'build', at);
        break;
      case 'review.approval-carried':
        if (merged) break;
        spans.reviewNotKnown(at);
        spans.enter('tests', at);
        break;
      case 'merge.completed':
        if (merged) break;
        merged = true;
        spans.startNotKnown();
        if (spans.open?.step === 'tests') {
          if (entry.checksPassedAt === undefined) spans.open.includesMerge = true;
          else spans.testsPassed(Math.min(entry.checksPassedAt, at));
        }
        spans.enter('restart', at);
        break;
      case 'close-out.deploy-observed':
        if (open === 'restart') { deployed = true; spans.enter('closing', at); }
        break;
      case 'issue.done':
        spans.end(at);
        break;
      case 'reopen.reset':
        spans.list = [];
        spans.open = null;
        merged = false;
        deployed = false;
    }
  }

  // Nothing had to restart for an issue that closed without a deploy entry: it only waited to close.
  if (merged && !deployed && (state ? state.state === 'closed' : done)) {
    for (const span of spans.list) if (span.step === 'restart') span.step = 'closing';
  }
  if (!state) return spans.list;

  const present = presentStep(state, spans.open?.step ?? null);
  if (!present) {
    spans.dropOpen();
    return spans.list;
  }
  if (present === 'closing' && spans.open?.step === 'restart' && !deployed) spans.open.step = 'closing';
  if (present === 'merge' && spans.open?.step === 'tests') {
    if (state.pr?.checksPassedAt === undefined) {
      spans.open.includesMerge = true;
      return spans.list;
    }
    spans.testsPassed(state.pr.checksPassedAt);
  }
  if (spans.open?.step !== present) {
    spans.dropOpen();
    spans.list.push({ step: present, from: null });
  }
  return spans.list;
}

/**
 * A merged issue whose journal does not say when its first build began: the delivery timeline of its pull request adds
 * it, after the plan that the journal knows. A conversation built from its first moment. `starts` are newest first.
 */
export function withDeliveryStart(spans: readonly IssueStepSpan[], starts: readonly DeliveryStart[]): IssueStepSpan[] {
  const next = firstAfterStart(spans);
  if (next?.step === 'build') return [...spans];
  const limit = next?.from ?? next?.to ?? Infinity;
  const start = starts.find(({ startedAt }) => startedAt !== null && startedAt < limit);
  const began = start && (start.way === 'conversation' ? start.startedAt : start.workStartedAt);
  if (!start || began == null) return [...spans];
  const before = next ? spans.slice(0, spans.indexOf(next)) : [...spans];
  const planned = before.at(-1)?.to;
  const from = Math.max(began, planned ?? began);
  const to = Math.min(start.openedAt, limit);
  if (from >= to) return [...spans];
  const wait: IssueStepSpan = planned === undefined ? { step: 'plan', from: start.startedAt, to: from } : { step: 'start', from: planned, to: from };
  return [...before, ...(wait.from! < from ? [wait] : []), { step: 'build', from, to }, ...spans.slice(before.length)];
}

/** So many finished stays in a step make a usual time. */
export const USUAL_MIN_ROUNDS = 5;

/** By step: the median time of one stay, over the merged issues among `issues`. */
export function usualRounds(issues: ReadonlyArray<readonly IssueStepSpan[]>): Record<string, number> {
  const rounds = new Map<IssueStep, number[]>();
  for (const spans of issues) {
    if (!spans.some(({ step }) => step === 'restart' || step === 'closing')) continue;
    for (const { step, from, to, includesMerge } of spans) {
      if (from === null || to === undefined || includesMerge) continue;
      const known = rounds.get(step);
      if (known) known.push(to - from); else rounds.set(step, [to - from]);
    }
  }
  const usual: Record<string, number> = {};
  for (const [step, times] of rounds) {
    if (times.length < USUAL_MIN_ROUNDS) continue;
    times.sort((a, b) => a - b);
    const middle = Math.floor(times.length / 2);
    usual[step] = times.length % 2 === 1 ? times[middle]! : Math.round((times[middle - 1]! + times[middle]!) / 2);
  }
  return usual;
}

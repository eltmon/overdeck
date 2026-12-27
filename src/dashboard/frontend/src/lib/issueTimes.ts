/**
 * issueTimes — how long an issue is open and how long it was in each step
 * (PAN-7616). The server sends moments (`DerivedIssueState.times`); every
 * surface subtracts them here, so the same issue shows the same time everywhere.
 */
import type { DerivedIssueState, DerivedIssueTimes, IssueStep, IssueStepSpan } from '@overdeck/contracts';
import type { Issue } from '../types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** What the hover card, the issue page and the phone's sheet say of a time that nobody knows. A row leaves it out (PAN-7647). */
export const NOT_KNOWN = 'not known';

/** "under 1m", "12m", "3h 7m", "2d 4h". */
export function formatSpan(ms: number): string {
  if (ms < MINUTE) return 'under 1m';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ${Math.floor((ms % HOUR) / MINUTE)}m`;
  return `${Math.floor(ms / DAY)}d ${Math.floor((ms % DAY) / HOUR)}h`;
}

/** The stay that is not over. */
export function presentSpan(times: DerivedIssueTimes | undefined): IssueStepSpan | undefined {
  const last = times?.spans.at(-1);
  return last && last.to === undefined ? last : undefined;
}

/** The agent answered the review and the next one is on its way. GitHub keeps "changes requested" until its verdict. */
export function isInReviewAgain(derived: DerivedIssueState | undefined): boolean {
  return derived?.state === 'changes-requested' && presentSpan(derived.times)?.step === 'review';
}

/** More than twice the usual time. Without a usual time nothing is slow. */
export function isSlow(ms: number | null, usualMs: number | undefined): boolean {
  return ms !== null && usualMs !== undefined && ms > 2 * usualMs;
}

/** In these states the issue is in no step, so there is no time to name. */
const NO_STEP: ReadonlySet<DerivedIssueState['state']> = new Set(['backlog', 'parked', 'closed']);

export interface StateTime {
  /** `null`: not known. */
  ms: number | null;
  slow: boolean;
}

const inNoStep = (derived: DerivedIssueState) => NO_STEP.has(derived.state) || derived.mergedSlice !== undefined;

/**
 * How long the issue is in its present state; undefined when it is in no step of its way to closed.
 * `since`: the moment of the words beside it (`IssueStateWords.since`), which has no usual time.
 */
export function stateTime(derived: DerivedIssueState | undefined, now: number, since?: number | null): StateTime | undefined {
  if (since !== undefined) return { ms: since === null ? null : Math.max(0, now - since), slow: false };
  if (!derived || inNoStep(derived)) return undefined;
  const span = presentSpan(derived.times);
  if (!span || span.from === null) return { ms: null, slow: false };
  const ms = Math.max(0, now - span.from);
  return { ms, slow: isSlow(ms, derived.times?.usual?.[span.step]) };
}

function momentOf(iso: string | undefined): number | null {
  const at = Date.parse(iso ?? '');
  return Number.isFinite(at) ? at : null;
}

/** An issue, or the row of a list that knows when the tracker got it. */
export type Opened = Partial<Pick<Issue, 'createdAt'>>;

/** When the tracker got the issue; `null`: not known. */
export function openSince(issue: Opened | undefined): number | null {
  return momentOf(issue?.createdAt);
}

type OpenedIssue = Opened & Pick<Issue, 'completedAt'> | undefined;

/** "1d 4h": how long the issue is or was open; `null`: not known. */
export function openTime(issue: OpenedIssue, closed: boolean, now: number): string | null {
  const since = openSince(issue);
  const until = closed ? momentOf(issue?.completedAt) : now;
  return since === null || until === null ? null : formatSpan(Math.max(0, until - since));
}

/** What stands in place of the steps when the issue has no times. The server sends them for a day after it closed. */
export function noStepTimes(issue: OpenedIssue, closed: boolean, now: number): string {
  const closedAt = momentOf(issue?.completedAt);
  return closed && (closedAt === null || now - closedAt >= DAY) ? 'The step times of this issue are no longer kept.' : 'The times of its steps are not known.';
}

/** "open 1d 4h"; "was open 1d 4h" of a closed issue; `null`: not known. */
export function openWords(issue: OpenedIssue, closed: boolean, now: number): string | null {
  const time = openTime(issue, closed, now);
  return time === null ? null : `${closed ? 'was open' : 'open'} ${time}`;
}

const STEPS: readonly IssueStep[] = ['plan', 'start', 'build', 'review', 'tests', 'merge', 'restart', 'closing'];

export const STEP_NAMES: Record<IssueStep, string> = {
  plan: 'Planned', start: 'Waited for a start', build: 'Built', review: 'Reviewed',
  tests: 'Waited for tests', merge: 'Waited for the merge', restart: 'Waited for a restart', closing: 'Waited to close',
};
/** In the other steps the issue waits. */
export const WORK_STEPS: ReadonlySet<IssueStep> = new Set(['plan', 'build', 'review']);

export interface StepRow {
  step: IssueStep;
  /** `time`: `ms` holds it. `none`: the issue went past this step without a stay in it. */
  kind: 'time' | 'not-known' | 'not-yet' | 'none';
  ms: number;
  /** Finished stays. */
  rounds: number;
  present: boolean;
  usualMs?: number;
  slow: boolean;
}

/** One row for each step, in the order of the way to closed. */
export function stepRows(times: DerivedIssueTimes, closed: boolean, now: number): StepRow[] {
  const present = presentSpan(times);
  const reached = times.spans.map((span) => STEPS.indexOf(span.step));
  const first = Math.min(...reached);
  const last = Math.max(...reached);
  const mergeInTests = times.spans.some((span) => span.includesMerge === true);
  // The issue went on without a known first build: a later round alone is not the time it was built.
  const next = times.spans.find((span) => span.step !== 'plan' && span.step !== 'start');
  const buildNotKnown = next !== undefined && (next.step !== 'build' || next.from === null);
  return STEPS.map((step, index) => {
    const stays = times.spans.filter((span) => span.step === step);
    const presentHere = present?.step === step;
    const usualMs = times.usual?.[step];
    let kind: StepRow['kind'] = 'time';
    if (buildNotKnown && (step === 'start' || step === 'build')) kind = 'not-known';
    else if (stays.length === 0) {
      if (step === 'merge' && mergeInTests) kind = 'not-known';
      else if (index < first) kind = 'not-known';
      else kind = index > last && !closed ? 'not-yet' : 'none';
    } else if (stays.some((span) => span.from === null)) kind = 'not-known';
    const ms = kind === 'time' ? stays.reduce((sum, span) => sum + Math.max(0, (span.to ?? now) - span.from!), 0) : 0;
    return {
      step, kind, ms, present: presentHere, slow: presentHere && isSlow(present.from === null ? null : now - present.from, usualMs),
      rounds: kind === 'time' ? stays.filter((span) => span.to !== undefined).length : 0,
      ...(usualMs === undefined ? {} : { usualMs }),
    };
  });
}

/** The step that took longest; undefined when no time is known. */
export function longestStep(rows: readonly StepRow[]): StepRow | undefined {
  return rows.filter((row) => row.kind === 'time').reduce<StepRow | undefined>((best, row) => (best && best.ms >= row.ms ? best : row), undefined);
}

/**
 * "61% of it waiting. Longest: ...": what the known times say together; null when no time is known.
 * `presentNotKnown`: the caller says already that the begin of the present step is not known.
 */
export function stepsSentence(rows: readonly StepRow[], presentNotKnown: boolean): string | null {
  const longest = longestStep(rows);
  const total = rows.reduce((sum, row) => sum + row.ms, 0);
  if (!longest || total <= 0) return null;
  const waiting = rows.reduce((sum, row) => sum + (WORK_STEPS.has(row.step) ? 0 : row.ms), 0);
  const name = STEP_NAMES[longest.step];
  // Without the time of the build a share of waiting would be wrong.
  const build = rows.find((row) => row.step === 'build');
  if (build?.kind === 'not-known') {
    return `${build.present && presentNotKnown ? '' : 'The time to build it is not known. '}Longest of the other steps: ${name.charAt(0).toLowerCase()}${name.slice(1)}, ${formatSpan(longest.ms)}.`;
  }
  return `Worked on for ${formatSpan(total)}, ${Math.round((waiting / total) * 100)}% of it waiting. `
    + `Longest: ${name.charAt(0).toLowerCase()}${name.slice(1)}, ${formatSpan(longest.ms)}.`;
}

/** `state`: longest in its state first. `open`: open the longest first. `newest`: newest issue first. */
export type IssueTimeOrder = 'state' | 'open' | 'newest';
export const ISSUE_TIME_ORDERS: ReadonlyArray<readonly [IssueTimeOrder, string]> = [
  ['state', 'Longest in this state'], ['open', 'Open the longest'], ['newest', 'Newest first'],
];

/** The moments an issue is sorted by. Not durations, so that rows do not move with the clock. */
export interface IssueMoments {
  issueId: string;
  stateSince: number | null;
  openSince: number | null;
}

/** `since`: as in `stateTime`, so that a row is sorted by the time it shows. */
export function issueMoments(issueId: string, derived: DerivedIssueState | undefined, issue: Opened | undefined, since?: number | null): IssueMoments {
  const began = !derived || inNoStep(derived) ? null : presentSpan(derived.times)?.from ?? null;
  return { issueId, stateSince: since === undefined ? began : since, openSince: openSince(issue) };
}

const numberOf = (issueId: string) => Number(/\d+$/.exec(issueId)?.[0] ?? 0);

/** The oldest moment first, or with `desc` the newest. A moment that is not known comes last. */
function byMoment(a: number | null, b: number | null, desc = false): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return desc ? b - a : a - b;
}

/** Ties go to the newer issue. */
export function compareIssueTimes(order: IssueTimeOrder, a: IssueMoments, b: IssueMoments): number {
  return (order === 'state' ? byMoment(a.stateSince, b.stateSince) : order === 'open' ? byMoment(a.openSince, b.openSince) : 0)
    || byMoment(a.openSince, b.openSince, true)
    || numberOf(b.issueId) - numberOf(a.issueId);
}

/**
 * PAN-7338: "Where the time goes" in Work → Analytics, below the delivery
 * groups: the median minutes of each step of a merged pull request, per ISO
 * week of the merge, and the steps of each pull request.
 *
 * The rows come with the delivery-metrics response (`DeliveryAttempt.timelines`)
 * and were computed once, when the pull request merged. The steps never
 * overlap: a number is what is left after the steps above it. A value that is
 * not known is shown as Unknown and never counts as 0.
 */
import { useState } from 'react';
import { DELIVERY_STEPS, type DeliveryAttempt, type DeliveryStep, type DeliveryTimeline, type DeliveryWay } from '@overdeck/contracts';

import { issueTitlesByIdentifier } from '../lib/selectors/issueTitlesByIdentifier';
import { useDashboardStore } from '../lib/store';
import { workLink } from '../lib/work/workRoute';
import { AppLink } from './analytics/AppLink';
import { dedupeAttempts, isoWeek, nearestRank } from './factory-metrics';

const MINUTE_MS = 60_000;
/** Pull requests listed before Show all. */
const LISTED_PULL_REQUESTS = 20;

/** Milliseconds, null = unknown, 'none' = this pull request has no such phase. */
type Measure = number | null | 'none';
interface StepRow {
  key: string;
  label: string;
  indented?: boolean;
  measure(timeline: DeliveryTimeline): Measure;
}

/** The length of a phase; a missing end or a negative length is unknown. */
const phase = (from: number | null, to: number | null): number | null =>
  (from === null || to === null || to < from ? null : to - from);
const step = (key: DeliveryStep, label: string, indented = false): StepRow =>
  ({ key, label, indented, measure: (timeline) => timeline.steps[key] });

const ROWS: readonly StepRow[] = [
  {
    key: 'planning',
    label: 'Planning',
    measure: (timeline) => (timeline.way === 'conversation' ? 'none' : phase(timeline.startedAt, timeline.workStartedAt)),
  },
  { key: 'building', label: 'Building', measure: (timeline) => phase(timeline.workStartedAt ?? timeline.startedAt, timeline.openedAt) },
  { key: 'open', label: 'Open until merged', measure: (timeline) => phase(timeline.openedAt, timeline.mergedAt) },
  { key: 'total', label: 'Start to merge', measure: (timeline) => phase(timeline.startedAt, timeline.mergedAt) },
  step('reviewer', 'Reviewer working'),
  step('model', 'Model'),
  step('tool', 'Tool'),
  { key: 'gates', label: 'Local gates', measure: (timeline) => timeline.gateMs },
  step('gateRunning', 'Gate running', true),
  step('gateWaiting', 'Gate waiting', true),
  step('ciRunning', 'CI running'),
  step('runnerWait', 'Waiting for a runner'),
  step('reviewWait', 'Waiting for the review'),
  step('still', 'Standing still'),
];
/** The first step row; a rule above it sets the phases apart. */
const FIRST_STEP = DELIVERY_STEPS[0];

export interface StepCell {
  /** Median of the known values, ms; null = none is known. */
  medianMs: number | null;
  known: number;
  /** Pull requests that have this phase or step; 0 = none has. */
  total: number;
}
export interface DeliveryStepWeek {
  week: string;
  pullRequests: number;
  cells: Record<string, StepCell>;
}
export type DeliveryWayFilter = DeliveryWay | 'all';

function cellsOf(timelines: readonly DeliveryTimeline[]): Record<string, StepCell> {
  return Object.fromEntries(ROWS.map((row) => {
    const measures = timelines.map((timeline) => row.measure(timeline)).filter((value): value is number | null => value !== 'none');
    const known = measures.filter((value): value is number => value !== null);
    return [row.key, { medianMs: nearestRank(known, 0.5), known: known.length, total: measures.length }];
  }));
}

interface MergedPullRequest {
  issueId: string;
  projectKey: string;
  timeline: DeliveryTimeline;
}

/** The merged pull requests of `way`, newest merge first. */
function pullRequestsOf(attempts: readonly DeliveryAttempt[], way: DeliveryWayFilter): MergedPullRequest[] {
  return dedupeAttempts(attempts)
    .flatMap(({ issueId, projectKey, timelines }) => (timelines ?? []).map((timeline) => ({ issueId, projectKey, timeline })))
    .filter(({ timeline }) => way === 'all' || timeline.way === way)
    .sort((a, b) => b.timeline.mergedAt - a.timeline.mergedAt);
}

/** The merged pull requests of `way`, by the ISO week of the merge, newest week first. */
export function deriveDeliverySteps(attempts: readonly DeliveryAttempt[], way: DeliveryWayFilter): DeliveryStepWeek[] {
  const byWeek = new Map<string, DeliveryTimeline[]>();
  for (const { timeline } of pullRequestsOf(attempts, way)) {
    const week = isoWeek(timeline.mergedAt);
    byWeek.set(week, [...(byWeek.get(week) ?? []), timeline]);
  }
  return [...byWeek.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([week, timelines]) => ({ week, pullRequests: timelines.length, cells: cellsOf(timelines) }));
}

const isPartial = (cell: StepCell): boolean => cell.known > 0 && cell.known < cell.total;

function formatCell(cell: StepCell): string {
  if (cell.total === 0) return 'None';
  if (cell.medianMs === null) return 'Unknown';
  const minutes = (cell.medianMs / MINUTE_MS).toFixed(1);
  return isPartial(cell) ? `${minutes} (${cell.known} of ${cell.total})` : minutes;
}

function StepRows({ columns }: { columns: ReadonlyArray<{ key: string; cells: Record<string, StepCell> }> }) {
  return ROWS.map((row) => (
    <tr key={row.key} data-testid={`delivery-step-${row.key}`} className={row.key === FIRST_STEP ? 'border-t border-border' : undefined}>
      <th scope="row" className={`whitespace-nowrap py-1 pr-3 text-left font-normal ${row.indented ? 'pl-4 text-muted-foreground' : 'text-foreground'}`}>
        {row.label}
      </th>
      {columns.map(({ key, cells }) => (
        <td key={key} className="whitespace-nowrap py-1 pr-3 text-right tabular-nums">{formatCell(cells[row.key]!)}</td>
      ))}
    </tr>
  ));
}

function WeekTable({ weeks }: { weeks: readonly DeliveryStepWeek[] }) {
  const partial = weeks.flatMap((week) => Object.values(week.cells)).find(isPartial);
  return (
    <>
      <div className="overflow-x-auto">
        <table data-testid="delivery-steps-weeks" className="text-[12px]">
          <thead className="text-muted-foreground">
            <tr>
              <th scope="col" className="py-1 pr-3 text-left font-normal">Step</th>
              {weeks.map(({ week, pullRequests }) => (
                <th key={week} scope="col" className="whitespace-nowrap py-1 pr-3 text-right font-normal">
                  {week}
                  <span className="block">{`${pullRequests} ${pullRequests === 1 ? 'pull request' : 'pull requests'}`}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <StepRows columns={weeks.map(({ week, cells }) => ({ key: week, cells }))} />
          </tbody>
        </table>
      </div>
      <p className="text-[12px] text-muted-foreground">{WEEKS_NOTE}</p>
      {partial ? (
        <p data-testid="delivery-steps-footnote" className="text-[12px] text-muted-foreground">
          {`(${partial.known} of ${partial.total}): known for ${partial.known} of ${partial.total} pull requests.`}
        </p>
      ) : null}
    </>
  );
}

/** `isoWeek` counts so: a merge late on a Sunday can belong to another week than the browser's calendar says. */
export const WEEKS_NOTE = 'Weeks begin on Monday, UTC.';

/** The browser's date, `YYYY-MM-DD`. */
export function localDay(ms: number): string {
  return new Date(ms).toLocaleDateString('sv-SE');
}

/** An issue's number and title as one link to the drawer over Analytics; the title is cut to the space there is. */
export function IssueLink({ issueId, projectKey }: { issueId: string; projectKey: string | null }) {
  const title = useDashboardStore((state) => issueTitlesByIdentifier(state.issuesRaw)[issueId.toUpperCase()]);
  return (
    <AppLink
      href={workLink('analytics', { project: projectKey, issue: issueId })}
      title={title}
      className="flex min-w-0 gap-2 text-foreground underline-offset-2 hover:underline"
    >
      <span className="shrink-0 font-mono-ui">{issueId}</span>
      {title ? <span className="min-w-0 truncate">{title}</span> : null}
    </AppLink>
  );
}

const QUIET_BUTTON = 'rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground';

function PullRequestRow({ issueId, projectKey, timeline }: MergedPullRequest) {
  const [open, setOpen] = useState(false);
  const stepsId = `delivery-steps-${projectKey}-${timeline.prNumber}`;
  const cells = cellsOf([timeline]);
  return (
    <>
      <tr data-testid="delivery-steps-pr" className="border-t border-border">
        <td className="whitespace-nowrap py-1.5 pr-3">
          <div className="max-w-[16rem] lg:max-w-[28rem]"><IssueLink issueId={issueId} projectKey={projectKey} /></div>
        </td>
        <td className="py-1.5 pr-3 font-mono">{`#${timeline.prNumber}`}</td>
        <td className="py-1.5 pr-3">{timeline.way === 'pipeline' ? 'Pipeline' : 'Conversation'}</td>
        <td className="whitespace-nowrap py-1.5 pr-3 tabular-nums">{localDay(timeline.mergedAt)}</td>
        <td className="py-1.5 pr-3 text-right tabular-nums">{formatCell(cells.total!)}</td>
        <td className="whitespace-nowrap py-1.5 text-right">
          <button type="button" aria-expanded={open} aria-controls={stepsId} onClick={() => setOpen((value) => !value)} className={QUIET_BUTTON}>
            {open ? 'Hide steps' : 'Show steps'}
          </button>
        </td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={6} className="pb-2 pl-3">
            <table id={stepsId} data-testid="delivery-steps-pr-steps" aria-label={`Minutes of #${timeline.prNumber} by step`}>
              <tbody>
                <StepRows columns={[{ key: 'minutes', cells }]} />
              </tbody>
            </table>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function PullRequestTable({ pullRequests }: { pullRequests: readonly MergedPullRequest[] }) {
  const [showAll, setShowAll] = useState(false);
  const listed = showAll ? pullRequests : pullRequests.slice(0, LISTED_PULL_REQUESTS);
  return (
    <>
      <div className="overflow-x-auto">
        <table data-testid="delivery-steps-prs" className="w-full text-[12px]">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th scope="col" className="py-1 pr-3 font-normal">Issue</th>
              <th scope="col" className="whitespace-nowrap py-1 pr-3 font-normal">Pull request</th>
              <th scope="col" className="py-1 pr-3 font-normal">Way</th>
              <th scope="col" className="py-1 pr-3 font-normal">Merged</th>
              <th scope="col" className="whitespace-nowrap py-1 pr-3 text-right font-normal">Start to merge (min)</th>
              <th scope="col" className="py-1 font-normal"><span className="sr-only">Steps</span></th>
            </tr>
          </thead>
          <tbody>
            {listed.map((row) => <PullRequestRow key={`${row.projectKey}:${row.timeline.prNumber}`} {...row} />)}
          </tbody>
        </table>
      </div>
      {listed.length < pullRequests.length ? (
        <button type="button" onClick={() => setShowAll(true)} className={`self-start ${QUIET_BUTTON}`}>{`Show all ${pullRequests.length}`}</button>
      ) : null}
    </>
  );
}

/** How many merged pull requests the server has still to work out; nothing for none. */
export function PendingMeasurements({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <p data-testid="delivery-steps-pending" className="text-[12px] text-muted-foreground">
      {count === 1 ? '1 merged pull request is still being measured.' : `${count} merged pull requests are still being measured.`}
    </p>
  );
}

/** `pending`: merged pull requests whose steps the server has still to work out (PAN-7371). */
export function DeliverySteps({ attempts, pending = 0 }: { attempts: readonly DeliveryAttempt[]; pending?: number }) {
  const [way, setWay] = useState<DeliveryWayFilter>('all');
  const measured = attempts.some((attempt) => (attempt.timelines ?? []).length > 0);
  const weeks = deriveDeliverySteps(attempts, way);
  return (
    <section data-testid="delivery-steps" aria-labelledby="delivery-steps-title" className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="delivery-steps-title" className="text-[13px] font-medium text-foreground">Where the time goes</h3>
        {measured ? (
          <label className="flex items-center gap-1 text-[12px] text-muted-foreground">
            Way
            <select
              data-testid="delivery-steps-way"
              value={way}
              onChange={(event) => setWay(event.target.value as DeliveryWayFilter)}
              className="rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-[12px] text-foreground"
            >
              <option value="all">All</option>
              <option value="pipeline">Pipeline</option>
              <option value="conversation">Conversation</option>
            </select>
          </label>
        ) : null}
      </div>
      <PendingMeasurements count={pending} />
      {!measured ? (
        <p className="text-[12px] text-muted-foreground">No merged pull request has been measured yet.</p>
      ) : (
        <>
          <p className="text-[12px] text-muted-foreground">
            Median minutes per merged pull request, by the week it merged. Each minute counts once, for the first step in this list that covers it.
          </p>
          {weeks.length > 0 ? (
            <>
              <WeekTable weeks={weeks} />
              <PullRequestTable pullRequests={pullRequestsOf(attempts, way)} />
            </>
          ) : <p className="text-[12px] text-muted-foreground">No pull request in this window was built this way.</p>}
        </>
      )}
    </section>
  );
}

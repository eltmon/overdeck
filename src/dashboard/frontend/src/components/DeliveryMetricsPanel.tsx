/**
 * PAN-6519: the delivery metrics panel in Work → Analytics.
 *
 * Reads `GET /api/projects/:projectKey/delivery-metrics?days=N` once per
 * project (the selected one, else every registered project) through
 * `useQueries`, so a project's rows only ever come from its own request. The
 * Work search filters attempts by issue id before the fold
 * (`deriveDeliveryMetrics` in `factory-metrics.tsx`).
 *
 * Cost is shown as three separate figures, never one sum: Cash (API key),
 * Plan (estimate at API list prices) and Unknown account. Unknown measures are
 * shown as unknown, never as zero, and a coverage line names what is missing.
 * States: loading, empty, denied (401/403), error, unavailable (polyrepo).
 *
 * PAN-7371: the server answers from the last numbers it kept. While it works
 * out newer ones (`refreshing`), or the first ones (`building`), the panel asks
 * again every 1.5 seconds, and a line above the numbers says how old they are.
 *
 * "Export aggregates" downloads `delivery-metrics-<days>d.json`, built in the
 * browser by `anonymizeDeliveryAggregates` (D-13): counts, rates and USD
 * totals only, with project keys, custom workflow ids and environments
 * replaced by numbered names; no issue ids, titles, actors or timestamps.
 */
import { useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import {
  DELIVERY_WINDOW_DAYS,
  deliveryMetricsPath,
  type DeliveryAttempt,
  type DeliveryMetricsResponse,
  type DeliveryWindowDays,
} from '@overdeck/contracts';

import { AppLink } from './analytics/AppLink';
import { DeliverySteps, IssueLink, PendingMeasurements, WEEKS_NOTE, localDay } from './delivery-steps';
import { fetchRegisteredProjects } from './CommandDeck/UnknownProjectState';
import { Money } from './shared/Money';
import {
  DELIVERY_DIMENSIONS,
  deriveDeliveryMetrics,
  type DeliveryAggregate,
  type DeliveryDimension,
  type DeliveryGroup,
  type DeliveryMetrics,
  NOT_DEPLOYED_KEY,
} from './factory-metrics';
import { matchesWorkQuery } from '../lib/work/workRoute';

class DeliveryMetricsHttpError extends Error {
  constructor(readonly status: number) {
    super(`delivery metrics request failed (${status})`);
  }
}

async function fetchDeliveryMetrics(projectKey: string, days: DeliveryWindowDays): Promise<DeliveryMetricsResponse> {
  const response = await fetch(`${deliveryMetricsPath(projectKey)}?days=${days}`);
  if (!response.ok) throw new DeliveryMetricsHttpError(response.status);
  return response.json() as Promise<DeliveryMetricsResponse>;
}

const DIMENSION_LABELS: Record<DeliveryDimension, string> = {
  project: 'Project',
  workflow: 'Workflow',
  environment: 'Environment',
  cohort: 'Cohort (request week)',
};

const HOUR_MS = 3_600_000;
/** How soon to ask again while the server works out newer numbers. */
const ASK_AGAIN_MS = 1_500;

/** True while the server works on numbers newer than this answer. */
const isUpdating = (answer: DeliveryMetricsResponse | undefined): boolean =>
  answer?.status === 'building' || (answer?.status === 'ready' && answer.refreshing === true);

const countOf = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function formatDuration(ms: number | null): string {
  if (ms === null) return 'Unknown';
  if (ms < 24 * HOUR_MS) return `${(ms / HOUR_MS).toFixed(1)} h`;
  return `${(ms / (24 * HOUR_MS)).toFixed(1)} d`;
}

export function formatRate(rate: number | null, none = 'Unknown'): string {
  return rate === null ? none : `${Math.round(rate * 100)}%`;
}

const countOrUnknown = (value: number | null) => (value === null ? 'Unknown' : String(value));

function Tile({ label, value, note, testId, compact = false }: { label: string; value: string; note?: string; testId: string; compact?: boolean }) {
  return (
    <div data-testid={testId} className="rounded-[var(--radius-md)] border border-border bg-card px-3 py-2">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={compact ? 'text-[13px] font-semibold text-foreground' : 'text-[18px] font-semibold text-foreground'}>{value}</div>
      {note ? <div className="text-[11px] text-muted-foreground">{note}</div> : null}
    </div>
  );
}

function GroupRow({ group, dimension, index, projectOf, projectNames }: {
  group: DeliveryGroup;
  dimension: DeliveryDimension;
  index: number;
  projectOf: Map<string, string>;
  projectNames: Map<string, string | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const a = group.aggregate;
  const listId = `delivery-issues-${dimension}-${index}`;
  return (
    <>
      <tr data-testid="delivery-metrics-group" className="border-t border-border">
        <td className="py-1.5 pr-3 text-foreground">
          {dimension === 'project' ? (
            <AppLink href={`/command-deck/${encodeURIComponent(group.key)}`} className="underline-offset-2 hover:underline">
              {projectNames.get(group.key) ?? group.label}
            </AppLink>
          ) : group.label}
        </td>
        <td className="py-1.5 pr-3 text-right tabular-nums">{a.attempts}</td>
        <td className="py-1.5 pr-3 text-right tabular-nums">{a.verified}</td>
        <td className="py-1.5 pr-3 text-right tabular-nums">{a.failed}</td>
        <td className="py-1.5 pr-3 text-right tabular-nums">{formatDuration(a.requestToVerificationMs.median)}</td>
        <td className="py-1.5 pr-3 text-right tabular-nums">{formatRate(a.firstPassRate, 'No reviews')}</td>
        <td className="py-1.5 pr-3 text-right tabular-nums"><Money usd={a.cost.cashUsd} /></td>
        <td className="py-1.5 pr-3 text-right tabular-nums"><Money usd={a.cost.planUsd} /></td>
        <td className="py-1.5 text-right">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen((value) => !value)}
            className="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {open ? 'Hide issues' : 'Show issues'}
          </button>
        </td>
      </tr>
      {open ? (
        <tr>
          {/* max-w-0: a long title is cut instead of widening the table. */}
          <td colSpan={9} className="max-w-0 pb-2">
            <ul id={listId} data-testid="delivery-metrics-issues" className="flex max-h-80 flex-col gap-1 overflow-y-auto text-[12px]">
              {a.issueIds.map((issueId) => (
                <li key={issueId}><IssueLink issueId={issueId} projectKey={projectOf.get(issueId) ?? null} /></li>
              ))}
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function Totals({ totals }: { totals: DeliveryAggregate }) {
  const seven = totals.sevenDay;
  const sevenNotes = [
    seven.observing > 0 ? `${seven.observing} observing` : null,
    seven.notMeasured > 0 ? `${seven.notMeasured} not measured` : null,
  ].filter(Boolean).join(' · ');
  return (
    <div data-testid="delivery-metrics-totals" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      <Tile testId="delivery-tile-attempts" label="Attempts" value={String(totals.attempts)} note={`${totals.inFlight} in flight`} />
      <Tile testId="delivery-tile-verified" label="Verified" value={String(totals.verified)} note={`${totals.mergedUnverified} merged without a recorded approval${totals.mergedReviewUnknown > 0 ? ` · ${totals.mergedReviewUnknown} approval unknown` : ''}`} />
      <Tile
        testId="delivery-tile-failed"
        label="Failed"
        value={String(totals.failed)}
        note={`${totals.cancelled} cancelled · ${totals.abandoned} abandoned`}
      />
      <Tile
        testId="delivery-tile-request-to-verified"
        label="Request → verified"
        value={formatDuration(totals.requestToVerificationMs.median)}
        note={`median · p90 ${formatDuration(totals.requestToVerificationMs.p90)}`}
      />
      <Tile
        testId="delivery-tile-review-minutes"
        label="Review minutes"
        value={totals.reviewMinutes.total === null ? 'Unknown' : String(totals.reviewMinutes.total)}
        note={`${totals.reviewMinutes.unknownEffort} with unknown effort`}
      />
      <Tile testId="delivery-tile-first-pass" label="First pass" value={formatRate(totals.firstPassRate, 'No reviewed attempts')} />
      <Tile
        testId="delivery-tile-intervention-free"
        label="Intervention-free"
        value={formatRate(totals.interventionFreeRate)}
        note={totals.interventionsUnknown > 0 ? `${totals.interventionsUnknown} unknown` : undefined}
      />
      <Tile
        testId="delivery-tile-seven-day"
        label="Seven days after merge"
        compact
        value={`Regressions ${countOrUnknown(seven.regressions)} · Reopens ${countOrUnknown(seven.reopens)} · Rollbacks ${countOrUnknown(seven.rollbacks)}`}
        note={sevenNotes || undefined}
      />
    </div>
  );
}

/** How old the numbers are, only while they are being updated or could not be. */
function Freshness({ updating, stale, fromMs }: { updating: boolean; stale: boolean; fromMs: number }) {
  if (!updating && !stale) return null;
  const from = new Date(fromMs).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return updating ? (
    <p data-testid="delivery-metrics-refreshing" role="status" className="text-[12px] text-muted-foreground">{`Updating. These numbers are from ${from}.`}</p>
  ) : (
    <p data-testid="delivery-metrics-stale" className="text-[12px] text-muted-foreground">{`Could not be updated. These numbers are from ${from}.`}</p>
  );
}

function CostBlock({ totals }: { totals: DeliveryAggregate }) {
  const { cost } = totals;
  return (
    <div data-testid="delivery-metrics-cost" className="rounded-[var(--radius-md)] border border-border bg-card px-3 py-2 text-[13px]">
      <div className="flex flex-wrap gap-x-6 gap-y-1">
        <span data-testid="delivery-cost-cash">Cash (API key): <Money usd={cost.cashUsd} /></span>
        <span data-testid="delivery-cost-plan">Plan (estimate): <Money usd={cost.planUsd} /></span>
        <span data-testid="delivery-cost-unknown">Unknown account: <Money usd={cost.unknownUsd} /></span>
      </div>
      <div data-testid="delivery-cost-per-verified" className="mt-1 text-muted-foreground">
        {cost.perVerified === null ? (
          'No verified outcomes yet'
        ) : (
          <>
            Per verified outcome: cash <Money usd={cost.perVerified.cashUsd} />, plan <Money usd={cost.perVerified.planUsd} />, unknown{' '}
            <Money usd={cost.perVerified.unknownUsd} />
          </>
        )}
      </div>
      {cost.unpricedEvents > 0 ? (
        <div className="mt-1 text-muted-foreground">{cost.unpricedEvents} cost events have no price and count as $0.</div>
      ) : null}
    </div>
  );
}

/** The built-in workflow ids (`BUILTIN_WORKFLOW_IDS` in src/lib/xbrief/factory-recipes.ts; a test keeps them equal). */
export const BUILTIN_WORKFLOW_IDS: readonly string[] = ['fix', 'feature', 'upgrade', 'migration', 'incident'];
/** Workflow keys that name no project-specific workflow. */
const NEUTRAL_WORKFLOWS = new Set(['unpinned', 'unknown']);

export type AnonymizedAggregate = Omit<DeliveryAggregate, 'issueIds'>;

/** Which projects the export covers; a partial report says so. */
export interface DeliveryExportCoverage {
  projectsIncluded: number;
  projectsUnavailable: number;
}

export interface AnonymizedDeliveryExport {
  version: 1;
  groupBy: DeliveryDimension;
  coverage: DeliveryExportCoverage;
  totals: AnonymizedAggregate;
  groups: Record<DeliveryDimension, Array<{ group: string } & AnonymizedAggregate>>;
}

function anonymousAggregate(aggregate: DeliveryAggregate): AnonymizedAggregate {
  const { issueIds: _issueIds, ...rest } = aggregate;
  return rest;
}

/** Numbered names for the keys of one dimension, in sorted key order (D-13). */
function anonymousNames(dimension: DeliveryDimension, keys: readonly string[]): Map<string, string> {
  const names = new Map<string, string>();
  let next = 1;
  for (const key of [...keys].sort()) {
    if (dimension === 'project') names.set(key, `project-${next++}`);
    else if (dimension === 'workflow') {
      names.set(key, BUILTIN_WORKFLOW_IDS.includes(key) || NEUTRAL_WORKFLOWS.has(key) ? key : `custom-${next++}`);
    } else if (dimension === 'environment') names.set(key, key === NOT_DEPLOYED_KEY ? 'not-deployed' : `environment-${next++}`);
    else names.set(key, key);
  }
  return names;
}

/** The anonymized aggregates export: every dimension's groups, no identifying text (D-13). */
export function anonymizeDeliveryAggregates(
  metrics: DeliveryMetrics,
  dimension: DeliveryDimension,
  coverage: DeliveryExportCoverage = { projectsIncluded: 1, projectsUnavailable: 0 },
): AnonymizedDeliveryExport {
  const groups = {} as AnonymizedDeliveryExport['groups'];
  for (const each of DELIVERY_DIMENSIONS) {
    const names = anonymousNames(each, metrics.groups[each].map((group) => group.key));
    groups[each] = metrics.groups[each]
      .map((group) => ({ group: names.get(group.key) ?? group.key, ...anonymousAggregate(group.aggregate) }))
      .sort((a, b) => a.group.localeCompare(b.group));
  }
  return { version: 1, groupBy: dimension, coverage, totals: anonymousAggregate(metrics.totals), groups };
}

function downloadExport(metrics: DeliveryMetrics, dimension: DeliveryDimension, days: DeliveryWindowDays, coverage: DeliveryExportCoverage) {
  const blob = new Blob([JSON.stringify(anonymizeDeliveryAggregates(metrics, dimension, coverage), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `delivery-metrics-${days}d.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function statusOf(error: unknown): number | null {
  return error instanceof DeliveryMetricsHttpError ? error.status : null;
}

export function DeliveryMetricsPanel({ project, query }: { project: string | null; query: string }) {
  const [days, setDays] = useState<DeliveryWindowDays>(30);
  // D-11: Workflow for one project, Project for all, until the person picks a dimension.
  const [chosenDimension, setDimension] = useState<DeliveryDimension | null>(null);
  const dimension: DeliveryDimension = chosenDimension ?? (project ? 'workflow' : 'project');
  const projectsQuery = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  const projectNames = new Map((projectsQuery.data ?? []).map((row) => [row.key, row.name]));
  const keys = project ? [project] : (projectsQuery.data ?? []).map((row) => row.key);
  const results = useQueries({
    queries: keys.map((key) => ({
      queryKey: ['delivery-metrics', key, days],
      queryFn: () => fetchDeliveryMetrics(key, days),
      staleTime: 30_000,
      retry: false,
      refetchInterval: ({ state }: { state: { data?: DeliveryMetricsResponse; status: string } }) =>
        (state.status !== 'error' && isUpdating(state.data) ? ASK_AGAIN_MS : false),
    })),
  });

  const ready = results.flatMap((result) => (result.data?.status === 'ready' ? [result.data] : []));
  const attempts: DeliveryAttempt[] = ready
    .flatMap((response) => response.attempts)
    .filter((attempt) => matchesWorkQuery([attempt.issueId], query));
  // The earliest read time: a merge only counts as observed when every response saw its seven days close.
  const foldWindow = ready.length > 0
    ? {
      startMs: Math.min(...ready.map((response) => response.startMs)),
      endMs: Math.max(...ready.map((response) => response.endMs)),
      nowMs: Math.min(...ready.map((response) => response.nowMs)),
    }
    : null;
  const metrics = foldWindow ? deriveDeliveryMetrics(attempts, foldWindow) : null;
  const projectOf = new Map(attempts.map((attempt) => [attempt.issueId, attempt.projectKey]));

  // For a selected project the registry only gives its name; a registry error never hides that project.
  // A failed refetch keeps the list, so only a list that never loaded counts (PAN-7369).
  const registryError = !project && projectsQuery.isLoadingError;
  const pending = (!project && projectsQuery.isPending) || results.some((result) => result.isPending);
  const isDenied = (error: unknown) => [401, 403].includes(statusOf(error) ?? 0);
  const denied = results.some((result) => isDenied(result.error)) || (registryError && isDenied(projectsQuery.error));
  // Numbers already here outlive a failed request for newer ones; the panel then says that they are old.
  const failedCount = results.filter((result) => result.isError && result.data?.status !== 'ready').length;
  const buildingCount = results.filter((result) => !result.isError && result.data?.status === 'building').length;
  const updating = results.some((result) => !result.isError && result.data?.status === 'ready' && result.data.refreshing);
  const stale = results.some((result) => result.data?.status === 'ready' && (result.isError || result.data.refreshFailed));
  const timelinesPending = ready.reduce((sum, response) => sum + (response.timelinesPending ?? 0), 0);
  const unavailableCount = results.filter((result) => result.data?.status === 'unavailable').length;
  // Every project failed (or the registry did): nothing to show. Some failed: show the rest and say so.
  const failed = registryError || (results.length > 0 && failedCount === results.length);
  const unavailable = results.length > 0 && unavailableCount === results.length;
  const complete = !pending && !denied && failedCount === 0 && buildingCount === 0 && !registryError;

  const controls = (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-1 text-[12px] text-muted-foreground">
        Window
        <select
          data-testid="delivery-metrics-window"
          value={days}
          onChange={(event) => setDays(Number(event.target.value) as DeliveryWindowDays)}
          className="rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-[12px] text-foreground"
        >
          {DELIVERY_WINDOW_DAYS.map((value) => <option key={value} value={value}>{`Last ${value} days`}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1 text-[12px] text-muted-foreground">
        Group by
        <select
          data-testid="delivery-metrics-group-by"
          value={dimension}
          onChange={(event) => setDimension(event.target.value as DeliveryDimension)}
          className="rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-[12px] text-foreground"
        >
          {(Object.keys(DIMENSION_LABELS) as DeliveryDimension[]).map((value) => (
            <option key={value} value={value}>{DIMENSION_LABELS[value]}</option>
          ))}
        </select>
      </label>
      <button
        type="button"
        data-testid="delivery-metrics-export"
        disabled={!complete || !metrics || metrics.totals.attempts === 0}
        onClick={() => {
          if (complete && metrics) {
            downloadExport(metrics, dimension, days, { projectsIncluded: ready.length, projectsUnavailable: unavailableCount });
          }
        }}
        className="rounded-[var(--radius-sm)] border border-border bg-card px-2 py-1 text-[12px] text-foreground hover:bg-accent disabled:opacity-50"
      >
        Export aggregates
      </button>
    </div>
  );

  let body;
  if (denied) {
    body = <p data-testid="delivery-metrics-denied" className="text-muted-foreground">You do not have access to cost data.</p>;
  } else if (pending) {
    body = <p data-testid="delivery-metrics-loading" className="text-muted-foreground">Loading delivery metrics…</p>;
  } else if (failed) {
    body = <p data-testid="delivery-metrics-error" className="text-muted-foreground">Delivery metrics could not be read. Try again later.</p>;
  } else if (unavailable) {
    body = <p data-testid="delivery-metrics-unavailable" className="text-muted-foreground">Delivery metrics need a single-repository project.</p>;
  } else if (buildingCount > 0 && (!metrics || metrics.totals.attempts === 0)) {
    body = <p data-testid="delivery-metrics-building" role="status" className="text-muted-foreground">Working out the delivery metrics for the first time.</p>;
  } else if (!metrics || !foldWindow || metrics.totals.attempts === 0) {
    const left = [
      failedCount > 0 ? `${failedCount} ${failedCount === 1 ? 'project' : 'projects'} could not be read` : null,
      unavailableCount > 0 ? `${unavailableCount} ${unavailableCount === 1 ? 'project needs' : 'projects need'} a single-repository layout` : null,
    ].filter(Boolean).join(' · ');
    body = (
      <>
        {foldWindow ? <Freshness updating={updating} stale={stale} fromMs={foldWindow.nowMs} /> : null}
        <p data-testid="delivery-metrics-empty" className="text-muted-foreground">
          {`No delivery activity in the last ${days} days${left ? ` in the projects read (${left})` : ''}.`}
        </p>
        <PendingMeasurements count={timelinesPending} />
      </>
    );
  } else {
    const { totals } = metrics;
    const captureStarts = ready.map((response) => response.captureStartedAt).filter((at): at is number => at !== null);
    const unavailableSources = [...new Set(ready.flatMap((response) => response.unavailableSources))];
    const sourceNames = { merges: 'merge history', tracker: 'tracker', release: 'release records' } as const;
    const coverage = [
      buildingCount > 0 ? countOf(buildingCount, 'project is still being worked out', 'projects are still being worked out') : null,
      failedCount > 0 ? `${failedCount} ${failedCount === 1 ? 'project' : 'projects'} could not be read` : null,
      unavailableCount > 0 ? `${unavailableCount} ${unavailableCount === 1 ? 'project needs' : 'projects need'} a single-repository layout` : null,
      unavailableSources.length > 0 ? `${unavailableSources.map((source) => sourceNames[source]).join(', ')} unavailable` : null,
      `${totals.requestToVerificationMs.missingTimestamp} verified without a request time`,
      totals.closedMergeNotFound > 0 ? `${totals.closedMergeNotFound} closed with no merge found` : null,
      `${totals.reviewMinutes.unknownEffort} with unknown review effort`,
      captureStarts.length > 0
        ? `facts captured since ${localDay(Math.min(...captureStarts))}`
        : 'fact capture start unknown',
      ready.some((response) => !response.releaseVerification) ? 'regressions need release verification' : null,
      ready.some((response) => response.truncated) ? 'showing the 500 most recent attempts per project' : null,
    ].filter(Boolean).join(' · ');
    body = (
      <div className="flex flex-col gap-3">
        <Freshness updating={updating} stale={stale} fromMs={foldWindow.nowMs} />
        <Totals totals={totals} />
        <CostBlock totals={totals} />
        <p data-testid="delivery-metrics-coverage" className="text-[12px] text-muted-foreground">{coverage}</p>
        <div className="overflow-x-auto">
          <table data-testid="delivery-metrics-groups" className="w-full text-[12px]">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-normal">
                  {DIMENSION_LABELS[dimension]}
                  {dimension === 'cohort' ? <span className="block">{WEEKS_NOTE}</span> : null}
                </th>
                <th className="py-1 pr-3 text-right font-normal">Attempts</th>
                <th className="py-1 pr-3 text-right font-normal">Verified</th>
                <th className="py-1 pr-3 text-right font-normal">Failed</th>
                <th className="py-1 pr-3 text-right font-normal">Request → verified</th>
                <th className="py-1 pr-3 text-right font-normal">First pass</th>
                <th className="py-1 pr-3 text-right font-normal">Cash</th>
                <th className="py-1 pr-3 text-right font-normal">Plan (estimate)</th>
                <th className="py-1 font-normal"><span className="sr-only">Issues</span></th>
              </tr>
            </thead>
            <tbody>
              {metrics.groups[dimension].map((group, index) => (
                <GroupRow key={`${dimension}:${group.key}`} group={group} dimension={dimension} index={index} projectOf={projectOf} projectNames={projectNames} />
              ))}
            </tbody>
          </table>
        </div>
        <DeliverySteps attempts={attempts} pending={timelinesPending} />
      </div>
    );
  }

  return (
    <section data-testid="delivery-metrics-panel" aria-label="Delivery metrics" className="mb-6 flex flex-col gap-3 rounded-lg border border-border bg-card/50 p-4 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-foreground">Delivery metrics</h2>
        {controls}
      </div>
      {body}
    </section>
  );
}

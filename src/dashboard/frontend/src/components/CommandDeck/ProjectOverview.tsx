import { useState, type ReactNode, type Ref } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useIssueBuilders } from '../../lib/issueBuilders';
import { useDashboardStore } from '../../lib/store';
import type { ProjectFeature } from './ProjectTree/ProjectNode';
import type { DerivedIssueState } from '../../types';
import {
  type BucketedFeature,
  type IssueCostBreakdown,
  bucketFeaturePhase,
  groupPipelineEntries,
  laneIssueIds,
  pipelineRowStatus,
} from './pipeline-helpers';
import { PipelineSection } from './PipelineSection';
import type { HeldLanes } from './useHeldLanes';
import { keptWords, scanTime, SCAN_WORDS, type ProjectScanGap } from './projectScan';
import { NextTry } from './NextTry';
import { workLink } from '../../lib/work/workRoute';
import { NOT_READY_ID } from '../work/merge/notReadyLink';
import { useAcceptanceProject } from '../factory-results';
import { useFeedbackEnabledProjects } from '../feedback/feedbackApi';
import { MergeTrainLine } from '../merge-train/train/MergeTrainLine';
import { TRAIN_PLACE } from '../merge-train/train/useMergeTrainBoard';
import { BacklogPanel } from '../backlog/list/BacklogPanel';
import { writePickupLabels } from '../backlog/pickupWrites';
import { IssueTableHead } from '../backlog/list/IssueTableHead';
import { PICKUP_ORDER, nextIssueSort, type BacklogRow, type IssueSort } from '../backlog/list/backlogRows';
import type { RowAction } from '../backlog/list/rowStatus';
import { useProjectBacklog, type ProjectBacklog } from '../backlog/list/useProjectBacklog';
import tableStyles from '../backlog/list/issueTable.module.css';
import { openStartIssueDialog } from '../Stage/HomePane/startIssueDialogStore';
import { useWordsOf } from '../issue-times/useWordsOf';
import { openIssuePlanDialog } from '../../lib/planDialogStore';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useSharedTick } from '../../lib/useSharedTick';
import { ListChanges } from '../shared/ListChanges';
import { NoTickets } from '../tickets-being-read/TicketsBeingRead';

export type { IssueCostBreakdown };
// PAN-5294: the phase rule lives in pipeline-helpers so ProjectHome can read it
// without importing this component; this re-export keeps existing callers.
export { bucketFeaturePhase };

interface ProjectOverviewProps {
  projectName: string;
  /** projects.yaml key for this project — enables the merge train line (PAN-4753). */
  projectKey?: string;
  features: ProjectFeature[];
  issueCosts: Record<string, number>;
  issueCostDetails?: Record<string, IssueCostBreakdown>;
  /** Open an issue (lane row, backlog row, merge train car). */
  onOpenIssue: (issueId: string) => void;
  /** Upper-cased issue ids the project's Needs-you list names (PAN-5294 G-D6). */
  needsYouIssueIds?: ReadonlySet<string>;
  /** Attached to the In review lane so Home's In review fact can scroll to it. */
  inReviewRef?: Ref<HTMLDivElement>;
  /** PAN-6397 FR-15: Home's agent data (the session trees) has not answered yet. */
  agentsPending?: boolean;
  /** PAN-7251: `features` may miss issues; see `ProjectData.scan`. */
  scan?: ProjectScanGap;
  /** With `scan`: when the rows from before the server's start were read. */
  keptAt?: string;
  /** With `scan`: when the server asks GitHub again. */
  nextTryAt?: string;
  /** FR-12: the project's issue prefixes; null while the registration loads. */
  issuePrefixes: readonly string[] | null;
  /** Whether a ticket's home is another project that shares the prefix (PAN-7807). */
  isElsewhere?: (issueId: string) => boolean;
  /** Opens the Start an issue dialog for the project (the empty line's link). */
  onStartIssue?: () => void;
  /** PAN-8285: the lanes of these `features`, which keep their places while the page reads. */
  held?: HeldLanes;
}

export const BACKLOG_LOADING = 'Loading the backlog…';
export const BACKLOG_ERROR = 'The backlog could not be read.';
export const BACKLOG_NONE = 'No backlog sequence for this project yet.';

function derivedForFeature(
  feature: ProjectFeature,
  derivedByIssueId: Record<string, DerivedIssueState>,
) {
  return derivedByIssueId[feature.issueId] ??
    derivedByIssueId[feature.issueId.toUpperCase()] ??
    derivedByIssueId[feature.issueId.toLowerCase()];
}

/** PAN-6510 (D-11): open Work's Board filtered to this project. */
function openInWork(projectKey: string | null) {
  window.history.pushState({ tab: 'kanban' }, '', workLink('board', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6515 D-12: the rows of Work, Merge carry the acceptance summaries; most open pull requests are not ready yet (PAN-8037). */
function openAcceptanceInWork(projectKey: string) {
  window.history.pushState({ tab: 'awaiting-merge' }, '', `${workLink('merge', { project: projectKey })}#${NOT_READY_ID}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6519 D-15: Work → Analytics delivery metrics for this project. */
function openDeliveryMetrics(projectKey: string) {
  window.history.pushState({ tab: 'metrics' }, '', workLink('analytics', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6522 D-23: the project's customer feedback proposals in Work. */
function openFeedbackInWork(projectKey: string) {
  window.history.pushState({ tab: 'feedback' }, '', workLink('feedback', { project: projectKey }));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6397 FR-6: "Backlog page" opens the backlog sequencer; PAN-1999: on this project. */
function openBacklogPage(projectKey: string | null) {
  const url = projectKey ? `/backlog?project=${encodeURIComponent(projectKey)}` : '/backlog';
  window.history.pushState({ tab: 'backlog' }, '', url);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** PAN-6977: a lane of one uses the singular. Only one lane title is a plural noun. */
const laneWords = (title: string, count: number | '–') => (count === 1 && title === 'Parent tickets' ? 'parent ticket' : title.toLowerCase());

/** FR-17: the lane counts, for example "1 building · 2 in review", empty lanes left out. */
export function laneSummary(groups: ReadonlyArray<{ title: string; entries: readonly unknown[]; count?: number | '–' }>): string {
  const parts = groups.map(({ title, entries, count = entries.length }) => ({ title, count }))
    .filter(({ count }) => count !== 0).map(({ title, count }) => `${count} ${laneWords(title, count)}`);
  return parts.length > 0 ? parts.join(' · ') : 'nothing in flight';
}

/** PAN-7251: the counts so far, and that they are not all of them. */
function scanSummary(groups: Parameters<typeof laneSummary>[0], scan: ProjectScanGap, keptAt: string | undefined, nextTryAt: string | undefined): ReactNode {
  if (keptAt) return nextTryAt ? <>{laneSummary(groups)} · as of {scanTime(keptAt)}, <NextTry at={nextTryAt} /></> : `${laneSummary(groups)} · ${keptWords(scan, keptAt)}`;
  const some = groups.some(({ entries, count = entries.length }) => count !== 0);
  if (nextTryAt) return <>{some ? `${laneSummary(groups)} · ` : ''}<NextTry at={nextTryAt} /></>;
  return some ? `${laneSummary(groups)} · more ${scan === 'waiting' ? 'may be loading' : SCAN_WORDS[scan].short}` : SCAN_WORDS[scan].short;
}

function BacklogArea({ backlog, projectKey, filter, onClearFilter, sort, onOpenIssue, onRowAction }: {
  backlog: ProjectBacklog;
  projectKey: string | null;
  filter: string;
  onClearFilter: () => void;
  sort: IssueSort;
  onOpenIssue: (issueId: string) => void;
  onRowAction: (row: BacklogRow, action: RowAction) => void;
}) {
  if (backlog.state === 'loading') {
    return <div className={`${tableStyles.state} border-t border-border`} data-testid="backlog-loading">{BACKLOG_LOADING}</div>;
  }
  if (backlog.state === 'error') {
    return (
      <div className={`${tableStyles.state} border-t border-border`} data-testid="backlog-error">
        <span>{BACKLOG_ERROR}</span>
        <button type="button" className={tableStyles.linkButton} onClick={backlog.refetch}>Retry</button>
      </div>
    );
  }
  if (backlog.state === 'none') {
    return (
      <div className={`${tableStyles.state} border-t border-border`} data-testid="backlog-none">
        <span><NoTickets projectKey={projectKey}>{BACKLOG_NONE}</NoTickets></span>
        {/* PAN-1999 D-4: a project's first pass starts from the Backlog page. */}
        <button type="button" className={tableStyles.linkButton} onClick={() => openBacklogPage(projectKey)}>Backlog page</button>
      </div>
    );
  }
  return (
    <BacklogPanel
      rows={backlog.rows}
      filter={filter}
      onClearFilter={onClearFilter}
      sort={sort}
      onOpenIssue={onOpenIssue}
      onRowAction={onRowAction}
      onOpenBacklogPage={() => openBacklogPage(projectKey)}
    />
  );
}

/**
 * PAN-5294 §5a, PAN-6397 — the project Home's Pipeline card: a header with
 * the lane counts and the Work links, then one table holding the filter and
 * column sort, the non-empty lanes, the merge train line, and the backlog.
 */
export function ProjectOverview({
  projectKey,
  features,
  issueCosts,
  onOpenIssue,
  needsYouIssueIds,
  inReviewRef,
  agentsPending: agentDataPending = false,
  scan,
  keptAt,
  nextTryAt,
  issuePrefixes,
  isElsewhere,
  onStartIssue,
  held,
}: ProjectOverviewProps) {
  const derivedByIssueId = useDashboardStore(state => state.derivedIssueStateByIssueId);
  const { builders, loaded: buildersLoaded } = useIssueBuilders();
  const agentsPending = agentDataPending || !buildersLoaded;
  const acceptance = useAcceptanceProject(projectKey ?? null);
  const feedbackProjects = useFeedbackEnabledProjects(!!projectKey).projects;
  const feedbackEnabled = !!projectKey && feedbackProjects.some((project) => project.projectKey === projectKey);
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<IssueSort>(PICKUP_ORDER);

  const bucketedFeatures: BucketedFeature[] = features.map(feature => {
    const derived = derivedForFeature(feature, derivedByIssueId);
    return { feature, derived, phase: bucketFeaturePhase(feature, derived), builder: builders[feature.issueId.toUpperCase()] };
  });
  const groups = held?.groups ?? groupPipelineEntries(bucketedFeatures, { agentsPending });
  const wordsOf = useWordsOf();
  const backlog = useProjectBacklog({ projectKey: projectKey ?? null, prefixes: issuePrefixes, isElsewhere, laneIssueIds: held?.ids ?? laneIssueIds(groups), wordsOf });
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const now = useSharedTick().getTime();
  // An issue that runs already keeps its place in the backlog until the step, but not its reason to wait or its button Start.
  const running = new Map(bucketedFeatures.filter(({ feature }) => held?.unplaced.has(feature.issueId.toUpperCase())).map((entry) => [entry.feature.issueId.toUpperCase(), entry] as const));
  const rows = running.size === 0 ? backlog.rows : backlog.rows.map((row) => {
    const entry = running.get(row.issueId.toUpperCase());
    return entry ? { ...row, status: pipelineRowStatus(entry, false, { agentsPending }, { issue: issueByIdentifier(issuesRaw, row.issueId), now }) } : row;
  });
  const trainPlace = !held?.held ? undefined : held.below.has(TRAIN_PLACE) ? { height: held.below.get(TRAIN_PLACE) } : null;
  const nothingShown = held?.held === true && groups.length === 0;

  // What the person asks of the list shows in the true groups.
  const onFilter = (text: string) => { held?.release(); setFilter(text); };
  const onSort: typeof setSort = (next) => { held?.release(); setSort(next); };

  const onRowAction = (row: BacklogRow, action: RowAction) => {
    if (action === 'start') openStartIssueDialog({ projectKey, query: row.issueId });
    else if (action === 'plan') openIssuePlanDialog(row.issueId);
    else if (action === 'unpark') void writePickupLabels(queryClient, row.issueId, { parked: false });
    else onOpenIssue(row.issueId);
  };

  return (
    <section aria-label="Pipeline" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h3 className="shrink-0 text-[14px] font-semibold text-foreground">Pipeline</h3>
        <span className="min-w-0 text-[12px] text-muted-foreground" data-testid="pipeline-summary">{scan ? scanSummary(groups, scan, keptAt, nextTryAt) : nothingShown ? 'reading what is running' : laneSummary(groups)}</span>
        {/* PAN-6977: the links keep their words on one line and wrap as whole links. */}
        <div className="ml-auto flex flex-wrap justify-end gap-x-1">
        <button
          type="button"
          onClick={() => openInWork(projectKey ?? null)}
          className="shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Open in Work
        </button>
        {projectKey ? (
          <button
            type="button"
            data-testid="project-overview-delivery-metrics"
            onClick={() => openDeliveryMetrics(projectKey)}
            className="shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Delivery metrics
          </button>
        ) : null}
        {projectKey && acceptance.enabled ? (
          <button
            type="button"
            data-testid="project-overview-acceptance"
            onClick={() => openAcceptanceInWork(projectKey)}
            className="shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Acceptance in Work
          </button>
        ) : null}
        {projectKey && feedbackEnabled ? (
          <button
            type="button"
            data-testid="project-overview-feedback"
            onClick={() => openFeedbackInWork(projectKey)}
            className="shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Feedback in Work
          </button>
        ) : null}
        </div>
      </div>

      <div className="flex flex-col">
      {held && <ListChanges count={held.changes(backlog.rows)} onShow={held.release} />}
      <div className={tableStyles.card} data-testid="pipeline-section">
        <IssueTableHead
          filter={filter}
          onFilter={onFilter}
          placeholder={backlog.state === 'ready' ? 'Filter the pipeline and backlog' : 'Filter the pipeline'}
          sort={sort}
          onSort={(key) => onSort((current) => nextIssueSort(current, key))}
          onResetSort={() => onSort(PICKUP_ORDER)}
          onPickOrder={onSort}
        />
        <PipelineSection
          entries={bucketedFeatures}
          issueCosts={issueCosts}
          needsYouIssueIds={needsYouIssueIds}
          inReviewRef={inReviewRef}
          agentsPending={agentsPending}
          scan={scan}
          keptAt={keptAt}
          nextTryAt={nextTryAt}
          filter={filter}
          sort={sort}
          nodeById={backlog.nodeById}
          onOpenIssue={onOpenIssue}
          onStartIssue={onStartIssue}
          held={held}
          peek
        />
        {projectKey && <MergeTrainLine projectKey={projectKey} active onNavigateIssue={onOpenIssue} place={trainPlace} />}
        <BacklogArea
          backlog={{ ...backlog, rows }}
          projectKey={projectKey ?? null}
          filter={filter}
          onClearFilter={() => onFilter('')}
          sort={sort}
          onOpenIssue={onOpenIssue}
          onRowAction={onRowAction}
        />
      </div>
      </div>
    </section>
  );
}

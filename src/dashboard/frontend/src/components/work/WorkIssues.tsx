/**
 * Board and List are one page (PAN-8035): one bar of filters, one selection, two layouts. The page
 * stays mounted while the layout changes, so a change of the layout reads nothing again and keeps
 * every filter. The filters live in the address (`lib/work/workFilters.ts`).
 *
 * See docs/ISSUE-VIEW.md "Work: one selection, two layouts (PAN-8035)".
 */
import { useQuery } from '@tanstack/react-query';
import { Suspense, lazy } from 'react';

import { pauseAfterFailure } from '../../lib/readAgain';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { selectIssues, useDashboardStore } from '../../lib/store';
import { selectWorkIssues } from '../../lib/work/workIssues';
import { useWorkFilters, useWorkSearch } from '../../lib/work/workRoute';
import type { Issue } from '../../types';
import { generateMockRallyData } from '../KanbanBoard/kanban-utils';
import { KanbanSkeleton } from '../skeletons/KanbanSkeleton';
import { PipelineSkeleton } from '../skeletons/PipelineSkeleton';
import { FlywheelSteps } from './FlywheelSteps';
import { WorkFilterBar, type WorkLayout } from './WorkFilterBar';

const KanbanBoard = lazy(() => import('../KanbanBoard').then((m) => ({ default: m.KanbanBoard })));
const MetricsSummaryRow = lazy(() => import('../MetricsSummaryRow').then((m) => ({ default: m.MetricsSummaryRow })));
const PipelineView = lazy(() => import('../Pipeline/PipelineView').then((m) => ({ default: m.PipelineView })));

const CANCELED_READ_MS = 60_000;

/** The store has no canceled issues, so the server gives them. */
async function fetchCanceledIssues(): Promise<Issue[]> {
  const response = await fetch('/api/issues?cycle=canceled&includeCompleted=true');
  if (!response.ok) throw new Error(`Could not read the canceled issues (HTTP ${response.status})`);
  const issues: unknown = await response.json();
  if (!Array.isArray(issues)) throw new Error('Could not read the canceled issues');
  return issues as Issue[];
}

export interface WorkIssuesProps {
  layout: WorkLayout;
  /** A registered project key; `null` shows all projects. */
  project?: string | null;
  query?: string;
  keyboardShortcutsDisabled?: boolean;
  onSearchOpen?: () => void;
  onOpenIssue?: (issueId: string) => void;
}

export function WorkIssues({ layout, project = null, query = '', keyboardShortcutsDisabled = false, onSearchOpen, onOpenIssue }: WorkIssuesProps) {
  const filters = useWorkFilters();
  const mockRally = new URLSearchParams(useWorkSearch()).get('mockRally') === 'true';
  const stored = useDashboardStore(selectIssues) as Issue[];
  const derivedByIssueId = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const panesById = useDashboardStore((state) => state.backendPanesById);
  const resolver = useProjectResolver();
  const showsCanceled = filters.show === 'canceled';
  const canceled = useQuery({
    queryKey: ['issues-canceled'],
    queryFn: fetchCanceledIssues,
    enabled: showsCanceled,
    ...pauseAfterFailure(CANCELED_READ_MS),
  });
  const current = mockRally ? [...stored, ...generateMockRallyData()] : stored;
  const issues = showsCanceled ? canceled.data ?? [] : current;
  const selection = selectWorkIssues({ issues, derivedByIssueId, panes: Object.values(panesById), filters, project, query, resolver });

  // Without data the failure stays on the page while the next read runs.
  const canceledFailed = canceled.data === undefined && canceled.errorUpdateCount > 0;
  let instead: string | null = null;
  if (showsCanceled && canceled.data === undefined) {
    instead = canceledFailed ? 'Overdeck could not read the canceled issues. It asks again in 30 seconds.' : 'Loading the canceled issues…';
  } else if (showsCanceled && selection.total === 0) {
    instead = issues.length === 0 ? 'No canceled issues.' : 'No canceled issue matches the selected filters.';
  }

  return (
    <div data-component="work-issues" data-layout={layout} className="flex h-full w-full flex-col overflow-hidden">
      <WorkFilterBar layout={layout} filters={filters} selection={selection} onSearchOpen={onSearchOpen} />
      <div className="min-h-0 flex-1">
        {filters.show === 'flywheel' ? (
          <FlywheelSteps layout={layout} project={project} query={query} onOpenIssue={onOpenIssue} />
        ) : instead !== null ? (
          <p role="status" data-testid="work-issues-note" className="px-[22px] py-4 text-[13px] text-muted-foreground">{instead}</p>
        ) : layout === 'board' ? (
          <Suspense fallback={<div className="h-full w-full overflow-auto p-6"><KanbanSkeleton /></div>}>
            <div className="h-full w-full overflow-auto p-6">
              <MetricsSummaryRow />
              <KanbanBoard
                groups={selection.groups}
                filters={filters}
                selectedIssue={null}
                onSelectIssue={(issueId) => { if (issueId) onOpenIssue?.(issueId); }}
                keyboardShortcutsDisabled={keyboardShortcutsDisabled}
                project={project}
                query={query}
              />
            </div>
          </Suspense>
        ) : (
          <Suspense fallback={<PipelineSkeleton />}>
            <PipelineView groups={selection.groups} groupBy={filters.group} keyboardShortcutsDisabled={keyboardShortcutsDisabled} />
          </Suspense>
        )}
      </div>
    </div>
  );
}

/**
 * The Board of Work: the strip "Needs you" and one column per group. Which issues show, and in which
 * group, comes from `selectWorkIssues` through `work/WorkIssues.tsx`, the same as for the List (PAN-8035).
 */
import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useDashboardStore, selectAgents } from '../lib/store';
import {
  DndContext,
  DragOverlay,
  closestCorners,
  useDroppable,
} from '@dnd-kit/core';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Issue, Agent, STATUS_LABELS, CanonicalState } from '../types';
// PAN-1048 — SpecialistAgent type retired; specialist-style indicators now
// derive directly from role-tagged AgentSnapshots (review / test / ship).
import { openIssuePlanDialog } from '../lib/planDialogStore';
import { refreshDashboardState } from '../lib/refresh-dashboard-state';
import { toast } from 'sonner';
import { cleanupWorkspace } from '../lib/cleanupWorkspace';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';
import { getIssueWorkAgentMap } from '../lib/workAgents';
import { useBulkSelection } from '../hooks/useBulkSelection';
import { pauseAfterFailure } from '../lib/readAgain';
import { NO_WORK_FILTERS, type WorkFilters } from '../lib/work/workFilters';
import type { WorkGroup } from '../lib/work/workIssues';
import { BulkActionBar } from './BulkActionBar';
import { BulkCloseOutDialog } from './BulkCloseOutDialog';
import { BulkCloseOutProgress, type BulkCloseResult } from './BulkCloseOutProgress';
import { fetchCostsByIssue } from './frame/deck/issueCostRows';
import { useWorkspaceStackHealthQuery } from './CommandDeck/ZoneCOverviewTabs/queries';
import {
  AgentWarningDialog,
  TasksDialog,
  SyncPromptDialog,
  UndoToast,
} from './KanbanBoard/dialogs';
import { DragOverlayCard } from './KanbanBoard/cards';
import { ColumnContent } from './KanbanBoard/columns';
import { NeedsYouStrip } from './KanbanBoard/NeedsYouStrip';
import { useStandingOf, useStandingsReading } from './issue-times/useWordsOf';
import { BoardColumnNav } from './KanbanBoard/BoardColumnNav';
import { useDragDrop } from './KanbanBoard/hooks/useDragDrop';
import { DoneMore } from './work/DoneMore';
import { COLUMN_COLORS, applyDerivedStateToIssue } from './KanbanBoard/kanban-utils';
import type { IssueCost, PlanningState } from './KanbanBoard/types';
import { singleKeysOn } from '../lib/shortcuts/singleKeys';

export {
  applyDerivedStateToIssue,
  getPipelineCallToAction,
  groupByCanceledType,
  shouldShowAgentDoneBadge,
  shouldShowReviewReadyBadge,
} from './KanbanBoard/kanban-utils';

export {
  CompactChildCard,
  DragOverlayCard,
  DraggableCardWrapper,
  FeatureCard,
  IssueCard,
} from './KanbanBoard/cards';

export type { IssueCost } from './KanbanBoard/types';

// Fetch costs for all issues. It throws when the read fails, so that the costs stay on the cards.
async function fetchIssueCosts(): Promise<Record<string, IssueCost>> {
  const costMap: Record<string, IssueCost> = {};
  for (const issue of await fetchCostsByIssue()) {
    costMap[issue.issueId.toLowerCase()] = issue as unknown as IssueCost;
  }
  return costMap;
}

interface KanbanBoardProps {
  /** The groups of `selectWorkIssues`: one column each. */
  groups: readonly WorkGroup[];
  filters?: WorkFilters;
  selectedIssue?: string | null;
  onSelectIssue?: (issueId: string | null) => void;
  bulkSelectedIds?: Set<string>;
  onBulkToggle?: (issueId: string) => void;
  onBulkSelectAll?: (issueIds: string[]) => void;
  onBulkDeselectAll?: (issueIds: string[]) => void;
  keyboardShortcutsDisabled?: boolean; // PAN-1234: suppress j/k/Enter while palette/search is open
  project?: string | null; // PAN-6510: shared Work project key; null shows all projects
  query?: string; // PAN-6510: shared Work search text (issue id or title)
}
// Undo history entry
interface UndoEntry {
  issueId: string;
  fromStatus: CanonicalState;
  toStatus: CanonicalState;
  timestamp: number;
}

const openPlanWindow = (issue: Issue) => openIssuePlanDialog(issue.identifier);

export function KanbanBoard({ groups, filters = NO_WORK_FILTERS, selectedIssue: externalSelectedIssue, onSelectIssue: externalOnSelectIssue, bulkSelectedIds, onBulkToggle, onBulkSelectAll, onBulkDeselectAll, keyboardShortcutsDisabled = false, project = null, query = '' }: KanbanBoardProps) {
  const queryClient = useQueryClient();
  const [internalSelectedIssue, setInternalSelectedIssue] = useState<string | null>(null);
  // PAN-1234: keyboard navigation focus target on the Board lens.
  const [focusedIssueId, setFocusedIssueId] = useState<string | null>(null);
  const [tasksDialogIssue, setTasksDialogIssue] = useState<Issue | null>(null); // Tasks viewer
  const boardRef = useRef<HTMLDivElement>(null); // PAN-7061: scroll target for BoardColumnNav

  const standingOf = useStandingOf();
  const standingsReading = useStandingsReading();
  // Rally feature expand/collapse state (lifted from ColumnContent for expand/collapse all)
  const [collapsedFeatures, setCollapsedFeatures] = useState<Set<string>>(new Set());

  const toggleFeature = useCallback((featureId: string) => {
    setCollapsedFeatures(prev => {
      const next = new Set(prev);
      if (next.has(featureId)) {
        next.delete(featureId);
      } else {
        next.add(featureId);
      }
      return next;
    });
  }, []);

  // Undo state
  const [undoHistory, setUndoHistory] = useState<UndoEntry[]>([]);
  const [showUndoToast, setShowUndoToast] = useState(false);
  const [undoTimeoutId, setUndoTimeoutId] = useState<NodeJS.Timeout | null>(null);

  // Dialog states
  const [agentWarningDialog, setAgentWarningDialog] = useState<{
    open: boolean;
    issue: Issue | null;
    targetStatus: CanonicalState | null;
  }>({ open: false, issue: null, targetStatus: null });
  const [syncPromptDialog, setSyncPromptDialog] = useState<{
    open: boolean;
    issue: Issue | null;
  }>({ open: false, issue: null });

  // Use external state if provided, otherwise use internal state
  const selectedIssue = externalSelectedIssue !== undefined ? externalSelectedIssue : internalSelectedIssue;
  const onSelectIssue = externalOnSelectIssue || setInternalSelectedIssue;

  // Event-sourced state from Zustand store (PAN-433 read model)
  const {
    activeDragIssue,
    activeDragGroup,
    activeOverId,
    columns: groupColumns,
    dropAnimation,
    handleDragEnd,
    handleDragOver,
    handleDragStart,
    moveCard,
    sensors,
  } = useDragDrop(groups, filters.sort);
  const agents = useDashboardStore(selectAgents) as unknown as Agent[];
  const openIssue = useDashboardStore((state) => state.openIssue);
  const openXbriefViewer = useDashboardStore((state) => state.openXbriefViewer);
  // PAN-1048 — derive specialist-role agents (review / test / ship) from the
  // unified agent list. Replaces the retired specialistsByName projection.
  const specialists = useMemo(
    () => agents.filter(
      (a) => a.role === 'review' || a.role === 'test' || a.role === 'ship',
    ),
    [agents],
  );
  const derivedIssueStateByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  // A merged issue says so on its card, also while the tracker does not know it.
  const columns = groupColumns.map((column) => ({
    ...column,
    issues: column.issues.map((issue) => applyDerivedStateToIssue(issue, derivedIssueStateByIssueId[issue.identifier])),
  }));
  const issues = columns.flatMap((column) => column.issues);

  // Bulk selection state — key based on filters so selection survives data refreshes
  const internalBulkSelection = useBulkSelection(JSON.stringify([project, query, filters.show, filters.phase, filters.blocked, filters.noPr, filters.ready, filters.closedOut]));
  const bulkSelection = useMemo(() =>
    bulkSelectedIds && onBulkToggle && onBulkSelectAll && onBulkDeselectAll
      ? { selectedIds: bulkSelectedIds, toggle: onBulkToggle, selectAll: onBulkSelectAll, deselectAll: onBulkDeselectAll, clear: () => onBulkDeselectAll(Array.from(bulkSelectedIds)), isSelected: (id: string) => bulkSelectedIds.has(id), count: bulkSelectedIds.size }
      : internalBulkSelection,
    [bulkSelectedIds, onBulkToggle, onBulkSelectAll, onBulkDeselectAll, internalBulkSelection]
  );

  // Bulk close-out mutation
  const [bulkCloseResults, setBulkCloseResults] = useState<BulkCloseResult[]>([]);
  const [showBulkProgress, setShowBulkProgress] = useState(false);
  const [asksBulkCloseOut, setAsksBulkCloseOut] = useState(false);

  const bulkCloseOutMutation = useMutation({
    mutationFn: async (issueIds: string[]) => {
      const res = await fetch('/api/issues/bulk-close-out', {
        method: 'POST',
        headers: await dashboardMutationJsonHeaders(),
        body: JSON.stringify({ issueIds }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text.length < 200 ? text : `Failed to bulk close out (${res.status})`);
      }
      return res.json() as Promise<{ results: Array<{ issueId: string; success: boolean; error?: string; skipped?: boolean }> }>;
    },
    onSuccess: (data) => {
      setBulkCloseResults(prev => {
        const backendMap = new Map(data.results.map(r => [r.issueId, r]));
        return prev.map(p => {
          const backend = backendMap.get(p.issueId);
          if (backend) {
            return {
              issueId: p.issueId,
              status: backend.skipped ? 'skipped' : backend.success ? 'done' : 'failed',
              error: backend.error,
            };
          }
          // Backend response omitted this issueId — if already marked skipped (active-agent guardrail), preserve it
          if (p.status === 'skipped') return p;
          // Otherwise mark as failed so modal doesn't hang
          return { issueId: p.issueId, status: 'failed' as const, error: 'Missing from server response' };
        });
      });
      refreshDashboardState(queryClient);
    },
    onError: (err: Error, issueIds) => {
      setBulkCloseResults(prev => {
        const failedIds = new Set(issueIds);
        return prev.map(p => failedIds.has(p.issueId) ? { ...p, status: 'failed' as const, error: err.message } : p);
      });
    },
  });

  // The React Compiler memoizes this component. A manual memo with other dependencies than it finds
  // makes it skip the whole Board (reactCompilerCoverage.test.ts).
  const selectedIssues = issues.filter(i => bulkSelection.isSelected(i.identifier));
  // The issues that have at least one active agent; the Map and the Set keep the lookup O(1).
  const selectedIssueById = new Map(selectedIssues.map(issue => [issue.identifier.toLowerCase(), issue]));
  const activeAgentIssueIds = new Set<string>();
  for (const agent of agents) {
    if (!agent.issueId || agent.status === 'dead' || agent.status === 'stopped' || agent.status === 'failed') continue;
    const issue = selectedIssueById.get(agent.issueId.toLowerCase());
    if (agent.paused && derivedIssueStateByIssueId[issue?.identifier ?? '']?.state === 'merged') continue;
    activeAgentIssueIds.add(agent.issueId.toLowerCase());
  }
  const issuesWithAgents = selectedIssues.filter(issue => activeAgentIssueIds.has(issue.identifier.toLowerCase()));

  const handleBulkCloseOut = () => {
    setAsksBulkCloseOut(false);
    const issuesWithoutAgents = selectedIssues.filter(i => !issuesWithAgents.some(wa => wa.identifier === i.identifier));
    const ids = issuesWithoutAgents.map(i => i.identifier);

    // Mark skipped issues
    const results: BulkCloseResult[] = [
      ...issuesWithAgents.map(i => ({ issueId: i.identifier, status: 'skipped' as const })),
      ...ids.map(id => ({ issueId: id, status: 'pending' as const })),
    ];
    setBulkCloseResults(results);
    setShowBulkProgress(true);
    if (ids.length > 0) {
      bulkCloseOutMutation.mutate(ids);
    }
  };

  const handleCloseProgress = useCallback(() => {
    setShowBulkProgress(false);
    bulkSelection.clear();
  }, [bulkSelection]);

  // Move status mutation
  const moveStatusMutation = useMutation({
    mutationFn: async ({ issueId, targetStatus, syncToTracker }: { issueId: string; targetStatus: CanonicalState; syncToTracker?: boolean }) => {
      const res = await fetch(`/api/issues/${issueId}/move-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetStatus, syncToTracker }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to move issue');
      }
      return res.json();
    },
    onSuccess: async () => {
      await refreshDashboardState(queryClient);
    },
  });

  // Handle undo
  const handleUndo = useCallback(() => {
    if (undoHistory.length === 0) return;

    const lastEntry = undoHistory[undoHistory.length - 1];
    moveStatusMutation.mutate({
      issueId: lastEntry.issueId,
      targetStatus: lastEntry.fromStatus,
    });

    setUndoHistory(prev => prev.slice(0, -1));
    setShowUndoToast(false);
    if (undoTimeoutId) {
      clearTimeout(undoTimeoutId);
      setUndoTimeoutId(null);
    }
  }, [undoHistory, moveStatusMutation, undoTimeoutId]);

  // Keyboard shortcut for undo
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'z') {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleUndo]);

  // Show undo toast
  const showUndoNotification = useCallback((issueId: string, fromStatus: CanonicalState, toStatus: CanonicalState) => {
    setUndoHistory(prev => [...prev, { issueId, fromStatus, toStatus, timestamp: Date.now() }]);
    setShowUndoToast(true);

    if (undoTimeoutId) {
      clearTimeout(undoTimeoutId);
    }

    const timeoutId = setTimeout(() => {
      setShowUndoToast(false);
    }, 8000);
    setUndoTimeoutId(timeoutId);
  }, [undoTimeoutId]);

  // Confirm agent warning
  const confirmAgentMove = useCallback(() => {
    const { issue, targetStatus } = agentWarningDialog;
    if (!issue || !targetStatus) return;

    setAgentWarningDialog({ open: false, issue: null, targetStatus: null });

    const currentStatus = STATUS_LABELS[issue.status] as CanonicalState;

    if (targetStatus === 'done') {
      setSyncPromptDialog({ open: true, issue });
      return;
    }

    showUndoNotification(issue.identifier, currentStatus, targetStatus);
    moveStatusMutation.mutate({ issueId: issue.identifier, targetStatus });
  }, [agentWarningDialog, moveStatusMutation, showUndoNotification]);

  // Handle sync prompt response
  const handleSyncPrompt = useCallback(async (syncToTracker: boolean, options?: { cleanupWorkspace?: boolean; stopAgents?: boolean }) => {
    const { issue } = syncPromptDialog;
    if (!issue) return;

    setSyncPromptDialog({ open: false, issue: null });

    const currentStatus = STATUS_LABELS[issue.status] as CanonicalState;

    // Stop agents if requested
    if (options?.stopAgents) {
      const issueIdLower = issue.identifier.toLowerCase();
      const issueAgents = agents.filter(a => a.issueId?.toLowerCase() === issueIdLower);
      for (const agent of issueAgents) {
        try {
          await fetch(`/api/agents/${agent.id}`, { method: 'DELETE' });
        } catch (e) {
          console.error(`Failed to stop agent ${agent.id}:`, e);
        }
      }
    }

    // Cleanup workspace if requested
    if (options?.cleanupWorkspace) {
      try {
        await cleanupWorkspace(issue.identifier);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : `Failed to clean up the workspace of ${issue.identifier}`);
      }
    }

    showUndoNotification(issue.identifier, currentStatus, 'done');
    moveStatusMutation.mutate({ issueId: issue.identifier, targetStatus: 'done', syncToTracker });

    // Invalidate agents query to refresh the list
    if (options?.stopAgents) {
      queryClient.invalidateQueries({ queryKey: ['agents'] });
    }
  }, [syncPromptDialog, moveStatusMutation, showUndoNotification, agents, queryClient]);

  // Fetch costs for all issues
  const { data: issueCosts = {}, isLoading: costsLoading } = useQuery({
    queryKey: ['issueCosts'],
    queryFn: fetchIssueCosts,
    staleTime: 10000,
    ...pauseAfterFailure(60_000),
  });

  // The Rally features, for the button that opens and closes all of them.
  const allFeatureIds = issues.filter((issue) => issue.artifactType?.includes('PortfolioItem')).map((issue) => issue.identifier);
  const allExpanded = collapsedFeatures.size === 0;

  const issueWorkAgentsById = useMemo(() => getIssueWorkAgentMap(agents), [agents]);

  // Planning-state is embedded in each issue from the /api/issues response
  // (computed server-side via cheap filesystem checks). No per-card fetches needed.
  const planningStateById: Record<string, PlanningState> = Object.fromEntries(issues.map((issue) => [issue.identifier, {
    hasPlan: issue.hasPlan ?? false,
    hasTasks: issue.hasTasks ?? false,
    planningComplete: issue.planningComplete ?? false,
  }]));

  // Only issues with a branch at work have a stack. Asking for every issue made the address too long
  // for the server: 1961 IDs gave 21 KB, and it answered 431.
  const stackIssueIds = columns.filter((column) => column.id === 'building' || column.id === 'review').flatMap((column) => column.issues.map((issue) => issue.identifier));
  const stackHealthByIssue = useWorkspaceStackHealthQuery(stackIssueIds, pauseAfterFailure(30_000)).data?.workspaces ?? {};

  // PAN-1234: board-view keyboard navigation (j/k) goes through the columns that show.
  const boardColumns = columns.map((column) => column.issues.map((issue) => issue.identifier));
  const boardFlatIds = boardColumns.flat();

  // Drop focus when the focused card leaves the board or the lens changes.
  useEffect(() => {
    if (focusedIssueId && !boardFlatIds.includes(focusedIssueId)) {
      setFocusedIssueId(null);
    }
  }, [boardFlatIds, focusedIssueId]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (keyboardShortcutsDisabled) return;
      const target = e.target as HTMLElement;
      const inInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
      if (inInput || e.defaultPrevented) return;
      if (e.key !== 'j' && e.key !== 'k' && e.key !== 'Enter') return;

      if (e.key === 'Enter') {
        if (focusedIssueId && externalOnSelectIssue) {
          e.preventDefault();
          externalOnSelectIssue(focusedIssueId);
        }
        return;
      }

      if (!singleKeysOn()) return;
      e.preventDefault();

      if (boardFlatIds.length === 0) return;

      if (!focusedIssueId) {
        setFocusedIssueId(e.key === 'j' ? boardFlatIds[0] : boardFlatIds[boardFlatIds.length - 1]);
        return;
      }

      // Locate current column/row.
      let colIndex = -1;
      let rowIndex = -1;
      for (let c = 0; c < boardColumns.length; c += 1) {
        const r = boardColumns[c].indexOf(focusedIssueId);
        if (r !== -1) {
          colIndex = c;
          rowIndex = r;
          break;
        }
      }
      if (colIndex === -1) {
        setFocusedIssueId(e.key === 'j' ? boardFlatIds[0] : boardFlatIds[boardFlatIds.length - 1]);
        return;
      }

      if (e.key === 'j') {
        if (rowIndex + 1 < boardColumns[colIndex].length) {
          setFocusedIssueId(boardColumns[colIndex][rowIndex + 1]);
          return;
        }
        for (let c = colIndex + 1; c < boardColumns.length; c += 1) {
          if (boardColumns[c].length > 0) {
            setFocusedIssueId(boardColumns[c][0]);
            return;
          }
        }
        // At last card — stay put.
        return;
      }

      // e.key === 'k'
      if (rowIndex - 1 >= 0) {
        setFocusedIssueId(boardColumns[colIndex][rowIndex - 1]);
        return;
      }
      for (let c = colIndex - 1; c >= 0; c -= 1) {
        if (boardColumns[c].length > 0) {
          setFocusedIssueId(boardColumns[c][boardColumns[c].length - 1]);
          return;
        }
      }
      // At first card — stay put.
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [boardColumns, boardFlatIds, focusedIssueId, externalOnSelectIssue, keyboardShortcutsDisabled]);

  return (
    <div className="space-y-4">
        {/* The strip is not filtered by group, so it shows only beside all groups. */}
        {filters.show === null && filters.phase === null && <NeedsYouStrip onOpenIssue={openIssue} project={project} query={query} />}
        {allFeatureIds.length > 0 && (
          <button
            type="button"
            onClick={() => setCollapsedFeatures(new Set(allExpanded ? allFeatureIds : []))}
            className="flex items-center gap-1 rounded-lg border border-border bg-background px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={allExpanded ? 'Collapse all features' : 'Expand all features'}
          >
            {allExpanded ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            {allExpanded ? 'Collapse all' : 'Expand all'}
          </button>
        )}
        {columns.length > 1 && (
          <BoardColumnNav boardRef={boardRef} columns={columns.map((column) => ({ key: column.id, title: column.title, count: column.issues.length + column.more }))} />
        )}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCorners}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
        >
          <div ref={boardRef} className="flex gap-4 overflow-x-auto overflow-y-hidden pb-4" data-testid="board-columns">
            {columns.map((column) => {
              const columnIssueIds = column.issues.map((issue) => issue.identifier);
              const selectedInColumn = columnIssueIds.filter((id) => bulkSelection.isSelected(id));
              const allSelected = columnIssueIds.length > 0 && selectedInColumn.length === columnIssueIds.length;
              const someSelected = selectedInColumn.length > 0 && selectedInColumn.length < columnIssueIds.length;

            return (
              <DroppableColumn key={column.id} groupId={column.id} activeDragGroup={activeDragGroup} overId={activeOverId} issueIds={column.issues.map(i => i.id)} alone={columns.length === 1}>
                <div
                  className="flex-1 min-w-0"
                  data-testid={`kanban-column-${column.id}`}
                >
                  <div className={`border-t-4 ${COLUMN_COLORS[column.id] ?? 'border-border'} bg-card rounded-lg transition-colors`}>
                  <div className="px-4 py-3 border-b border-border bg-card">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          ref={(el) => {
                            if (el) el.indeterminate = someSelected;
                          }}
                          onChange={() => {
                            if (allSelected) {
                              bulkSelection.deselectAll(columnIssueIds);
                            } else {
                              bulkSelection.selectAll(columnIssueIds);
                            }
                          }}
                          className="w-4 h-4 rounded border-border text-primary focus:ring-primary cursor-pointer shrink-0"
                          aria-label={`Select all ${column.title}`}
                        />
                        <h2 className="font-semibold text-foreground">{column.title}</h2>
                      </div>
                      <span className="text-sm text-muted-foreground">{column.issues.length + column.more}</span>
                    </div>
                  </div>
                  <ColumnContent
                    issues={column.issues}
                    standingOf={standingOf}
                    standingsReading={standingsReading}
                    issueWorkAgentsById={issueWorkAgentsById}
                    agents={agents}
                    specialists={specialists}
                    issueCosts={issueCosts}
                    costsLoading={costsLoading}
                    selectedIssue={selectedIssue}
                    focusedIssueId={focusedIssueId}
                    onSelectIssue={onSelectIssue}
                    onOpenIssue={openIssue}
                    onMoveCard={moveCard}
                    onPlan={openPlanWindow}
                    onViewTasks={setTasksDialogIssue}
                    onViewXBrief={(issue) => openXbriefViewer(issue.identifier)}
                    collapsedFeatures={collapsedFeatures}
                    onToggleFeature={toggleFeature}
                    bulkSelectedIds={bulkSelection.selectedIds}
                    onBulkToggle={bulkSelection.toggle}
                    planningStateById={planningStateById}
                    workspaceByIssueId={stackHealthByIssue}
                    rollup={column.id === 'not-started'}
                  />
                  <DoneMore group={column} className="bg-card" />
                  {/* TODO(PAN-1242): + New issue column footer button — see PRD §4.7.6 */}
                  </div>
                </div>
              </DroppableColumn>
            );
            })}
          </div>
          <DragOverlay dropAnimation={dropAnimation}>
            {activeDragIssue ? <DragOverlayCard issue={activeDragIssue} /> : null}
          </DragOverlay>
        </DndContext>

      {/* Undo Toast */}
      <UndoToast
        isVisible={showUndoToast}
        onUndo={handleUndo}
        onClose={() => setShowUndoToast(false)}
      />

      {/* Agent Warning Dialog */}
      <AgentWarningDialog
        isOpen={agentWarningDialog.open}
        onClose={() => setAgentWarningDialog({ open: false, issue: null, targetStatus: null })}
        onConfirm={confirmAgentMove}
        issue={agentWarningDialog.issue}
      />

      {/* Sync Prompt Dialog */}
      <SyncPromptDialog
        isOpen={syncPromptDialog.open}
        onClose={() => setSyncPromptDialog({ open: false, issue: null })}
        onSync={handleSyncPrompt}
        issue={syncPromptDialog.issue}
      />

      {/* Tasks Dialog - view tasks for issue */}
      {tasksDialogIssue && (
        <TasksDialog
          issue={tasksDialogIssue}
          onClose={() => setTasksDialogIssue(null)}
        />
      )}

      {/* Bulk Action Bar */}
      <BulkActionBar
        count={selectedIssues.length}
        onCloseOut={() => setAsksBulkCloseOut(true)}
        onCancel={bulkSelection.clear}
      />

      {/* Closing several issues always asks first (PAN-8025) */}
      {asksBulkCloseOut && selectedIssues.length > 0 && (
        <BulkCloseOutDialog
          issues={selectedIssues}
          skipped={issuesWithAgents}
          onClose={() => setAsksBulkCloseOut(false)}
          onConfirm={handleBulkCloseOut}
        />
      )}

      {/* Bulk Close Out Progress */}
      <BulkCloseOutProgress
        isOpen={showBulkProgress}
        results={bulkCloseResults}
        onClose={handleCloseProgress}
      />
    </div>
  );
}

// DroppableColumn component
export function DroppableColumn({ groupId, activeDragGroup, overId, issueIds, alone = false, children }: { groupId: string; activeDragGroup?: string | null; overId?: string | null; issueIds?: string[]; alone?: boolean; children: React.ReactNode }) {
  const { isOver, setNodeRef } = useDroppable({
    id: groupId,
  });

  const isOverColumn = isOver || (overId !== undefined && overId !== null && (overId === groupId || issueIds?.includes(overId) === true));
  const isBlocked = isOverColumn && activeDragGroup !== undefined && activeDragGroup !== null && activeDragGroup !== groupId;

  return (
    <div
      ref={setNodeRef}
      data-testid={`droppable-column-${groupId}`}
      // 220 px is the least a card needs; the board scrolls sideways when five do not fit (PAN-7061).
      // One group alone does not stretch its cards over the page (PAN-8035).
      className={`flex-1 min-w-[min(220px,100%)] ${alone ? 'max-w-[480px] ' : ''}transition-all ${isBlocked ? 'cursor-not-allowed opacity-60' : isOverColumn ? 'rounded-lg outline outline-2 -outline-offset-2 outline-primary/40' : ''}`}
    >
      {children}
    </div>
  );
}

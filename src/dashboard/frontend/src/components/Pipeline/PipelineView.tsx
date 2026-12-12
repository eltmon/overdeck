import { useMemo, useRef, useState, useEffect } from 'react';
import { defaultRangeExtractor } from '@tanstack/react-virtual';
import { currencySymbol } from '@overdeck/contracts';
import { useMoneyFormat } from '../../lib/displayCurrency';

import { useCostStream, type CostEvent } from '../../hooks/useCostStream';
import { useRollingSpend } from '../../hooks/useRollingSpend';
import { useDashboardStore, selectAgents, selectIssues } from '../../lib/store';
import {
  agentActivityByIssue,
  agentPhaseVerb,
  comparePipelineIssues,
  derivedForIssue,
  firstAgentByIssueId,
  getPipelineIssuePhase,
  hasActualPendingQuestion,
  hasReleasedLabel,
  isOutsidePipeline,
  issueIdsWithLiveReviewer,
  PIPELINE_BOARD_PHASES,
  reviewPhaseVerb,
  shipRowStatus,
  workAgentByIssue,
  type AgentPhaseFacts,
  type IssueAgentActivity,
  type PipelineIssuePhase,
  type ReviewPhaseVerb,
  type ShipRowStatus,
  type WorkAgentRecord,
} from '../../lib/pipeline-state';
import { useSharedTick } from '../../lib/useSharedTick';
import { useVirtualList } from '../../lib/useVirtualList';
import { cn } from '../../lib/utils';
import type { Agent, DerivedIssueState, Issue } from '../../types';
import MetricStrip from '../primitives/MetricStrip';
import PhaseHeader from '../primitives/PhaseHeader';
import IssueRow, { type IssueRowPriority } from '../primitives/IssueRow';
import { AutoMergeToggle } from '../AutoMergeToggle';
import { Money } from '../shared/Money';
import TopBar from '../primitives/TopBar';
import VerbBadge from '../primitives/VerbBadge';
import { IssueActionMenu } from '../IssueActionMenu';

// 'todo' (raw backlog) is intentionally excluded from the rendered phases — only
// Definition-of-Ready issues surface, in the 'ready' lane (PAN-1966). Backlog is
// still grouped (see groupedIssues) but never shown.
const PHASES: PipelineIssuePhase[] = [...PIPELINE_BOARD_PHASES];

// PAN-6446: the phases flatten into one virtualized list of header and issue rows.
type PipelineFlatRow =
  | { kind: 'header'; key: string; phase: PipelineIssuePhase }
  | { kind: 'issue'; key: string; phase: PipelineIssuePhase; issue: Issue };

const HEADER_ROW_ESTIMATE = 40;
const ISSUE_ROW_ESTIMATE = 62;

/** The last header index at or above `startIndex`: the phase at the top of the viewport. */
function activeHeader(headerIndexes: number[], startIndex: number): number | undefined {
  let active: number | undefined;
  for (const index of headerIndexes) {
    if (index > startIndex) break;
    active = index;
  }
  return active;
}
const PHASE_FILTERS: Array<PipelineIssuePhase | 'all'> = ['all', ...PHASES];

const PRIORITY_MAP: Record<number, IssueRowPriority> = {
  1: 'urgent',
  2: 'high',
  3: 'medium',
  4: 'low',
};

type PipelineFilterState = {
  phase: PipelineIssuePhase | 'all';
  projects: string[];
  blocked: boolean;
  noPr: boolean;
};

type ProjectOption = {
  id: string;
  name: string;
};

function priorityForIssue(priority: number): IssueRowPriority {
  return PRIORITY_MAP[priority] ?? 'low';
}

function agentSub(agent: Agent) {
  return [agent.model, agent.status].filter(Boolean).join(' · ');
}

function readFilterState(): PipelineFilterState {
  if (typeof window === 'undefined') {
    return { phase: 'all', projects: [], blocked: false, noPr: false };
  }

  const params = new URLSearchParams(window.location.search);
  const phaseParam = params.get('phase');
  const phase = PHASES.includes(phaseParam as PipelineIssuePhase) ? (phaseParam as PipelineIssuePhase) : 'all';
  const projects = params.get('projects')?.split(',').map((project) => project.trim()).filter(Boolean) ?? [];

  return {
    phase,
    projects,
    blocked: params.has('blocked'),
    noPr: params.has('noPr'),
  };
}

function replaceFilterUrl(filter: PipelineFilterState) {
  if (typeof window === 'undefined') return;

  const url = new URL(window.location.href);
  if (filter.phase === 'all') {
    url.searchParams.delete('phase');
  } else {
    url.searchParams.set('phase', filter.phase);
  }

  if (filter.projects.length > 0) {
    url.searchParams.set('projects', filter.projects.join(','));
  } else {
    url.searchParams.delete('projects');
  }

  if (filter.blocked) {
    url.searchParams.set('blocked', '1');
  } else {
    url.searchParams.delete('blocked');
  }

  if (filter.noPr) {
    url.searchParams.set('noPr', '1');
  } else {
    url.searchParams.delete('noPr');
  }

  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

function projectOptionForIssue(issue: Issue): ProjectOption | null {
  if (!issue.project) return null;
  return { id: issue.project.id || issue.project.name, name: issue.project.name };
}

/** The forge refuses this PR — red checks or a conflict. */
function isBlockedFromMerge(derived?: DerivedIssueState | null) {
  return Boolean(
    derived?.pr &&
      derived.state !== 'merged' &&
      derived.state !== 'closed' &&
      (derived.pr.checks === 'red' || derived.pr.mergeable === false),
  );
}

/** An open PR that is not yet ready to merge. */
function isOpenMergeRequest(derived?: DerivedIssueState | null) {
  return Boolean(derived?.pr && derived.state !== 'ready' && derived.state !== 'merged' && derived.state !== 'closed');
}

function filterMatchesShipModifier(filter: PipelineFilterState, derived?: DerivedIssueState | null) {
  if (filter.phase !== 'ship') return true;
  if (filter.blocked && !isBlockedFromMerge(derived)) return false;
  if (filter.noPr && !isOpenMergeRequest(derived)) return false;
  return true;
}

function formatDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const safeMs = Math.max(0, ms);
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function MetricIcon({ label }: { label: string }) {
  return <span aria-hidden="true">{label}</span>;
}

const SHIP_BADGE: Record<ShipRowStatus, 'READY TO MERGE' | 'MERGED · NEEDS CLOSE-OUT' | 'CLOSED'> = {
  'ready-to-merge': 'READY TO MERGE',
  'needs-close-out': 'MERGED · NEEDS CLOSE-OUT',
  closed: 'CLOSED',
};

/**
 * PAN-6349: the Ship filter's Blocked/No PR chips force an unmerged open-PR
 * row (`isBlockedFromMerge` / `isOpenMergeRequest`) into the ship group for
 * display, even though `getPipelineIssuePhase` would never put it there.
 * `shipRowStatus` has no way to know the row is unmerged and falls through
 * to its 'needs-close-out' default, asserting a merge that has not happened
 * — so these forced rows get the review verb (or a blocked verb) instead.
 */
function shipFilterForcedBadge(derived: DerivedIssueState | undefined, reviewerLive: boolean): 'MERGE BLOCKED' | 'CI BLOCKED' | ReviewPhaseVerb {
  if (derived?.pr?.mergeable === false) return 'MERGE BLOCKED';
  if (derived?.pr?.checks === 'red') return 'CI BLOCKED';
  return reviewPhaseVerb(derived, reviewerLive);
}

function verbBadgeForPhase(phase: PipelineIssuePhase, issue: Issue, derived: DerivedIssueState | undefined, reviewerLive: boolean, agentFacts: AgentPhaseFacts) {
  if (phase === 'ship') {
    if (isBlockedFromMerge(derived) || isOpenMergeRequest(derived)) {
      return <VerbBadge variant={shipFilterForcedBadge(derived, reviewerLive)} />;
    }
    return <VerbBadge variant={SHIP_BADGE[shipRowStatus(derived, issue)]} />;
  }
  if (phase === 'review') return <VerbBadge variant={reviewPhaseVerb(derived, reviewerLive)} />;
  if (phase === 'work' || phase === 'plan') return <VerbBadge variant={agentPhaseVerb(phase, agentFacts)} />;
  if (phase === 'ready') return <VerbBadge variant="READY" />;
  return <VerbBadge variant="QUEUED FOR PLAN" />;
}

type PipelineViewProps = {
  onSearchOpen?: () => void;
  onTabChange?: (tab: string) => void;
  /** PAN-1234: suppress j/k/Enter shortcuts while search/command palette is open. */
  keyboardShortcutsDisabled?: boolean;
};

type PipelineIssueRowProps = {
  issue: Issue;
  phase: PipelineIssuePhase;
  agent?: Agent;
  costEvents?: CostEvent[];
  now: Date;
  onOpen: (issueId: string) => void;
  /** PAN-1234: keyboard navigation focus indicator. */
  focused?: boolean;
  derived?: DerivedIssueState;
  reviewerLive: boolean;
  activity?: IssueAgentActivity;
  workAgent?: WorkAgentRecord;
};

function PipelineIssueRow({ issue, phase, agent, costEvents, now, onOpen, focused = false, derived, reviewerLive, activity, workAgent }: PipelineIssueRowProps) {
  const [openSignal, setOpenSignal] = useState(0);
  const costSum = costEvents?.reduce((sum, event) => sum + event.cost, 0) ?? 0;
  const ledger = {
    runtime: agent?.startedAt
      ? formatDuration(now.getTime() - new Date(agent.startedAt).getTime())
      : undefined,
    cost: costSum > 0 ? <Money usd={costSum} mode="compact" /> : undefined,
  };
  const agentFacts: AgentPhaseFacts = { activity, workAgent, planComplete: issue.planningComplete === true, released: hasReleasedLabel(issue) };
  // PAN-1234: override the phase verb with INPUT when the agent has an actual
  // pending operator question (hasActualPendingQuestion covers count/prompt).
  const verbBadge = hasActualPendingQuestion(agent) ? <VerbBadge variant="INPUT" /> : verbBadgeForPhase(phase, issue, derived, reviewerLive, agentFacts);

  return (
    <IssueRow
      issueId={issue.identifier}
      phase={phase}
      priority={priorityForIssue(issue.priority)}
      title={issue.title}
      project={issue.project ? { name: issue.project.name } : undefined}
      labels={issue.labels.slice(0, 3)}
      verbBadge={verbBadge}
      agent={agent ? { name: agent.id, sub: agentSub(agent) } : undefined}
      ledger={ledger}
      assignee={issue.assignee ? { name: issue.assignee.name } : undefined}
      focused={focused}
      onOpen={onOpen}
      onContextMenu={() => setOpenSignal((value) => value + 1)}
      peek
      actionMenu={<IssueActionMenu issueId={issue.identifier} mode="overflow-only" className="inline-flex" openSignal={openSignal} />}
      trailingBadge={<AutoMergeToggle issueId={issue.identifier} variant="badge" compact />}
    />
  );
}

export function PipelineView({ onSearchOpen, onTabChange, keyboardShortcutsDisabled = false }: PipelineViewProps = {}) {
  const { formatCost, display } = useMoneyFormat();
  const issues = useDashboardStore(selectIssues) as Issue[];
  const derivedByIssueId = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const agents = useDashboardStore(selectAgents) as unknown as Agent[];
  const backendPanesById = useDashboardStore((state) => state.backendPanesById);
  // PAN-5934: a plain const, not useMemo — scripts/lint-manual-memo.sh ratchets
  // new useMemo/useCallback/memo call sites (React Compiler owns memoization).
  const liveReviewerIssueIds = issueIdsWithLiveReviewer(Object.values(backendPanesById));
  // A number, never the Set itself — the Set is a new object every render and
  // would recompute metricTiles on every render if used as a memo dependency.
  const liveReviewerCount = liveReviewerIssueIds.size;
  const openIssue = useDashboardStore((state) => state.openIssue);
  const drawerIssueId = useDashboardStore((state) => state.drawer.issueId);
  const [filter, setFilter] = useState(readFilterState);
  // PAN-1234: keyboard navigation focus target on the Pipeline lens.
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const { eventsByIssue } = useCostStream({ limit: 500 });
  const { totalCost: spend24h } = useRollingSpend();
  const now = useSharedTick(30000);
  // PAN-6067: plain consts, like liveReviewerIssueIds above — React Compiler memoizes.
  const agentActivity = agentActivityByIssue(Object.values(backendPanesById));
  const workAgents = workAgentByIssue(agents, now.getTime());
  // PAN-6446: a phase-pill click scrolls once the filtered rows have rendered.
  const pendingPhaseScroll = useRef<PipelineIssuePhase | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef<number>(0);

  useEffect(() => {
    if (drawerIssueId === null && savedScrollTop.current > 0) {
      const el = scrollContainerRef.current;
      if (el) {
        window.requestAnimationFrame(() => {
          el.scrollTop = savedScrollTop.current;
        });
      }
    }
  }, [drawerIssueId]);

  useEffect(() => {
    const handlePopState = () => setFilter(readFilterState());
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const agentByIssueId = useMemo(() => firstAgentByIssueId(agents), [agents]);

  const projectOptions = useMemo(() => {
    const map = new Map<string, ProjectOption>();
    for (const issue of issues) {
      const option = projectOptionForIssue(issue);
      if (option && !map.has(option.id)) {
        map.set(option.id, option);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [issues]);

  const groupedIssues = useMemo(() => {
    const groups: Record<PipelineIssuePhase, Issue[]> = {
      ship: [],
      review: [],
      work: [],
      plan: [],
      ready: [],
      todo: [],
    };

    for (const issue of issues) {
      if (isOutsidePipeline(issue)) continue;

      const projectOption = projectOptionForIssue(issue);
      if (filter.projects.length > 0 && (!projectOption || !filter.projects.includes(projectOption.id))) {
        continue;
      }

      const derived = derivedForIssue(derivedByIssueId, issue);
      let phase = getPipelineIssuePhase(derived, issue);

      if (filter.phase === 'ship' && (isBlockedFromMerge(derived) || isOpenMergeRequest(derived))) {
        phase = 'ship';
      }

      if (filter.phase !== 'all' && phase !== filter.phase) {
        continue;
      }

      if (!filterMatchesShipModifier(filter, derived)) {
        continue;
      }

      groups[phase].push(issue);
    }

    for (const phase of PHASES) {
      groups[phase].sort(comparePipelineIssues);
    }

    return groups;
  }, [filter, issues, derivedByIssueId]);

  const visiblePhases = filter.phase === 'all' ? PHASES : [filter.phase];

  // PAN-1234: ordered list of visible pipeline rows for j/k navigation.
  const pipelineIssueIds = useMemo(() => {
    return visiblePhases.flatMap((phase) => groupedIssues[phase].map((issue) => issue.identifier));
  }, [visiblePhases, groupedIssues]);

  // PAN-6446: plain consts; the React Compiler memoizes them.
  const flatRows: PipelineFlatRow[] = [];
  const headerIndexes: number[] = [];
  const phaseStart: Partial<Record<PipelineIssuePhase, number>> = {};
  const issueIndex = new Map<string, number>();
  for (const phase of visiblePhases) {
    phaseStart[phase] = flatRows.length;
    headerIndexes.push(flatRows.length);
    flatRows.push({ kind: 'header', key: `header:${phase}`, phase });
    for (const issue of groupedIssues[phase]) {
      issueIndex.set(issue.identifier, flatRows.length);
      flatRows.push({ kind: 'issue', key: `issue:${issue.identifier}`, phase, issue });
    }
  }
  const list = useVirtualList({
    count: flatRows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => flatRows[index]!.key,
    estimateSize: (index) => (flatRows[index]!.kind === 'header' ? HEADER_ROW_ESTIMATE : ISSUE_ROW_ESTIMATE),
    overscan: 8,
    // Keep the header of the phase at the top of the viewport mounted, so it
    // stays sticky while its rows scroll under it.
    rangeExtractor: (range) => {
      const sticky = activeHeader(headerIndexes, range.startIndex);
      const indexes = defaultRangeExtractor(range);
      if (sticky === undefined || indexes.includes(sticky)) return indexes;
      return [sticky, ...indexes];
    },
  });
  // The same start index the rangeExtractor saw, not the first overscanned row.
  const stickyHeaderIndex = activeHeader(headerIndexes, list.rangeStart);
  const { scrollToIndex } = list;

  // Drop selection when the selected row leaves the filtered list.
  useEffect(() => {
    if (selectedIssueId && !pipelineIssueIds.includes(selectedIssueId)) {
      setSelectedIssueId(null);
    }
  }, [pipelineIssueIds, selectedIssueId]);

  // Scroll the focused row into view when it changes (it may not be mounted).
  const selectedIndex = selectedIssueId ? issueIndex.get(selectedIssueId) ?? -1 : -1;
  useEffect(() => {
    if (selectedIndex >= 0) scrollToIndex(selectedIndex, { align: 'auto' });
  }, [selectedIndex, scrollToIndex]);

  // A phase pill scrolls to its phase header once the filtered rows render.
  useEffect(() => {
    const phase = pendingPhaseScroll.current;
    if (!phase) return;
    const index = phaseStart[phase];
    if (index === undefined) return;
    pendingPhaseScroll.current = null;
    scrollToIndex(index, { align: 'start' });
  });

  // PAN-1234: j/k row navigation; Enter opens the selected row.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (keyboardShortcutsDisabled) return;
      const target = e.target as HTMLElement;
      const inInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
      if (inInput || e.defaultPrevented) return;
      if (e.key !== 'j' && e.key !== 'k' && e.key !== 'Enter') return;

      if (e.key === 'Enter') {
        if (selectedIssueId) {
          e.preventDefault();
          savedScrollTop.current = scrollContainerRef.current?.scrollTop ?? 0;
          openIssue(selectedIssueId);
        }
        return;
      }

      if (pipelineIssueIds.length === 0) return;
      e.preventDefault();

      if (!selectedIssueId) {
        setSelectedIssueId(pipelineIssueIds[0]);
        return;
      }

      const index = pipelineIssueIds.indexOf(selectedIssueId);
      if (index === -1) {
        setSelectedIssueId(pipelineIssueIds[0]);
        return;
      }

      if (e.key === 'j') {
        setSelectedIssueId(pipelineIssueIds[(index + 1) % pipelineIssueIds.length]);
      } else {
        setSelectedIssueId(pipelineIssueIds[(index - 1 + pipelineIssueIds.length) % pipelineIssueIds.length]);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [keyboardShortcutsDisabled, openIssue, pipelineIssueIds, selectedIssueId]);

  // PAN-5934: a plain computation, not useMemo — adding liveReviewerCount (a
  // plain-const number derived from a fresh Set every render) to a
  // hand-written useMemo's dependency array breaks the React Compiler's
  // manual-memo preservation check (PreserveManualMemo: "this dependency may
  // be modified later"), skipping the whole component's auto-memoization.
  // The compiler memoizes this itself.
  const metricTilesActiveIssues = issues.filter((issue) => {
    if (isOutsidePipeline(issue)) return false;
    // Active issues = the pipeline set (the rendered lanes), NOT all open
    // issues — raw backlog ('todo') is excluded so the header matches the
    // Definition-of-Ready lanes below (PAN-1966).
    return getPipelineIssuePhase(derivedForIssue(derivedByIssueId, issue), issue) !== 'todo';
  }).length;
  const metricTilesWorkRunning = Array.from(agentActivity.values()).filter((activity) => activity.workActive).length;
  const metricTilesReadyToShip = Object.values(derivedByIssueId).filter((derived) => derived.state === 'ready').length;

  const metricTiles = [
    { id: 'active', eyebrow: 'Active issues', value: metricTilesActiveIssues, sub: 'open pipeline', icon: <MetricIcon label="●" />, signal: 'info' as const },
    { id: 'work', eyebrow: 'Work running', value: metricTilesWorkRunning, sub: 'issues with a working agent', icon: <MetricIcon label="▶" />, signal: 'info' as const },
    { id: 'review', eyebrow: 'Review running', value: liveReviewerCount, sub: 'active reviewers', icon: <MetricIcon label="◆" />, signal: 'review' as const },
    { id: 'ship', eyebrow: 'Ship', value: metricTilesReadyToShip, sub: 'ready to merge', icon: <MetricIcon label="↑" />, signal: 'success' as const },
    { id: 'spend', eyebrow: 'Spend', value: spend24h === undefined ? '—' : formatCost(spend24h, { mode: 'compact' }), sub: '24h spend', icon: <MetricIcon label={currencySymbol(display)} />, signal: 'cost' as const },
  ];

  function updateFilter(next: PipelineFilterState, scrollToPhase?: PipelineIssuePhase) {
    setFilter(next);
    replaceFilterUrl(next);
    if (scrollToPhase) pendingPhaseScroll.current = scrollToPhase;
  }

  function selectPhase(phase: PipelineIssuePhase | 'all') {
    const next = { ...filter, phase };
    updateFilter(next, phase === 'all' ? undefined : phase);
  }

  function toggleProject(projectId: string) {
    const projects = filter.projects.includes(projectId)
      ? filter.projects.filter((selected) => selected !== projectId)
      : [...filter.projects, projectId];
    updateFilter({ ...filter, projects });
  }

  function toggleShipModifier(modifier: 'blocked' | 'noPr') {
    updateFilter({ ...filter, phase: 'ship', [modifier]: !filter[modifier] }, 'ship');
  }

  return (
    <section className="flex h-full w-full flex-col overflow-hidden bg-background" data-component="pipeline-view">
      <TopBar
        title="Pipeline"
        breadcrumb="Unified operations"
        search={
          onSearchOpen ? (
            <button
              type="button"
              data-component="pipeline-search-trigger"
              onClick={onSearchOpen}
              className="flex h-[32px] w-full min-w-[280px] items-center gap-[8px] rounded-[var(--radius-lg)] border border-border bg-card px-[10px] text-[12px] text-muted-foreground hover:border-primary/40 hover:text-foreground"
            >
              Search issues, agents, branches…
            </button>
          ) : undefined
        }
        segmentedControl={
          onTabChange ? (
            <div
              data-component="pipeline-segmented-control"
              className="flex items-center gap-[2px] rounded-[var(--radius-lg)] border border-border bg-card p-[2px]"
            >
              {(['List', 'Board', 'Analytics'] as const).map((label) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={label === 'List'}
                  onClick={() => {
                    if (label === 'Board') onTabChange('kanban');
                    else if (label === 'Analytics') onTabChange('metrics');
                  }}
                  className={cn(
                    'rounded-[calc(var(--radius-lg)-2px)] px-[10px] py-[5px] text-[12px] font-medium leading-none text-muted-foreground transition-colors hover:text-foreground',
                    label === 'List' && 'bg-accent text-foreground',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : undefined
        }
        actions={
          onSearchOpen ? (
            <button
              type="button"
              data-component="pipeline-start-agent"
              onClick={onSearchOpen}
              className="flex h-[32px] items-center gap-[6px] rounded-[var(--radius-lg)] bg-primary px-[14px] text-[12px] font-medium text-primary-foreground hover:bg-primary/90"
            >
              <span aria-hidden="true">▶</span>
              Start agent
            </button>
          ) : undefined
        }
      />
      <MetricStrip columns={5} tiles={metricTiles} />
      <div className="flex shrink-0 flex-wrap items-center gap-[8px] border-b border-border bg-background px-[22px] py-[10px]" data-component="pipeline-filter-row">
        <div className="flex items-center gap-[4px] rounded-[var(--radius-sm)] border border-border bg-card p-[2px]" aria-label="Pipeline phase filter">
          {PHASE_FILTERS.map((phase) => (
            <button
              key={phase}
              type="button"
              className={cn(
                'rounded-[calc(var(--radius-sm)-2px)] px-[9px] py-[5px] text-[11px] font-medium capitalize text-muted-foreground transition-colors hover:text-foreground',
                filter.phase === phase && 'bg-accent text-foreground',
              )}
              aria-pressed={filter.phase === phase}
              onClick={() => selectPhase(phase)}
            >
              {phase}
            </button>
          ))}
        </div>
        {projectOptions.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-[6px]" aria-label="Pipeline project filter">
            {projectOptions.map((project) => {
              const selected = filter.projects.includes(project.id);
              return (
                <button
                  key={project.id}
                  type="button"
                  className={cn(
                    'rounded-full border border-border px-[9px] py-[5px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground',
                    selected && 'border-primary/50 bg-primary/10 text-foreground',
                  )}
                  aria-pressed={selected}
                  onClick={() => toggleProject(project.id)}
                >
                  {project.name}
                </button>
              );
            })}
          </div>
        )}
        <div className="ml-auto flex items-center gap-[6px]" aria-label="Pipeline merge modifiers">
          <button
            type="button"
            className={cn(
              'rounded-[var(--radius-sm)] border border-border px-[9px] py-[5px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground',
              filter.phase === 'ship' && filter.blocked && 'border-warning/50 bg-warning/10 text-foreground',
            )}
            aria-pressed={filter.phase === 'ship' && filter.blocked}
            onClick={() => toggleShipModifier('blocked')}
          >
            Blocked
          </button>
          <button
            type="button"
            className={cn(
              'rounded-[var(--radius-sm)] border border-border px-[9px] py-[5px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground',
              filter.phase === 'ship' && filter.noPr && 'border-info/50 bg-info/10 text-foreground',
            )}
            aria-pressed={filter.phase === 'ship' && filter.noPr}
            onClick={() => toggleShipModifier('noPr')}
          >
            No PR
          </button>
        </div>
      </div>
      <div ref={scrollContainerRef} className="flex-1 overflow-auto">
        {visiblePhases.every((phase) => groupedIssues[phase].length === 0) ? (
          <div
            data-component="pipeline-empty-state"
            className="mx-[22px] mt-[24px] rounded-[18px] border border-dashed border-border bg-card px-6 py-10 text-center text-sm text-muted-foreground"
          >
            No issues match the selected filters.
          </div>
        ) : (
          <div className="relative w-full" style={{ height: list.totalSize }}>
            {list.virtualItems.map((item) => {
              const row = flatRows[item.index]!;
              const sticky = row.kind === 'header' && item.index === stickyHeaderIndex;
              // The active header is the one row in normal flow: position
              // sticky keeps it at the top while its phase's rows scroll under.
              const style = sticky
                ? { position: 'sticky' as const, top: 0, zIndex: 1, width: '100%' }
                : { position: 'absolute' as const, top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` };
              if (row.kind === 'header') {
                return (
                  <div
                    key={item.key}
                    ref={list.measureElement}
                    data-index={item.index}
                    data-component="pipeline-phase"
                    data-phase={row.phase}
                    style={style}
                  >
                    <PhaseHeader phase={row.phase} count={groupedIssues[row.phase].length} />
                  </div>
                );
              }
              const issue = row.issue;
              return (
                <div key={item.key} ref={list.measureElement} data-index={item.index} data-phase={row.phase} style={style}>
                  <PipelineIssueRow
                    issue={issue}
                    phase={row.phase}
                    agent={agentByIssueId.get(issue.identifier.toLowerCase())}
                    costEvents={eventsByIssue[issue.identifier]}
                    now={now}
                    focused={selectedIssueId === issue.identifier}
                    onOpen={(id) => { savedScrollTop.current = scrollContainerRef.current?.scrollTop ?? 0; openIssue(id); }}
                    derived={derivedForIssue(derivedByIssueId, issue)}
                    reviewerLive={liveReviewerIssueIds.has(issue.identifier.toUpperCase())}
                    activity={agentActivity.get(issue.identifier.toUpperCase())}
                    workAgent={workAgents.get(issue.identifier.toUpperCase())}
                  />
                </div>
              );
            })}
          </div>
        )}
        <div className="h-[72px]" data-component="pipeline-footer-empty" />
      </div>
    </section>
  );
}

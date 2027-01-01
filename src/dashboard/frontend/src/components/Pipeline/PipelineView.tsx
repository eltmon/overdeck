/**
 * The List of Work: the numbers and the rows. Which issues show, and in which groups, comes from
 * `selectWorkIssues` through `WorkIssues.tsx`, the same as for the Board (PAN-8035).
 */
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
  derivedForIssue,
  firstAgentByIssueId,
  getPipelineIssuePhase,
  hasReleasedLabel,
  isOutsidePipeline,
  issueIdsWithLiveReviewer,
  workAgentByIssue,
  type AgentPhaseFacts,
  type AgentPhaseVerb,
  type IssueAgentActivity,
  type WorkAgentRecord,
} from '../../lib/pipeline-state';
import { useSharedTick } from '../../lib/useSharedTick';
import { useVirtualList } from '../../lib/useVirtualList';
import type { WorkGrouping } from '../../lib/work/workFilters';
import { listOrder, sectionsBy, type WorkGroup } from '../../lib/work/workIssues';
import type { Agent, Issue } from '../../types';
import MetricStrip from '../primitives/MetricStrip';
import PhaseHeader, { type PhaseHeaderPhase } from '../primitives/PhaseHeader';
import IssueRow, { type IssueRowPriority } from '../primitives/IssueRow';
import { AutoMergeToggle } from '../AutoMergeToggle';
import { Money } from '../shared/Money';
import VerbBadge from '../primitives/VerbBadge';
import { IssueActionMenu } from '../IssueActionMenu';
import { IssueStateLine } from '../issue-times/IssueStateLine';
import { useStandingOf, useStandingsReading } from '../issue-times/useWordsOf';
import type { IssueStanding } from '../CommandDeck/issueStanding';
import { NoTickets } from '../tickets-being-read/TicketsBeingRead';
import { DoneMore } from '../work/DoneMore';
import { singleKeysOn } from '../../lib/shortcuts/singleKeys';

// PAN-6446: the groups flatten into one virtualized list of header and issue rows.
type PipelineFlatRow =
  | { kind: 'header'; key: string; group: WorkGroup }
  | { kind: 'issue'; key: string; group: WorkGroup; issue: Issue }
  | { kind: 'more'; key: string; group: WorkGroup };

const HEADER_ROW_ESTIMATE = 40;
const ISSUE_ROW_ESTIMATE = 62;
const MORE_ROW_ESTIMATE = 33;
const ROW_ESTIMATES = { header: HEADER_ROW_ESTIMATE, issue: ISSUE_ROW_ESTIMATE, more: MORE_ROW_ESTIMATE };

/** The last header index at or above `startIndex`: the group at the top of the viewport. */
function activeHeader(headerIndexes: number[], startIndex: number): number | undefined {
  let active: number | undefined;
  for (const index of headerIndexes) {
    if (index > startIndex) break;
    active = index;
  }
  return active;
}

const PRIORITY_MAP: Record<number, IssueRowPriority> = {
  1: 'urgent',
  2: 'high',
  3: 'medium',
  4: 'low',
};

function priorityForIssue(priority: number): IssueRowPriority {
  return PRIORITY_MAP[priority] ?? 'low';
}

function agentSub(agent: Agent) {
  return [agent.model, agent.status].filter(Boolean).join(' · ');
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

/** These verbs say the state of the issue a second time: the row's own line has the word for it (PAN-8028). */
const STATE_VERBS: ReadonlySet<AgentPhaseVerb> = new Set(['WORK RUNNING', 'PLANNING', 'PLAN READY']);

/** The badge of a row: what its agent does, where the word does not say it. */
function agentVerb(phase: PhaseHeaderPhase, facts: AgentPhaseFacts): AgentPhaseVerb | null {
  if (phase !== 'work' && phase !== 'plan') return null;
  const verb = agentPhaseVerb(phase, facts);
  return STATE_VERBS.has(verb) ? null : verb;
}

type PipelineViewProps = {
  /** The groups of `selectWorkIssues`. */
  groups: readonly WorkGroup[];
  /** Sections by project or by label in place of the groups. */
  groupBy?: WorkGrouping | null;
  /** PAN-1234: suppress j/k/Enter shortcuts while search/command palette is open. */
  keyboardShortcutsDisabled?: boolean;
};

type PipelineIssueRowProps = {
  issue: Issue;
  phase: PhaseHeaderPhase;
  agent?: Agent;
  costEvents?: CostEvent[];
  now: Date;
  onOpen: (issueId: string) => void;
  /** PAN-1234: keyboard navigation focus indicator. */
  focused?: boolean;
  activity?: IssueAgentActivity;
  workAgent?: WorkAgentRecord;
  standing: IssueStanding | null;
  /** From the list's one `useStandingsReading`. */
  reading: boolean;
};

function PipelineIssueRow({ issue, phase, agent, costEvents, now, onOpen, focused = false, activity, workAgent, standing, reading }: PipelineIssueRowProps) {
  const [openSignal, setOpenSignal] = useState(0);
  const costSum = costEvents?.reduce((sum, event) => sum + event.cost, 0) ?? 0;
  const ledger = {
    runtime: agent?.startedAt
      ? formatDuration(now.getTime() - new Date(agent.startedAt).getTime())
      : undefined,
    cost: costSum > 0 ? <Money usd={costSum} mode="compact" /> : undefined,
  };
  const agentFacts: AgentPhaseFacts = { activity, workAgent, planComplete: issue.planningComplete === true, released: hasReleasedLabel(issue) };
  const verb = agentVerb(phase, agentFacts);

  return (
    <IssueRow
      issueId={issue.identifier}
      phase={phase}
      priority={priorityForIssue(issue.priority)}
      title={issue.title}
      project={issue.project ? { name: issue.project.name } : undefined}
      labels={issue.labels.slice(0, 3)}
      verbBadge={verb && <VerbBadge variant={verb} />}
      stateLine={<IssueStateLine issueId={issue.identifier} standing={standing} className="mr-[6px] leading-[1.35]" reading={reading} />}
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

export function PipelineView({ groups, groupBy = null, keyboardShortcutsDisabled = false }: PipelineViewProps) {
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
  const standingOf = useStandingOf();
  const standingsReading = useStandingsReading();
  const drawerIssueId = useDashboardStore((state) => state.drawer.issueId);
  // PAN-1234: the row that j and k chose. It is the key of the row, because an issue with two labels has two rows.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const { eventsByIssue } = useCostStream({ limit: 500 });
  const { totalCost: spend24h } = useRollingSpend();
  const now = useSharedTick(30000);
  // PAN-6067: plain consts, like liveReviewerIssueIds above — React Compiler memoizes.
  const agentActivity = agentActivityByIssue(Object.values(backendPanesById));
  const workAgents = workAgentByIssue(agents, now.getTime());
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

  const agentByIssueId = useMemo(() => firstAgentByIssueId(agents), [agents]);

  // PAN-6446: plain consts; the React Compiler memoizes them.
  const ordered = listOrder(groups);
  const sections = groupBy ? sectionsBy(ordered, groupBy) : ordered;
  // The color and the sign of a row say its own group, also in a section by project or by label.
  const phaseOf = new Map(groups.flatMap((group) => group.issues.map((issue) => [issue.identifier, group.phase] as const)));
  const flatRows: PipelineFlatRow[] = [];
  const headerIndexes: number[] = [];
  for (const group of sections) {
    headerIndexes.push(flatRows.length);
    flatRows.push({ kind: 'header', key: `header:${group.id}`, group });
    for (const issue of group.issues) flatRows.push({ kind: 'issue', key: `issue:${group.id}:${issue.identifier}`, group, issue });
  }
  const done = groups.find((group) => group.id === 'done');
  if (done) flatRows.push({ kind: 'more', key: 'more', group: done });
  const issueRows = flatRows.filter((row) => row.kind === 'issue');
  const issueRowKeys = issueRows.map((row) => row.key);
  const list = useVirtualList({
    count: flatRows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => flatRows[index]!.key,
    estimateSize: (index) => ROW_ESTIMATES[flatRows[index]!.kind],
    overscan: 8,
    // Keep the header of the group at the top of the viewport mounted, so it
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
  const selectedIndex = selectedKey ? flatRows.findIndex((row) => row.key === selectedKey) : -1;
  useEffect(() => {
    if (selectedKey && selectedIndex < 0) setSelectedKey(null);
  }, [selectedIndex, selectedKey]);

  // Scroll the focused row into view when it changes (it may not be mounted).
  useEffect(() => {
    if (selectedIndex >= 0) scrollToIndex(selectedIndex, { align: 'auto' });
  }, [selectedIndex, scrollToIndex]);

  // Another choice of groups starts at the top.
  const sectionIds = groupBy ?? sections.map((group) => group.id).join();
  const shownSections = useRef(sectionIds);
  useEffect(() => {
    if (shownSections.current === sectionIds) return;
    shownSections.current = sectionIds;
    scrollToIndex(0, { align: 'start' });
  }, [sectionIds, scrollToIndex]);

  // PAN-1234: j/k row navigation; Enter opens the selected row.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (keyboardShortcutsDisabled) return;
      const target = e.target as HTMLElement;
      const inInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
      if (inInput || e.defaultPrevented) return;
      if (e.key !== 'j' && e.key !== 'k' && e.key !== 'Enter') return;

      if (e.key === 'Enter') {
        const selected = issueRows.find((row) => row.key === selectedKey);
        if (selected) {
          e.preventDefault();
          savedScrollTop.current = scrollContainerRef.current?.scrollTop ?? 0;
          openIssue(selected.issue.identifier);
        }
        return;
      }

      if (issueRowKeys.length === 0 || !singleKeysOn()) return;
      e.preventDefault();

      const index = selectedKey ? issueRowKeys.indexOf(selectedKey) : -1;
      const step = e.key === 'j' ? 1 : -1;
      setSelectedKey(index === -1 ? issueRowKeys[0]! : issueRowKeys[(index + step + issueRowKeys.length) % issueRowKeys.length]!);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [keyboardShortcutsDisabled, openIssue, issueRows, issueRowKeys, selectedKey]);

  // PAN-5934: a plain computation, not useMemo — adding liveReviewerCount (a
  // plain-const number derived from a fresh Set every render) to a
  // hand-written useMemo's dependency array breaks the React Compiler's
  // manual-memo preservation check (PreserveManualMemo: "this dependency may
  // be modified later"), skipping the whole component's auto-memoization.
  // The compiler memoizes this itself.
  const metricTilesActiveIssues = issues.filter((issue) => {
    if (isOutsidePipeline(issue)) return false;
    // Active issues = the pipeline set, NOT all open issues: raw backlog
    // ('todo') does not count (PAN-1966). The tile counts no filter (PAN-8035, D-9).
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

  return (
    <section className="@container flex h-full w-full flex-col overflow-hidden bg-background" data-component="pipeline-view">
      <MetricStrip columns={5} tiles={metricTiles} />
      <div ref={scrollContainerRef} className="flex-1 overflow-auto">
        {issueRows.length === 0 ? (
          <div
            data-component="pipeline-empty-state"
            className="mx-[22px] mt-[24px] rounded-[18px] border border-dashed border-border bg-card px-6 py-10 text-center text-sm text-muted-foreground"
          >
            <NoTickets>No issues match the selected filters.</NoTickets>
          </div>
        ) : (
          <div className="relative w-full" style={{ height: list.totalSize }}>
            {list.virtualItems.map((item) => {
              const row = flatRows[item.index]!;
              const sticky = row.kind === 'header' && item.index === stickyHeaderIndex;
              // The active header is the one row in normal flow: position
              // sticky keeps it at the top while its group's rows scroll under.
              const style = sticky
                ? { position: 'sticky' as const, top: 0, zIndex: 1, width: '100%' }
                : { position: 'absolute' as const, top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` };
              if (row.kind === 'more') {
                return <div key={item.key} ref={list.measureElement} data-index={item.index} style={style}><DoneMore group={row.group} className="px-[22px]" /></div>;
              }
              if (row.kind === 'header') {
                return (
                  <div
                    key={item.key}
                    ref={list.measureElement}
                    data-index={item.index}
                    data-component="pipeline-phase"
                    data-phase={row.group.phase}
                    data-group={row.group.id}
                    style={style}
                  >
                    <PhaseHeader phase={row.group.phase} title={row.group.title} count={row.group.issues.length + row.group.more} />
                  </div>
                );
              }
              const issue = row.issue;
              return (
                <div key={item.key} ref={list.measureElement} data-index={item.index} data-phase={row.group.phase} data-group={row.group.id} style={style}>
                  <PipelineIssueRow
                    issue={issue}
                    phase={phaseOf.get(issue.identifier) ?? row.group.phase}
                    agent={agentByIssueId.get(issue.identifier.toLowerCase())}
                    costEvents={eventsByIssue[issue.identifier]}
                    now={now}
                    focused={selectedKey === row.key}
                    onOpen={(id) => { savedScrollTop.current = scrollContainerRef.current?.scrollTop ?? 0; openIssue(id); }}
                    activity={agentActivity.get(issue.identifier.toUpperCase())}
                    workAgent={workAgents.get(issue.identifier.toUpperCase())}
                    standing={standingOf(issue.identifier)}
                    reading={standingsReading}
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

import { useEffect, useRef, type ReactNode } from 'react';
import { defaultRangeExtractor } from '@tanstack/react-virtual';
import { useDndContext } from '@dnd-kit/core';
import { Issue, Agent } from '../../../types';
import { useVirtualList } from '../../../lib/useVirtualList';
import type { WorkspaceData } from '../../CommandDeck/ZoneCOverviewTabs/queries';
import { buildHierarchy } from '../kanban-utils';
import type { IssueCost, PlanningState } from '../types';
import { CompactChildCard, DraggableCardWrapper, FeatureCard, IssueCard } from '../cards';
import { backlogGroups, BacklogRollup } from '../BacklogRollup';
import type { StandingOf } from '../../issue-times/useWordsOf';
import { useTicketsBeingRead } from '../../tickets-being-read/useTicketsBeingRead';

const ROLLUP_THRESHOLD = 30;
/** PAN-6446: flat columns above this many cards render only the cards in view. */
const COLUMN_VIRTUALIZE_THRESHOLD = 25;
const CARD_ESTIMATE = 176;

/**
 * A flat column's cards through useVirtualList. The card being dragged stays
 * mounted (dnd-kit needs its node), and a focused or selected card is brought
 * into the window before its own scrollIntoView runs.
 */
function VirtualizedColumnList({ issues, renderIssueCard, focusedIssueId, selectedIssue }: {
  issues: Issue[];
  renderIssueCard: (issue: Issue) => ReactNode;
  focusedIssueId?: string | null;
  selectedIssue: string | null | undefined;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeId = useDndContext().active?.id;
  const activeIndex = activeId === undefined ? -1 : issues.findIndex((issue) => issue.id === activeId);
  const list = useVirtualList({
    count: issues.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => issues[index]!.id,
    estimateSize: () => CARD_ESTIMATE,
    overscan: 4,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      if (activeIndex < 0 || indexes.includes(activeIndex)) return indexes;
      return [...indexes, activeIndex].sort((a, b) => a - b);
    },
  });
  const targetId = focusedIssueId ?? selectedIssue;
  const targetIndex = targetId ? issues.findIndex((issue) => issue.identifier === targetId) : -1;
  const { scrollToIndex } = list;
  useEffect(() => {
    if (targetIndex >= 0) scrollToIndex(targetIndex, { align: 'auto' });
  }, [targetIndex, scrollToIndex]);

  return (
    <div ref={scrollRef} data-component="virtualized-column" className="p-2 max-h-[calc(100vh-220px)] overflow-y-auto">
      <div className="relative w-full" style={{ height: list.totalSize }}>
        {list.virtualItems.map((item) => (
          <div
            key={item.key}
            ref={list.measureElement}
            data-index={item.index}
            className="pb-2"
            style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
          >
            {renderIssueCard(issues[item.index]!)}
          </div>
        ))}
      </div>
    </div>
  );
}

// ColumnContent — renders issues with Rally hierarchy grouping
export function ColumnContent({
  issues,
  standingOf,
  standingsReading,
  issueWorkAgentsById,
  agents,
  specialists,
  issueCosts,
  costsLoading,
  selectedIssue,
  focusedIssueId,
  onSelectIssue,
  onOpenIssue,
  onMoveCard,
  onPlan,
  onViewTasks,
  onViewXBrief,
  collapsedFeatures,
  onToggleFeature,
  bulkSelectedIds,
  onBulkToggle,
  planningStateById,
  workspaceByIssueId,
  rollup = false,
}: {
  issues: Issue[];
  standingOf: StandingOf;
  /** From the board's one `useStandingsReading`. */
  standingsReading?: boolean;
  issueWorkAgentsById: Map<string, Agent[]>;
  agents: Agent[];
  /** PAN-1048 — role-tagged agents (review / test / ship). */
  specialists: Agent[];
  issueCosts: Record<string, IssueCost>;
  costsLoading?: boolean;
  selectedIssue: string | null | undefined;
  /** PAN-1234: keyboard navigation focus target. */
  focusedIssueId?: string | null;
  onSelectIssue: (id: string | null) => void;
  onOpenIssue: (id: string) => void;
  /** Puts a card next to another one of this column (PAN-8431). */
  onMoveCard?: (issueId: string, targetId: string, side: 'before' | 'after') => void;
  onPlan: (issue: Issue) => void;
  onViewTasks: (issue: Issue) => void;
  onViewXBrief?: (issue: Issue) => void;
  collapsedFeatures: Set<string>;
  onToggleFeature: (featureId: string) => void;
  bulkSelectedIds?: Set<string>;
  onBulkToggle?: (issueId: string) => void;
  planningStateById?: Record<string, PlanningState>;
  workspaceByIssueId?: Record<string, WorkspaceData>;
  /** PAN-2908 C-BOARD: render the backlog rollup above ROLLUP_THRESHOLD. */
  rollup?: boolean;
}) {
  const isReading = useTicketsBeingRead().length > 0;
  // Check if any Rally issues with hierarchy exist
  const hasRallyHierarchy = issues.some(i => i.artifactType?.includes('PortfolioItem'));
  const hierarchy = hasRallyHierarchy ? buildHierarchy(issues) : null;

  const isRolledUp = !hierarchy && rollup && issues.length > ROLLUP_THRESHOLD;

  // The cards above and below each card, as the person sees them.
  const lists = hierarchy
    ? [hierarchy.filter((group) => group.type === 'orphan').map((group) => group.children[0]!)]
    : isRolledUp ? backlogGroups(issues).map((group) => group.issues) : [issues];
  const neighbors = new Map(lists.flatMap((list) => list.map((issue, index) => [
    issue.identifier,
    { above: list[index - 1]?.identifier, below: list[index + 1]?.identifier },
  ] as const)));

  const renderIssueCard = (issue: Issue) => {
    const { above, below } = neighbors.get(issue.identifier) ?? {};
    const issueIdLower = issue.identifier.toLowerCase();
    const workAgents = issueWorkAgentsById.get(issueIdLower) ?? [];
    const workAgent = workAgents[0];
    const planningAgent = agents.find(
      (a) => a.issueId?.toLowerCase() === issueIdLower && a.id?.startsWith('planning-')
    );
    const issueSpecialists = specialists.filter(
      (s) => s.issueId?.toLowerCase() === issueIdLower && s.status !== 'stopped'
    );

    return (
      <DraggableCardWrapper key={issue.id} issue={issue}>
        <IssueCard
          issue={issue}
        standing={standingOf(issue.identifier)}
        reading={standingsReading}
        workAgent={workAgent}
        workAgents={workAgents}
        planningAgent={planningAgent}
        specialists={issueSpecialists}
        cost={issueCosts[issue.identifier.toLowerCase()]}
        costsLoading={costsLoading}
        isSelected={selectedIssue === issue.identifier}
        isFocused={focusedIssueId === issue.identifier}
        onSelect={() => onOpenIssue(issue.identifier)}
        onMoveUp={onMoveCard && above ? () => onMoveCard(issue.identifier, above, 'before') : undefined}
        onMoveDown={onMoveCard && below ? () => onMoveCard(issue.identifier, below, 'after') : undefined}
        onPlan={() => onPlan(issue)}
        onViewTasks={(i) => onViewTasks(i)}
        onViewXBrief={onViewXBrief ? (i) => onViewXBrief(i) : undefined}
        isBulkSelected={bulkSelectedIds?.has(issue.identifier)}
        onBulkToggle={onBulkToggle ? () => onBulkToggle(issue.identifier) : undefined}
        planningState={planningStateById?.[issue.identifier]}
          workspace={workspaceByIssueId?.[issue.identifier.toUpperCase()]}
        />
      </DraggableCardWrapper>
    );
  };

  if (issues.length === 0) {
    return (
      <div className="p-2 space-y-2 max-h-[calc(100vh-220px)] overflow-y-auto">
        <div className="text-center text-muted-foreground py-8 text-sm">
          {isReading ? 'None so far' : 'No issues'}
        </div>
      </div>
    );
  }

  // Flat rendering (no hierarchy)
  if (!hierarchy) {
    // PAN-2908 C-BOARD: the backlog column rolls up by project instead of
    // rendering a wall of hundreds of cards.
    if (isRolledUp) {
      return (
        <div className="p-2 max-h-[calc(100vh-220px)] overflow-y-auto">
          <BacklogRollup issues={issues} renderCard={renderIssueCard} onOpenIssue={onOpenIssue} />
        </div>
      );
    }
    if (issues.length > COLUMN_VIRTUALIZE_THRESHOLD) {
      return (
        <VirtualizedColumnList
          issues={issues}
          renderIssueCard={renderIssueCard}
          focusedIssueId={focusedIssueId}
          selectedIssue={selectedIssue}
        />
      );
    }
    return (
      <div className="p-2 space-y-2 max-h-[calc(100vh-220px)] overflow-y-auto">
        {issues.map(renderIssueCard)}
      </div>
    );
  }

  // Hierarchical rendering with Feature groups
  return (
    <div className="p-2 space-y-2 max-h-[calc(100vh-220px)] overflow-y-auto">
      {hierarchy.map((group) => {
        if (group.type === 'orphan') {
          return renderIssueCard(group.children[0]);
        }

        // Feature group
        const feature = group.feature!;
        const isExpanded = !collapsedFeatures.has(feature.identifier);

        return (
          <FeatureCard
            key={`feature-${feature.id}`}
            feature={feature}
            childCount={group.children.length}
            isExpanded={isExpanded}
            onToggle={() => onToggleFeature(feature.identifier)}
            isSelected={selectedIssue === feature.identifier}
            onSelect={() => onSelectIssue(
              selectedIssue === feature.identifier ? null : feature.identifier
            )}
            onPlan={() => onPlan(feature)}
            onViewTasks={() => onViewTasks(feature)}
            onViewXBrief={onViewXBrief ? () => onViewXBrief(feature) : undefined}
            planningState={planningStateById?.[feature.identifier]}
          >
            {group.children.map(child => (
              <CompactChildCard
                key={child.id}
                issue={child}
                agents={agents}
                isSelected={selectedIssue === child.identifier}
                onSelect={() => onSelectIssue(
                  selectedIssue === child.identifier ? null : child.identifier
                )}
              />
            ))}
          </FeatureCard>
        );
      })}
    </div>
  );
}

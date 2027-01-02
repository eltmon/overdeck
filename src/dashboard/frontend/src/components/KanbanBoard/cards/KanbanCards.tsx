import { useState, useCallback, useEffect, useRef } from 'react';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { ChevronDown, ChevronRight, FileText, List, ScrollText } from 'lucide-react';
import { useDashboardStore, selectBackendPanes, selectDerivedIssueState } from '../../../lib/store';
import { Issue, Agent, STATUS_LABELS } from '../../../types';
import { getFriendlyModelName } from '../../../lib/dashboard-utils';
import { deriveIssueActionPhase } from '../../../lib/issueActions';
import { derivePipelineState } from '../../../lib/issuePipelineState';
import { phaseRailState, planSkippedReason } from '../../../lib/simple/phases';
import { PhaseDots } from '../../issue-detail/PhaseDots';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueAnchor, keepBrowserMenu } from '../../issue-link/IssueAnchor';
import { TrackerButton } from '../../issue-link/TrackerButton';
import { useConvoDock } from '../../../lib/convoDock';
import { hasActualPendingQuestion, isClosedIssue } from '../../../lib/pipeline-state';
import { cn } from '../../../lib/utils';
import { isAgentSessionAttachable } from '../../../lib/workAgents';
import { IssueActionMenu, type IssueActionPinnedComponent } from '../../IssueActionMenu';
import IssueCardPrimitive from '../../primitives/IssueCard';
import { CostBreakdownModal } from '../../CostBreakdownModal';
import type { WorkspaceData } from '../../CommandDeck/ZoneCOverviewTabs/queries';
import { TrackerShadowBadges } from '../badges';
import { avatarGradient, cardAvatarInitials, formatRuntime, getCostColor } from '../kanban-utils';
import { Money } from '../../shared/Money';
import type { IssueCost, PlanningState } from '../types';
import { StartAgentCta } from '../../issue-view';
import { IssueStateLine } from '../../issue-times/IssueStateLine';
import type { IssueStanding } from '../../CommandDeck/issueStanding';
import { DeftScopeSummary } from '../../deft/DeftScopeSummary';

// Feature card — rich card for Rally Features with progress and expand/collapse
// Children (user stories) render INSIDE the card
export function FeatureCard({
  feature,
  childCount,
  isExpanded,
  onToggle,
  isSelected,
  onSelect,
  onPlan,
  onViewTasks,
  onViewXBrief,
  planningState: planningStateProp,
  children,
}: {
  feature: Issue;
  childCount: number;
  isExpanded: boolean;
  onToggle: () => void;
  isSelected?: boolean;
  onSelect?: () => void;
  onPlan?: () => void;
  onViewTasks?: () => void;
  onViewXBrief?: () => void;
  planningState?: PlanningState;
  children?: React.ReactNode;
}) {
  const completed = feature.completedChildCount ?? 0;
  const inProgress = feature.inProgressChildCount ?? 0;
  const total = feature.totalChildCount ?? childCount;
  const progressPct = total > 0 ? Math.round((completed / total) * 100) : 0;

  // Check if derived status differs from raw Rally state
  const hasDerivedDiff = feature.derivedStatus && feature.rawTrackerState &&
    ((feature.derivedStatus === 'in_progress' && feature.rawTrackerState !== 'Developing') ||
     (feature.derivedStatus === 'closed' && feature.rawTrackerState !== 'Done'));

  const hasPlan = planningStateProp?.hasPlan ?? feature.hasPlan ?? false;
  const hasTasks = planningStateProp?.hasTasks ?? feature.hasTasks ?? false;
  const planLabelExists = hasPlan || feature.labels?.some(l => l.toLowerCase() === 'planned');

  return (
    <IssueCardPrimitive
      issueId={feature.identifier}
      priority={feature.priority}
      selected={isSelected}
      onClick={onSelect}
      className="rounded-lg bg-popover hover:translate-y-0"
    >
      <div
        className="relative flex items-start gap-2 px-3 py-2.5 cursor-pointer hover:bg-primary/10 transition-colors"
      >
        <div className="flex items-center gap-1 shrink-0 mt-0.5" onClick={(e) => { e.stopPropagation(); onToggle(); }}>
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-primary/70" />
          ) : (
            <ChevronRight className="w-4 h-4 text-primary/70" />
          )}
          {childCount > 0 && (
            <span className="text-[10px] font-medium text-primary/60 min-w-[1rem] text-center">
              {childCount}
            </span>
          )}
        </div>
        <div className="flex-1 min-w-0" onClick={onSelect}>
          <div className="flex items-center gap-2 flex-wrap">
            {feature.project && (
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: feature.project.color || '#6b7280' }}
              />
            )}
            <IssueAnchor issueId={feature.identifier} onOpen={onSelect} onContextMenu={keepBrowserMenu} className="text-xs font-medium text-primary hover:text-primary/80" />
            <TrackerButton issueId={feature.identifier} url={feature.url} className="-my-[5px]" />
            {hasDerivedDiff && (
              <span className="px-1.5 py-0.5 rounded text-xs font-medium badge-bg-warning text-warning-foreground">
                derived
              </span>
            )}
            <TrackerShadowBadges issue={feature} />
          </div>
          <p className="text-sm text-foreground mt-1 line-clamp-2"><IssueAnchor issueId={feature.identifier} onOpen={onSelect}>{feature.title}</IssueAnchor></p>

          {/* Progress bar and summary */}
          {total > 0 && (
            <div className="mt-2">
              <div className="w-full h-1.5 bg-muted rounded-full overflow-hidden">
                <div
                  className="h-full bg-success rounded-full transition-all"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <span className="text-[11px] text-muted-foreground mt-0.5 block">
                {completed}/{total} done{inProgress > 0 ? `, ${inProgress} active` : ''}
              </span>
            </div>
          )}

          {/* Action bar for features — Plan, xBRIEF, Tasks; NO Start Agent */}
          <div className="mt-2 flex items-center gap-2 flex-wrap rounded-xl border border-border/70 bg-card/80 px-2.5 py-2">
            {STATUS_LABELS[feature.status] !== 'done' && STATUS_LABELS[feature.status] !== 'canceled' && (
              <button
                data-testid={`action-plan-${feature.identifier}`}
                onClick={(e) => { e.stopPropagation(); onPlan && onPlan(); }}
                className={`flex items-center gap-1 text-xs transition-colors ${
                  planLabelExists
                    ? 'text-success hover:text-success/80'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                title={planLabelExists ? 'See plan / continue planning' : 'Plan'}
              >
                <FileText className="w-3.5 h-3.5" />
                {planLabelExists ? 'See Plan' : 'Plan'}
              </button>
            )}
            {(hasTasks || (hasPlan && !hasTasks)) && (
              <button
                data-testid={`action-tasks-${feature.identifier}`}
                onClick={(e) => { e.stopPropagation(); onViewTasks && onViewTasks(); }}
                className="flex items-center gap-1 text-xs text-success hover:text-success/80 transition-colors"
                title="Tasks"
              >
                <List className="w-3.5 h-3.5" />
                Tasks
              </button>
            )}
            {hasPlan && (
              <button
                data-testid={`action-xbrief-${feature.identifier}`}
                onClick={(e) => { e.stopPropagation(); onViewXBrief && onViewXBrief(); }}
                className="flex items-center gap-1 text-xs text-success hover:text-success/80 transition-colors"
                title="xBRIEF"
              >
                <ScrollText className="w-3.5 h-3.5" />
                xBRIEF
              </button>
            )}
          </div>
        </div>
      </div>
      {/* Child stories rendered inside the card */}
      {isExpanded && children && (
        <div className="relative border-t border-border/50 bg-card/50">
          {children}
        </div>
      )}
    </IssueCardPrimitive>
  );
}

// Compact child card — slim inline card for stories under a Feature
export function CompactChildCard({
  issue,
  agents,
  isSelected,
  onSelect,
}: {
  issue: Issue;
  agents: Agent[];
  isSelected?: boolean;
  onSelect?: () => void;
}) {
  const canonical = STATUS_LABELS[issue.status] || 'backlog';
  const dotColor = canonical === 'done' ? 'bg-success' :
                   canonical === 'in_progress' ? 'bg-warning' :
                   canonical === 'in_review' ? 'bg-signal-review' :
                   'bg-muted-foreground';

  const issueIdLower = issue.identifier.toLowerCase();
  const hasAgent = agents.some(
    a => a.issueId?.toLowerCase() === issueIdLower && isAgentSessionAttachable(a)
  );

  return (
    <IssueCardPrimitive
      issueId={issue.identifier}
      priority={issue.priority}
      selected={isSelected}
      runningCard={hasAgent}
      onClick={onSelect}
      className="rounded-none border-0 bg-transparent shadow-none hover:translate-y-0 hover:bg-popover/50"
    >
      <div className="relative flex items-center gap-2 px-3 py-1.5 transition-colors">
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
        <IssueAnchor issueId={issue.identifier} onOpen={onSelect} onContextMenu={keepBrowserMenu} className="text-xs font-medium text-primary/70 hover:text-primary shrink-0" />
        <TrackerButton issueId={issue.identifier} url={issue.url} className="-my-[5px]" />
        <span className="text-xs text-foreground truncate flex-1"><IssueAnchor issueId={issue.identifier} onOpen={onSelect}>{issue.title}</IssueAnchor></span>
        <TrackerShadowBadges issue={issue} compact />
        {hasAgent && (
          <span className="w-2 h-2 rounded-full bg-activity animate-pulse shrink-0" title="Agent running" />
        )}
      </div>
    </IssueCardPrimitive>
  );
}

interface DraggableCardWrapperProps {
  issue: Issue;
  children: React.ReactNode;
}

export function DraggableCardWrapper({ issue, children }: DraggableCardWrapperProps) {
  const { attributes, listeners, setNodeRef: setDraggableNodeRef, setActivatorNodeRef, transform, isDragging } = useDraggable({
    id: issue.id,
    data: { issue },
    // A card holds controls, so it is a group and no button (PAN-8429).
    attributes: { role: 'group', roleDescription: 'draggable card' },
  });
  const { setNodeRef: setDroppableNodeRef } = useDroppable({
    id: issue.id,
    data: { issue },
  });
  const setNodeRef = useCallback((node: HTMLDivElement | null) => {
    setDraggableNodeRef(node);
    // Without it Space and Enter on a control inside the card, such as its checkbox, start a drag (PAN-8431).
    setActivatorNodeRef(node);
    setDroppableNodeRef(node);
  }, [setDraggableNodeRef, setActivatorNodeRef, setDroppableNodeRef]);

  const style = transform
    ? {
        transform: `translate3d(${transform.x}px, ${transform.y}px, 0)`,
      }
    : undefined;

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...listeners}
      {...attributes}
      aria-label={`${issue.identifier} ${issue.title}`}
      // dnd-kit stops the click after a drag before React sees it, so a link under the pointer would load its page (PAN-8072).
      className={`${isDragging ? 'pointer-events-none opacity-30' : 'opacity-100'} cursor-grab active:cursor-grabbing`}
    >
      {children}
    </div>
  );
}

// DragOverlayCard component for ghost card
interface DragOverlayCardProps {
  issue: Issue;
}

export function DragOverlayCard({ issue }: DragOverlayCardProps) {
  return (
    <div className="bg-popover rounded-lg p-3 border-l-4 border-l-blue-500 shadow-2xl rotate-2 scale-105 opacity-90">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-sm">{issue.identifier}</span>
      </div>
      <p className="text-sm text-foreground mt-1 line-clamp-2">{issue.title}</p>
    </div>
  );
}

interface IssueCardProps {
  issue: Issue;
  /** Who works on it, from the board's one `useStandingOf`. */
  standing: IssueStanding | null;
  /** From the board's one `useStandingsReading`. */
  reading?: boolean;
  workAgent?: Agent;
  workAgents?: Agent[];
  planningAgent?: Agent;
  /** PAN-1048 — role-tagged agents (review / test / ship) for this issue. */
  specialists?: Agent[];
  cost?: IssueCost;
  costsLoading?: boolean;
  isSelected: boolean;
  /** PAN-1234: keyboard navigation focus indicator. */
  isFocused?: boolean;
  onSelect: () => void;
  /** One place up or down in its column; left out at an end (PAN-8431). */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onPlan: () => void; // Lifted to parent to survive re-renders
  onViewTasks?: (issue: Issue) => void;
  onViewXBrief?: (issue: Issue) => void;
  isBulkSelected?: boolean;
  onBulkToggle?: () => void;
  planningState?: PlanningState;
  workspace?: WorkspaceData;
}

export function IssueCard({ issue, standing, reading, workAgent, workAgents = [], planningAgent, specialists = [], cost, isSelected, isFocused = false, onSelect, onMoveUp, onMoveDown, isBulkSelected, onBulkToggle, planningState, workspace: workspaceProp }: IssueCardProps) {
  const [showCostModal, setShowCostModal] = useState(false);
  const [actionOpenSignal, setActionOpenSignal] = useState(0);
  const addToDock = useConvoDock((s) => s.add);
  const cardRef = useRef<HTMLDivElement>(null);
  const stackHealth = workspaceProp?.stackHealth;
  const isStackUnhealthy = stackHealth?.healthy === false;
  // PAN-6446: on a device that can hover, a non-pinned card mounts its action
  // menu (and its useIssueActions) on first hover, focus or right-click.
  const [actionRowMounted, setActionRowMounted] = useState(false);
  const canHover = typeof window !== 'undefined' && window.matchMedia?.('(hover: hover)').matches === true;

  useEffect(() => {
    if ((isSelected || isFocused) && cardRef.current) {
      cardRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isSelected, isFocused]);

  const derived = useDashboardStore(selectDerivedIssueState(issue.identifier || ''));
  const panes = useDashboardStore(selectBackendPanes(issue.identifier || ''));
  const isMerged = derived?.state === 'merged' || issue.labels?.some(l => l.toLowerCase() === 'merged');
  // The word of the card says it already.
  const labels = derived?.state === 'merged' && !isClosedIssue(issue) ? issue.labels.filter((label) => label.toLowerCase() !== 'merged') : issue.labels;
  const isReadyToMerge = derived?.state === 'ready';
  // PAN-6511 (WI-7, D-7) — a ready card offers a direct look at the changes
  // before Merge to main, alongside the existing merge/viewPr actions.
  const reviewChangesPin: IssueActionPinnedComponent[] = isReadyToMerge
    ? [{
        key: 'review-changes',
        render: (
          <button
            type="button"
            data-testid={`board-review-changes-${issue.identifier}`}
            onClick={() => useDashboardStore.getState().openIssue(issue.identifier, 'files')}
            className="h-7 rounded-md border border-input px-2.5 text-[11px] font-medium"
          >
            Review changes
          </button>
        ),
      }]
    : [];
  // What a drag does, for a person who cannot drag (PAN-8431).
  const moveItems = [
    ...(onMoveUp ? [{ key: 'move-up', label: 'Move up in this column', onSelect: onMoveUp }] : []),
    ...(onMoveDown ? [{ key: 'move-down', label: 'Move down in this column', onSelect: onMoveDown }] : []),
  ];
  const issueWorkAgents = workAgents.length > 0 ? workAgents : (workAgent ? [workAgent] : []);
  const activeAgent = issueWorkAgents.find(isAgentSessionAttachable) ?? issueWorkAgents[0] ?? planningAgent;
  const isRunning = issueWorkAgents.some(isAgentSessionAttachable);
  // PAN-1234: an issue is in INPUT phase when any assigned agent has an actual
  // pending operator question (count or prompt).
  const hasPendingInput = [...issueWorkAgents, ...specialists].some(hasActualPendingQuestion);
  const canonical = issue.state ?? STATUS_LABELS[issue.status] ?? 'backlog';
  const issueActionPhase = deriveIssueActionPhase({
    derived,
    panes,
    agent: activeAgent,
    workspace: { exists: !!(workspaceProp?.path || issue.workspacePath) },
    hasPlan: planningState?.hasPlan ?? issue.hasPlan ?? false,
    hasTasks: planningState?.hasTasks ?? issue.hasTasks ?? false,
    issueCanonicalState: canonical,
    isMerged,
    hasPendingInput,
  });
  // PAN-2908 C-VOCAB: the card's mini phase rail, from the same classifier.
  const phaseRail = phaseRailState(derivePipelineState({
    derived,
    panes,
    issueCanonicalState: canonical,
  }), derived?.plan);
  const isPipelineStuck = issueActionPhase === 'STUCK';
  const pinActionRow = isRunning || issueActionPhase === 'STUCK' || issueActionPhase === 'INPUT' || issueActionPhase === 'READY_TO_MERGE';
  const showActions = pinActionRow || !canHover || actionRowMounted || actionOpenSignal > 0;
  const taskProgressColor =
    isReadyToMerge || isMerged || canonical === 'done' ? 'var(--success)' :
    canonical === 'in_review' ? 'var(--warning)' :
    canonical === 'in_progress' ? 'var(--info)' :
    canonical === 'todo' ? 'var(--signal-review)' :
    'var(--muted-foreground)';
  const reviewSpecialists = specialists.filter((s) => s.role === 'review' && s.status !== 'stopped');

  // PAN-1779: surface the pause gate on the card — paused agents are
  // deliberately parked (amber = a human must act), never generic "stopped".
  const pausedAgent = [...issueWorkAgents, ...(planningAgent ? [planningAgent] : [])]
    .find((a) => (a as { paused?: boolean }).paused === true);
  const pausedReason = pausedAgent ? (pausedAgent as { pausedReason?: string }).pausedReason : undefined;

  // PAN-3917: the attention signal comes from the derived issue state, not a
  // stored agent gate flag. One badge, one meaning.
  const attentionLabel = derived?.attention === 'api-error'
    ? '⚠ API error'
    : derived?.attention === 'stuck'
      ? '⚠ Stuck'
      : null;

  const agentSubText = activeAgent
    ? (reviewSpecialists.length > 0 && activeAgent.role === 'review'
      ? `${reviewSpecialists.length} reviewers · ${getFriendlyModelName(activeAgent.model)}`
      : issue.taskCounts
        ? `${getFriendlyModelName(activeAgent.model)} · task ${issue.taskCounts.completed}/${issue.taskCounts.total}`
        : getFriendlyModelName(activeAgent.model))
    : '';
  const trackerRef = issue.source === 'github'
    ? `GitHub ${issue.identifier}`
    : issue.source === 'linear'
      ? `Linear ${issue.identifier}`
      : issue.source === 'jira'
        ? `Jira ${issue.identifier}`
        : issue.identifier;

  // The title is the Tab stop of the card, because Enter on the card itself starts a drag (PAN-8429); the number is none.
  const link = { issueId: issue.identifier, onOpen: onSelect };
  const number = <IssueAnchor {...link} tabIndex={-1} onContextMenu={keepBrowserMenu} className="font-mono text-[10px] text-muted-foreground" />;

  return (
    // PAN-2908 C-CONVO: every card carries the hover peek (level 1 · glance) —
    // 350ms intent delay, phase dots + state + last-said, "pop into dock".
    <IssuePeek issueId={issue.identifier} onDock={addToDock}>
    <IssueCardPrimitive
      ref={cardRef}
      testId={`issue-card-${issue.identifier}`}
      issueId={issue.identifier}
      priority={issue.priority}
      selected={isSelected}
      focused={isFocused}
      bulkSelected={isBulkSelected}
      stuckCard={isStackUnhealthy || isPipelineStuck}
      pausedCard={!!pausedAgent}
      mergeReadyCard={isReadyToMerge}
      runningCard={isRunning}
      unhealthyCard={isStackUnhealthy}
      sessionLostCard={false}
      onClick={onSelect}
      onPointerEnter={() => setActionRowMounted(true)}
      onFocusCapture={() => setActionRowMounted(true)}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setActionRowMounted(true);
        setActionOpenSignal((value) => value + 1);
      }}
    >
      <div className="relative" style={{ padding: '12px 12px 10px' }}>
        {/* Hover overlays */}
        {onBulkToggle && (
          <div className={`absolute top-2 left-2 transition-opacity z-10 ${isBulkSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'}`}>
            <input
              type="checkbox"
              checked={isBulkSelected || false}
              onChange={(event) => {
                event.stopPropagation();
                onBulkToggle();
              }}
              onClick={(event) => event.stopPropagation()}
              className="h-4 w-4 shrink-0 cursor-pointer rounded border-border text-primary focus:ring-primary"
              aria-label={`Select ${issue.identifier}`}
            />
          </div>
        )}
        {cost && cost.totalCost > 0 && (
          <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity z-10">
            <button
              type="button"
              onClick={(event) => { event.stopPropagation(); setShowCostModal(true); }}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-semibold ${getCostColor(cost.totalCost)}`}
              data-testid={`card-cost-${issue.identifier}`}
            >
              <Money usd={cost.totalCost} mode="compact" />
            </button>
          </div>
        )}

        {/* Row 1: project mark + ID + badges, then the word and the times */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1.5" data-component="board-card-badge-row">
          {issue.project ? (
            <div className="flex items-center gap-[5px]">
              <span
                className="block rounded-[2px]"
                style={{ width: 8, height: 8, backgroundColor: issue.project.color }}
              />
              {number}
            </div>
          ) : number}
          <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <StartAgentCta issueId={issue.identifier} density="rail" surface="chip" />
            {attentionLabel && (
              <span
                data-testid={`card-attention-${issue.identifier}`}
                className="inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-[10px] font-medium badge-border-destructive badge-bg-destructive text-destructive"
                title={derived?.attention === 'api-error'
                  ? 'The agent is hitting provider API errors.'
                  : 'This issue is not moving — open it to see why.'}
              >
                {attentionLabel}
              </span>
            )}
            {pausedAgent && (
              <span
                data-testid={`card-paused-${issue.identifier}`}
                className="inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-[10px] font-medium badge-border-warning badge-bg-warning text-warning-foreground"
                title={pausedReason ? `Paused: ${pausedReason}` : 'Agent is paused'}
              >
                ⏸ Paused
              </span>
            )}
          </span>
          <IssueStateLine issueId={issue.identifier} standing={standing} className="basis-full text-[11px]" reading={reading} />
        </div>

        {/* Title */}
        <h3
          className="text-[13px] leading-[1.35] text-foreground mb-2"
          style={{
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {/* The link is cut itself, so its focus ring stays whole. */}
          <IssueAnchor {...link} className="line-clamp-2 -outline-offset-2">{issue.title}</IssueAnchor>
        </h3>
        <DeftScopeSummary issueId={issue.identifier} />

        {/* Labels */}
        {labels.length > 0 && (
          <div className="flex flex-wrap gap-1 mb-2.5">
            {labels.map((label) => (
              <span
                key={label}
                className="text-[10px] font-medium px-[6px] py-px rounded-sm"
                style={{
                  background: 'rgb(255 255 255 / 5%)',
                  border: '1px solid var(--border)',
                  color: 'var(--muted-foreground)',
                }}
              >
                {label}
              </span>
            ))}
          </div>
        )}

        {/* Task progress */}
        {issue.taskCounts && (
          <div className="flex items-center gap-2 mt-2" data-component="task-progress" data-progress={issue.taskCounts.completed}>
            <span className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground font-semibold">
              Tasks {issue.taskCounts.completed}/{issue.taskCounts.total}
            </span>
            <div
              className="flex-1 h-[3px] rounded-[2px] overflow-hidden"
              style={{ background: 'var(--accent)' }}
            >
              <div
                className="h-full rounded-[2px]"
                style={{
                  width: `${(issue.taskCounts.completed / issue.taskCounts.total) * 100}%`,
                  background: taskProgressColor,
                }}
              />
            </div>
          </div>
        )}

        {/* Foot */}
        <div className="flex items-center gap-2 pt-2 mt-2" style={{ borderTop: '1px solid var(--border)' }}>
          <PhaseDots rail={phaseRail} skippedReason={planSkippedReason(derived?.plan)} className="mr-0.5" />
          <div className="flex flex-col min-w-0 gap-0.5 flex-1">
            {activeAgent ? (
              <>
                <span className="font-mono text-[10px] text-foreground truncate">{activeAgent.id}</span>
                <span className="font-mono text-[9px] text-muted-foreground truncate">{agentSubText}</span>
              </>
            ) : (
              <>
                <span className="text-[10px] text-muted-foreground italic" style={{ fontFamily: 'var(--font-sans), sans-serif' }}>
                  no agent
                </span>
                <span className="font-mono text-[9px] text-muted-foreground truncate">{trackerRef}</span>
              </>
            )}
          </div>
          <span className="font-mono text-[10px] text-muted-foreground tabular-nums whitespace-nowrap">
            {activeAgent ? formatRuntime(activeAgent.startedAt) : '—'}
          </span>
          <span
            className="w-[18px] h-[18px] rounded-full grid place-items-center text-[9px] font-semibold border border-border shrink-0"
            style={{
              background: avatarGradient(activeAgent?.id ?? issue.identifier),
              // White has 2.1:1 on the yellow end.
              color: '#04120c',
            }}
          >
            {cardAvatarInitials(activeAgent?.id ?? issue.identifier)}
          </span>
        </div>

        <div
          data-component="board-card-action-row"
          data-visible-mode={pinActionRow ? 'pinned' : 'hover'}
          className={cn(
            'mt-2 flex min-h-7 items-center gap-1 border-t border-border pt-2 transition-opacity',
            !pinActionRow && '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100',
          )}
          onClick={(event) => event.stopPropagation()}
          // PAN-6511 (CodeRabbit): the Board's document-level j/k/Enter
          // listener accepts a button target, so a focused action-row
          // button's own Enter (Review changes, Merge to main, …) must not
          // also reach it — that would preventDefault the button's click
          // and select whatever card the listener's own focusedIssueId
          // names, which can be a different card than this one.
          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
        >
          {showActions ? (
            <IssueActionMenu issueId={issue.identifier} mode="primary-strip" className="flex w-full flex-wrap items-center gap-1" openSignal={actionOpenSignal} pinned={reviewChangesPin} extraItems={moveItems} />
          ) : null}
        </div>

        <CostBreakdownModal
          issueId={issue.identifier}
          isOpen={showCostModal}
          onClose={() => setShowCostModal(false)}
        />
      </div>
    </IssueCardPrimitive>
    </IssuePeek>
  );
}

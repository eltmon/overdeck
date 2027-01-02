import { useState, useCallback, useMemo } from 'react';
import { useLiveFlash } from '../../../lib/useLiveFlash';
import {
  Loader2, AlertTriangle, CheckCircle2, Circle, Eye, Layers, GitMerge,
  ChevronRight, ChevronDown, Maximize2, MessageSquare,
} from 'lucide-react';
import type { SessionNode as SessionNodeType } from '@overdeck/contracts';
import type { ProjectFeature } from './ProjectNode';
import type { Harness } from '../../shared/ModelPicker';
import { ContextMenuRoot, ContextMenuTrigger } from '../../shared/ContextMenu';
import {
  IssueActionContextMenu,
  IssueActionDialogHost,
  useIssueActions,
} from '../../IssueActionMenu';
import { IssuePeek } from '../../issue-detail/IssuePeek';
import { IssueAnchor, keepBrowserMenu } from '../../issue-link/IssueAnchor';
import { useConvoDock } from '../../../lib/convoDock';
import { conversationRouteKey, isLinkedConversation } from '../../../lib/linkedConversation';
import { useDerivedIssueState } from '../../../lib/store';
import { Money } from '../../shared/Money';
import { PROJECT_TREE_CONTEXT_ACTIONS, type NonIssueActionContext } from '../../../lib/issueActions';
import { OrderBookIssueChip } from '../../orders/OrderBookIssueChip';
import { IssueView } from '../../issue-view/IssueView';
import { ExpandableSessionNode } from './ExpandableSessionNode';
import { SessionNode } from './SessionNode';
import { useDashboardStore } from '../../../lib/store';
import { computeDominantStatus, sessionsNeedAttention } from './sessionAggregates';
import { issueByIdentifier } from '../../../lib/selectors/issueIndex';
import { FeatureMetaWords } from './FeatureMetaWords';
import { listedState } from './featureRowMeta';
import { listRowStanding } from '../pipeline-helpers';
import { useIssueBuilder } from '../../../lib/issueBuilders';
import { IssueRowDot } from './IssueRowDot';
import { UnfoldedPart } from './UnfoldedPart';
import styles from '../styles/command-deck.module.css';
export type TreeSessionFilter = 'all' | 'alive' | 'failed';
interface FeatureItemProps {
  feature: ProjectFeature;
  isSelected: boolean;
  /** A click on the row; only the arrow unfolds it (PAN-8027). */
  onSelect: () => void;
  /** "Full page" in the unfolded row. */
  onOpenFullPage?: () => void;
  selectedSessionId?: string | null;
  onSelectSession?: (issueId: string, sessionId: string) => void;
  title?: string;
  cost?: number;
  filter?: TreeSessionFilter;
  onStopSession?: (sessionId: string) => void;
  onViewTerminal?: (sessionId: string) => void;
  onPauseSession?: (sessionId: string) => void;
  onResumeSession?: (sessionId: string) => void;
  onUnpauseSession?: (sessionId: string) => void;
  onRestartSession?: (sessionId: string, issueId: string, sessionType?: string, role?: string, model?: string, harness?: Harness) => void;
  onDeepWipe?: (issueId: string) => void;
  onOpenStateDir?: (sessionId: string) => void;
  onViewJsonl?: (sessionId: string) => void;
  onOpenPlanDialog?: (issueId: string) => void;
  agentsPending?: boolean;
}

function StatusIcon({ status, agentStatus, stateLabel, isRally, isReady }: { status: string; agentStatus: string | null; stateLabel: string; isRally?: boolean; isReady?: boolean }) {
  // Merge-ready takes precedence — human action needed
  if (isReady) {
    return <GitMerge size={14} style={{ color: 'var(--primary-ink)' }} />;
  }
  // Rally feature: layers icon with color based on state
  if (isRally) {
    const color = stateLabel === 'Done' ? 'var(--success-foreground)'
      : stateLabel === 'In Progress' ? 'var(--warning-foreground)'
      : 'var(--muted-foreground)';
    return <Layers size={14} style={{ color }} />;
  }
  // Green spinner: only when agent is truly actively running
  if (status === 'running') {
    return <Loader2 size={14} className={styles.spinning} style={{ color: 'var(--success-foreground)' }} />;
  }
  // Yellow triangle: agent exists but not actively working (suspended, idle with session, needs attention)
  if (agentStatus === 'suspended' || stateLabel === 'In Progress' || stateLabel === 'Suspended') {
    return <AlertTriangle size={14} style={{ color: 'var(--warning-foreground)' }} />;
  }
  // Check: has planning context
  if (status === 'has_state') {
    return <CheckCircle2 size={14} style={{ color: 'var(--muted-foreground)' }} />;
  }
  // Default: empty circle
  return <Circle size={14} style={{ color: 'var(--muted-foreground)' }} />;
}

type AggregateActivityState = 'running' | 'error' | 'queued' | 'stopped';

export function isWorkOrSpecialistSession(session: SessionNodeType): boolean {
  return session.type === 'work'
    || session.type === 'knowledge'
    || session.type === 'strike'
    || session.type === 'planning'
    || session.type === 'review'
    || session.type === 'reviewer'
    || session.type === 'test'
    || session.type === 'ship'
    || session.type === 'merge';
}

function isErrorSession(session: SessionNodeType): boolean {
  const status = (session.status || '').toLowerCase();
  return status === 'error' || status.includes('fail') || status.includes('stuck');
}

function isQueuedSession(session: SessionNodeType): boolean {
  const status = (session.status || '').toLowerCase();
  return status === 'starting' || status === 'unknown' || status.includes('queued');
}

function isRunningSession(session: SessionNodeType): boolean {
  return session.status === 'running' && session.presence === 'active';
}

function formatSessionDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function getAggregateActivityState(sessions: readonly SessionNodeType[]): AggregateActivityState {
  if (sessions.some(isErrorSession)) return 'error';
  if (sessions.some((session) => session.awaitingInput === true)) return 'queued';
  if (sessions.some(isRunningSession)) return 'running';
  if (sessions.some(isQueuedSession)) return 'queued';
  return 'stopped';
}


function buildActivitySummary(sessions: readonly SessionNodeType[]): string {
  if (sessions.length === 0) return 'No sessions';

  const runningWork = sessions.filter(session =>
    session.type === 'work' && isRunningSession(session),
  );
  const reviewErrors = sessions.filter(session =>
    (session.type === 'review' || session.type === 'reviewer') && isErrorSession(session),
  );
  const queued = sessions.filter(isQueuedSession);
  const stoppedReviewers = sessions.filter(session =>
    session.type === 'reviewer' && !isRunningSession(session) && !isErrorSession(session) && !isQueuedSession(session),
  );
  const genericRunning = sessions.filter(session =>
    session.type !== 'work' && isRunningSession(session),
  );

  const parts: string[] = [];

  if (runningWork.length > 0) {
    const longest = runningWork.reduce(
      (max, session) => Math.max(max, session.duration ?? 0),
      0,
    );
    parts.push(`${runningWork.length} work agent${runningWork.length === 1 ? '' : 's'} running ${formatSessionDuration(longest)}`);
  }

  if (genericRunning.length > 0) {
    parts.push(`${genericRunning.length} specialist${genericRunning.length === 1 ? '' : 's'} running`);
  }

  if (reviewErrors.length > 0) {
    parts.push(`${reviewErrors.length} review error${reviewErrors.length === 1 ? '' : 's'}`);
  }

  if (queued.length > 0) {
    parts.push(`${queued.length} queued or starting`);
  }

  if (stoppedReviewers.length > 0) {
    parts.push(`${stoppedReviewers.length} reviewer${stoppedReviewers.length === 1 ? '' : 's'} stopped`);
  }

  if (parts.length === 0) {
    return sessions.every(session => session.presence === 'ended')
      ? `All ${sessions.length} session${sessions.length === 1 ? '' : 's'} stopped`
      : `${sessions.length} session${sessions.length === 1 ? '' : 's'} idle`;
  }

  return parts.join(', ');
}

const TYPE_PRIORITY: Record<string, number> = {
  work: 0,
  strike: 1,
  lint: 2,
  review: 3,
  test: 4,
  reviewer: 5,
  planning: 6,
  ship: 7,
  merge: 8,
  legacy: 9,
};

const PRESENCE_PRIORITY: Record<string, number> = {
  active: 0,
  idle: 1,
  suspended: 2,
  ended: 3,
};

/** Pick the best session to auto-select: active > idle > suspended > ended; among active prefer work > review > test. */
export function pickBestSession(sessions: readonly SessionNodeType[]): string | null {
  if (sessions.length === 0) return null;
  const sorted = [...sessions].sort((a, b) => {
    const presenceDiff = PRESENCE_PRIORITY[a.presence] - PRESENCE_PRIORITY[b.presence];
    if (presenceDiff !== 0) return presenceDiff;
    const typeDiff = (TYPE_PRIORITY[a.type] ?? 99) - (TYPE_PRIORITY[b.type] ?? 99);
    if (typeDiff !== 0) return typeDiff;
    return new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime();
  });
  return sorted[0]!.sessionId;
}

function getExpandedKey(issueId: string): string {
  return `mc-feature-expanded:${issueId}`;
}

/** Read persisted expand state. Returns null when the user has never toggled
 *  this feature, so the caller can apply a status-driven default. */
function readExpanded(issueId: string): boolean | null {
  try {
    const raw = localStorage.getItem(getExpandedKey(issueId));
    if (raw === null) return null;
    return raw === 'true';
  } catch {
    return null;
  }
}

function writeExpanded(issueId: string, expanded: boolean): void {
  try {
    if (expanded) {
      localStorage.setItem(getExpandedKey(issueId), 'true');
    } else {
      localStorage.removeItem(getExpandedKey(issueId));
    }
  } catch { /* ignore */ }
}

/** In-flight issues (In Progress, In Review, Testing) default expanded so
 *  active work is visible at a glance. Done/closed issues default collapsed
 *  to keep the tree scannable. Users can override; that choice is persisted. */
function defaultExpandedFromState(stateLabel: string): boolean {
  const s = stateLabel.toLowerCase();
  return s.includes('progress') || s.includes('review') || s.includes('testing') || s.includes('verifying');
}

/** Whether a session passes the tree filter. */
export function sessionMatchesFilter(session: SessionNodeType, filter: TreeSessionFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'alive') return session.presence === 'active' || session.presence === 'idle' || session.presence === 'suspended';
  if (filter === 'failed') {
    const st = (session.status || '').toLowerCase();
    return st.includes('fail') || st.includes('error') || st.includes('stuck');
  }
  return true;
}

interface FeatureContextMenuProps {
  feature: ProjectFeature;
  workSessionId: string | null;
  hasJsonl: boolean;
  onOpenStateDir?: (sessionId: string) => void;
  onViewJsonl?: (sessionId: string) => void;
  onStopSession?: (sessionId: string) => void;
  onResumeSession?: (sessionId: string) => void;
  onRestartSession?: (sessionId: string, issueId: string, sessionType?: string, role?: string, model?: string, harness?: Harness) => void;
  onOpenPlanDialog?: (issueId: string) => void;
}

function FeatureContextMenu({
  feature,
  workSessionId,
  hasJsonl,
  onOpenStateDir,
  onViewJsonl,
}: FeatureContextMenuProps) {
  const issueActions = useIssueActions(feature.issueId);
  const actionContext = {
    sessionId: workSessionId ?? undefined,
    hasJsonl,
    onOpenStateDir,
    onViewJsonl,
  } satisfies NonIssueActionContext;
  const nonIssueActions = PROJECT_TREE_CONTEXT_ACTIONS
    .filter((action) => action.ownerSurface === 'FeatureItem' && action.scope === 'session-artifact')
    .filter((action) => action.enabledWhen(actionContext))
    .map((action) => ({ action, context: actionContext }));

  return (
    <>
      <IssueActionContextMenu actions={issueActions} nonIssueActions={nonIssueActions} data-section="FeatureContextMenu (issue-row right-click)" />
      <IssueActionDialogHost issueId={feature.issueId} actions={issueActions} />
    </>
  );
}

function ReviewGroup({
  parent,
  children,
  issueId,
  selectedSessionId,
  onSelectSession,
  onStopSession,
  onViewTerminal,
  onPauseSession,
  onResumeSession,
  onUnpauseSession,
  onRestartSession,
  onDeepWipe,
  onOpenStateDir,
  onViewJsonl,
}: {
  parent: SessionNodeType;
  children: SessionNodeType[];
  issueId: string;
  selectedSessionId?: string | null;
  onSelectSession?: (issueId: string, sessionId: string) => void;
  onStopSession?: (sessionId: string) => void;
  onViewTerminal?: (sessionId: string) => void;
  onPauseSession?: (sessionId: string) => void;
  onResumeSession?: (sessionId: string) => void;
  onUnpauseSession?: (sessionId: string) => void;
  onRestartSession?: (sessionId: string, issueId: string, sessionType?: string, role?: string, model?: string, harness?: Harness) => void;
  onDeepWipe?: (issueId: string) => void;
  onOpenStateDir?: (sessionId: string) => void;
  onViewJsonl?: (sessionId: string) => void;
}) {
  // Collapsed by default (PAN-1779): the convoy reads as one summary line —
  // expand only when you need per-reviewer detail.
  const [expanded, setExpanded] = useState(false);

  const errorCount = children.filter((s) => s.status === 'error').length;
  const liveCount = children.filter((s) => s.status === 'running' || s.status === 'starting').length;
  const summary = children.length === 0
    ? undefined
    : `${children.length} reviewer${children.length === 1 ? '' : 's'}${
        errorCount > 0 ? ` · ${errorCount} error` : liveCount > 0 ? ` · ${liveCount} running` : ' · clean'
      }`;

  return (
    <div data-section="ReviewGroup">
      <SessionNode
        session={parent}
        subtitle={summary}
        issueId={issueId}
        isSelected={selectedSessionId === parent.sessionId}
        onClick={() => onSelectSession?.(issueId, parent.sessionId)}
        onStopSession={onStopSession}
        onViewTerminal={onViewTerminal}
        onPauseSession={onPauseSession}
        onResumeSession={onResumeSession}
        onUnpauseSession={onUnpauseSession}
        onRestartSession={onRestartSession}
        onDeepWipe={onDeepWipe}
        onOpenStateDir={onOpenStateDir}
        onViewJsonl={onViewJsonl}
        expandable
        expanded={expanded}
        onToggleExpand={() => setExpanded(e => !e)}
      />
      {expanded && children.length > 0 && (
        <div className={styles.sessionChildList}>
          {children.map(session => (
            <SessionNode
              key={session.sessionId}
              session={session}
              issueId={issueId}
              isSelected={selectedSessionId === session.sessionId}
              onClick={() => onSelectSession?.(issueId, session.sessionId)}
              onStopSession={onStopSession}
              onViewTerminal={onViewTerminal}
              onPauseSession={onPauseSession}
              onResumeSession={onResumeSession}
              onUnpauseSession={onUnpauseSession}
              onRestartSession={onRestartSession}
              onDeepWipe={onDeepWipe}
              onOpenStateDir={onOpenStateDir}
              onViewJsonl={onViewJsonl}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function FeatureItem({ feature, isSelected, onSelect, onOpenFullPage, selectedSessionId, onSelectSession, title, cost, filter = 'all', onStopSession, onViewTerminal, onPauseSession, onResumeSession, onUnpauseSession, onRestartSession, onDeepWipe, onOpenStateDir, onViewJsonl, onOpenPlanDialog, agentsPending = false }: FeatureItemProps) {
  const addToDock = useConvoDock((s) => s.add);
  const trimmedTitle = title?.trim() ?? '';
  const displayTitle = trimmedTitle || '(untitled)';
  const titleClassName = trimmedTitle
    ? styles.featureLabel
    : `${styles.featureLabel} ${styles.featureLabelUntitled}`;

  const [expanded, setExpanded] = useState(() => {
    const persisted = readExpanded(feature.issueId);
    return persisted ?? defaultExpandedFromState(feature.stateLabel);
  });
  // PAN-7369: the menu asks the server about the issue's agent, so it mounts when it is first opened.
  // After that it stays, because it holds the dialogs that its actions open.
  const [menuOpened, setMenuOpened] = useState(false);
  const visibleSessions = useMemo(
    () => feature.sessions?.filter((session) => sessionMatchesFilter(session, filter)) ?? [],
    [feature.sessions, filter],
  );
  const hasVisibleSessions = visibleSessions.length > 0;
  const bestSessionId = useMemo(
    () => (visibleSessions.length > 0 ? pickBestSession(visibleSessions) : null),
    [visibleSessions],
  );

  const hasJsonl = useMemo(
    () => visibleSessions.some((session) => session.hasJsonl),
    [visibleSessions],
  );

  const issueConversations = feature.resourceDetails?.conversations ?? [];
  const { builder, loaded: buildersLoaded } = useIssueBuilder(feature.issueId);
  // PAN-7562: a conversation that builds the issue is often linked to another one.
  const otherBuilder = issueConversations.some((conv) => `/conv/${conversationRouteKey(conv)}` === builder?.href) ? undefined : builder;
  const hasConversations = issueConversations.length > 0 || otherBuilder !== undefined;
  const hasExpandableChildren = hasVisibleSessions || hasConversations;
  // The rows that the unfolded part draws: reviewers stand under their review, which starts folded.
  const agentRows = visibleSessions.filter((session) => session.type !== 'reviewer').length;
  const conversationRows = issueConversations.length + (otherBuilder ? 1 : 0);
  // A row whose agents the filter hides has nothing under it: it is not an issue without agents.
  const onlyFilteredOut = Boolean(feature.sessions?.length) && agentRows === 0 && conversationRows === 0;

  const workSession = feature.sessions?.find((s) => s.type === 'work');
  const workSessionId = workSession?.sessionId ?? bestSessionId ?? null;

  // PAN-3917: "ready to merge" is derived from the forge (approved, green,
  // mergeable), never a stored isReadyToMerge flag.
  const storeDerived = useDerivedIssueState(feature.issueId);
  const resolvedState = storeDerived?.state ?? feature.state ?? null;
  const isReady = resolvedState === 'ready';
  const issue = useDashboardStore((state) => issueByIdentifier(state.issuesRaw, feature.issueId));
  const standing = listRowStanding(feature, storeDerived, issue, builder, agentsPending || !buildersLoaded);
  const statePending = useDashboardStore((state) => !state.bootstrapComplete) && storeDerived === undefined;

  const aggregateSessions = feature.sessions?.filter(isWorkOrSpecialistSession) ?? [];
  const activityState = getAggregateActivityState(aggregateSessions);
  const activitySummary = buildActivitySummary(aggregateSessions);
  const dominantStatus = feature.sessions && feature.sessions.length > 0
    ? computeDominantStatus(feature.sessions)
    : null;

  // PAN-4201: the words are the one colored status signal of the row; the
  // wrapper edge bar keeps only the error variant (red = broken).
  const hasErrorSession = aggregateSessions.some(isErrorSession);
  const edgeClass = hasErrorSession ? styles.featureItemWrapperError : '';

  const flashKey = `${feature.issueId}:${dominantStatus ?? 'none'}:${visibleSessions.length}:${activityState}`;
  const flashClass = useLiveFlash(flashKey, 'anim-row-flash', 600);

  const handleToggleExpanded = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const next = !expanded;
    setExpanded(next);
    writeExpanded(feature.issueId, next);
  }, [expanded, feature.issueId]);

  return (
    <ContextMenuRoot onOpenChange={(open) => { if (open) setMenuOpened(true); }}>
      <IssueView
        issueId={feature.issueId}
        density={expanded ? 'cockpit' : 'rail'}
        className={`${styles.featureItemWrapper} ${edgeClass} ${sessionsNeedAttention(aggregateSessions) ? styles.featureItemWrapperNeedsAttention : ''} ${isSelected ? styles.featureItemWrapperSelected : ''} ${flashClass}`}
        data-needs-attention={sessionsNeedAttention(aggregateSessions) ? 'true' : undefined}
        data-component="feature-item"
        data-issue-id={feature.issueId}
      >
        <div data-section="Filter bar">
        {/* PAN-2908 C-CONVO: deck rows carry the hover peek too — same glance
            depth as pipeline rows and board cards. */}
        <IssuePeek issueId={feature.issueId} onDock={addToDock}>
        <div data-section="Feature (issue) row" className={styles.featureItemRow}>
          {/* Also without sessions: the unfolded row has "Full page" (PAN-8027). */}
          <button
            className={styles.featureItemCaret}
            onClick={handleToggleExpanded}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${hasExpandableChildren ? 'sessions' : 'details'}`}
            title={`${expanded ? 'Collapse' : 'Expand'} ${hasExpandableChildren ? 'sessions' : 'details'}`}
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {expanded && onOpenFullPage && (
            <button type="button" className={styles.featureItemCaret} aria-label="Full page" title="Full page" onClick={onOpenFullPage}>
              <Maximize2 size={11} aria-hidden />
            </button>
          )}
          <OrderBookIssueChip issueId={feature.issueId} compact />
          <ContextMenuTrigger asChild>
            <IssueAnchor
              issueId={feature.issueId}
              className={`${styles.featureItem} ${isSelected ? styles.featureItemSelected : ''}`}
              onOpen={onSelect}
            >
          <span className={styles.featureTitleLine}>
            <IssueRowDot feature={feature} />
            {feature.isShadow ? (
              <span className={styles.featureStatus}><Eye size={14} style={{ color: 'var(--primary-ink)' }} /></span>
            ) : feature.isRally ? (
              <span className={styles.featureStatus}>
                <StatusIcon status={feature.status} agentStatus={feature.agentStatus} stateLabel={feature.stateLabel} isRally={feature.isRally} isReady={isReady} />
              </span>
            ) : null}
            <span className={titleClassName} title={displayTitle}>
              {displayTitle}
            </span>
            {cost !== undefined && cost > 0 && (
              <span className={styles.featureCost}><Money usd={cost} mode="compact" /></span>
            )}
          </span>
          <FeatureMetaWords
            issueId={feature.issueId} state={listedState(feature)} opened={feature} standing={standing} sessions={feature.sessions} taskTotals={feature.taskTotals}
            isRally={feature.isRally} childCount={feature.childCount} completedCount={feature.completedCount}
            reading={agentsPending || !buildersLoaded || statePending}
            lead={<span className={styles.featureId_sidebar} title={activitySummary} onContextMenu={keepBrowserMenu}>{feature.issueId}</span>}
          />
        </IssueAnchor>
      </ContextMenuTrigger>
      </div>
        </IssuePeek>
      </div>
      {expanded && !onlyFilteredOut && (
        <UnfoldedPart issueId={feature.issueId} reading={agentsPending || !buildersLoaded} agents={agentRows} conversations={conversationRows}>
          {(() => {
            const reviewerChildren = visibleSessions.filter(s => s.type === 'reviewer');
            // Sort non-reviewer sessions by type priority so review always precedes legacy
            const sortedNonReviewers = visibleSessions
              .filter(s => s.type !== 'reviewer')
              .sort((a, b) => (TYPE_PRIORITY[a.type] ?? 99) - (TYPE_PRIORITY[b.type] ?? 99));

            return (
              <>
                {hasVisibleSessions && sortedNonReviewers.map(session => {
                  if (session.type === 'review') {
                    return (
                      <ReviewGroup
                        key={session.sessionId}
                        parent={session}
                        children={reviewerChildren}
                        issueId={feature.issueId}
                        selectedSessionId={selectedSessionId}
                        onSelectSession={onSelectSession}
                        onStopSession={onStopSession}
                        onViewTerminal={onViewTerminal}
                        onPauseSession={onPauseSession}
                        onResumeSession={onResumeSession}
                        onUnpauseSession={onUnpauseSession}
                        onRestartSession={onRestartSession}
                        onDeepWipe={onDeepWipe}
                        onOpenStateDir={onOpenStateDir}
                        onViewJsonl={onViewJsonl}
                      />
                    );
                  }
                  return (
                    <ExpandableSessionNode
                      key={session.sessionId}
                      session={session}
                      issueId={feature.issueId}
                      isSelected={selectedSessionId === session.sessionId}
                      onClick={() => onSelectSession?.(feature.issueId, session.sessionId)}
                      onStopSession={onStopSession}
                      onViewTerminal={onViewTerminal}
                      onPauseSession={onPauseSession}
                      onResumeSession={onResumeSession}
                      onUnpauseSession={onUnpauseSession}
                      onRestartSession={onRestartSession}
                      onDeepWipe={onDeepWipe}
                      onOpenStateDir={onOpenStateDir}
                      onViewJsonl={onViewJsonl}
                      onOpenPlanDialog={onOpenPlanDialog}
                    />
                  );
                })}
                {hasConversations && <div data-section="Conversation rows">{issueConversations.map(conv => (
                  <a
                    key={`conv-${conversationRouteKey(conv)}`}
                    href={`/conv/${conversationRouteKey(conv)}`}
                    className={styles.sessionNode}
                    data-testid={`conversation-${conversationRouteKey(conv)}`}
                    title={conv.title ?? conv.name}
                  >
                    <span className={styles.sessionToggleSlot} /><span className={styles.sessionDotSlot} /><span className={styles.sessionIconSlot}><MessageSquare size={12} /></span>
                    <span className={styles.sessionLabel}>{conv.title || 'Conversation'}</span>
                    <span className={`${styles.sessionStatus} ${styles[`sessionStatus_${conv.status}`] ?? ''}`}>{conv.status}</span>
                    <span className={styles.sessionModel}>{isLinkedConversation(conv) ? 'linked' : `#${conv.id}`}</span>
                  </a>
                ))}{otherBuilder && (
                  <a href={otherBuilder.href} className={styles.sessionNode} data-testid="conversation-builder" title={otherBuilder.hint}>
                    <span className={styles.sessionToggleSlot} /><span className={styles.sessionDotSlot} /><span className={styles.sessionIconSlot}><MessageSquare size={12} /></span>
                    <span className={styles.sessionLabel}>{otherBuilder.name}</span>
                    <span className={styles.sessionStatus}>{otherBuilder.kind}</span>
                  </a>
                )}</div>}
              </>
            );
          })()}
        </UnfoldedPart>
      )}
    </IssueView>
    {menuOpened && <FeatureContextMenu
      feature={feature}
      workSessionId={workSessionId}
      hasJsonl={hasJsonl}
      onOpenStateDir={onOpenStateDir}
      onViewJsonl={onViewJsonl}
      onStopSession={onStopSession}
      onResumeSession={onResumeSession}
      onRestartSession={onRestartSession}
      onOpenPlanDialog={onOpenPlanDialog}
    />}
  </ContextMenuRoot>
);
}

import type { SessionNode } from '@overdeck/contracts';
import type { CanonicalState, DerivedIssueState, Issue } from '../../types';
import { issueStateWords, standingSince, type IssueStateWordsInput } from '../../lib/issueStateWords';
import { getPipelineIssuePhase, PHASE_BY_DERIVED_STATE, shipRowStatus, type PipelineIssuePhase } from '../../lib/pipeline-state';
import { compactModelName } from '../../lib/model-names';
import type { IssueBuilder } from '../../lib/issueBuilders';
import type { ProjectFeature } from './ProjectTree/feature-types';
import type { RowStatus, RowTone } from '../backlog/list/rowStatus';
import { builderStanding, hasActivePlanningSession, PLANNING_STANDING, stalledStanding, type IssueStanding } from './issueStanding';

export type PipelineBucketPhase = PipelineIssuePhase | 'needs-you' | 'stalled' | 'parent';

export interface BucketedFeature {
  feature: ProjectFeature;
  /** PAN-3917 — the issue's derived state (FR-6). Replaces the review-status row. */
  derived: DerivedIssueState | undefined;
  phase: PipelineBucketPhase;
  /** PAN-7562: the live conversation that builds the issue. */
  builder?: IssueBuilder;
}

/** PAN-5294 G-D5 — the Home pipeline lanes, in render order. */
export type PipelineLaneKey = 'building' | 'review' | 'ready' | 'stalled' | 'parents';

export interface PipelineGroup {
  key: PipelineLaneKey;
  title: string;
  entries: BucketedFeature[];
}

export interface PipelineChipSpec {
  key: string;
  label: string;
  textClass: string;
  bgClass: string;
  dotClass: string;
  ringClass: string;
  animate: boolean;
}

export interface IssueCostBreakdown {
  byModel: Record<string, { cost: number; tokens: number }>;
  byStage: Record<string, { cost: number; tokens: number }>;
}

const ACTIVE_AGENT_STATUSES = new Set(['active', 'running', 'starting']);

export function hasActiveWorkSession(feature: ProjectFeature): boolean {
  return feature.sessions?.some(session => session.type === 'work' && session.presence === 'active') ?? false;
}

export function hasWorkSession(feature: ProjectFeature): boolean {
  return feature.sessions?.some(session => session.type === 'work') ?? false;
}

export function hasActiveAgentSignal(feature: ProjectFeature): boolean {
  return hasActiveWorkSession(feature) || ACTIVE_AGENT_STATUSES.has(feature.agentStatus ?? '');
}

const STALLED_INACTIVITY_MS = 14 * 24 * 60 * 60 * 1000;

function hasAdmittedArtifactSignal(feature: ProjectFeature): boolean {
  const details = feature.resourceDetails;
  if (details?.branchAheadOfMain) return true;
  if (details?.conversations && details.conversations.length > 0) return true;

  const totals = feature.taskTotals;
  if (totals) {
    if (totals.inProgress > 0) return true;
    if (totals.closed > 0 && totals.closed < totals.total) return true;
  }
  return false;
}

/** The newest of session, task and branch commit time; 0 when none is known. */
function featureLastActivity(feature: ProjectFeature, derived: DerivedIssueState | undefined): number {
  const sessionTimes = (feature.sessions ?? [])
    .flatMap(session => [session.startedAt, session.endedAt].filter(Boolean))
    .map(iso => new Date(iso!).getTime())
    .filter(t => !Number.isNaN(t));
  const taskUpdated = feature.taskTotals?.lastUpdated
    ? new Date(feature.taskTotals.lastUpdated).getTime()
    : NaN;
  const times = [
    ...sessionTimes,
    ...(Number.isNaN(taskUpdated) ? [] : [taskUpdated]),
    // PAN-7562: an issue without an agent has no session and often no task time.
    ...(derived?.branch?.committedAt && derived.branch.aheadOfMain > 0 ? [Date.parse(derived.branch.committedAt)] : []),
  ];
  return times.length > 0 ? Math.max(...times) : 0;
}

function isStaleActivity(feature: ProjectFeature, derived: DerivedIssueState | undefined): boolean {
  const last = featureLastActivity(feature, derived);
  if (last === 0) return true;
  return Date.now() - last >= STALLED_INACTIVITY_MS;
}

export function isStalledFeature(feature: ProjectFeature, derived: DerivedIssueState | undefined): boolean {
  // PAN-8011: nobody started it, so nothing stalled.
  if (derived?.state === 'planned') return false;
  if (!hasAdmittedArtifactSignal(feature)) return false;
  if (hasActiveAgentSignal(feature)) return false;
  return isStaleActivity(feature, derived);
}

export function isBlockedFeature(feature: ProjectFeature, derived: DerivedIssueState | undefined): boolean {
  return Boolean(
    feature.agentStatus === 'failed' ||
      derived?.attention === 'stuck' ||
      derived?.attention === 'api-error' ||
      derived?.pr?.checks === 'red' ||
      derived?.pr?.mergeable === false,
  );
}

function isPlanApprovalPending(feature: ProjectFeature): boolean {
  return feature.pipelineBucket === 'planned_backlog'
    && feature.hasPrd
    && !feature.hasState
    && !feature.sessions?.some(session => session.type === 'planning');
}

export function isNeedsYouFeature(feature: ProjectFeature, derived: DerivedIssueState | undefined): boolean {
  if (derived?.attention === 'needs-you') return true;
  if (derived?.attention === 'work-not-started') return true;
  if (derived?.attention === 'pr-outside-pipeline') return true;
  if (derived?.attention === 'awaiting-push') return true; // PAN-7128
  if (derived?.state === 'ready') return true;
  if (feature.sessions?.some(session => session.type === 'planning' && session.awaitingInput)) return true;
  if (feature.kept) return false; // PAN-7251: no decision follows from an old row.
  // The membership resolver distinguishes a real planned backlog from terminal
  // PRD residue and active work whose workspace continue state is unavailable.
  return isPlanApprovalPending(feature);
}

export function stuckReason(derived: DerivedIssueState | undefined): string {
  if (derived?.attention === 'api-error') return 'Provider errors — the agent cannot make a call';
  if (derived?.pr?.checks === 'red') return 'Checks failing on the pull request';
  if (derived?.pr?.mergeable === false) return 'Pull request conflicts with main';
  return 'Needs attention';
}

export function pipelineChipFor(entry: BucketedFeature): PipelineChipSpec {
  const { feature, derived, phase } = entry;

  // Amber = a human must act; blue = a machine is working; purple = specialist
  // verb; red = broken. One colored signal per row (style guide §restraint).
  if (isNeedsYouFeature(feature, derived)) {
    return {
      key: 'waiting',
      label: 'waiting on you',
      textClass: 'text-warning-foreground',
      bgClass: 'bg-warning/[0.08]',
      dotClass: 'bg-warning',
      ringClass: 'border-warning/[0.32]',
      animate: false,
    };
  }

  if (isBlockedFeature(feature, derived)) {
    return {
      key: 'blocked',
      label: 'blocked',
      textClass: 'text-destructive',
      bgClass: 'bg-destructive/[0.08]',
      dotClass: 'bg-destructive',
      ringClass: 'border-destructive/[0.32]',
      animate: false,
    };
  }

  if (phase === 'stalled') {
    return {
      key: 'stalled',
      label: 'stalled — has work, no live agent',
      textClass: 'text-warning-foreground',
      bgClass: 'bg-warning/[0.08]',
      dotClass: 'bg-warning',
      ringClass: 'border-warning/[0.32]',
      animate: false,
    };
  }

  if (phase === 'ship') {
    return {
      key: 'ship',
      label: derived?.state === 'merged' ? 'merged' : 'lining up to ship',
      textClass: 'text-signal-review',
      bgClass: 'bg-signal-review/[0.08]',
      dotClass: 'bg-signal-review',
      ringClass: 'border-signal-review/[0.32]',
      animate: false,
    };
  }

  if (phase === 'review') {
    return {
      key: 'review',
      label: derived?.state === 'changes-requested' ? 'changes requested' : 'in review',
      textClass: 'text-signal-review',
      bgClass: 'bg-signal-review/[0.08]',
      dotClass: 'bg-signal-review',
      ringClass: 'border-signal-review/[0.32]',
      animate: derived?.state === 'in-review',
    };
  }

  if (phase === 'work') {
    return {
      key: 'building',
      label: 'building',
      textClass: 'text-info',
      bgClass: 'bg-info/[0.08]',
      dotClass: 'bg-info',
      ringClass: 'border-info/[0.32]',
      animate: hasActiveAgentSignal(feature),
    };
  }

  if (phase === 'plan') {
    return {
      key: 'planning',
      label: 'planning',
      textClass: 'text-info',
      bgClass: 'bg-info/[0.08]',
      dotClass: 'bg-info',
      ringClass: 'border-info/[0.32]',
      animate: hasActiveAgentSignal(feature),
    };
  }

  return {
    key: 'queued',
    label: 'queued',
    textClass: 'text-muted-foreground',
    bgClass: 'bg-muted',
    dotClass: 'bg-muted-foreground',
    ringClass: 'border-border',
    animate: false,
  };
}

/** PAN-6926: the retrying/held workStart text, shared by the parent row and the ordinary work subline. */
function pendingWorkStartText(derived: DerivedIssueState | undefined): string | null {
  if (derived?.workStart?.status !== 'retrying') return null;
  return derived.workStart.held
    ? 'work agent start held while the Deacon is frozen'
    : 'work agent start retrying';
}

export function sublineFor(entry: BucketedFeature, options: LaneOptions = {}): string {
  const { feature, derived, phase } = entry;
  const progress = feature.childCount && feature.childCount > 0
    ? `${feature.completedCount ?? 0} of ${feature.childCount} tasks done`
    : null;

  if (phase === 'parent' && !derived?.attention) {
    const pendingStart = pendingWorkStartText(derived);
    if (pendingStart) return pendingStart;
    if (isParentReadyToClose(feature)) return 'all child tickets are closed — ready to close';
    if (feature.kept) return 'parent ticket before the server started; not checked yet';
    const parent = parentProgress(feature);
    return parent ? `parent ticket · ${parent}` : 'parent ticket — its child tickets carry the work';
  }

  if (isNeedsYouFeature(feature, derived)) {
    if (derived?.attention === 'pr-outside-pipeline') return `review never started — ${derived.prOutsidePipeline?.fix ?? 'run pan review request'}`;
    if (derived?.attention === 'awaiting-push' && derived.operatorPush) return derived.operatorPush.fix;
    if (derived?.attention === 'work-not-started') {
      return `work agent not started — ${derived.workStart?.error ?? 'run pan start'}`;
    }
    if (derived?.state === 'ready') return 'approved and green — held for your merge';
    if (feature.sessions?.some(session => session.type === 'planning' && session.awaitingInput)) {
      return 'waiting on your answer';
    }
    if (isPlanApprovalPending(feature)) return laneBuilder(entry, options)?.hint ?? 'plan approval pending';
    return progress ?? 'waiting on your decision';
  }

  if (isBlockedFeature(feature, derived)) {
    return stuckReason(derived);
  }

  if (phase === 'stalled') {
    return stalledStanding(lastActivityAt(entry), Date.now()).title;
  }

  if (derived?.state === 'changes-requested') return 'reviewer asked for changes';
  if (derived?.state === 'in-review') {
    return derived.pr?.checks === 'pending' ? 'in review · checks running' : 'reviewer checking the finished work';
  }
  if (derived?.state === 'merged') return 'merged';
  const builder = laneBuilder(entry, options);
  if (builder) return builder.hint;
  const pendingStart = pendingWorkStartText(derived);
  if (pendingStart) return pendingStart;
  if (isUnchecked(entry)) return 'in progress before the server started; not checked yet';
  if (phase === 'work' && !options.agentsPending && isUnattendedWork(entry)) return 'started, but no agent is working on it';
  if (phase === 'work') return progress ?? 'writing code';
  if (phase === 'plan') return 'planning what to build';
  if (phase === 'ship') return 'lining up to ship';
  return progress ?? 'waiting to start';
}

function isSupervisor(session: SessionNode): boolean {
  const id = session.tmuxSession ?? session.sessionId ?? '';
  return id.includes('-supervisor') || session.role === 'supervisor';
}

export function sessionRoleLabel(type: SessionNode['type']): string {
  if (type === 'knowledge') return 'knowledge agent';
  if (type === 'reviewer' || type === 'review') return 'reviewer';
  if (type === 'test') return 'test agent';
  if (type === 'planning') return 'planner';
  return type;
}

/** Models the server writes when it knows none (session-tree-specialists.ts, projects.ts). */
const PLACEHOLDER_MODELS: ReadonlySet<string> = new Set(['', 'unknown', 'specialist']);

function isLivePresence(presence: SessionNode['presence']): boolean {
  return presence === 'active' || presence === 'idle';
}

/** PAN-6922: an agent ran or runs this session; the verification row, legacy row and ended placeholder rows are synthetic. */
function isAgentSession(session: SessionNode): boolean {
  if (session.type === 'lint' || session.type === 'legacy') return false;
  return !PLACEHOLDER_MODELS.has(session.model) || isLivePresence(session.presence);
}

interface ModelCount {
  label: string;
  count: number;
}

function modelCounts(
  sessions: readonly SessionNode[],
  labelFor: (session: SessionNode) => string = session => compactModelName(session.model),
): ModelCount[] {
  const map = new Map<string, number>();
  for (const session of sessions) {
    const label = labelFor(session);
    map.set(label, (map.get(label) ?? 0) + 1);
  }
  return Array.from(map.entries()).map(([label, count]) => ({ label, count }));
}

function formatCounts(counts: ModelCount[]): string {
  return counts
    .map(({ label, count }) => (count > 1 ? `${label} ×${count}` : label))
    .join(' + ');
}

export function whoLineFor(entry: BucketedFeature): string | null {
  const sessions = entry.feature.sessions ?? [];
  if (sessions.length === 0) return null;

  const supervisor = sessions.find(isSupervisor);
  const workers = sessions.filter(s => (s.type === 'work' || s.type === 'strike') && !isSupervisor(s));
  const specialists = sessions.filter(s => ['planning', 'knowledge', 'review', 'reviewer', 'test'].includes(s.type) && !isSupervisor(s));

  const parts: string[] = [];
  if (workers.length > 0) {
    parts.push(formatCounts(modelCounts(workers)));
  }
  if (supervisor) {
    parts.push(`${compactModelName(supervisor.model)} supervisor`);
  }
  if (specialists.length > 0) {
    parts.push(formatCounts(modelCounts(specialists, s => `${compactModelName(s.model)} ${sessionRoleLabel(s.type)}`)));
  }
  if (parts.length === 0) return null;

  const active = sessions.some(s => s.presence === 'active');
  const suffix = active ? 'active now' : 'waiting';
  return `${parts.join(' + ')} · ${suffix}`;
}

export function lastActivityAt(entry: BucketedFeature): number {
  return featureLastActivity(entry.feature, entry.derived);
}

export function sortByLastActivity(entries: readonly BucketedFeature[]): BucketedFeature[] {
  return [...entries].sort((a, b) => lastActivityAt(b) - lastActivityAt(a));
}

const LANE_TITLES: Record<PipelineLaneKey, string> = {
  building: 'Building',
  review: 'In review',
  ready: 'Ready to merge',
  stalled: 'Stalled',
  parents: 'Parent tickets',
};

/** Pane states that mean the harness is alive (PAN-5013), plus the older agent words. */
const LIVE_AGENT_STATUSES = new Set([...ACTIVE_AGENT_STATUSES, 'working', 'blocked', 'idle', 'done', 'unknown']);

function hasLiveAgent(feature: ProjectFeature): boolean {
  return LIVE_AGENT_STATUSES.has(feature.agentStatus ?? '')
    || feature.resourceDetails?.remoteAgent != null
    || (feature.sessions ?? []).some(session => isAgentSession(session) && isLivePresence(session.presence));
}

/** PAN-7562: the conversation that builds the issue. An agent of its own wins, and an epic's children carry its work. */
function builderOf({ feature, derived, builder }: BucketedFeature): IssueBuilder | undefined {
  return hasLiveAgent(feature) || derived?.agentLive === true || feature.epic !== undefined ? undefined : builder;
}

/** The builder that a Building row names. While the agent data loads, an agent of its own may still turn up. */
function laneBuilder(entry: BucketedFeature, options: LaneOptions): IssueBuilder | undefined {
  return !options.agentsPending && homeLaneFor(entry) === 'building' ? builderOf(entry) : undefined;
}

/** PAN-7280: whether somebody works on the issue: an agent of its own, a live pane, or a live conversation, also one that waits. */
function isAttended(entry: BucketedFeature): boolean {
  return hasLiveAgent(entry.feature) || entry.derived?.agentLive === true || builderOf(entry) !== undefined;
}

/** PAN-7251: a row from before the server's start that nothing live confirms yet. It makes no claim about now. */
function isUnchecked(entry: BucketedFeature): boolean {
  return entry.feature.kept === true && !isAttended(entry);
}

const UNATTENDED_STALLED_MS = 24 * 60 * 60 * 1000;

/** PAN-7280: started, but nobody works on it now. */
function isUnattendedWork(entry: BucketedFeature): boolean {
  return entry.phase === 'work' && !isAttended(entry);
}

/** The server sends the forge's own word: `open` from GitHub's REST API. */
function hasOpenPullRequest({ feature, derived }: BucketedFeature): boolean {
  return derived?.pr !== undefined || (feature.resourceDetails?.prs ?? []).some(pr => pr.state.toLowerCase() === 'open');
}

/** After 24 hours such an issue is stalled, unless a pull request is open. Without a known time, `isStalledFeature` decides. */
function isUnattendedTooLong(entry: BucketedFeature): boolean {
  const last = lastActivityAt(entry);
  return isUnattendedWork(entry) && !hasOpenPullRequest(entry) && last > 0 && Date.now() - last >= UNATTENDED_STALLED_MS;
}

/** 14 days without activity. PAN-7562: an open pull request with an unknown time is no proof of that. */
function isInactive(entry: BucketedFeature): boolean {
  return isStalledFeature(entry.feature, entry.derived) && !isAttended(entry) && !(lastActivityAt(entry) === 0 && hasOpenPullRequest(entry));
}

/** PAN-6922: an epic with no live agent of its own. Its children carry the work, so it is never building or stalled. */
function isQuietParent(feature: ProjectFeature): boolean {
  return feature.epic !== undefined && !hasLiveAgent(feature);
}

/**
 * PAN-6397 FR-15: `agentsPending` is true while Home's agent data (the
 * session trees) has not answered. Then no row may read stalled or no agent,
 * because a feature with no sessions yet only looks stalled.
 */
export interface LaneOptions { agentsPending?: boolean }

/**
 * PAN-5294 G-D5 — the lane an entry belongs to, or null when Home does not
 * list it (todo, planned with no live agent, queued for pickup, merged, closed). Stalled claims first, so
 * a stalled entry appears in no other lane. While agents are pending, the
 * Stalled lane claims nothing.
 */
export function homeLaneFor(entry: BucketedFeature, options: LaneOptions = {}): PipelineLaneKey | null {
  if (entry.phase === 'parent') return 'parents';
  // A squash merge leaves the branch ahead of main for good, so a finished issue would look started.
  const finished = entry.phase === 'ship' && entry.derived?.state !== 'ready';
  const stalled = !options.agentsPending && !finished && !entry.feature.kept && (entry.phase === 'stalled' || isInactive(entry) || isUnattendedTooLong(entry));
  const parent = isQuietParent(entry.feature);
  if (stalled && !parent) return 'stalled';
  if (entry.derived?.state === 'ready') return 'ready';
  // PAN-7280: a written plan is not work. The backlog lists the issue until an agent is on it.
  if (entry.phase === 'plan' && !parent && !isAttended(entry)) return null;
  if (entry.phase === 'plan' || entry.phase === 'work') return parent ? 'parents' : 'building';
  if (entry.phase === 'review') return 'review';
  // PAN-7562: somebody builds a backlog issue. A waiting conversation that is only linked to it may just have talked about it.
  const builder = options.agentsPending ? undefined : builderOf(entry);
  if (entry.phase === 'todo' && builder && !(builder.kind === 'waiting' && builder.onlyLinked)) return 'building';
  return parent && stalled && entry.phase !== 'ship' ? 'parents' : null;
}

/**
 * PAN-5294 G-D5 — Building, In review and Ready to merge always render (even
 * at 0); Stalled and Parent tickets render only when they have entries, in
 * that order, last.
 */
export function groupPipelineEntries(entries: readonly BucketedFeature[], options: LaneOptions = {}): PipelineGroup[] {
  const byLane: Record<PipelineLaneKey, BucketedFeature[]> = { building: [], review: [], ready: [], stalled: [], parents: [] };
  for (const entry of entries) {
    const lane = homeLaneFor(entry, options);
    if (!lane) continue;
    byLane[lane].push(lane === 'stalled' || lane === 'parents' ? { ...entry, phase: lane === 'stalled' ? 'stalled' : 'parent' } : entry);
  }

  const order: PipelineLaneKey[] = ['building', 'review', 'ready'];
  if (byLane.stalled.length > 0) order.push('stalled');
  if (byLane.parents.length > 0) order.push('parents');
  return order.map(key => ({ key, title: LANE_TITLES[key], entries: sortByLastActivity(byLane[key]) }));
}

/** PAN-6396: upper-cased issue id to the lane it shows in. */
/** PAN-7280: `unattended` is a Building row nobody works on, so no text calls it "being built". */
/** PAN-7562: `conversation` and `waiting` are Building rows of a conversation that works on it, or that waits. */
export function laneByIssue(groups: readonly PipelineGroup[], options: LaneOptions = {}): Map<string, PipelineLaneKey | 'unattended' | 'unchecked' | 'conversation' | 'waiting'> {
  return new Map(groups.flatMap((group) => group.entries.map((entry) => [
    entry.feature.issueId.toUpperCase(),
    laneBuilder(entry, options) ? (laneBuilder(entry, options)!.kind === 'building' ? 'conversation' : 'waiting')
      : group.key === 'building' && isUnchecked(entry) ? 'unchecked'
      : group.key === 'building' && !options.agentsPending && isUnattendedWork(entry) ? 'unattended' : group.key,
  ] as const)));
}

/**
 * PAN-7562: who works on the issue, or since when nobody does, in the words of every surface. Null where another
 * fact is the news: an agent of its own, a parent ticket, a review, a fresh issue nobody works on, or data that still loads.
 */
export function issueStanding(entry: BucketedFeature, options: LaneOptions = {}): IssueStanding | null {
  if (options.agentsPending) return null;
  if (homeLaneFor(entry) === 'stalled') return stalledStanding(lastActivityAt(entry), Date.now());
  const state = entry.derived?.state ?? entry.feature.state ?? 'planned';
  if ((state === 'planned' || state === 'backlog') && hasActivePlanningSession(entry.feature.sessions)) return PLANNING_STANDING;
  const builder = laneBuilder(entry, options);
  return builder ? builderStanding(builder) : null;
}

/** The standing in the words of a left-list row. The list sorts by it too, so that its order follows the times it shows (PAN-7647). */
export function listRowStanding(
  feature: ProjectFeature, derived: DerivedIssueState | undefined, issue: Issue | undefined, builder: IssueBuilder | undefined, agentsPending: boolean,
): IssueStanding | null {
  const finished = getPipelineIssuePhase(derived, issue) === 'ship' && shipRowStatus(derived, issue) !== 'ready-to-merge';
  return finished ? null : issueStanding({ feature, derived, phase: bucketFeaturePhase(feature, derived), builder }, { agentsPending });
}

export interface HomeStageTag {
  key: 'needs-you' | 'blocked' | 'stalled' | 'loading' | 'planning' | 'building' | 'waiting' | 'changes-requested' | 'in-review' | 'ready' | 'ready-to-close' | 'parent' | 'queued';
  label: string;
  /** Badge formula classes: one colored signal per row (style guide). */
  className: string;
}

const MUTED_TAG = 'badge-bg-muted badge-border-muted text-muted-foreground';
const LIVE_TAG = 'badge-bg-state-live badge-border-state-live text-state-live';

/** PAN-6922: the who-cell/subline/tag words for a quiet parent, or null when no children are known. */
function parentProgress(feature: ProjectFeature): string | null {
  const epic = feature.epic;
  return epic && epic.childTotal > 0 ? `${epic.childDone} of ${epic.childTotal} done` : null;
}

function isParentReadyToClose(feature: ProjectFeature): boolean {
  if (feature.kept) return false; // PAN-7251: a child may have been opened again since.
  const epic = feature.epic;
  return epic !== undefined && epic.childTotal > 0 && epic.childDone >= epic.childTotal;
}

/**
 * PAN-5294 G-D6 — the Home row tag. `needsYou` comes from the same
 * needs-you list as the Needs-you fact, so the tag and the fact agree.
 */
export function homeStageTag(entry: BucketedFeature, needsYou: boolean, options: LaneOptions = {}): HomeStageTag {
  const { feature, derived, phase } = entry;
  if (needsYou) {
    return { key: 'needs-you', label: 'needs you', className: 'badge-bg-state-needs-you badge-border-state-needs-you text-state-needs-you' };
  }
  if (isBlockedFeature(feature, derived)) {
    return { key: 'blocked', label: 'blocked', className: 'badge-bg-destructive badge-border-destructive text-destructive' };
  }
  const lane = homeLaneFor(entry);
  if (lane === 'stalled') {
    return options.agentsPending
      ? { key: 'loading', label: 'loading', className: MUTED_TAG }
      : { key: 'stalled', label: 'stalled', className: MUTED_TAG };
  }
  if (lane === 'parents') {
    return isParentReadyToClose(feature)
      ? { key: 'ready-to-close', label: 'ready to close', className: 'badge-bg-state-done badge-border-state-done text-state-done' }
      : { key: 'parent', label: 'parent ticket', className: MUTED_TAG };
  }
  if (lane === 'ready') {
    return { key: 'ready', label: 'ready', className: 'badge-bg-state-done badge-border-state-done text-state-done' };
  }
  const builder = laneBuilder(entry, options);
  if (builder) {
    return builder.kind === 'building'
      ? { key: 'building', label: 'building', className: LIVE_TAG }
      : { key: 'waiting', label: 'waiting', className: MUTED_TAG };
  }
  if (phase === 'plan') return { key: 'planning', label: 'planning', className: LIVE_TAG };
  if (phase === 'work') return { key: 'building', label: 'building', className: LIVE_TAG };
  if (phase === 'review') {
    return derived?.state === 'changes-requested'
      ? { key: 'changes-requested', label: 'changes requested', className: MUTED_TAG }
      : { key: 'in-review', label: 'in review', className: MUTED_TAG };
  }
  return { key: 'queued', label: 'queued', className: MUTED_TAG };
}

const CHECKS_WORD: Partial<Record<string, string>> = { green: 'green', pending: 'running', red: 'failing', unknown: 'not known' };

/**
 * PAN-5294 G-D7 — the Home row "who" cell: the pull request and its checks for
 * In review / Ready to merge rows, else the agent's model and item progress.
 */
export function homeWhoFor(entry: BucketedFeature, options: LaneOptions = {}): string {
  const { feature, derived } = entry;
  const noAgent = options.agentsPending ? 'reading agent state' : 'no agent';
  const lane = homeLaneFor(entry);
  if ((lane === 'review' || lane === 'ready') && derived?.pr) {
    const word = CHECKS_WORD[derived.pr.checks ?? ''];
    return word ? `PR #${derived.pr.number} · checks ${word}` : `PR #${derived.pr.number}`;
  }
  if (lane === 'parents') return feature.kept ? 'not checked yet' : parentProgress(feature) ?? noAgent;
  // PAN-7280: an ended session's model would read as if it still worked.
  // The pages pass a stalled entry with phase `stalled`, not `work`.
  if (!options.agentsPending && (lane === 'building' || lane === 'stalled') && !hasLiveAgent(feature)) {
    if (isUnchecked(entry)) return 'not checked yet';
    const standing = issueStanding(entry);
    if (standing && standing.kind !== 'planning') return standing.text.slice(standing.text.indexOf(': ') + 2);
    if (!isAttended(entry)) return 'no agent working';
  }

  const sessions = (feature.sessions ?? []).filter(isAgentSession);
  const session = sessions.find(s => s.presence === 'active') ?? sessions[0];
  if (isUnchecked(entry)) return 'not checked yet';
  if (!session) return noAgent;
  const model = PLACEHOLDER_MODELS.has(session.model) ? sessionRoleLabel(session.type) : compactModelName(session.model);
  const totals = feature.taskTotals;
  if (totals && totals.total > 0) return `${model} · ${totals.closed} of ${totals.total} items`;
  if (feature.childCount && feature.childCount > 0) {
    return `${model} · ${feature.completedCount ?? 0} of ${feature.childCount} items`;
  }
  return model;
}

const LIVE_TAG_KEYS: ReadonlySet<HomeStageTag['key']> = new Set(['planning', 'building', 'in-review', 'changes-requested']);
const DONE_TAG_KEYS: ReadonlySet<HomeStageTag['key']> = new Set(['ready', 'ready-to-close']);

function toneForTag(key: HomeStageTag['key']): RowTone {
  if (key === 'needs-you') return 'need';
  if (key === 'blocked') return 'stuck';
  if (LIVE_TAG_KEYS.has(key)) return 'live';
  if (DONE_TAG_KEYS.has(key)) return 'done';
  return 'wait';
}

/** From its review on, an issue says what it waits for in the words of every other surface (PAN-7616). */
const WORDED_STATES: ReadonlySet<DerivedIssueState['state'] | undefined> = new Set(['in-review', 'changes-requested', 'ready', 'merged']);
const WORDED_TAG_KEYS: ReadonlySet<HomeStageTag['key']> = new Set(['in-review', 'changes-requested', 'ready']);

const STANDING_TAG_KEYS: ReadonlySet<HomeStageTag['key']> = new Set(['stalled', 'planning', 'building', 'waiting']);

/** PAN-7647: since when the headline holds, when that is not the begin of the present step. */
function headlineSince(key: HomeStageTag['key'], { feature, derived }: BucketedFeature, standing: IssueStanding | null): number | null | undefined {
  if (key === 'parent') return null;
  if (key === 'ready-to-close') return Date.parse(feature.epic?.lastChildClosedAt ?? '') || null;
  return standing && STANDING_TAG_KEYS.has(key) ? standingSince(derived, standing) : undefined;
}

/**
 * PAN-6397 FR-3: a lane row's status in the shared table's words. The issue's
 * state words or the tag label (first letter upper-cased) become the headline,
 * the who cell the rest, and the tag key the tone.
 */
export function pipelineRowStatus(
  entry: BucketedFeature, needsYou: boolean, options: LaneOptions = {}, { issue, now }: Pick<IssueStateWordsInput, 'issue' | 'now'> = { now: Date.now() },
): RowStatus {
  const { derived } = entry;
  const tag = homeStageTag(entry, needsYou, options);
  // PAN-7280: the dot of live work needs somebody at work.
  const unattended = (tag.key === 'building' && !options.agentsPending && isUnattendedWork(entry)) || (isUnchecked(entry) && (tag.key === 'building' || !entry.derived));
  const worded = WORDED_STATES.has(derived?.state) && (tag.key === 'blocked' ? derived?.pr !== undefined : WORDED_TAG_KEYS.has(tag.key));
  const headline = worded ? issueStateWords({ derived, issue, standing: null, now }).text : tag.label.charAt(0).toUpperCase() + tag.label.slice(1);
  const standing = issueStanding(entry, options);
  const since = headlineSince(tag.key, entry, standing);
  return {
    tone: unattended ? 'wait' : toneForTag(tag.key),
    headline,
    rest: `: ${homeWhoFor(entry, options)}`,
    ...(standing?.link ? { link: standing.link } : {}),
    ...(since === undefined ? {} : { since }),
  };
}

/**
 * PAN-3917: the lane comes from the derived issue state. When the server has
 * not derived one yet, the tracker's own state (an owner, never a record)
 * places the row so the tree does not collapse every feature into Todo.
 */
function featureState(feature: ProjectFeature): CanonicalState | undefined {
  const raw = `${feature.status} ${feature.stateLabel}`.toLowerCase();
  if (raw.includes('close-out')) return 'done';
  if (raw.includes('review')) return 'in_review';
  if (raw.includes('progress') || hasActiveAgentSignal(feature)) return 'in_progress';
  if (raw.includes('done') || raw.includes('complete')) return 'done';
  if (raw.includes('cancel')) return 'canceled';
  return feature.status as CanonicalState | undefined;
}

function trackerPhase(feature: ProjectFeature): PipelineIssuePhase {
  switch (featureState(feature)) {
    case 'done':
    case 'canceled':
      return 'ship';
    case 'in_review':
      return 'review';
    case 'in_progress':
      return 'work';
    default:
      return feature.hasPlanning && !hasWorkSession(feature) ? 'plan' : 'todo';
  }
}

export function bucketFeaturePhase(
  feature: ProjectFeature,
  derived: DerivedIssueState | undefined,
): PipelineIssuePhase {
  return derived ? PHASE_BY_DERIVED_STATE[derived.state] : trackerPhase(feature);
}

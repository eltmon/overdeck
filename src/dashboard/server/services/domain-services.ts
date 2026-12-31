/**
 * Domain service wrappers — Effect services over existing lib modules (PAN-428 B5, PAN-433)
 *
 * EventStoreService: wraps the SQLite event store in Effect.
 * SnapshotService was removed in PAN-433 — replaced by ReadModelService (read-model.ts).
 *
 * The EventStoreServiceLive layer also wires event store → read model: every
 * appended event is pushed to ReadModelService.applyEvent() so the in-memory
 * projection stays current.
 */

import { Effect, Layer, Queue, Context, Stream } from 'effect';
import { initEventStore } from '../event-store.js';
import type { EventStore, QueryByTypeSinceOptions, StoredEvent, ReplayWindow } from '../event-store.js';
import { onPaneInventoryTrusted, ReadModelService } from '../read-model.js';
import { setBlockerLandingSource } from '../../../lib/orders/blocker-landing-source.js';
import { readDashboardBlockerLandings } from './blocker-landings.js';
import { noteProjectCiEvent, setProjectCiReader } from './github-wait/project-ci-view.js';
import { startSessionContextWriter } from './session-context-writer.js';
import { markEventStoreProjectionReady } from './project-ci-refill-startup.js';
import { emitActivityDetailed } from '../../../lib/activity-logger.js';
import { captureCheckpoint, diffCheckpointFiles, isCheckpointTargetDisabled, listCheckpoints } from '../../../lib/checkpoint/checkpoint-manager.js';
import { workingTreeStamp } from '../../../lib/checkpoint/working-tree-stamp.js';
import { handleConversationActivityForSnapshots } from '../../../lib/conversations/turn-snapshots.js';
import { findFolderToplevel } from '../../../lib/git/folder-git.js';
import { getConversationByTmuxSession } from '../../../lib/overdeck/conversations.js';
import { formatUsd, isTerminalTurnDiffSummaryStatus } from '@overdeck/contracts';
import { createHash, randomUUID } from 'crypto';

// ─── EventStoreService ────────────────────────────────────────────────────────

export interface EventStoreServiceShape {
  /** Append a domain event; returns the assigned sequence number. */
  readonly append: (event: Record<string, unknown>) => Effect.Effect<number>;
  /** Queue a domain event append without blocking the HTTP/WebSocket hot path. */
  readonly appendAsync: (event: Record<string, unknown>) => Effect.Effect<number>;
  /** Return all stored events with sequence > fromSequence. */
  readonly readFrom: (fromSequence: number) => Effect.Effect<StoredEvent[]>;
  /** PAN-4559: bounded gap replay; tooFarBehind past REPLAY_MAX_EVENTS / REPLAY_MAX_PAYLOAD_BYTES. */
  readonly readFromBounded: (fromSequence: number) => Effect.Effect<ReplayWindow>;
  /** Return events of a given type, most recent first, capped at limit. */
  readonly queryByType: (type: string, limit?: number) => Effect.Effect<StoredEvent[]>;
  /** PAN-5847: events of a type since `sinceMs`, oldest first; see EventStore.queryByTypeSince. */
  readonly queryByTypeSince: (
    type: string,
    sinceMs: number,
    options?: QueryByTypeSinceOptions,
  ) => Effect.Effect<StoredEvent[]>;
  /** Return the latest sequence number (0 if empty). */
  readonly getLatestSequence: Effect.Effect<number>;
  /** Subscribe to live events as an Effect Stream. */
  readonly streamEvents: Stream.Stream<StoredEvent>;
}

export class EventStoreService extends Context.Service<
  EventStoreService,
  EventStoreServiceShape
>()('overdeck/dashboard/EventStoreService') {}

/** PAN-6439: events that can change what the live briefing renders (agents' served status, pane liveness, workspace statuses, removed agent rows). */
export const SESSION_CONTEXT_REFRESH_EVENTS: ReadonlySet<string> = new Set([
  'agent.created',
  'agent.started',
  'agent.stopped',
  'agent.status_changed',
  'agent.heartbeat_dead',
  'planning.started',
  'backend_pane.changed',
  'backend_pane.removed',
  'memory.status_updated',
  // Their reducers remove the issue's agent rows.
  'workspace.deleted',
  'workspace.destroyed',
  'workspace.aborted',
]);

export function shouldRefreshSessionContext(type: string): boolean {
  return SESSION_CONTEXT_REFRESH_EVENTS.has(type);
}

/**
 * Resolve the workspace a checkpoint may be captured in, or null when capture
 * must be skipped (PAN-3725).
 *
 * Skipped when the agent has no workspace, when the agent has reached a
 * terminal status (a stopped/done/archived/closed agent produces no new turns,
 * so capturing is pure waste — same rule the read model's checkpoint
 * reconciliation uses), or when the workspace was already found not to be a git
 * repository.
 */
export function checkpointCaptureTarget(
  agent: { status?: unknown; workspace?: unknown } | undefined,
): string | null {
  const workspace = typeof agent?.workspace === 'string' ? agent.workspace : '';
  if (!workspace) return null;
  if (isTerminalTurnDiffSummaryStatus(agent?.status)) return null;
  if (isCheckpointTargetDisabled(workspace)) return null;
  return workspace;
}

/** Map a domain event to a detailed activity log entry. Returns null for uninteresting events. */
export function mapDomainEventToDetailed(event: StoredEvent): {
  source: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
  issueId?: string;
  triggeringEvent: string;
} | null {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  const issueId = (p['issueId'] as string) ?? undefined;

  switch (event.type) {
    case 'agent.created':
      return { source: 'cloister', level: 'info', message: `Agent created for ${p['agentId']}`, issueId, triggeringEvent: event.type };
    case 'agent.started':
      return { source: 'cloister', level: 'info', message: `Agent started: ${p['agentId']}`, issueId, triggeringEvent: event.type };
    case 'agent.stopped':
      return { source: 'cloister', level: 'info', message: `Agent stopped: ${p['agentId']}`, issueId, triggeringEvent: event.type };
    case 'agent.status_changed': {
      const prev = p['previousStatus'] ? ` (was ${p['previousStatus']})` : '';
      return { source: 'cloister', level: 'info', message: `Agent ${p['agentId']} status → ${p['status']}${prev}`, issueId, triggeringEvent: event.type };
    }
    case 'agent.enrichment_changed': {
      const parts: string[] = [];
      if (p['agentPhase']) parts.push(`phase=${p['agentPhase']}`);
      if (p['resolution']) parts.push(`resolution=${p['resolution']}`);
      if (p['hasPendingQuestion']) parts.push(`questions=${p['pendingQuestionCount']}`);
      if (parts.length === 0) return null;
      return { source: 'cloister', level: 'info', message: `Agent ${p['agentId']} enrichment: ${parts.join(', ')}`, issueId, triggeringEvent: event.type };
    }
    case 'planning.started':
      return { source: 'planning', level: 'info', message: `Planning started: ${p['sessionName']}`, issueId, triggeringEvent: event.type };
    case 'planning.failed':
      return { source: 'planning', level: 'error', message: `Planning failed: ${p['error']}`, issueId, triggeringEvent: event.type };
    case 'planning.sync':
      return { source: 'planning', level: 'info', message: `Planning sync: ${p['status']}${p['progress'] !== undefined ? ` (${p['progress']}%)` : ''}`, issueId, triggeringEvent: event.type };
    case 'plan.item_status_changed':
      return { source: 'plan', level: 'info', message: `Plan item ${p['itemId']} → ${p['status']}`, issueId, triggeringEvent: event.type };
    case 'plan.subitem_status_changed':
      return { source: 'plan', level: 'info', message: `Plan sub-item ${p['subItemId']} → ${p['status']}`, issueId, triggeringEvent: event.type };
    case 'plan.items_unblocked': {
      const items = p['items'] as string[] | undefined;
      if (!items || items.length === 0) return null;
      return { source: 'plan', level: 'success', message: `${items.length} plan item(s) unblocked`, issueId, triggeringEvent: event.type };
    }
    case 'pipeline.status_changed':
      return { source: 'pipeline', level: 'info', message: `Pipeline status updated for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'review.status_changed':
      return { source: 'review', level: 'info', message: `Review status updated for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'pipeline.verification-started':
      return { source: 'verification', level: 'info', message: `Verification started for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'pipeline.review-started':
      return { source: 'review', level: 'info', message: `Review specialist started for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'pipeline.review-completed':
      return { source: 'review', level: p['passed'] ? 'success' : 'error', message: `Review ${p['passed'] ? 'passed' : 'failed'} for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'pipeline.test-started':
      return { source: 'test', level: 'info', message: `Test specialist started for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'pipeline.test-completed':
      return { source: 'test', level: p['passed'] ? 'success' : 'error', message: `Tests ${p['passed'] ? 'passed' : 'failed'} for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'specialist.started':
      return { source: 'cloister', level: 'info', message: `Specialist ${p['name'] ?? '?'} started${p['currentIssue'] ? ` for ${p['currentIssue']}` : ''}`, issueId, triggeringEvent: event.type };
    case 'specialist.completed':
      return { source: 'cloister', level: 'success', message: `Specialist ${p['name']} completed`, issueId, triggeringEvent: event.type };
    case 'specialist.failed':
      return { source: 'cloister', level: 'error', message: `Specialist ${p['name']} failed: ${p['error']}`, issueId, triggeringEvent: event.type };
    case 'workspace.created':
      return { source: 'workspace', level: 'info', message: `Workspace created at ${p['workspacePath']}`, issueId, triggeringEvent: event.type };
    case 'workspace.wipe_started':
      return { source: 'workspace', level: 'warn', message: `Deep-wipe started for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'workspace.destroyed':
      return { source: 'workspace', level: 'info', message: `Workspace destroyed for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'workspace.deleted':
      return { source: 'workspace', level: 'info', message: `Workspace deleted for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'workspace.aborted':
      return { source: 'workspace', level: 'warn', message: `Workspace aborted for ${issueId}`, issueId, triggeringEvent: event.type };
    case 'issue.statusChanged':
      return { source: 'tracker', level: 'info', message: p['ticketStatusKept'] ? `${p['issueId']}: Overdeck moved to ${p['canonicalStatus']}; ticket status left to the tracker` : `Issue ${p['issueId']} status → ${p['canonicalStatus']}`, issueId: p['issueId'] as string, triggeringEvent: event.type };
    case 'dashboard.lifecycle_started':
      return { source: 'dashboard', level: 'info', message: `Dashboard lifecycle started: ${p['reason']}`, issueId, triggeringEvent: event.type };
    case 'dashboard.lifecycle_completed':
      return { source: 'dashboard', level: 'success', message: `Dashboard lifecycle completed: ${p['reason']}`, issueId, triggeringEvent: event.type };
    case 'dashboard.lifecycle_failed':
      return { source: 'dashboard', level: 'error', message: `Dashboard lifecycle failed: ${p['reason']} — ${p['error']}`, issueId, triggeringEvent: event.type };
    case 'merge.ready':
      return { source: 'ship', level: 'success', message: `Issue ${issueId} ready for merge`, issueId, triggeringEvent: event.type };
    case 'system.health_severity_changed':
      return {
        source: 'system-health',
        level: p['severity'] === 'critical' ? 'error' : p['severity'] === 'warning' ? 'warn' : 'info',
        message: `System health ${p['previousSeverity']} → ${p['severity']}`,
        issueId,
        triggeringEvent: event.type,
      };
    case 'cost.event_recorded': {
      const cost = Number(p['cost']);
      if (Number.isFinite(cost) && cost <= 0) return null;
      return { source: 'costs', level: 'info', message: `Cost event: ${typeof p['cost'] === 'number' ? formatUsd(p['cost']) : p['cost']} for ${p['agentId']}`, issueId, triggeringEvent: event.type };
    }
    default:
      return null;
  }
}

/** PAN-6483: the most files one agent.turn_diff_completed event carries. */
export const TURN_DIFF_EVENT_MAX_FILES = 50;

/**
 * The files an agent.turn_diff_completed event carries (PAN-6483): at most
 * {@link TURN_DIFF_EVENT_MAX_FILES}, in git's order. A capped list adds
 * `totalFiles` and `filesTruncated: true`; the Diff panel fetches the full list
 * with `?filesOnly=1`.
 */
export function capTurnDiffFiles<T>(files: readonly T[]): { files: T[]; totalFiles?: number; filesTruncated?: boolean } {
  if (files.length <= TURN_DIFF_EVENT_MAX_FILES) return { files: [...files] };
  return { files: files.slice(0, TURN_DIFF_EVENT_MAX_FILES), totalFiles: files.length, filesTruncated: true };
}

/**
 * Capture a git checkpoint when an agent's activity changes (≤ 1 per agent per 10 s).
 *
 * Fires async (non-blocking) on every agent.activity_changed event for agents
 * with a workspace. Creates a git checkpoint, computes file changes since the
 * previous checkpoint, and emits agent.turn_diff_completed. Takes none while the
 * working tree is as the agent's last checkpoint left it (PAN-5972). Returns the
 * unsubscribe function.
 */
export function startCheckpointCaptureOnActivity(
  store: Pick<EventStore, 'subscribe' | 'appendAsync'>,
  getAgentById: (agentId: string) => Promise<{ status?: unknown; workspace?: unknown } | null>,
): () => void {
  const checkpointCooldown = new Map<string, number>(); // agentId → last checkpoint timestamp
  const inFlight = new Set<string>(); // agentIds whose capture has not settled (PAN-6483)
  const captured = new Map<string, string>(); // agentId → hash of the working tree at its last checkpoint
  return store.subscribe((event) => {
    if (event.type !== 'agent.activity_changed') return;
    const p = (event.payload ?? {}) as Record<string, unknown>;
    const agentId = p['agentId'] as string | undefined;
    if (!agentId) return;

    // Rate limit: skip if last checkpoint was <10s ago
    const lastCheckpoint = checkpointCooldown.get(agentId) ?? 0;
    if (Date.now() - lastCheckpoint < 10_000) return;
    checkpointCooldown.set(agentId, Date.now());

    // Fire-and-forget async checkpoint — don't block the event loop
    (async () => {
      try {
        // Look up the agent's workspace from the read model (in memory, PAN-6439)
        const agent = await getAgentById(agentId);
        const workspace = checkpointCaptureTarget(agent ?? undefined);
        if (!workspace) return;
        // PAN-6483: one capture per agent at a time, and none outside a git
        // repository (read from disk, no git process, no error log).
        if (inFlight.has(agentId)) return;
        inFlight.add(agentId);
        try {
          const toplevel = await findFolderToplevel(workspace);
          if (toplevel === null) return;
          // Taken before the checkpoint, so a change during it asks for another.
          const stamp = await workingTreeStamp(toplevel);
          const tree = stamp === null ? null : createHash('sha256').update(`${toplevel}\0${stamp}`).digest('hex');
          if (tree !== null && captured.get(agentId) === tree) return;
          const turnId = `turn-${Date.now()}-${randomUUID().slice(0, 8)}`;

          // Capture checkpoint (git tag at current working tree state)
          await Effect.runPromise(captureCheckpoint(workspace, agentId, turnId));
          if (tree === null) captured.delete(agentId);
          else captured.set(agentId, tree);

          // Compute file changes from previous checkpoint
          const checkpoints = await Effect.runPromise(listCheckpoints(workspace, agentId));
          const prevCheckpoint = checkpoints.length >= 2 ? checkpoints[checkpoints.length - 2] : null;
          let files: Array<{ path: string; kind?: string; additions?: number; deletions?: number }> = [];
          if (prevCheckpoint) {
            files = await Effect.runPromise(diffCheckpointFiles(workspace, agentId, prevCheckpoint, turnId));
          }

          // Only emit if there are actual changes
          if (files.length === 0) return;

          // Emit turn_diff_completed event, its file list capped (PAN-6483)
          store.appendAsync({
            type: 'agent.turn_diff_completed',
            timestamp: new Date().toISOString(),
            payload: {
              agentId,
              turnId,
              completedAt: new Date().toISOString(),
              ...capTurnDiffFiles(files),
              checkpointRef: `refs/pan/turn/${agentId}/${turnId}`,
              assistantMessageId: undefined,
              checkpointTurnCount: checkpoints.length,
            },
          } as any);
        } finally {
          inFlight.delete(agentId);
        }
      } catch (err) {
        // Checkpoint capture is best-effort — log but don't crash
        console.error('[checkpoint] Failed to capture checkpoint for', agentId, err);
      }
    })();
  });
}

export const EventStoreServiceLive = Layer.effect(
  EventStoreService,
  Effect.gen(function* () {
    const store = yield* Effect.promise(() => initEventStore());
    const readModel = yield* ReadModelService;

    // Wire event store → read model: every appended event updates the projection.
    // The EventEmitter subscription is sync, so applyEvent runs inline on append.
    store.subscribe((event) => {
      readModel.applyEvent({
        type: event.type,
        sequence: event.sequence,
        timestamp: event.timestamp,
        payload: event.payload,
      } as any);
      noteProjectCiEvent(event);
    });
    setProjectCiReader(readModel.getProjectCi);
    setBlockerLandingSource(readDashboardBlockerLandings);
    markEventStoreProjectionReady();

    // PAN-6439: the briefing reads only agents + memory, from memory; a steady
    // event stream can delay its write by at most maxWaitMs.
    startSessionContextWriter({
      readSnapshot: () => Effect.runPromise(readModel.getBriefingSnapshot),
      debounceMs: 2_000,
      maxWaitMs: 10_000,
      subscribe: (listener) => {
        const unsubscribeEvents = store.subscribe((event) => {
          if (shouldRefreshSessionContext(event.type)) listener();
        });
        // Pane trust can flip with no event (inventory recovered with zero panes).
        const unsubscribeTrust = onPaneInventoryTrusted(listener);
        return () => {
          unsubscribeEvents();
          unsubscribeTrust();
        };
      },
    });

    // Auto-emit detailed activity entries for state-change domain events.
    // Skip activity.* events to avoid infinite loops.
    store.subscribe((event) => {
      if (event.type.startsWith('activity.')) return;
      const detailed = mapDomainEventToDetailed(event);
      if (detailed) emitActivityDetailed(detailed);
    });

    // Capture checkpoints when agent activity changes (PAN-6439: one in-memory agent lookup).
    startCheckpointCaptureOnActivity(store, (agentId) => Effect.runPromise(readModel.getAgentById(agentId)));

    // PAN-6022: a conversation's idle edge ends its turn; snapshot the tree for change attribution.
    store.subscribe((event) => handleConversationActivityForSnapshots(event, { lookupConversation: getConversationByTmuxSession }));

    // PAN-1635: bridge Claude-native compaction to the conversation "compacting"
    // flag. Only the Overdeck-native path emits conversation.compacting_changed
    // directly; a built-in Claude Code /compact is invisible to it. But the
    // PreCompact hook emits activity{tool:"compact"} and PostCompact emits
    // activity{idle} for *both* paths, so mirror that signal here. This gives the
    // dashboard a live "Compacting…" indicator during Claude's own /compact (and
    // visibly explains a prompt eaten by submit-time compaction). Conversation
    // agentIds (`conv-*`) double as the conversation name.
    const compactingConvs = new Set<string>();
    store.subscribe((event) => {
      if (event.type !== 'agent.activity_changed') return;
      const p = (event.payload ?? {}) as Record<string, unknown>;
      const agentId = p['agentId'] as string | undefined;
      if (!agentId || !agentId.startsWith('conv-')) return;
      const compacting = p['currentTool'] === 'compact';
      if (compacting === compactingConvs.has(agentId)) return;
      if (compacting) compactingConvs.add(agentId);
      else compactingConvs.delete(agentId);
      store.emitOnly({
        type: 'conversation.compacting_changed',
        timestamp: event.timestamp ?? new Date().toISOString(),
        payload: { conversationName: agentId, compacting },
      } as never);
    });

    const streamEvents = Stream.callback<StoredEvent>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          store.subscribe((event) => Queue.offerUnsafe(queue, event)),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    );

    return {
      append: (event) => Effect.sync(() => store.append(event as never)),
      appendAsync: (event) => Effect.promise(() => store.appendAsync(event as never)),
      readFrom: (fromSequence) => Effect.sync(() => store.readFrom(fromSequence)),
      readFromBounded: (fromSequence) => Effect.sync(() => store.readFromBounded(fromSequence)),
      queryByType: (type, limit) => Effect.sync(() => store.queryByType(type, limit)),
      queryByTypeSince: (type, sinceMs, options) => Effect.sync(() => store.queryByTypeSince(type, sinceMs, options)),
      getLatestSequence: Effect.sync(() => store.getLatestSequence()),
      streamEvents,
    };
  }),
);

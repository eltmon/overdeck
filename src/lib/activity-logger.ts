/**
 * Shared activity logger — emits activity.entry events to the SQLite event store.
 *
 * Replaces flat-file logActivity() in the ship-role merge path and provides a unified
 * activity logging API for all Overdeck components (roles, cloister, dashboard).
 *
 * Activity entries are persisted to the event store and flow through:
 *   event store → PubSub → WebSocket → EventRouter → Zustand store → ActivityPanel
 *
 * Usage:
 *   import { emitActivityEntry } from '../lib/activity-logger.js';
 *   emitActivityEntry({ source: 'ship', level: 'info', audience: 'timeline', message: '...', issueId: 'PAN-123' });
 *
 * Choosing `audience` (PAN-6732):
 *   feed       — the operator must know: needs them, failed for good, a deploy or restart, a lasting
 *                resource condition, an access or security change, a tool update.
 *   timeline   — one issue's history; pass `issueId`. Stage changes come from the pipeline journal.
 *   diagnostic — debugging only: phase timings, request logs, retries, housekeeping.
 */

import { randomUUID } from 'crypto';
import type { ActivityAudience, DomainEvent } from '@overdeck/contracts';
import type { Role } from './agents/role.js';
import { getDashboardApiUrl } from './config.js';

export type ActivityLevel = 'info' | 'warn' | 'error' | 'success';
export type ActivityStatus = 'accepted' | 'running' | 'completed' | 'failed';
export type ActivitySource =
  | Role
  | 'cloister'
  | 'dashboard'
  | 'supervisor'
  | 'planning-agent'
  | 'work-agent'
  | 'review-specialist'
  | 'test-specialist'
  | 'merge-agent'
  | 'tts-summarizer'
  | 'deploy-script'
  | 'plan-finalize'
  | 'complete-planning'
  | 'start-agent'
  | 'state-door'
  | 'plan-artifacts';

export interface EmitActivityOptions {
  id?: string;
  source: ActivitySource;
  level: ActivityLevel;
  /** PAN-6732: where the row is shown. See the module header for how to choose. */
  audience: ActivityAudience;
  /** PAN-6732: pin a `feed` row to Needs you until a same-id row clears it. */
  needsYou?: boolean;
  status?: ActivityStatus;
  command?: string;
  message: string;
  details?: string;
  output?: string;
  issueId?: string;
  /** Dashboard route the feed navigates to on click (e.g. /conv/<name>, /flywheel). */
  link?: string;
  /** PAN-1862 (FR-12): also fire a desktop notification for this entry. */
  desktop?: boolean;
}

export interface EmitDetailedOptions {
  source: string;
  level: ActivityLevel;
  message: string;
  details?: string;
  issueId?: string;
  triggeringEvent?: string;
}

export interface EmitTtsOptions {
  utterance: string;
  priority?: number; // 0=error (interrupt), 1=warn/success, 2=info
  issueId?: string;
  source?: ActivitySource;
  eventType?: string;
}

interface ActivityEventStore {
  append(event: Omit<DomainEvent, 'sequence'>): number;
  appendAsync(event: Omit<DomainEvent, 'sequence'>): Promise<number>;
  /**
   * PAN-3092: at-most-once append, settled. Both production providers implement
   * it — the in-process SQLite store transactionally, the deacon-child client by
   * awaiting that same transaction over HTTP. Optional only so narrow test
   * doubles and early-boot stubs still satisfy the interface; when it is absent
   * `emitActivityEntryOnce` reports `unconfirmed` rather than claiming success.
   */
  appendOnce?(
    event: Omit<DomainEvent, 'sequence'>,
    idempotencyKey: string,
  ): { outcome: 'appended' | 'duplicate' } | Promise<'appended' | 'duplicate' | 'failed'>;
  /** In-memory fan-out only (no SQLite row). The in-process store has it; the deacon-child client does not. */
  emitOnly?(event: Omit<DomainEvent, 'sequence'>): void;
}

let activityEventStoreProvider: (() => ActivityEventStore) | null = null;

/**
 * `keepExisting` (PAN-7974) is for a store that becomes the provider only where no process chose one:
 * initEventStore() passes it. Without it the Deacon's store, opened after its start, replaced the client
 * that sends the Deacon's rows to the dashboard, and no page saw them before a restart.
 */
export function setActivityEventStoreProvider(
  provider: (() => ActivityEventStore) | null,
  options: { keepExisting?: boolean } = {},
): void {
  if (options.keepExisting && activityEventStoreProvider) return;
  activityEventStoreProvider = provider;
}

function getActivityEventStore(): ActivityEventStore | null {
  if (!activityEventStoreProvider) return null;
  try {
    return activityEventStoreProvider();
  } catch {
    return null;
  }
}

async function persistActivityEvent(event: Omit<DomainEvent, 'sequence'>): Promise<void> {
  const store = getActivityEventStore();
  if (!store) throw new Error('Activity event store is not initialized.');
  await store.appendAsync(event);
}

function appendActivityEventAsync(event: Omit<DomainEvent, 'sequence'>): void {
  void persistActivityEvent(event).catch(() => undefined);
}

function appendActivityEvent(event: Omit<DomainEvent, 'sequence'>): void {
  const store = getActivityEventStore();
  if (!store) return;
  try {
    store.append(event);
  } catch {
    // Non-fatal — event store may not be initialized during early boot
  }
}

/**
 * Emit an activity.entry domain event to the SQLite event store and wait until
 * it is durable. Reusing an id records a newer state transition for the same
 * logical activity.
 */
export async function emitActivityEntryDurable(options: EmitActivityOptions): Promise<void> {
  await persistActivityEvent(buildActivityEntryEvent(options));
}

/**
 * PAN-6848: report a lasting condition as over when this process never saw it start, so a row left
 * by the process before it leaves the feed. Call it on the first healthy check after a start, with
 * the condition's id and the `diagnostic` audience: nothing may have been wrong. False when this
 * process has no event store yet (the dashboard's opens after the first checks); try again at the
 * next check. True does not prove that the row is stored: the Deacon's store resolves as soon as it
 * queues the row and sends it later, and the dashboard's only logs a failed write.
 */
export async function clearStaleActivity(options: EmitActivityOptions & { id: string }): Promise<boolean> {
  return emitActivityEntryDurable(options).then(() => true, () => false);
}

/**
 * Append an arbitrary domain event through the process-local event store.
 *
 * The provider is shared with activity emission (it is set by
 * src/dashboard/server/event-store.ts in the server and by deacon-main.ts in
 * the deacon child). Resolves false when no store is wired — CLI and test
 * contexts must not crash on an emit.
 */
export async function appendDomainEventAsync(
  event: Omit<DomainEvent, 'sequence'>,
): Promise<boolean> {
  const store = getActivityEventStore();
  if (!store) return false;
  try {
    await store.appendAsync(event);
    return true;
  } catch {
    return false;
  }
}

function buildActivityEntryEvent(
  options: EmitActivityOptions,
  timestamp = new Date().toISOString(),
): Omit<DomainEvent, 'sequence'> {
  return {
    type: 'activity.entry' as const,
    timestamp,
    payload: {
      id: options.id ?? randomUUID(),
      source: options.source,
      level: options.level,
      status: options.status,
      command: options.command,
      message: options.message,
      details: options.details,
      output: options.output,
      issueId: options.issueId,
      link: options.link,
      desktop: options.desktop,
      audience: options.audience,
      needsYou: options.needsYou,
    },
  } as Omit<DomainEvent, 'sequence'>;
}

/**
 * Outcome of an idempotent activity emit.
 *
 * `unconfirmed` is deliberately distinct from `appended`: it means the wired
 * store offers no settled at-most-once path, so the event was handed off
 * best-effort and may repeat or may never land. Callers that need a delivery
 * guarantee must not treat it as success.
 */
export type ActivityEmitOutcome = 'appended' | 'duplicate' | 'unconfirmed' | 'failed';

/**
 * PAN-3092: emit an activity entry AT MOST ONCE for a given id, and tell the
 * caller what actually happened to it.
 *
 * Reusing an id is not enough on its own: the reducer replaces the visible row,
 * but a second `activity.entry` event is still appended, re-published to every
 * connected client, and re-dated to the front of the feed — a repeat warning.
 * The claim and the append therefore happen inside one store transaction, so
 * concurrent callers cannot both observe absence and append.
 *
 * The outcome is reported only after that transaction settles. `appendAsync`
 * cannot be used for this: in the deacon child it resolves on local enqueue
 * before any HTTP request, and in the in-process store a failed batch resolves
 * with sequence 0 rather than rejecting — both would report success for an
 * event that never persisted.
 */
export async function emitActivityEntryOnce(
  options: EmitActivityOptions & { id: string },
  /** PAN-7274: the key to append once under, when a row that clears `id` must not count as a repeat of it. */
  onceKey: string = options.id,
): Promise<ActivityEmitOutcome> {
  const store = getActivityEventStore();
  if (!store) return 'failed';
  const event = buildActivityEntryEvent(options);
  if (!store.appendOnce) {
    // No settled path available (narrow test double / early-boot stub). Hand it
    // off best-effort, but never call that a guarantee.
    try {
      await persistActivityEvent(event);
      return 'unconfirmed';
    } catch {
      return 'failed';
    }
  }
  try {
    const result = await store.appendOnce(event, onceKey);
    return typeof result === 'string' ? result : result.outcome;
  } catch {
    return 'failed';
  }
}

/**
 * Emit an idempotent activity through the in-process store when available, or
 * through the settled internal event endpoint from short-lived CLI processes.
 */
export async function emitActivityEntryOncePortable(
  options: EmitActivityOptions & { id: string },
): Promise<ActivityEmitOutcome> {
  if (getActivityEventStore()) return emitActivityEntryOnce(options);
  try {
    const { createDeaconEventClient } = await import('./cloister/deacon-event-client.js');
    return await createDeaconEventClient({ dashboardUrl: getDashboardApiUrl() })
      .appendOnce(buildActivityEntryEvent(options), options.id);
  } catch {
    return 'failed';
  }
}

/**
 * PAN-6732: emit from code that also runs in a CLI process (the detached `pan start`), where
 * `emitActivityEntry` has no store and drops the row. Awaits delivery, because the process may exit.
 *
 * Unlike `emitActivityEntryOncePortable`, the idempotency key is fresh for each call: a later row
 * may reuse `options.id` to replace an earlier one (a recovery clears its failure).
 */
export async function emitActivityEntryPortable(options: EmitActivityOptions): Promise<boolean> {
  try {
    if (getActivityEventStore()) {
      await emitActivityEntryDurable(options);
      return true;
    }
    const { createDeaconEventClient } = await import('./cloister/deacon-event-client.js');
    const outcome = await createDeaconEventClient({ dashboardUrl: getDashboardApiUrl() })
      .appendOnce(buildActivityEntryEvent(options), randomUUID());
    return outcome === 'appended';
  } catch {
    return false;
  }
}

/** An operation that retries by itself, and whose last failure needs the operator (PAN-6732 FR-8). */
export type FinalFailureOperation = 'agent-start' | 'complete-planning';

const FINAL_FAILURE_SOURCE: Record<FinalFailureOperation, ActivitySource> = {
  'agent-start': 'start-agent',
  'complete-planning': 'complete-planning',
};

function finalFailureId(operation: FinalFailureOperation, issueId: string): string {
  return `final-failure:${operation}:${issueId.toUpperCase()}`;
}

/** The operation gave up: one feed row, pinned to Needs you until `emitFinalRecovery` replaces it. */
export function emitFinalFailure(options: {
  operation: FinalFailureOperation;
  issueId: string;
  message: string;
  details?: string;
}): Promise<boolean> {
  return emitActivityEntryPortable({
    id: finalFailureId(options.operation, options.issueId),
    source: FINAL_FAILURE_SOURCE[options.operation],
    level: 'error',
    audience: 'feed',
    needsYou: true,
    message: options.message,
    details: options.details,
    issueId: options.issueId,
  });
}

/** The operation worked after all: the same id leaves the feed and joins the issue's timeline. */
export function emitFinalRecovery(options: {
  operation: FinalFailureOperation;
  issueId: string;
  message: string;
}): Promise<boolean> {
  return emitActivityEntryPortable({
    id: finalFailureId(options.operation, options.issueId),
    source: FINAL_FAILURE_SOURCE[options.operation],
    level: 'success',
    audience: 'timeline',
    message: options.message,
    issueId: options.issueId,
  });
}

/**
 * Emit an activity.entry domain event without blocking the caller. Failures are
 * non-fatal because this path is also used during early dashboard boot.
 */
export function emitActivityEntry(options: EmitActivityOptions): void {
  void emitActivityEntryDurable(options).catch(() => undefined);
}

/**
 * Emit a detailed activity log entry — auto-generated from domain state changes.
 * Use for fine-grained visibility into agent lifecycle, plan changes, pipeline transitions.
 */
export function emitActivityDetailed(options: EmitDetailedOptions): void {
  const event = {
    type: 'activity.detailed' as const,
    timestamp: new Date().toISOString(),
    payload: {
      id: randomUUID(),
      source: options.source,
      level: options.level,
      message: options.message,
      details: options.details,
      issueId: options.issueId,
      triggeringEvent: options.triggeringEvent,
    },
  } as Omit<DomainEvent, 'sequence'>;
  const store = getActivityEventStore();
  if (store?.emitOnly) {
    const emitOnly = store.emitOnly.bind(store);
    // PAN-6439: derived telemetry, never a second SQLite row. Deferred one microtask because the
    // caller is an event-store subscriber: an inline emit would reach later subscribers (WS, SSE)
    // before the event that triggered it.
    queueMicrotask(() => {
      try {
        emitOnly(event);
      } catch {
        // Non-fatal — early boot.
      }
    });
    return;
  }
  appendActivityEventAsync(event);
}

function normalizeForSpeech(utterance: string): string {
  return utterance.replace(/\b([A-Z]{2,})-(\d+)/g, (_match, prefix, num) =>
    `${prefix.toLowerCase()} ${num}`
  );
}

/**
 * Emit a TTS activity log entry — upleveled utterance for text-to-speech.
 * Keep utterances short (<140 chars), human-friendly, and speakable.
 */
export function emitActivityTts(options: EmitTtsOptions): void {
  appendActivityEventAsync({
    type: 'activity.tts' as const,
    timestamp: new Date().toISOString(),
    payload: {
      id: randomUUID(),
      utterance: normalizeForSpeech(options.utterance),
      priority: options.priority ?? 2,
      issueId: options.issueId,
      source: options.source,
      eventType: options.eventType,
    },
  });
}

/**
 * Emit a dashboard lifecycle event (started, completed, failed).
 * Used by pending-lifecycle.ts and the ship-role merge path.
 */
export function emitDashboardLifecycle(
  status: 'started' | 'completed' | 'failed',
  options: {
    reason: string;
    issueId?: string;
    trigger?: string;
    durationMs?: number;
    error?: string;
  },
): void {
  try {
    const timestamp = new Date().toISOString();
    let event: Omit<DomainEvent, 'sequence'>;
    let activity: EmitActivityOptions;
    const source: ActivitySource = options.trigger === 'deploy-script' ? 'deploy-script' : 'dashboard';
    const issue = options.issueId ? ` for ${options.issueId}` : '';

    if (status === 'started') {
      const trigger = options.trigger ?? 'unknown';
      event = {
        type: 'dashboard.lifecycle_started' as const,
        timestamp,
        payload: {
          reason: options.reason,
          issueId: options.issueId,
          trigger,
        },
      };
      activity = {
        source,
        level: 'info',
        audience: 'diagnostic',
        message: `Dashboard restart started via ${trigger}${issue} (${options.reason})`,
        issueId: options.issueId,
      };
    } else if (status === 'completed') {
      const seconds = ((options.durationMs ?? 0) / 1000).toFixed(1);
      event = {
        type: 'dashboard.lifecycle_completed' as const,
        timestamp,
        payload: {
          reason: options.reason,
          issueId: options.issueId,
          durationMs: options.durationMs ?? 0,
        },
      };
      activity = {
        // The `dashboard-restart` id prefix puts the row in the feed's one-row-per-day restart family.
        id: `dashboard-restart:${timestamp}`,
        source,
        level: 'success',
        audience: 'feed',
        message: `Dashboard restart completed${issue} (${seconds}s, ${options.reason})`,
        issueId: options.issueId,
      };
    } else {
      event = {
        type: 'dashboard.lifecycle_failed' as const,
        timestamp,
        payload: {
          reason: options.reason,
          issueId: options.issueId,
          error: options.error ?? 'unknown error',
        },
      };
      activity = {
        source,
        level: 'error',
        audience: 'feed',
        message: `Dashboard restart failed${issue} (${options.reason})`,
        details: options.error ?? 'unknown error',
        issueId: options.issueId,
      };
    }

    appendActivityEvent(event);
    appendActivityEvent(buildActivityEntryEvent(activity, timestamp));
  } catch {
    // Non-fatal
  }
}

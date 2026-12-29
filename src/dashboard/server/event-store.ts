/**
 * Event Store — SQLite-backed append-only event log with PubSub (PAN-428)
 *
 * - Persists domain events to overdeck.db `events` table
 * - In-memory PubSub for live streaming to WebSocket clients
 * - Monotonic, gap-free sequence numbers (SQLite AUTOINCREMENT)
 * - 7-day retention with startup compaction, every 6 h in the dashboard (PAN-6436)
 * - Shared SQLite driver adapter (bun:sqlite on Bun, node:sqlite on Node)
 *
 * Usage:
 *   const store = await initEventStore();
 *   const seq = store.append({ type: 'agent.started', ... });
 *   const past = store.readFrom(0);
 *   const unsub = store.subscribe(event => console.log(event));
 *   const bounded = store.readFromBounded(seq); // capped gap replay (PAN-4559)
 */

import { recordInterventionFact } from '../../lib/cloister/delivery-facts.js';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { getOverdeckHome } from '../../lib/paths.js';
import { setActivityEventStoreProvider } from '../../lib/activity-logger.js';
import { getOverdeckDatabasePath } from '../../lib/overdeck/paths.js';
import { getOverdeckDatabase } from '../../lib/overdeck/infra.js';
import { getWorkspaceForIssue } from '../../lib/workspaces/resolver.js';
import { cachedIssueTitle, withActivityIssueTitle } from './services/cached-issue-title.js';
import { toJsonSafe } from './json-safe.js';
import { isForeignGitHubIssue } from '../../lib/tracker/foreign-github-issues.js';
import { trackerOwnsStatus as defaultTrackerOwnsStatus } from '../../lib/tracker/status-owner.js';
import type { DomainEvent } from '@overdeck/contracts';

/** Default workspace-id resolver: the real workspaces resolver against the global overdeck.db. */
function defaultResolveWorkspaceId(issueId: string): string | undefined {
  return getWorkspaceForIssue(issueId)?.id;
}


/**
 * PAN-1990 D-10/WI-11: stamp `workspaceId` onto any issue-bearing event
 * payload that omits it, so a producer that only knows `issueId` still
 * reaches workspace-scoped consumers without every call site resolving the
 * lookup itself. Never overwrites a payload that already carries a
 * `workspaceId` — some producers (e.g. operatorInterventionEvent) resolve it
 * themselves at construction time and that value wins.
 *
 * Review fix (non-blocking, test isolation/perf): the resolver is injected
 * (defaulting to the real one) so a store built with a mock DbAdapter for
 * unit tests can opt out of touching the global overdeck.db, and resolution
 * is wrapped in try/catch so a resolver failure — e.g. a test DB that isn't
 * in a state this lookup expects — degrades to "no stamp" rather than
 * breaking the append itself.
 */
function withWorkspaceId(
  event: Omit<DomainEvent, 'sequence'>,
  resolveWorkspaceId: (issueId: string) => string | undefined,
): Omit<DomainEvent, 'sequence'> {
  const payload = (event as Record<string, unknown>)['payload'];
  if (!payload || typeof payload !== 'object') return event;
  const record = payload as Record<string, unknown>;
  if (record['workspaceId'] !== undefined || typeof record['issueId'] !== 'string') return event;
  let workspaceId: string | undefined;
  try {
    workspaceId = resolveWorkspaceId(record['issueId'] as string);
  } catch {
    return event;
  }
  if (!workspaceId) return event;
  return { ...event, payload: { ...record, workspaceId } } as Omit<DomainEvent, 'sequence'>;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface StoredEvent {
  sequence: number;
  type: string;
  timestamp: string;
  payload: unknown;
}

/** PAN-4559: the most stored rows / payload bytes one replayEvents call may return. */
export const REPLAY_MAX_EVENTS = 500;
/** Dashboard compaction cadence (PAN-6436); see startEventStoreCompaction. */
export const EVENT_COMPACT_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** git_operations retention, compared against its epoch-millisecond ts (PAN-6436). */
export const GIT_OPERATIONS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const REPLAY_MAX_PAYLOAD_BYTES = 1024 * 1024;
/** PAN-6439: appendAsync batches writes over this window (ms). */
export const ASYNC_FLUSH_WINDOW_MS = 25;
/** PAN-6439: a queue this long flushes on the next microtask instead of waiting for the window. */
export const ASYNC_FLUSH_MAX_BATCH = 100;

export interface ReplayLimits {
  maxEvents?: number;
  maxPayloadBytes?: number;
}

/** A bounded replay read: the events, or tooFarBehind (and no events) when the gap exceeds a cap. */
export interface ReplayWindow {
  events: StoredEvent[];
  tooFarBehind: boolean;
}

export type EventSubscriber = (event: StoredEvent) => void;
export type Unsubscribe = () => void;

/** PAN-5847: options for `EventStore.queryByTypeSince`. */
export interface QueryByTypeSinceOptions {
  limit?: number;
  /** Match only events whose `json_extract(payload, path)` equals `value`. */
  payloadEquals?: { path: string; value: string };
}

export interface EventStore {
  /** Append a domain event. Returns the assigned sequence number. */
  append(event: Omit<DomainEvent, 'sequence'>): number;
  /**
   * Async append — queues the event and flushes to SQLite in the next
   * microtask batch. Use from server-reachable code to avoid blocking
   * the event loop on every event. The event is emitted to subscribers
   * immediately; persistence happens asynchronously.
   */
  appendAsync(event: Omit<DomainEvent, 'sequence'>): Promise<number>;
  /**
   * Emit an event to in-memory subscribers ONLY — no SQLite persistence.
   * Use for high-frequency derived events (e.g. issues.snapshot) that are
   * too large to accumulate in the event log but still need live fan-out.
   */
  emitOnly(event: Omit<DomainEvent, 'sequence'>): void;
  /** Return all events with sequence > fromSequence (exclusive lower bound). */
  readFrom(fromSequence: number): StoredEvent[];
  /**
   * PAN-4559: events with sequence > fromSequence, bounded by `limits`
   * (defaults REPLAY_MAX_EVENTS / REPLAY_MAX_PAYLOAD_BYTES). Reads at most
   * maxEvents + 1 rows; returns tooFarBehind with no events past either cap.
   */
  readFromBounded(fromSequence: number, limits?: ReplayLimits): ReplayWindow;
  /** Return events of a given type, most recent first, capped at limit. */
  queryByType(type: string, limit?: number): StoredEvent[];
  /**
   * PAN-5847: events of `type` with timestamp >= `sinceMs`, oldest first, at
   * most `options.limit` (default 1000) of the newest matches. `payloadEquals`
   * filters in SQL on `json_extract(payload, path) = value`, so the limit
   * counts only matching rows.
   */
  queryByTypeSince(type: string, sinceMs: number, options?: QueryByTypeSinceOptions): StoredEvent[];
  /**
   * PAN-3092: append AT MOST ONCE for `idempotencyKey`, in one transaction.
   *
   * The key is claimed and the event inserted together, so two concurrent
   * callers cannot both observe absence and append — a check-then-append pair
   * has no such guarantee. Returns only after the transaction settles, and
   * throws if it does not commit, so a caller can distinguish "durably
   * appended" from "already there" from "not written at all". Projection-time
   * id reuse cannot provide this: it replaces the visible row but still appends
   * and re-publishes a second event.
   */
  appendOnce(
    event: Omit<DomainEvent, 'sequence'>,
    idempotencyKey: string,
  ): { outcome: 'appended' | 'duplicate'; sequence: number };
  /** Return the latest event per payload.issueId for a given event type. */
  queryLatestPerIssue(type: string): StoredEvent[];
  /**
   * Return events whose type is in `types` and whose sequence is greater than
   * `afterSequence`, oldest first. The type predicate and the sequence bound
   * are both applied in SQL, so callers reconstructing a typed projection
   * never materialize unrelated retained history the way `readFrom(0)` does.
   */
  queryByTypesSince(types: string[], afterSequence: number): StoredEvent[];
  /**
   * PAN-4522: every event whose type is in `types` and whose payload.agentId is
   * in `agentIds`, oldest first. Seeds the read model's runtime map at boot.
   */
  queryRuntimeHistory(types: readonly string[], agentIds: readonly string[], lastOnly?: readonly string[]): StoredEvent[];
  /** Subscribe to live events. Returns an unsubscribe function. */
  subscribe(fn: EventSubscriber): Unsubscribe;
  /** Run retention compaction (7-day events, 30-day git_operations). At startup and every 6 h in the dashboard. */
  compact(): void;
  /**
   * Purge all rows of a given event type. Used at startup to clean up
   * oversized event types that were mistakenly persisted (e.g. issues.snapshot).
   */
  purgeType(type: string): number;
  /** Return the highest sequence number in the store (0 if empty). */
  getLatestSequence(): number;
  /**
   * Emit an already-persisted event to in-memory subscribers without writing
   * to SQLite. Used by transactional projections that insert the row inside
   * their own transaction and then notify listeners after commit.
   */
  emitStored(event: StoredEvent): void;
}

// ─── Minimal DB interface (compatible with the shared SQLite driver) ─────────
//
// Uses positional parameters (?) in all SQL to avoid runtime differences in
// named-parameter binding syntax. Positional parameters + arrays work through
// the shared adapter in both runtimes.

interface PreparedStatement<R = Record<string, unknown>> {
  run(params?: unknown[]): { changes: number };
  get(params?: unknown[]): R | undefined | null;
  all(params?: unknown[]): R[];
}

export interface DbAdapter {
  prepare<R = Record<string, unknown>>(sql: string): PreparedStatement<R>;
  exec(sql: string): void;
}

// ─── Row shape from SQLite ─────────────────────────────────────────────────────

interface EventRow {
  sequence: number;
  type: string;
  timestamp: number;
  payload: string;
}

function rowToStored(row: EventRow): StoredEvent {
  return {
    sequence: row.sequence,
    type: row.type,
    timestamp: new Date(row.timestamp).toISOString(),
    payload: JSON.parse(row.payload),
  };
}

function eventTimestampMillis(event: Omit<DomainEvent, 'sequence'>): number {
  const raw = (event as Record<string, unknown>)['timestamp'];
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') return Date.parse(raw);
  return Date.now();
}

// ─── Runtime-aware DB initializer ────────────────────────────────────────────

/**
 * Open the overdeck.db database using the appropriate driver for the runtime.
 * The shared overdeck opener applies migrations and delegates runtime-specific
 * SQLite driver selection to src/lib/database/driver.ts.
 */
export async function openEventDb(): Promise<DbAdapter> {
  const home = getOverdeckHome();
  if (!existsSync(home)) {
    await mkdir(home, { recursive: true });
  }
  const dbPath = getOverdeckDatabasePath();

  // Open overdeck.db through the shared overdeck opener so the hand-maintained
  // migration owns the events table and indexes.
  const db = getOverdeckDatabase(dbPath);
  return db as unknown as DbAdapter;
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create an EventStore from a pre-opened DbAdapter.
 * Call openEventDb() first to get the adapter.
 */
export interface CreateEventStoreOptions {
  /** Override the workspaceId lookup used by withWorkspaceId — defaults to the real resolver against the global overdeck.db. Pass a stub in unit tests to avoid touching it. */
  resolveWorkspaceId?: (issueId: string) => string | undefined;
  /** PAN-7108: override the kept-ticket check used by stampTicketStatus — defaults to the real policy. */
  trackerOwnsStatus?: (issueId: string) => boolean;
  /** PAN-6118: issue-title lookup for activity notifications; defaults to the registered issue-cache resolver. */
  resolveIssueTitle?: (issueId: string) => string | null | undefined;
  /** Hit TTL for the issueId → workspaceId cache; default 30 s (PAN-6439). */
  workspaceCacheTtlMs?: number;
  /** appendAsync batch window; default ASYNC_FLUSH_WINDOW_MS (PAN-6439). */
  asyncFlushMs?: number;
}

export function createEventStore(db: DbAdapter, options?: CreateEventStoreOptions): EventStore {
  const resolveWorkspaceId = options?.resolveWorkspaceId ?? defaultResolveWorkspaceId;
  const resolveIssueTitle = options?.resolveIssueTitle ?? cachedIssueTitle;
  const trackerOwnsStatus = options?.trackerOwnsStatus ?? defaultTrackerOwnsStatus;

  // PAN-6439: withWorkspaceId ran a SQLite lookup on every write carrying an
  // issueId. Cache the answer per store: a found id for 30 s, "no workspace"
  // for only 1 s (workspaces created outside the dashboard emit no event it
  // sees), and drop an issue's entry on its workspace.* lifecycle events.
  const WORKSPACE_HIT_TTL_MS = options?.workspaceCacheTtlMs ?? 30_000;
  const WORKSPACE_MISS_TTL_MS = 1_000;
  const WORKSPACE_CACHE_MAX = 2_048;
  const WORKSPACE_INVALIDATING_TYPES: ReadonlySet<string> = new Set([
    'workspace.created', 'workspace.destroyed', 'workspace.deleted', 'workspace.aborted', 'workspace.wipe_started',
  ]);
  const workspaceIdCache = new Map<string, { value: string | undefined; at: number }>();

  function cachedResolveWorkspaceId(issueId: string): string | undefined {
    const now = Date.now();
    const hit = workspaceIdCache.get(issueId);
    if (hit && now - hit.at < (hit.value === undefined ? WORKSPACE_MISS_TTL_MS : WORKSPACE_HIT_TTL_MS)) return hit.value;
    const value = resolveWorkspaceId(issueId); // may throw; withWorkspaceId catches it and nothing is cached
    workspaceIdCache.delete(issueId);
    workspaceIdCache.set(issueId, { value, at: now });
    if (workspaceIdCache.size > WORKSPACE_CACHE_MAX) {
      const oldest = workspaceIdCache.keys().next().value;
      if (oldest !== undefined) workspaceIdCache.delete(oldest);
    }
    return value;
  }

  function stampWorkspaceId(event: Omit<DomainEvent, 'sequence'>): Omit<DomainEvent, 'sequence'> {
    event = stampTicketStatus(event);
    if (!WORKSPACE_INVALIDATING_TYPES.has(event.type)) return withWorkspaceId(event, cachedResolveWorkspaceId);
    const payload = (event as Record<string, unknown>)['payload'];
    const issueId = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)['issueId'] : undefined;
    const invalidate = () => {
      if (typeof issueId === 'string') workspaceIdCache.delete(issueId);
      else workspaceIdCache.clear();
    };
    invalidate();
    const stamped = withWorkspaceId(event, cachedResolveWorkspaceId);
    // The workspace row may change right after this event; never keep the answer read for it.
    invalidate();
    return stamped;
  }

  /** PAN-7108: stamp `ticketStatusKept: true` on a kept ticket's `issue.statusChanged`; every other event is unchanged. */
  function stampTicketStatus(event: Omit<DomainEvent, 'sequence'>): Omit<DomainEvent, 'sequence'> {
    if (event.type !== 'issue.statusChanged') return event;
    const payload = (event as Record<string, unknown>)['payload'];
    if (!payload || typeof payload !== 'object') return event;
    const record = payload as Record<string, unknown>;
    if (typeof record['issueId'] !== 'string' || !(isForeignGitHubIssue(record['issueId']) || trackerOwnsStatus(record['issueId']))) return event;
    return { ...event, payload: { ...record, ticketStatusKept: true } } as Omit<DomainEvent, 'sequence'>;
  }
  const emitter = new EventEmitter();
  // Allow many subscribers (one per WebSocket connection)
  emitter.setMaxListeners(0);

  // Prepared statements for hot path performance.
  // All SQL uses positional parameters (?) via shared-adapter array binding.
  const insertStmt = db.prepare<void>(
    `INSERT INTO events (type, timestamp, payload) VALUES (?, ?, ?)`,
  );
  const readFromStmt = db.prepare<EventRow>(
    // Exclude event types with oversized payloads that would OOM the server on replay.
    // issues.snapshot is a high-frequency derived event (~1.5 MB each) that is not
    // useful for replay — clients get current issues via getSnapshot instead.
    `SELECT sequence, type, timestamp, payload FROM events WHERE sequence > ? AND type != 'issues.snapshot' ORDER BY sequence ASC`,
  );
  const readFromBoundedStmt = db.prepare<EventRow>(
    // PAN-4559: readFromStmt's filter plus LIMIT, so a far-behind client never
    // makes the server read the whole retained range on the main thread.
    `SELECT sequence, type, timestamp, payload FROM events WHERE sequence > ? AND type != 'issues.snapshot' ORDER BY sequence ASC LIMIT ?`,
  );
  const compactStmt = db.prepare<void>(
    `DELETE FROM events WHERE timestamp < ?`,
  );
  const latestSeqStmt = db.prepare<{ seq: number | null }>(
    `SELECT MAX(sequence) AS seq FROM events`,
  );
  const lastRowIdStmt = db.prepare<{ sequence: number }>(
    `SELECT last_insert_rowid() AS sequence`,
  );
  const queryByTypeStmt = db.prepare<EventRow>(
    `SELECT sequence, type, timestamp, payload FROM events WHERE type = ? ORDER BY sequence DESC LIMIT ?`,
  );
  // PAN-5847: time-bounded type queries; both are served by events_type_ts_idx.
  const queryByTypeSinceStmt = db.prepare<EventRow>(
    `SELECT sequence, type, timestamp, payload FROM events WHERE type = ? AND timestamp >= ? ORDER BY sequence DESC LIMIT ?`,
  );
  const queryByTypeSincePayloadStmt = db.prepare<EventRow>(
    `SELECT sequence, type, timestamp, payload FROM events WHERE type = ? AND timestamp >= ? AND json_extract(payload, ?) = ? ORDER BY sequence DESC LIMIT ?`,
  );
  const queryLatestPerIssueStmt = db.prepare<EventRow>(
    `SELECT e.sequence, e.type, e.timestamp, e.payload
     FROM events e
     JOIN (
       SELECT json_extract(payload, '$.issueId') AS issue_id, MAX(sequence) AS max_seq
       FROM events
       WHERE type = ?
       GROUP BY issue_id
     ) latest ON e.sequence = latest.max_seq
     ORDER BY e.sequence ASC`,
  );
  const purgeTypeStmt = db.prepare<void>(
    `DELETE FROM events WHERE type = ?`,
  );
  // PAN-3092: at-most-once append. The INSERT hits event_idempotency's PRIMARY
  // KEY, so a duplicate is detected by the uniqueness constraint rather than by
  // a preceding read — no check-then-append race, and an indexed lookup rather
  // than a json_extract scan.
  //
  // Prepared lazily, unlike the hot-path statements above: `appendOnce` is a
  // low-frequency path, and every store built against a narrower schema (tests,
  // fixtures) would otherwise fail at construction on a table it never uses.
  let idempotencyStmts: {
    claim: PreparedStatement<void>;
    read: PreparedStatement<{ sequence: number }>;
    setSeq: PreparedStatement<void>;
    compact: PreparedStatement<void>;
  } | null = null;
  function getIdempotencyStmts(): NonNullable<typeof idempotencyStmts> {
    idempotencyStmts ??= {
      claim: db.prepare<void>(
        `INSERT OR IGNORE INTO event_idempotency (key, sequence, created_at) VALUES (?, ?, ?)`,
      ),
      read: db.prepare<{ sequence: number }>(
        `SELECT sequence FROM event_idempotency WHERE key = ?`,
      ),
      setSeq: db.prepare<void>(
        `UPDATE event_idempotency SET sequence = ? WHERE key = ?`,
      ),
      compact: db.prepare<void>(
        `DELETE FROM event_idempotency WHERE created_at < ?`,
      ),
    };
    return idempotencyStmts;
  }

  // ─── Async write queue ───────────────────────────────────────────────────────
  // Batches events and flushes them in a single transaction after a 25 ms
  // window (PAN-6439), or on the next microtask once ASYNC_FLUSH_MAX_BATCH queue.
  // This prevents individual SQLite INSERTs from blocking the event loop
  // when high-frequency callers (e.g. enrichment poller) emit many events.
  interface QueuedEvent {
    type: string;
    timestamp: number;
    payload: string;
    rawPayload: unknown;
    resolve: (seq: number) => void;
  }
  let writeQueue: QueuedEvent[] = [];
  const asyncFlushMs = options?.asyncFlushMs ?? ASYNC_FLUSH_WINDOW_MS;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushQueued = false;

  function scheduleFlush(): void {
    if (flushQueued) return;
    if (writeQueue.length >= ASYNC_FLUSH_MAX_BATCH) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      flushQueued = true;
      queueMicrotask(flushWriteQueue);
      return;
    }
    if (flushTimer) return;
    // Not unref'd: a process that does not await appendAsync must still drain the queue before exit.
    flushTimer = setTimeout(flushWriteQueue, asyncFlushMs);
  }

  function flushWriteQueue(): void {
    flushTimer = null;
    flushQueued = false;
    if (writeQueue.length === 0) return;
    const batch = writeQueue;
    writeQueue = [];

    // Batch insert all events in a single transaction. Each event takes the
    // row id SQLite actually assigned: with AUTOINCREMENT, MAX(sequence) + 1
    // is wrong once the highest row has been purged (PAN-6439 review).
    const sequences: number[] = [];
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const q of batch) {
        insertStmt.run([q.type, q.timestamp, q.payload]);
        sequences.push(lastRowIdStmt.get()?.sequence ?? 0);
      }
      db.exec('COMMIT');
    } catch (err) {
      // Best-effort rollback. If BEGIN IMMEDIATE itself failed (e.g. the DB
      // was busy/locked), no transaction is active and an unconditional
      // ROLLBACK throws "cannot rollback - no transaction is active". Because
      // this runs inside a setTimeout, that throw is uncaught and crashes the
      // whole dashboard. A failed batch flush must only reject + log, never
      // take the process down. Mirrors the guard in agent-projection.ts.
      try { db.exec('ROLLBACK'); } catch { /* no active transaction — nothing to roll back */ }
      // Reject all pending promises
      for (const q of batch) {
        q.resolve(0);
      }
      console.error('[event-store] Batch write failed:', err);
      return;
    }

    // Emit events and resolve promises with sequence numbers
    batch.forEach((q, index) => {
      const sequence = sequences[index]!;
      const stored: StoredEvent = {
        sequence,
        type: q.type,
        timestamp: new Date(q.timestamp).toISOString(),
        payload: q.rawPayload,
      };
      emitter.emit('event', stored);
      q.resolve(sequence);
    });
  }

  function append(event: Omit<DomainEvent, 'sequence'>): number {
    event = withActivityIssueTitle(stampWorkspaceId(event), resolveIssueTitle);
    const timestamp = eventTimestampMillis(event);
    const payload = JSON.stringify((event as Record<string, unknown>)['payload'] ?? {});

    insertStmt.run([event.type, timestamp, payload]);

    const row = lastRowIdStmt.get();
    const sequence = row?.sequence ?? 0;

    const stored: StoredEvent = {
      sequence,
      type: event.type,
      timestamp: new Date(timestamp).toISOString(),
      // PAN-2225: distribute the persisted JSON round-trip, not the raw object.
      // A raw payload can carry undefined-valued keys (dropped by stringify),
      // which poison RpcSerialization.layerJson encode downstream.
      payload: JSON.parse(payload),
    };

    emitter.emit('event', stored);
    return sequence;
  }

  function appendAsync(event: Omit<DomainEvent, 'sequence'>): Promise<number> {
    event = withActivityIssueTitle(stampWorkspaceId(event), resolveIssueTitle);
    return new Promise((resolve) => {
      const timestamp = eventTimestampMillis(event);
      const payload = JSON.stringify((event as Record<string, unknown>)['payload'] ?? {});

      writeQueue.push({
        type: event.type,
        timestamp,
        payload,
        // PAN-2225: subscribers get the persisted JSON round-trip (see append).
        rawPayload: JSON.parse(payload),
        resolve,
      });

      scheduleFlush();
    });
  }

  function emitOnly(event: Omit<DomainEvent, 'sequence'>): void {
    event = withActivityIssueTitle(stampWorkspaceId(event), resolveIssueTitle);
    const timestamp = eventTimestampMillis(event);
    const stored: StoredEvent = {
      sequence: -1, // sentinel: in-memory only, not persisted
      type: event.type,
      timestamp: new Date(timestamp).toISOString(),
      // PAN-2225: same JSON normalization as the persisted paths, so no
      // undefined-valued keys reach RPC encode via in-memory-only events.
      // PAN-6439: toJsonSafe copies structurally instead of a string round trip.
      payload: toJsonSafe((event as Record<string, unknown>)['payload'] ?? {}) ?? {},
    };
    emitter.emit('event', stored);
  }

  function readFrom(fromSequence: number): StoredEvent[] {
    const rows = readFromStmt.all([fromSequence]);
    return rows.map(rowToStored);
  }

  function readFromBounded(fromSequence: number, limits: ReplayLimits = {}): ReplayWindow {
    const maxEvents = limits.maxEvents ?? REPLAY_MAX_EVENTS;
    const maxPayloadBytes = limits.maxPayloadBytes ?? REPLAY_MAX_PAYLOAD_BYTES;
    // One extra row tells "exactly at the cap" apart from "past it".
    const rows = readFromBoundedStmt.all([fromSequence, maxEvents + 1]);
    if (rows.length > maxEvents) return { events: [], tooFarBehind: true };
    let payloadBytes = 0;
    for (const row of rows) {
      payloadBytes += Buffer.byteLength(row.payload, 'utf8');
      if (payloadBytes > maxPayloadBytes) return { events: [], tooFarBehind: true };
    }
    return { events: rows.map(rowToStored), tooFarBehind: false };
  }

  function subscribe(fn: EventSubscriber): Unsubscribe {
    emitter.on('event', fn);
    return () => emitter.off('event', fn);
  }

  function compact(): void {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const result = compactStmt.run([sevenDaysAgo]);
    if (result.changes > 0) {
      console.log(`[event-store] Compacted ${result.changes} events older than 7 days`);
    }
    // PAN-3092: idempotency keys age out with the events they guard. Retaining
    // them past compaction would grow the table forever AND leave orphaned keys
    // that permanently suppress re-appending a warning whose event is gone.
    try {
      const claims = getIdempotencyStmts().compact.run([sevenDaysAgo]);
      if (claims.changes > 0) {
        console.log(`[event-store] Compacted ${claims.changes} idempotency keys older than 7 days`);
      }
    } catch {
      // The table is absent on narrower schemas (tests, fixtures) — nothing to compact.
    }
    // PAN-6436: cap git_operations growth (ts is epoch ms; idx_git_ops_ts serves the range).
    try {
      const gitOps = db.prepare<void>('DELETE FROM git_operations WHERE ts < ?').run([Date.now() - GIT_OPERATIONS_RETENTION_MS]);
      if (gitOps.changes > 0) {
        console.log(`[event-store] Compacted ${gitOps.changes} git_operations older than 30 days`);
      }
    } catch {
      // Narrower schemas (tests, fixtures) omit git_operations.
    }
    try {
      // Bounded: frees at most 500 pages. A no-op while auto_vacuum = NONE (existing databases).
      db.exec('PRAGMA incremental_vacuum(500)');
    } catch {
      // Best-effort maintenance; never fail compaction.
    }
  }

  function purgeType(type: string): number {
    const result = purgeTypeStmt.run([type]);
    return result.changes;
  }

  function getLatestSequence(): number {
    const row = latestSeqStmt.get();
    return row?.seq ?? 0;
  }

  function queryByType(type: string, limit = 100): StoredEvent[] {
    const rows = queryByTypeStmt.all([type, limit]);
    // Return most-recent-first (ORDER BY sequence DESC)
    return rows.map(rowToStored).reverse();
  }

  function queryByTypeSince(type: string, sinceMs: number, options: QueryByTypeSinceOptions = {}): StoredEvent[] {
    const limit = options.limit ?? 1000;
    const rows = options.payloadEquals
      ? queryByTypeSincePayloadStmt.all([type, sinceMs, options.payloadEquals.path, options.payloadEquals.value, limit])
      : queryByTypeSinceStmt.all([type, sinceMs, limit]);
    // Newest `limit` rows were read (ORDER BY sequence DESC); return them oldest first.
    return rows.map(rowToStored).reverse();
  }

  function queryLatestPerIssue(type: string): StoredEvent[] {
    return queryLatestPerIssueStmt.all([type]).map(rowToStored);
  }

  function appendOnce(
    event: Omit<DomainEvent, 'sequence'>,
    idempotencyKey: string,
  ): { outcome: 'appended' | 'duplicate'; sequence: number } {
    event = withActivityIssueTitle(stampWorkspaceId(event), resolveIssueTitle);
    const stmts = getIdempotencyStmts();
    const timestamp = eventTimestampMillis(event);
    const payload = JSON.stringify((event as Record<string, unknown>)['payload'] ?? {});

    let sequence = 0;
    let duplicate = false;

    db.exec('BEGIN IMMEDIATE');
    try {
      // INSERT OR IGNORE + a read-back is the duplicate test: if the row was
      // already there, the stored sequence is the winner's.
      stmts.claim.run([idempotencyKey, 0, Date.now()]);
      const claimed = stmts.read.get([idempotencyKey]);
      if (claimed && claimed.sequence !== 0) {
        duplicate = true;
        sequence = claimed.sequence;
      } else {
        insertStmt.run([event.type, timestamp, payload]);
        sequence = lastRowIdStmt.get()?.sequence ?? 0;
        stmts.setSeq.run([sequence, idempotencyKey]);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
      // Drop the cached statements: the failure may be a schema problem, and a
      // later retry must be free to re-prepare rather than reuse a dead handle.
      idempotencyStmts = null;
      throw err;
    }

    // Publish only what this call actually wrote — a duplicate must not
    // re-notify subscribers, which is the repeat the caller is avoiding.
    if (!duplicate) {
      emitter.emit('event', {
        sequence,
        type: event.type,
        timestamp: new Date(timestamp).toISOString(),
        payload: JSON.parse(payload),
      } satisfies StoredEvent);
    }
    return { outcome: duplicate ? 'duplicate' : 'appended', sequence };
  }

  function queryByTypesSince(types: string[], afterSequence: number): StoredEvent[] {
    if (types.length === 0) return [];
    // The IN-list arity varies per call, so this statement is prepared per
    // call — still an indexed type/sequence lookup, and polls typically
    // return zero rows.
    const placeholders = types.map(() => '?').join(', ');
    const stmt = db.prepare<EventRow>(
      `SELECT sequence, type, timestamp, payload FROM events WHERE sequence > ? AND type IN (${placeholders}) ORDER BY sequence ASC`,
    );
    const rows = stmt.all([afterSequence, ...types]);
    return rows.map(rowToStored);
  }

  function queryRuntimeHistory(types: readonly string[], agentIds: readonly string[], lastOnly: readonly string[] = []): StoredEvent[] {
    if (types.length === 0 || agentIds.length === 0) return [];
    // The agent ids are bound as one JSON array through json_each, so there is
    // no bound-variable limit the way an IN-list of ids would have.
    // PAN-7176: of the `lastOnly` types, one row per agent and payload shape (RUNTIME_SEED_LAST_ONLY_TYPES).
    const stmt = db.prepare<EventRow>(
      `SELECT sequence, type, timestamp, payload FROM events
       WHERE (type IN (SELECT value FROM json_each(?))
           OR sequence IN (
             SELECT MAX(sequence) FROM events WHERE type IN (SELECT value FROM json_each(?))
             GROUP BY type, json_extract(payload, '$.agentId'), json_extract(payload, '$.activity'),
               json_extract(payload, '$.hookName'), json_extract(payload, '$.direction')))
         AND json_extract(payload, '$.agentId') IN (SELECT value FROM json_each(?))
       ORDER BY sequence ASC`,
    );
    const whole = types.filter((type) => !lastOnly.includes(type));
    const last = types.filter((type) => lastOnly.includes(type));
    return stmt.all([JSON.stringify(whole), JSON.stringify(last), JSON.stringify(agentIds)]).map(rowToStored);
  }

  function emitStored(event: StoredEvent): void {
    emitter.emit('event', event);
  }

  return {
    append,
    appendAsync,
    emitOnly,
    readFrom,
    readFromBounded,
    queryByType,
    queryByTypeSince,
    queryLatestPerIssue,
    appendOnce,
    queryByTypesSince,
    queryRuntimeHistory,
    subscribe,
    compact,
    purgeType,
    getLatestSequence,
    emitStored,
  };
}

// ─── Module-level singleton ───────────────────────────────────────────────────

let _store: EventStore | null = null;
let _db: DbAdapter | null = null;
let _initPromise: Promise<EventStore> | null = null;
let _compactTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Dashboard-only: compact every 6 h (PAN-6436). CLI and library callers of
 * initEventStore() never start it. Returns the store so main.ts adds no lines.
 */
export function startEventStoreCompaction(store: EventStore): EventStore {
  if (_compactTimer) return store;
  _compactTimer = setInterval(() => {
    try {
      store.compact();
    } catch (err) {
      console.error('[event-store] Periodic compaction failed (non-fatal):', err);
    }
  }, EVENT_COMPACT_INTERVAL_MS);
  _compactTimer.unref?.();
  return store;
}

export function stopEventStoreCompaction(): void {
  if (_compactTimer) clearInterval(_compactTimer);
  _compactTimer = null;
}

/**
 * Initialize and return the process-singleton EventStore (async, Bun-compatible).
 * Idempotent — returns the same store on subsequent calls.
 */
export async function initEventStore(): Promise<EventStore> {
  if (_store) return _store;
  if (_initPromise) return _initPromise;

  _initPromise = openEventDb().then((db) => {
    _db = db;
    const store = createEventStore(db);
    store.compact();
    // One-time migration: purge issues.snapshot rows that were mistakenly persisted
    // in older versions. Each row is ~1.5 MB; thousands of them cause startup OOM.
    // Safe to run unconditionally — purgeType is a no-op if no rows exist.
    const purged = store.purgeType('issues.snapshot');
    if (purged > 0) {
      console.log(`[event-store] Purged ${purged} oversized issues.snapshot events from persistent store`);
    }

    // One-time migration: purge agent.output_received rows that were persisted
    // before the poller switched to emitOnly. Terminal output is ephemeral and
    // reconstructable from tmux, so these rows are safe to delete.
    const purgedOutput = store.purgeType('agent.output_received');
    if (purgedOutput > 0) {
      console.log(`[event-store] Purged ${purgedOutput} agent.output_received events from persistent store`);
      try {
        db.exec('PRAGMA incremental_vacuum(500)');
      } catch (err) {
        console.error('[event-store] incremental_vacuum failed (non-fatal):', err);
      }
    }

    // PAN-3917: review.status_changed is gone. Purge whatever the status door
    // left behind rather than trimming it.
    try {
      const purgedStatuses = store.purgeType('review.status_changed')
        + store.purgeType('pipeline.status_changed');
      if (purgedStatuses > 0) {
        console.log(`[event-store] Purged ${purgedStatuses} review-status events — pipeline state is derived, never stored`);
        db.exec('PRAGMA incremental_vacuum(500)');
      }
    } catch (err) {
      console.error('[event-store] review-status purge failed (non-fatal):', err);
    }

    // PAN-6439: activity.detailed is emitOnly now; drop rows written before (and by the deacon child, which cannot emitOnly).
    try {
      const purgedDetailed = store.purgeType('activity.detailed');
      if (purgedDetailed > 0) {
        console.log(`[event-store] Purged ${purgedDetailed} activity.detailed events (in-memory only since PAN-6439)`);
        db.exec('PRAGMA incremental_vacuum(500)');
      }
    } catch (err) {
      console.error('[event-store] activity.detailed purge failed (non-fatal):', err);
    }

    _store = store;
    setActivityEventStoreProvider(() => store, { keepExisting: true });
    // PAN-6519: every operator.intervention persisted here, from any producer, becomes a delivery fact.
    store.subscribe(recordInterventionFact);
    return store;
  });

  return _initPromise;
}

/**
 * Return the shared DbAdapter after initEventStore() has resolved.
 * Used by services that need access to the same DB connection.
 */
export function getSharedDb(): DbAdapter {
  if (!_db) {
    throw new Error('[event-store] getSharedDb() called before initEventStore() resolved.');
  }
  return _db;
}

/**
 * Synchronous accessor — returns the store if already initialized, throws otherwise.
 * Used by legacy callers that expect a sync API (event-store unit tests, etc.)
 */
export function getEventStore(): EventStore {
  if (!_store) {
    throw new Error(
      '[event-store] getEventStore() called before initEventStore() resolved. ' +
      'Use initEventStore() for async initialization.',
    );
  }
  return _store;
}

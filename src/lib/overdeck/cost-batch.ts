/**
 * Paced, batched cost_events writes (PAN-6109).
 *
 * `pan cost backfill --write` once committed ~643k events one autocommit at a
 * time, back to back. Every dashboard write waited synchronously on the SQLite
 * write lock, and the dashboard was restarted for 28 minutes. This module bounds
 * every lock hold a batched writer makes:
 *
 * - each transaction is `BEGIN IMMEDIATE … COMMIT`, synchronous from start to
 *   end (no `await` while the lock is held), and holds at most `maxRowsPerTx`
 *   rows; it also stops once the remaining lock-hold budget is spent, after at
 *   least one row;
 * - once a writer has held the lock for `maxLockHoldMs` since its last pause, it
 *   sleeps `pauseMs`. 150 ms is longer than SQLite's default busy handler's
 *   longest poll interval (100 ms), so a waiting writer always wakes up while
 *   the lock is free.
 *
 * `insertCostEventsTx` issues `BEGIN IMMEDIATE` itself so that it can measure
 * how long it held the lock. `SqliteDatabase.transaction()` takes the same
 * lock by default (PAN-7044).
 *
 * A request-id duplicate fills a `NULL` effort when the incoming event has one,
 * and changes nothing else (PAN-6079: the live hook's row wins the dedup).
 *
 * This file imports nothing from `./cost.js` (cost.ts imports it, and madge
 * counts type-only imports as cycle edges).
 */

import type { SqliteDatabase, SqliteStatement } from '../database/driver.js';
import { toCostArchiveEvent } from './cost-archive-event.js';
import { appendCostArchiveEvents, costArchiveKeyIndexPath, createCostArchiveKeyIndex } from './cost-archive-keys.js';

/** Structural input; cost.ts's CostEvent satisfies it. */
export interface CostEventRowSource {
  ts: Date;
  issueId: string | null;
  agentId: string | null;
  sessionId: string | null;
  sessionType: string | null;
  provider: string | null;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  requestId: string | null;
  sourceFile: string | null;
  effort?: string | null;
  accountKey?: string | null;
  cacheWrite1h?: number | null;
  contextTokens?: number | null;
  costBasis?: string | null;
}

/** The single cost_events field list. record()'s drizzle insert uses it too. */
export function toCostEventRow(e: CostEventRowSource) {
  return {
    ts: e.ts,
    issueId: e.issueId,
    agentId: e.agentId,
    sessionId: e.sessionId,
    sessionType: e.sessionType,
    provider: e.provider,
    model: e.model,
    input: e.input,
    output: e.output,
    cacheRead: e.cacheRead,
    cacheWrite: e.cacheWrite,
    cost: e.cost,
    requestId: e.requestId,
    sourceFile: e.sourceFile,
    effort: e.effort ?? null,
    accountKey: e.accountKey ?? null,
    cacheWrite1h: e.cacheWrite1h ?? null,
    contextTokens: e.contextTokens ?? null,
    costBasis: e.costBasis ?? null,
  };
}

export type CostEventRow = ReturnType<typeof toCostEventRow>;

const COST_EVENT_COLUMNS = {
  ts: 'ts',
  issueId: 'issue_id',
  agentId: 'agent_id',
  sessionId: 'session_id',
  sessionType: 'session_type',
  provider: 'provider',
  model: 'model',
  input: 'input',
  output: 'output',
  cacheRead: 'cache_read',
  cacheWrite: 'cache_write',
  cost: 'cost',
  requestId: 'request_id',
  sourceFile: 'source_file',
  effort: 'effort',
  accountKey: 'account_key',
  cacheWrite1h: 'cache_write_1h',
  contextTokens: 'context_tokens',
  costBasis: 'cost_basis',
} as const satisfies Record<keyof CostEventRow, string>;

const COST_EVENT_FIELDS = Object.keys(COST_EVENT_COLUMNS) as Array<keyof CostEventRow>;

const INSERT_COST_EVENT_SQL =
  `INSERT INTO cost_events (${COST_EVENT_FIELDS.map((field) => COST_EVENT_COLUMNS[field]).join(', ')}) `
  + `VALUES (${COST_EVENT_FIELDS.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`;

export interface CostWritePacing {
  maxRowsPerTx: number;
  maxLockHoldMs: number;
  pauseMs: number;
}

export const DEFAULT_COST_WRITE_PACING: CostWritePacing = { maxRowsPerTx: 1000, maxLockHoldMs: 100, pauseMs: 150 };

/** Measured: 0.06–0.13 ms per dedup SELECT + INSERT inside one transaction. */
export const ESTIMATED_INSERT_MS_PER_EVENT = 0.1;

interface CostEventStatements {
  byRequestId: SqliteStatement;
  bySourceFile: SqliteStatement;
  insert: SqliteStatement;
  /** PAN-6079: the live hook's row wins the dedup; a later event may know its effort. */
  fillEffort: SqliteStatement;
}

function prepareCostEventStatements(raw: SqliteDatabase): CostEventStatements {
  return {
    byRequestId: raw.prepare('SELECT 1 FROM cost_events WHERE request_id = ? LIMIT 1'),
    bySourceFile: raw.prepare('SELECT 1 FROM cost_events WHERE source_file = ? LIMIT 1'),
    insert: raw.prepare(INSERT_COST_EVENT_SQL),
    fillEffort: raw.prepare('UPDATE cost_events SET effort = ? WHERE request_id = ? AND effort IS NULL'),
  };
}

/** The record() dedup rule: request_id when present, else source_file, never when both are null. */
function isDuplicate(statements: CostEventStatements, event: CostEventRowSource): boolean {
  if (event.requestId != null) return statements.byRequestId.get(event.requestId) !== undefined;
  if (event.sourceFile != null) return statements.bySourceFile.get(event.sourceFile) !== undefined;
  return false;
}

function bindValues(event: CostEventRowSource): unknown[] {
  const row = toCostEventRow(event);
  return COST_EVENT_FIELDS.map((field) => (field === 'ts' ? row.ts.getTime() : row[field]));
}

/**
 * One synchronous `BEGIN IMMEDIATE … COMMIT` transaction over the head of
 * `events`: at most `maxRows` rows, stopping after the row that spends
 * `budgetMs`. `inserted[i]` is true when events[i] made a new row; its length is
 * the number of events processed (at least 1 for a non-empty input).
 */
export function insertCostEventsTx(
  raw: SqliteDatabase,
  events: ReadonlyArray<CostEventRowSource>,
  opts: { maxRows: number; budgetMs: number; now: () => number },
): { inserted: boolean[]; heldMs: number } {
  const inserted: boolean[] = [];
  if (events.length === 0) return { inserted, heldMs: 0 };
  const statements = prepareCostEventStatements(raw);
  const limit = Math.min(events.length, Math.max(1, opts.maxRows));
  const start = opts.now();
  raw.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < limit; i += 1) {
      const event = events[i]!;
      if (isDuplicate(statements, event)) {
        if (event.requestId != null && event.effort != null) statements.fillEffort.run(event.effort, event.requestId);
        inserted.push(false);
      } else {
        const result = statements.insert.run(...bindValues(event));
        inserted.push(Number(result.changes) === 1);
      }
      if (opts.now() - start >= opts.budgetMs) break;
    }
    raw.exec('COMMIT');
  } catch (error) {
    try { raw.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw error;
  }
  return { inserted, heldMs: opts.now() - start };
}

export interface CostWriteProgress {
  inserted: number;
  duplicates: number;
  transactions: number;
  elapsedMs: number;
}

export interface CostWritePacerOptions extends Partial<CostWritePacing> {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (progress: CostWriteProgress) => void;
  progressEveryMs?: number;
}

/** What the new events of a run add up to (PAN-7899). */
export interface CostWriteAdded {
  usd: number;
  /** The number of events with cost 0, by model. */
  unpriced: Record<string, number>;
}

export interface CostWritePacer {
  readonly pacing: CostWritePacing;
  readonly now: () => number;
  readonly totals: Readonly<CostWriteProgress>;
  /** Run-level dedup keys a dry run has already counted. Writes never use it. */
  readonly seenKeys: Set<string>;
  /** Also of a dry run: what it would add. */
  readonly added: CostWriteAdded;
  noteAdded(events: ReadonlyArray<CostEventRowSource>, inserted: ReadonlyArray<boolean>): void;
  remainingBudgetMs(): number;
  afterCommit(commit: { heldMs: number; inserted: number; duplicates: number }): Promise<void>;
  finish(): void;
}

export function createCostWritePacer(options: CostWritePacerOptions = {}): CostWritePacer {
  const pacing: CostWritePacing = {
    maxRowsPerTx: options.maxRowsPerTx ?? DEFAULT_COST_WRITE_PACING.maxRowsPerTx,
    maxLockHoldMs: options.maxLockHoldMs ?? DEFAULT_COST_WRITE_PACING.maxLockHoldMs,
    pauseMs: options.pauseMs ?? DEFAULT_COST_WRITE_PACING.pauseMs,
  };
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const progressEveryMs = options.progressEveryMs ?? 5_000;

  // The elapsed clock starts at the first write, never at construction, so a
  // pacer built before an earlier source runs reports only its own time.
  let startedAt: number | null = null;
  let lastReportAt = 0;
  let lastCommitEndedAt: number | null = null;
  let heldSinceYield = 0;
  const totals: CostWriteProgress = { inserted: 0, duplicates: 0, transactions: 0, elapsedMs: 0 };

  const added: CostWriteAdded = { usd: 0, unpriced: {} };

  const snapshot = (): CostWriteProgress => ({
    ...totals,
    elapsedMs: startedAt === null ? 0 : now() - startedAt,
  });

  return {
    pacing,
    now,
    get totals() { return snapshot(); },
    seenKeys: new Set<string>(),
    added,
    noteAdded(events, inserted) {
      events.forEach((event, i) => {
        if (!inserted[i]) return;
        added.usd += event.cost;
        const model = event.model ?? 'unknown';
        if (event.cost === 0) added.unpriced[model] = (added.unpriced[model] ?? 0) + 1;
      });
    },
    remainingBudgetMs() {
      const t = now();
      if (startedAt === null) {
        startedAt = t;
        lastReportAt = t;
      }
      // Idle time of at least pauseMs since the last commit (transcript parsing,
      // say) already let waiting writers in, so it counts as a pause.
      if (lastCommitEndedAt !== null && t - lastCommitEndedAt >= pacing.pauseMs) heldSinceYield = 0;
      return Math.max(1, pacing.maxLockHoldMs - heldSinceYield);
    },
    async afterCommit({ heldMs, inserted, duplicates }) {
      totals.inserted += inserted;
      totals.duplicates += duplicates;
      totals.transactions += 1;
      heldSinceYield += heldMs;
      if (options.onProgress && now() - lastReportAt >= progressEveryMs) {
        lastReportAt = now();
        options.onProgress(snapshot());
      }
      if (heldSinceYield >= pacing.maxLockHoldMs) {
        await sleep(pacing.pauseMs);
        heldSinceYield = 0;
      }
      lastCommitEndedAt = now();
    },
    finish() {
      options.onProgress?.(snapshot());
    },
  };
}

/**
 * Write `events` in paced transactions. `inserted` is aligned with `events`.
 * There is no `await` between BEGIN and COMMIT: the only await is the pacer's
 * pause, taken after a commit.
 */
export async function writeCostEventsPaced(
  raw: SqliteDatabase,
  events: ReadonlyArray<CostEventRowSource>,
  pacer: CostWritePacer,
): Promise<{ inserted: boolean[] }> {
  const inserted: boolean[] = [];
  while (inserted.length < events.length) {
    const offset = inserted.length;
    const tx = insertCostEventsTx(raw, events.slice(offset, offset + pacer.pacing.maxRowsPerTx), {
      maxRows: pacer.pacing.maxRowsPerTx,
      budgetMs: pacer.remainingBudgetMs(),
      now: pacer.now,
    });
    inserted.push(...tx.inserted);
    const newRows = tx.inserted.filter(Boolean).length;
    await pacer.afterCommit({ heldMs: tx.heldMs, inserted: newRows, duplicates: tx.inserted.length - newRows });
  }
  return { inserted };
}

/** One lock holds the archive and the rows of so many events. */
const ONCE_EVENTS_PER_TX = 200;

/**
 * Write `events` to the archive and to cost_events while a recorder may write the same requests (PAN-7830).
 *
 * recordAll writes the archive first and takes the database lock later, so a recorder between the two writes a second
 * archive line. Here both happen under the database lock: the recorder stores its row first and its line after it, so it
 * either has the row already, or it waits for the lock and then finds ours. A stop between the archive and the commit
 * leaves lines without rows; the next call finds their keys and adds only the rows.
 *
 * Every event needs a request id: without one nothing can say later whether it is stored.
 */
export async function recordCostEventsOnce(
  raw: SqliteDatabase,
  archivePath: string,
  events: ReadonlyArray<CostEventRowSource>,
  pacer: CostWritePacer = createCostWritePacer(),
): Promise<boolean[]> {
  if (events.some((event) => !event.requestId)) throw new Error('A cost event without a request id cannot be stored once');
  const inserted: boolean[] = [];
  const index = createCostArchiveKeyIndex(costArchiveKeyIndexPath(archivePath));
  try {
    const statements = prepareCostEventStatements(raw);
    for (let offset = 0; offset < events.length; offset += ONCE_EVENTS_PER_TX) {
      const chunk = events.slice(offset, offset + ONCE_EVENTS_PER_TX);
      // The archive can be 1 GB: its keys are read before the lock is taken, and under it only what came since.
      index.sync(archivePath);
      const start = pacer.now();
      const isNew = raw.transaction(() => {
        const missing = chunk.filter((event) => !isDuplicate(statements, event));
        appendCostArchiveEvents(index, archivePath, missing.map((event) => toCostArchiveEvent({ ...event })));
        const added = new Set(missing.filter((event) => Number(statements.insert.run(...bindValues(event)).changes) === 1));
        return chunk.map((event) => added.has(event));
      })();
      inserted.push(...isNew);
      const rows = isNew.filter(Boolean).length;
      await pacer.afterCommit({ heldMs: pacer.now() - start, inserted: rows, duplicates: chunk.length - rows });
    }
  } finally {
    index.close();
  }
  return inserted;
}

/** Expected lock-held time plus pauses for writing `eventCount` new events. */
export function estimateCostWriteDurationMs(eventCount: number, pacing: CostWritePacing = DEFAULT_COST_WRITE_PACING): number {
  const holdMs = eventCount * ESTIMATED_INSERT_MS_PER_EVENT;
  const pauses = Math.floor(holdMs / pacing.maxLockHoldMs);
  return Math.ceil(holdMs + pauses * pacing.pauseMs);
}

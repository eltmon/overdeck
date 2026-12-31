/**
 * Event Log Management for Cost Tracking
 *
 * Manages the append-only events.jsonl log that records all cost events.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'fs';
import { open } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import type { CostBasis, EffortLevel } from '@overdeck/contracts';
import { insertCostEvent } from '../overdeck/cost-sync.js';
import type { SqliteDatabase } from '../database/driver.js';
import { appendToWal } from './wal.js';
import { JSONL_SCAN_CHUNK_BYTES, scanJsonlLinesSync, type JsonlScanOptions, type JsonlScanResult } from './jsonl-line-scan.js';

// ============== Types ==============

export interface CostEvent {
  ts: string;              // ISO timestamp
  type: 'cost';            // Event type (always 'cost' for now)
  agentId: string;         // Agent identifier
  issueId: string;         // Issue identifier (e.g., "PAN-81")
  sessionType: string;     // Session type (e.g., "implementation", "planning")
  source?: string;         // Cost source tag (e.g., "memory-extraction")
  provider: string;        // AI provider (e.g., "anthropic", "openai", "google")
  model: string;           // Model name (e.g., "claude-sonnet-4")
  input: number;           // Input tokens
  output: number;          // Output tokens
  cacheRead: number;       // Cache read tokens
  cacheWrite: number;      // Cache write tokens
  cost: number;            // Cost in USD

  requestId?: string;                      // Claude Code transcript request ID — used for precise dedup (PAN-238)
  sessionId?: string;                      // Claude Code session UUID — maps to transcript filename

  // Caveman A/B test variant — set when agents.caveman.ab_test is true (PAN-611)
  cavemanVariant?: 'enabled' | 'disabled' | 'off';

  /** Effort the request ran at (PAN-4259); absent on legacy rows. */
  effort?: EffortLevel;

  /** Which account served the request (PAN-6056, `costs/account-key.ts`); absent on legacy rows. */
  accountKey?: string;

  /** The part of `cacheWrite` written for 1 hour (PAN-7459); absent when the duration is unknown. */
  cacheWrite1h?: number;

  /** What the model received in the request's last step (PAN-7459); main Claude transcripts only. */
  contextTokens?: number;

  /** What `cost` rests on, for a call through a custom gateway (PAN-8204); with `unknown`, `cost` is 0 and means nothing. */
  costBasis?: CostBasis;

  /** This line only adds to requests recorded earlier and is not a request: the price of 1-hour cache writes (PAN-7459), or tokens of a later transcript line (PAN-7898). */
  correction?: 'cache-ttl' | 'late-usage';

  /** On a correction: cache-write tokens of the corrected requests whose duration is now known. */
  cacheWriteKnown?: number;

  /** Set when the model had no price row at record time and `cost` is 0 (PAN-6056). */
  warnings?: Array<{ type: 'unpriced-model'; provider: string | null; model: string; reason: string }>;
}

export interface EventMetadata {
  lastEventTs: string | null;
  lastEventLine: number;
  totalEvents: number;
  byteOffset: number;
}

export interface ReadEventsOptions {
  issueId?: string;
  agentId?: string;
  provider?: string;
  startDate?: string;      // ISO date string
  endDate?: string;        // ISO date string
  limit?: number;
  offset?: number;
}

// ============== Constants ==============

// Use functions for paths to allow test mocking via process.env.HOME
function getCostsDir(): string {
  return join(process.env.HOME || homedir(), '.overdeck', 'costs');
}

function getEventsFile(): string {
  return join(getCostsDir(), 'events.jsonl');
}

function scanEventLinesSync(options: JsonlScanOptions = {}): JsonlScanResult {
  return scanJsonlLinesSync(getEventsFile(), options);
}

function eventTimestampFromLine(line: string | null): string | null {
  if (!line) return null;
  try {
    return (JSON.parse(line) as CostEvent).ts ?? null;
  } catch {
    return null;
  }
}

export function getEventsFileSize(): number {
  try {
    return statSync(getEventsFile()).size;
  } catch {
    return 0;
  }
}

export function forEachCostEvent(visitor: (event: CostEvent) => void): EventMetadata {
  const scan = scanEventLinesSync({
    visitor: (line) => {
      try {
        visitor(JSON.parse(line) as CostEvent);
      } catch {
        console.warn('Skipping malformed event line:', line.slice(0, 100));
      }
    },
  });
  return {
    lastEventTs: eventTimestampFromLine(scan.lastLine),
    lastEventLine: scan.lineCount,
    totalEvents: scan.lineCount,
    byteOffset: scan.byteOffset,
  };
}

export function readEventsFromByteOffset(startOffset: number): {
  events: CostEvent[];
  newOffset: number;
  linesRead: number;
  lastEventTs: string | null;
} {
  const events: CostEvent[] = [];
  const scan = scanEventLinesSync({
    startOffset,
    visitor: (line) => {
      try {
        events.push(JSON.parse(line) as CostEvent);
      } catch {
        console.warn('Skipping malformed event line:', line.slice(0, 100));
      }
    },
  });
  return {
    events,
    newOffset: scan.byteOffset,
    linesRead: scan.lineCount,
    lastEventTs: eventTimestampFromLine(scan.lastLine),
  };
}

// ============== Initialization ==============

/**
 * Ensure the costs directory and events file exist
 */
function ensureEventsFile(): void {
  const costsDir = getCostsDir();
  const eventsFile = getEventsFile();
  mkdirSync(costsDir, { recursive: true });
  if (!existsSync(eventsFile)) {
    writeFileSync(eventsFile, '', 'utf-8');
  }
}

// ============== Event Writing ==============

export interface AppendCostEventOptions {
  /**
   * PAN-5879: the connection for the SQLite row. Omitted, the row goes through
   * the shared door (getOverdeckDatabase). The cost hook passes an insert-only
   * connection from openOverdeckDatabaseForInsert (overdeck/insert-only-db.ts),
   * or null when overdeck.db does not exist; null skips the SQLite write and
   * the JSONL line stays the record.
   */
  readonly db?: SqliteDatabase | null;
}

/**
 * Append a cost event to the log
 *
 * CONCURRENCY NOTE: This function uses appendFileSync which provides atomicity
 * for individual line writes. Each event is a single line, so concurrent writes
 * from different processes won't interleave within a line. However, the order
 * of events from concurrent processes is non-deterministic.
 *
 * This is acceptable because:
 * 1. Each agent runs in its own process with its own PostToolUse hook
 * 2. Event timestamps provide ordering
 * 3. Aggregation is commutative (order doesn't affect totals)
 */
export function appendCostEvent(event: CostEvent, options: AppendCostEventOptions = {}): void {
  ensureEventsFile();

  // Validate required fields
  if (!event.ts || !event.agentId || !event.issueId || !event.model) {
    throw new Error('Missing required event fields: ts, agentId, issueId, model');
  }

  // Append to log atomically (single write operation, newline-terminated)
  const line = JSON.stringify(event) + '\n';
  appendFileSync(getEventsFile(), line, 'utf-8');

  // Dual-write to SQLite (best-effort — JSONL remains canonical)
  try {
    if (options.db === undefined) insertCostEvent(event);
    else if (options.db !== null) insertCostEvent(event, options.db);
  } catch (err) {
    console.error('[cost-events] SQLite write failed (continuing with JSONL):', err);
  }

  // Append to per-project WAL file (best-effort — enables multi-developer sync)
  try {
    appendToWal(event);
  } catch (err) {
    console.error('[cost-events] WAL write failed (continuing):', err);
  }
}

// ============== Event Reading ==============

/**
 * Read all events from the log with optional filters
 */
export function readEvents(options: ReadEventsOptions = {}): CostEvent[] {
  const events: CostEvent[] = [];
  const offset = options.offset ?? 0;
  const limit = options.limit;
  const canPageWhileScanning = offset >= 0 && (limit === undefined || limit > 0);
  let matched = 0;

  scanEventLinesSync({
    includeTrailingLine: true,
    visitor: (line) => {
      let event: CostEvent;
      try {
        event = JSON.parse(line) as CostEvent;
      } catch {
        console.warn('Skipping malformed event line:', line.slice(0, 100));
        return;
      }

      if (options.issueId && event.issueId.toLowerCase() !== options.issueId.toLowerCase()) return;
      if (options.agentId && event.agentId !== options.agentId) return;
      if (options.provider && event.provider !== options.provider) return;
      if (options.startDate && event.ts < options.startDate) return;
      if (options.endDate && event.ts > options.endDate) return;

      if (canPageWhileScanning && matched < offset) {
        matched += 1;
        return;
      }
      events.push(event);
      matched += 1;
      if (canPageWhileScanning && limit !== undefined && events.length >= limit) return false;
    },
  });

  if (canPageWhileScanning) return events;

  let paged = events;
  if (options.offset) paged = paged.slice(options.offset);
  if (options.limit) paged = paged.slice(0, options.limit);
  return paged;
}

/**
 * PAN-4543: every event at or after `startDate`, for request paths. Same bounded,
 * chunked scan as scanEventLinesSync, but each chunk read awaits, so the event
 * loop keeps serving between chunks. Three synchronous scans of a ~400 MB log
 * per /api/costs/summary request blocked the dashboard (and /api/health) ~4.8 s.
 * The summary now reads the usage ledger instead (PAN-6894); this function is
 * still used by the request digest, which needs every request id.
 */
export async function readEventsSince(startDate: string): Promise<CostEvent[]> {
  const events: CostEvent[] = [];
  const visit = (line: string): void => {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line) as CostEvent;
      if (!(event.ts < startDate)) events.push(event);
    } catch {
      console.warn('Skipping malformed event line:', line.slice(0, 100));
    }
  };
  let handle;
  try {
    handle = await open(getEventsFile(), 'r');
  } catch {
    return events;
  }
  try {
    const readBuffer = Buffer.allocUnsafe(JSONL_SCAN_CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(readBuffer, 0, readBuffer.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const chunk = readBuffer.subarray(0, bytesRead);
      const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let lineStart = 0;
      for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
        visit(data.subarray(lineStart, newline).toString('utf8'));
        lineStart = newline + 1;
      }
      // Copy: readBuffer is reused by the next read.
      carry = Buffer.from(data.subarray(lineStart));
    }
    if (carry.length > 0) visit(carry.toString('utf8'));
  } finally {
    await handle.close();
  }
  return events;
}

/**
 * Get the last N events from the log
 */
export function tailEvents(n: number): CostEvent[] {
  const lines: string[] = [];
  scanEventLinesSync({
    includeTrailingLine: true,
    visitor: (line) => {
      lines.push(line);
      if (n > 0 && lines.length > n) lines.shift();
    },
  });

  const selected = n > 0 ? lines : lines.slice(-n);
  const events: CostEvent[] = [];
  for (const line of selected) {
    try {
      events.push(JSON.parse(line) as CostEvent);
    } catch {
      // Skip malformed lines.
    }
  }
  return events;
}

/**
 * Read events starting from a specific line number
 * Useful for incremental processing
 * Returns both events and the new line position to handle malformed lines correctly
 */
export function readEventsFromLine(startLine: number): { events: CostEvent[]; newLine: number } {
  if (!existsSync(getEventsFile())) {
    return { events: [], newLine: startLine };
  }

  const events: CostEvent[] = [];
  const scan = scanEventLinesSync({
    includeTrailingLine: true,
    visitor: (line, lineNumber) => {
      if (lineNumber < startLine) return;
      try {
        events.push(JSON.parse(line) as CostEvent);
      } catch {
        console.warn(`Skipping malformed event at line ${lineNumber}`);
      }
    },
  });

  return { events, newLine: scan.lineCount };
}

/**
 * Get metadata about the event log
 */
export function getLastEventMetadata(): EventMetadata {
  const scan = scanEventLinesSync({ includeTrailingLine: true });
  return {
    lastEventTs: eventTimestampFromLine(scan.lastLine),
    lastEventLine: scan.lineCount,
    totalEvents: scan.lineCount,
    byteOffset: scan.byteOffset,
  };
}

/**
 * Replace the entire events log with new content
 * Used by retention pruning - DANGEROUS, use with caution
 */
export function replaceEventsFile(events: CostEvent[]): void {
  ensureEventsFile();

  // Write to temp file first
  const tempFile = getEventsFile() + '.tmp';
  const content = events.length > 0
    ? events.map(e => JSON.stringify(e)).join('\n') + '\n'
    : '';
  writeFileSync(tempFile, content, 'utf-8');

  // Atomic rename
  renameSync(tempFile, getEventsFile());
}

/**
 * Deduplicate events.jsonl by removing duplicate cost events.
 *
 * Primary strategy (PAN-238): If an event has a `requestId`, deduplicate by
 * exact requestId match. Claude Code's transcript contains multiple entries
 * per API request (same requestId), so each requestId should produce exactly
 * one cost event.
 *
 * Fallback strategy (PAN-220): For events without `requestId` (recorded before
 * PAN-238), use the heuristic 60-second window: events with identical token
 * fields within 60 seconds are considered race-condition duplicates.
 *
 * Returns the number of duplicate events removed.
 */
const DEDUP_WRITE_FLUSH_BYTES = 1024 * 1024;

export function deduplicateEvents(): number {
  const eventsFile = getEventsFile();
  if (!existsSync(eventsFile)) {
    return 0;
  }

  const tempFile = `${eventsFile}.tmp`;
  const fd = openSync(tempFile, 'w');
  let pending: string[] = [];
  let pendingChars = 0;
  const flush = () => {
    if (pending.length === 0) return;
    // writeSync can return fewer bytes than requested (e.g. a nearly full
    // disk); loop until every byte of the batch (at most ~1 MiB) lands.
    const buffer = Buffer.from(pending.join(''), 'utf-8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
    pending = [];
    pendingChars = 0;
  };

  let total = 0;
  let kept = 0;
  // requestId-based dedup: exact match (precise, PAN-238)
  const seenRequestIds = new Set<string>();
  // Legacy heuristic: (key → earliest timestamp ms) for events without requestId
  const seen = new Map<string, number>();

  try {
    scanEventLinesSync({
      includeTrailingLine: true,
      visitor: (line) => {
        total += 1; // the scanner already skips blank lines
        let event: CostEvent;
        try {
          event = JSON.parse(line) as CostEvent;
        } catch {
          // Preserve malformed lines by skipping them (they won't be
          // re-written, which is intentional — only valid events are kept)
          return;
        }

        // Primary: requestId-based dedup — precise, no time-window needed
        if (event.requestId) {
          if (seenRequestIds.has(event.requestId)) {
            return; // Duplicate
          }
          seenRequestIds.add(event.requestId);
        } else {
          // Fallback: 60-second window heuristic for events without requestId
          const key = `${event.agentId}|${event.issueId}|${event.model}|${event.input}|${event.output}|${event.cacheRead}|${event.cacheWrite}`;
          const tsMs = new Date(event.ts).getTime();

          // Compare to the last KEPT event for this key.
          // Two events are duplicates if they have the same token fields and
          // timestamps within 60 seconds of the most recently kept event
          // (race condition window). Strict < preserves events exactly 60
          // seconds apart as legitimate.
          const lastKeptMs = seen.get(key);
          if (lastKeptMs !== undefined && Math.abs(tsMs - lastKeptMs) < 60_000) {
            return; // Duplicate within 60-second window
          }
          seen.set(key, tsMs);
        }

        const out = `${JSON.stringify(event)}\n`;
        pending.push(out);
        pendingChars += out.length;
        kept += 1;
        if (pendingChars >= DEDUP_WRITE_FLUSH_BYTES) flush();
      },
    });
    flush();
  } catch (err) {
    closeSync(fd);
    rmSync(tempFile, { force: true });
    throw err;
  }
  closeSync(fd);

  const removed = total - kept;
  if (removed > 0) renameSync(tempFile, eventsFile);
  else rmSync(tempFile, { force: true });
  return removed;
}

/**
 * Check if events file exists
 */
export function eventsFileExists(): boolean {
  return existsSync(getEventsFile());
}

/**
 * Get the path to the events file
 */
export function getEventsFilePath(): string {
  return getEventsFile();
}

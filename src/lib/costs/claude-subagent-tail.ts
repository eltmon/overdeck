/**
 * Budgeted, failure-safe tail over one Claude Code session's subagent
 * transcripts (PAN-6221).
 *
 * The cost hook (`sync-sources/hooks/record-cost-event.ts`) calls this after
 * its main-transcript pass. Each subagent transcript has a byte offset in the
 * per-session offset map (`<stateDir>/<sessionId>.subagents.json`). A pass
 * reads only transcripts that grew, in 64 KiB chunks, checking a byte cap and a
 * deadline before every chunk read. It hands complete lines to a handler and
 * advances a transcript's offset only past lines the handler accepted, so a
 * failed write is retried on the next run. A line longer than
 * `SUBAGENT_LINE_MAX_BYTES` is skipped without buffering it, and the skip
 * resumes across runs.
 *
 * Leaf module: imports only `node:*`, the Claude storage module and a type from
 * the database driver, because the hook bundle inlines it.
 */
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import type { SqliteDatabase, SqliteStatement } from '../database/driver.js';
import { listClaudeSessionSubagentTranscripts } from '../runtimes/storage/claude-code.js';

export const SUBAGENT_TAIL_CHUNK_BYTES = 64 * 1024;
export const SUBAGENT_LINE_MAX_BYTES = 2 * 1024 * 1024;
export const SUBAGENT_TAIL_MAX_BYTES = 4 * 1024 * 1024;
export const SUBAGENT_TAIL_DEADLINE_MS = 400;
export const SUBAGENT_STOP_DRAIN_MAX_BYTES = 64 * 1024 * 1024;
export const SUBAGENT_STOP_DRAIN_DEADLINE_MS = 5000;

export interface SubagentFileEntry {
  offset: number;
  skipping?: boolean;
}

export interface SubagentOffsetMap {
  version: 1;
  files: Record<string, SubagentFileEntry>;
}

/** Returns true when the line was recorded or confirmed a duplicate; false when it failed and must be retried. */
export type SubagentLineHandler = (line: string, transcriptPath: string) => boolean;

export interface SubagentTailBudget {
  maxBytes: number;
  deadlineMs: number;
}

export interface SubagentTailDeps {
  /** Clock for the deadline. Default `Date.now`. */
  now?: () => number;
  /** Size of a transcript. Default `statSync(path).size`; may throw. */
  statSize?: (path: string) => number;
  /** Open a transcript for positional reads. Default `openSync`/`readSync`/`closeSync`; may throw. */
  openRead?: (path: string) => { read: (buf: Buffer, position: number) => number; close: () => void };
  /** List a session's subagent transcripts. Default `listClaudeSessionSubagentTranscripts`. */
  listTranscripts?: (sessionDir: string) => { transcripts: string[]; errors: Array<{ path: string; error: string }> };
  /** Bytes per read. Default `SUBAGENT_TAIL_CHUNK_BYTES`. */
  chunkBytes?: number;
  /** Longest line buffered before it is skipped. Default `SUBAGENT_LINE_MAX_BYTES`. */
  lineMaxBytes?: number;
}

export interface SubagentTailResult {
  map: SubagentOffsetMap;
  /** True when any entry of the map changed. */
  changed: boolean;
  filesOpened: number;
  bytesRead: number;
  budgetExhausted: boolean;
  /** Listing, stat, open, read and handler failures. */
  errors: Array<{ path: string; error: string }>;
}

const LOG_PREFIX = '[cost-events]';

/** Offset map file of one session: `<stateDir>/<sessionId>.subagents.json`. */
export function subagentOffsetMapPath(stateDir: string, sessionId: string): string {
  return join(stateDir, `${sessionId}.subagents.json`);
}

function emptyMap(): SubagentOffsetMap {
  return { version: 1, files: {} };
}

/** Read an offset map. A missing, unreadable or corrupt file reads as an empty map. */
export function readSubagentOffsetMap(path: string): SubagentOffsetMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return emptyMap();
  }
  if (!parsed || typeof parsed !== 'object') return emptyMap();
  const { version, files } = parsed as { version?: unknown; files?: unknown };
  if (version !== 1 || !files || typeof files !== 'object' || Array.isArray(files)) return emptyMap();

  const map = emptyMap();
  for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const { offset, skipping } = value as { offset?: unknown; skipping?: unknown };
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) continue;
    map.files[key] = skipping === true ? { offset, skipping: true } : { offset };
  }
  return map;
}

/** Write an offset map atomically (temp file + rename). */
export function writeSubagentOffsetMap(path: string, map: SubagentOffsetMap): void {
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(map), 'utf-8');
  renameSync(tmpPath, path);
}

const recordedStatements = new WeakMap<SqliteDatabase, SqliteStatement>();

/** True when cost_events already holds this request id. False for a null db or any query error. */
export function isRequestRecorded(db: SqliteDatabase | null, requestId: string): boolean {
  if (!db) return false;
  try {
    let statement = recordedStatements.get(db);
    if (!statement) {
      statement = db.prepare('SELECT 1 FROM cost_events WHERE request_id = ? LIMIT 1');
      recordedStatements.set(db, statement);
    }
    return statement.get(requestId) !== undefined;
  } catch {
    return false;
  }
}

function defaultOpenRead(path: string): { read: (buf: Buffer, position: number) => number; close: () => void } {
  const fd = openSync(path, 'r');
  return {
    read: (buf, position) => readSync(fd, buf, 0, buf.length, position),
    close: () => closeSync(fd),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Mutable state shared by every transcript of one pass. */
interface PassState {
  map: SubagentOffsetMap;
  changed: boolean;
  filesOpened: number;
  bytesRead: number;
  budgetExhausted: boolean;
  errors: Array<{ path: string; error: string }>;
  start: number;
  budget: SubagentTailBudget;
  now: () => number;
  statSize: (path: string) => number;
  openRead: NonNullable<SubagentTailDeps['openRead']>;
  chunkBytes: number;
  lineMaxBytes: number;
}

function createPassState(map: SubagentOffsetMap, budget: SubagentTailBudget, deps: SubagentTailDeps): PassState {
  const now = deps.now ?? Date.now;
  return {
    map,
    changed: false,
    filesOpened: 0,
    bytesRead: 0,
    budgetExhausted: false,
    errors: [],
    start: now(),
    budget,
    now,
    statSize: deps.statSize ?? ((path) => statSync(path).size),
    openRead: deps.openRead ?? defaultOpenRead,
    chunkBytes: deps.chunkBytes ?? SUBAGENT_TAIL_CHUNK_BYTES,
    lineMaxBytes: deps.lineMaxBytes ?? SUBAGENT_LINE_MAX_BYTES,
  };
}

function recordError(state: PassState, path: string, error: string): void {
  state.errors.push({ path, error });
  console.error(`${LOG_PREFIX} subagent transcript ${path}: ${error}`);
}

function transcriptKey(sessionDir: string, transcriptPath: string): string {
  const rel = relative(sessionDir, transcriptPath);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return transcriptPath;
}

/** Read one transcript from its saved offset under the pass budget. */
function readTranscript(state: PassState, sessionDir: string, path: string, onLine: SubagentLineHandler): void {
  const key = transcriptKey(sessionDir, path);
  const saved = state.map.files[key];
  let entry: SubagentFileEntry = saved ?? { offset: 0 };

  let size: number;
  try {
    size = state.statSize(path);
  } catch (err) {
    recordError(state, path, `stat failed: ${errorMessage(err)}`);
    return;
  }
  if (size < entry.offset) entry = { offset: 0 };
  if (size === entry.offset && !entry.skipping) {
    if (entry !== saved) storeEntry(state, key, saved, entry);
    return;
  }

  let handle: ReturnType<PassState['openRead']>;
  try {
    handle = state.openRead(path);
  } catch (err) {
    recordError(state, path, `open failed: ${errorMessage(err)}`);
    return;
  }
  state.filesOpened++;

  let pos = entry.offset;
  let safe = entry.offset;
  let skipping = entry.skipping ?? false;
  let carry: Buffer[] = [];
  let carryBytes = 0;
  const buf = Buffer.alloc(state.chunkBytes);

  try {
    reading: while (pos < size) {
      if (state.bytesRead >= state.budget.maxBytes || state.now() - state.start >= state.budget.deadlineMs) {
        state.budgetExhausted = true;
        break;
      }

      let n: number;
      try {
        n = handle.read(buf, pos);
      } catch (err) {
        recordError(state, path, `read failed: ${errorMessage(err)}`);
        break;
      }
      if (n <= 0) break;
      const chunkStart = pos;
      state.bytesRead += n;
      pos += n;
      const chunk = buf.subarray(0, n);

      let segmentStart = 0;
      for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, segmentStart)) {
        const lineEnd = chunkStart + nl + 1;
        if (skipping) {
          skipping = false;
          safe = lineEnd;
          carry = [];
          carryBytes = 0;
          segmentStart = nl + 1;
          continue;
        }

        const segment = chunk.subarray(segmentStart, nl);
        const lineBytes = carryBytes + segment.length;
        const line = lineBytes > state.lineMaxBytes
          ? null
          : (carryBytes > 0 ? Buffer.concat([...carry, segment]) : segment).toString('utf-8');
        carry = [];
        carryBytes = 0;
        segmentStart = nl + 1;
        if (line === null) {
          console.error(`${LOG_PREFIX} skipping oversized line in ${path} at byte ${safe}`);
          safe = lineEnd;
          continue;
        }

        const text = line.endsWith('\r') ? line.slice(0, -1) : line;
        if (text.trim() === '') {
          safe = lineEnd;
          continue;
        }

        let accepted: boolean;
        try {
          accepted = onLine(text, path);
        } catch (err) {
          recordError(state, path, `line handler threw: ${errorMessage(err)}`);
          break reading;
        }
        if (!accepted) {
          recordError(state, path, `line at byte ${safe} was not recorded; retrying next run`);
          break reading;
        }
        safe = lineEnd;
      }

      if (segmentStart < n) {
        if (skipping) {
          safe = pos;
        } else {
          // Copy: `buf` is reused by the next read.
          const rest = Buffer.from(chunk.subarray(segmentStart));
          carry.push(rest);
          carryBytes += rest.length;
          if (carryBytes > state.lineMaxBytes) {
            console.error(`${LOG_PREFIX} skipping oversized line in ${path} at byte ${safe}`);
            carry = [];
            carryBytes = 0;
            skipping = true;
            safe = pos;
          }
        }
      }
    }
  } finally {
    try {
      handle.close();
    } catch {
      // A close failure loses nothing: the offsets below are already final.
    }
  }

  storeEntry(state, key, saved, skipping ? { offset: safe, skipping: true } : { offset: safe });
}

function storeEntry(
  state: PassState,
  key: string,
  saved: SubagentFileEntry | undefined,
  next: SubagentFileEntry,
): void {
  if (saved && saved.offset === next.offset && (saved.skipping ?? false) === (next.skipping ?? false)) return;
  if (!saved && next.offset === 0 && !next.skipping) return;
  state.map.files[key] = next;
  state.changed = true;
}

function toResult(state: PassState): SubagentTailResult {
  return {
    map: state.map,
    changed: state.changed,
    filesOpened: state.filesOpened,
    bytesRead: state.bytesRead,
    budgetExhausted: state.budgetExhausted,
    errors: state.errors,
  };
}

/** One transcript, its own budget. Used for the SubagentStop drain. */
export function drainSubagentTranscript(
  sessionDir: string,
  transcriptPath: string,
  map: SubagentOffsetMap,
  onLine: SubagentLineHandler,
  budget: SubagentTailBudget = { maxBytes: SUBAGENT_STOP_DRAIN_MAX_BYTES, deadlineMs: SUBAGENT_STOP_DRAIN_DEADLINE_MS },
  deps: SubagentTailDeps = {},
): SubagentTailResult {
  const state = createPassState(map, budget, deps);
  readTranscript(state, sessionDir, transcriptPath, onLine);
  return toResult(state);
}

/** Every changed subagent transcript of the session, one shared budget. */
export function tailSubagentTranscripts(
  sessionDir: string,
  map: SubagentOffsetMap,
  onLine: SubagentLineHandler,
  options: { skipTranscripts?: string[]; budget?: SubagentTailBudget; deps?: SubagentTailDeps } = {},
): SubagentTailResult {
  const deps = options.deps ?? {};
  const state = createPassState(
    map,
    options.budget ?? { maxBytes: SUBAGENT_TAIL_MAX_BYTES, deadlineMs: SUBAGENT_TAIL_DEADLINE_MS },
    deps,
  );
  const listing = (deps.listTranscripts ?? listClaudeSessionSubagentTranscripts)(sessionDir);
  for (const err of listing.errors) recordError(state, err.path, `listing failed: ${err.error}`);

  const skip = new Set(options.skipTranscripts ?? []);
  const transcripts = listing.transcripts.filter((path) => !skip.has(path)).sort((a, b) => a.localeCompare(b));
  for (const path of transcripts) {
    readTranscript(state, sessionDir, path, onLine);
    if (state.budgetExhausted) break;
  }
  return toResult(state);
}

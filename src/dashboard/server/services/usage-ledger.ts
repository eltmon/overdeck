/**
 * Usage ledger (PAN-6056 FR-8): hour-grain rollup rows of the cost archive
 * (`~/.overdeck/costs/events.jsonl`) for the last 91 days, kept in memory.
 *
 * The archive is the only complete cost store (#5879) and is hundreds of MB,
 * so the Usage page never rescans it per request. `catchUp()` reads it once
 * from byte 0, then only the bytes appended since the previous call, with
 * async 1 MiB chunked reads (NFR-1, NFR-2). A changed inode or a file shorter
 * than the last offset (rotation, `pan cost deduplicate`) drops every row and
 * rescans. A trailing partial line is carried until its newline arrives.
 * Concurrent callers share one in-flight read.
 *
 * Grain: one row per (UTC hour, provider, model, issueId, agentId, sessionId,
 * accountKey, storedPriced). `storedPriced` splits events whose stored cost
 * was above 0 from those recorded at 0: read-time pricing (`read-pricing.ts`)
 * keeps the first and may price the second, so a row must not mix them for
 * per-row pricing to equal per-event pricing. An hour that contains a local
 * midnight (half-hour time zones) gives two rows, one for each side, so
 * (PAN-6894) no row spans two local days. Like GET /api/costs/summary,
 * the ledger does not remove duplicate request ids, and a line without a
 * parseable `ts` lands in hour -1, which every period counts.
 */
import { open as openFile, stat as statFile } from 'node:fs/promises';

import { getEventsFilePath } from '../../../lib/costs/events.js';
import { localDayStartIso } from '../../../lib/costs/request-digest.js';

export interface LedgerRow {
  /** UTC hour start in ms; -1 for an event without a parseable ts. */
  hour: number;
  provider: string;
  model: string;
  issueId: string;
  agentId: string;
  sessionId: string;
  accountKey: string | null;
  /** True when every event in the row had a stored cost above 0. */
  storedPriced: boolean;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  count: number;
  /** Earliest and latest event ts in ms; -1 in an hour -1 row. */
  firstTs: number;
  lastTs: number;
}

export interface UsageLedger {
  catchUp(): Promise<void>;
  /** Rows whose hour is at or after `sinceMs`, plus every hour -1 row. */
  rows(sinceMs: number): readonly LedgerRow[];
  /** The ts of the first archive line seen on the last full scan ("Tracking since"). */
  oldestTs(): number | null;
}

export interface UsageLedgerDeps {
  file?: string;
  now?: () => number;
  retainDays?: number;
  open?: typeof openFile;
  stat?: typeof statFile;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const READ_CHUNK_BYTES = 1024 * 1024;
const KEY_SEPARATOR = '\u0000';

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function createUsageLedger(deps: UsageLedgerDeps = {}): UsageLedger {
  const now = deps.now ?? Date.now;
  const retainMs = (deps.retainDays ?? 91) * DAY_MS;
  const open = deps.open ?? openFile;
  const stat = deps.stat ?? statFile;
  const file = () => deps.file ?? getEventsFilePath();

  const rowMap = new Map<string, LedgerRow>();
  let offset = 0;
  let inode: number | null = null;
  let carry: Buffer = Buffer.alloc(0);
  let oldest: number | null = null;
  let scanningFromStart = false;
  let inflight: Promise<void> | null = null;

  const reset = () => {
    rowMap.clear();
    offset = 0;
    carry = Buffer.alloc(0);
    oldest = null;
  };

  const cutoff = () => now() - retainMs;

  let splitHour = NaN;
  let splitAt = NaN;
  /** True for an event at or after a local midnight that falls inside its UTC hour (half-hour time zones). */
  const afterMidnightInHour = (tsMs: number, hour: number): boolean => {
    if (hour !== splitHour) {
      splitHour = hour;
      splitAt = Date.parse(localDayStartIso(hour + HOUR_MS - 1));
    }
    return splitAt > hour && tsMs >= splitAt;
  };

  const fold = (line: string, minHour: number) => {
    if (!line.trim()) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof event !== 'object' || event === null) return;
    const tsMs = typeof event['ts'] === 'string' ? Date.parse(event['ts']) : NaN;
    const hasTs = Number.isFinite(tsMs);
    if (scanningFromStart && oldest === null && hasTs) oldest = tsMs;
    const hour = hasTs ? Math.floor(tsMs / HOUR_MS) * HOUR_MS : -1;
    if (hasTs && hour < minHour) return;

    const cost = num(event['cost']);
    const row: Omit<LedgerRow, 'cost' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'count' | 'firstTs' | 'lastTs'> = {
      hour,
      provider: str(event['provider'], 'unknown'),
      model: str(event['model'], 'unknown'),
      issueId: str(event['issueId'], 'UNKNOWN'),
      agentId: str(event['agentId'], 'unknown'),
      sessionId: str(event['sessionId'], ''),
      accountKey: typeof event['accountKey'] === 'string' ? event['accountKey'] : null,
      storedPriced: cost > 0,
    };
    const key = [row.hour, row.provider, row.model, row.issueId, row.agentId, row.sessionId, row.accountKey ?? '', row.storedPriced ? 1 : 0, hasTs && afterMidnightInHour(tsMs, hour) ? 1 : 0]
      .join(KEY_SEPARATOR);
    const ts = hasTs ? tsMs : -1;
    const existing = rowMap.get(key);
    if (existing) {
      existing.cost += cost;
      existing.input += num(event['input']);
      existing.output += num(event['output']);
      existing.cacheRead += num(event['cacheRead']);
      existing.cacheWrite += num(event['cacheWrite']);
      existing.count += 1;
      if (ts < existing.firstTs) existing.firstTs = ts;
      if (ts > existing.lastTs) existing.lastTs = ts;
      return;
    }
    rowMap.set(key, {
      ...row,
      cost,
      input: num(event['input']),
      output: num(event['output']),
      cacheRead: num(event['cacheRead']),
      cacheWrite: num(event['cacheWrite']),
      count: 1,
      firstTs: ts,
      lastTs: ts,
    });
  };

  const prune = () => {
    const minHour = cutoff();
    for (const [key, row] of rowMap) {
      if (row.hour !== -1 && row.hour + HOUR_MS <= minHour) rowMap.delete(key);
    }
  };

  const readAppended = async (path: string, size: number) => {
    const handle = await open(path, 'r');
    const minHour = Math.floor(cutoff() / HOUR_MS) * HOUR_MS;
    try {
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let position = offset;
      while (position < size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        let lineStart = 0;
        for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
          fold(data.subarray(lineStart, newline).toString('utf8'), minHour);
          lineStart = newline + 1;
        }
        // Copy: the read buffer is reused by the next read.
        carry = Buffer.from(data.subarray(lineStart));
      }
      offset = position;
    } finally {
      await handle.close();
    }
  };

  const run = async () => {
    const path = file();
    let info;
    try {
      info = await stat(path);
    } catch {
      reset();
      inode = null;
      return;
    }
    if (inode !== null && (info.ino !== inode || info.size < offset)) reset();
    inode = info.ino;
    if (info.size > offset) {
      scanningFromStart = offset === 0;
      try {
        await readAppended(path, info.size);
      } catch (error) {
        // A read that fails part-way has folded some lines without advancing the
        // offset; drop everything so the next catchUp rescans instead of counting them twice.
        reset();
        inode = null;
        throw error;
      } finally {
        scanningFromStart = false;
      }
    }
    prune();
  };

  return {
    catchUp() {
      if (inflight) return inflight;
      inflight = run().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    rows(sinceMs: number) {
      const out: LedgerRow[] = [];
      for (const row of rowMap.values()) {
        if (row.hour === -1 || row.hour >= sinceMs) out.push(row);
      }
      return out;
    },
    oldestTs() {
      return oldest;
    },
  };
}

let singleton: UsageLedger | null = null;

/** The dashboard process's ledger over the real archive. */
export function getUsageLedger(): UsageLedger {
  singleton ??= createUsageLedger();
  return singleton;
}

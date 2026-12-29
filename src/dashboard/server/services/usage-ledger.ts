/**
 * Usage ledger (PAN-6056 FR-8): hour-grain rollup rows of the cost archive
 * (`~/.overdeck/costs/events.jsonl`) for the last 91 days, kept in memory.
 *
 * The archive is the only complete cost store (#5879) and is hundreds of MB,
 * so the Usage page never rescans it per request. `catchUp()` reads it once
 * from byte 0, then only the bytes appended since the previous call, with
 * async 1 MiB chunked reads (NFR-1, NFR-2). A changed inode or a file shorter
 * than the last offset (rotation, `pan cost deduplicate`) drops every row and
 * rescans, and so does a correction in place (PAN-7841). A trailing partial line is carried until its newline arrives.
 * Concurrent callers share one in-flight read.
 *
 * The rows are kept over a restart in `usage-ledger.json` beside the archive
 * (PAN-7176): reading 1 GB takes 5 to 6 s of CPU, the kept rows 30 ms, and the
 * archive only grows. They count only for the same file (inode), when it is not
 * shorter than the kept offset, the bytes before that offset are the same, and
 * the time zone and the days to keep are. Anything else means every line is
 * read again, in the database worker (`rebuild`), never on the main thread.
 *
 * Grain: one row per (UTC hour, provider, model, issueId, agentId, sessionId,
 * accountKey, storedPriced, advisor). `storedPriced` splits events whose stored cost
 * was above 0 from those recorded at 0: read-time pricing (`read-pricing.ts`)
 * keeps the first and may price the second, so a row must not mix them for
 * per-row pricing to equal per-event pricing. An hour that contains a local
 * midnight (half-hour time zones) gives two rows, one for each side, so
 * (PAN-6894) no row spans two local days. Like GET /api/costs/summary,
 * the ledger does not remove duplicate request ids, and a line without a
 * parseable `ts` lands in hour -1, which every period counts.
 *
 * PAN-7459: `advisor` rows are calls to the advisor model made inside a request.
 * `cacheWriteUnknown` counts Claude cache writes recorded without their duration,
 * so priced at the lower 5-minute rate. A `correction` line adds only cost to
 * requests recorded earlier: it is no request, and it takes the tokens whose
 * duration is now known off `cacheWriteUnknown`. That can take one row below 0
 * (another hour half, another account), so readers limit to 0 after summing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { open as openFile, readFile, rename, rm, stat as statFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { doubleCountedMark, markedSize } from '../../../lib/costs/double-counted-file.js';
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
  /** True for calls to the advisor model made inside a request. */
  advisor: boolean;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` written for 1 hour. */
  cacheWrite1h: number;
  /** The part of `cacheWrite` whose duration was not recorded. */
  cacheWriteUnknown: number;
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
  /** Where the rows are kept over a restart; without it nothing is kept. */
  keptFile?: string;
  /** Reads every line elsewhere and leaves the rows in `keptFile`; for more unread bytes than `REBUILD_BYTES`. */
  rebuild?: () => Promise<unknown>;
}

interface KeptLedger {
  /** Raise it when `fold` changes what a row holds or how rows are told apart: kept rows outlive an update. */
  version: 2;
  inode: number;
  /** Everything before it is in `rows`; it is the start of a line. */
  offset: number;
  /** Hash of the archive's last bytes before `offset`. */
  before: string;
  /** `doubleCountedMark` of the archive that was read; absent in files from before PAN-7841. */
  doubleCounted?: string;
  timeZone: string;
  retainMs: number;
  oldest: number | null;
  rows: Array<[key: string, row: LedgerRow]>;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const READ_CHUNK_BYTES = 1024 * 1024;
const KEY_SEPARATOR = '\u0000';
export const REBUILD_BYTES = 16 * 1024 * 1024;
/** Writing them takes about 60 ms on the main thread, and the archive grows by some MB a day. */
const KEEP_EVERY_MS = 6 * HOUR_MS;
const FINGERPRINT_BYTES = 4096;

export function usageLedgerKeptFile(): string {
  return join(dirname(getEventsFilePath()), 'usage-ledger.json');
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Cache-write tokens of a priced Claude line that does not say how long they live. */
function unknownCacheWrite(event: Record<string, unknown>, cost: number): number {
  const source = event['source'];
  if (cost <= 0 || event['provider'] !== 'anthropic' || typeof event['cacheWrite1h'] === 'number') return 0;
  // Overdeck's own background calls record no duration, now or ever.
  if (typeof source === 'string' && source.startsWith('background:')) return 0;
  return num(event['cacheWrite']);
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
  let doubleCounted = '';
  let carry: Buffer = Buffer.alloc(0);
  let oldest: number | null = null;
  let scanningFromStart = false;
  let inflight: Promise<void> | null = null;
  let keptAt = 0;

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
    const correction = event['correction'] === 'cache-ttl';
    const lateUsage = event['correction'] === 'late-usage';
    const count = correction || lateUsage ? 0 : 1;
    const cacheWriteUnknown = correction ? -num(event['cacheWriteKnown']) : unknownCacheWrite(event, cost);
    const row: Omit<LedgerRow, 'cost' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h' | 'cacheWriteUnknown' | 'count' | 'firstTs' | 'lastTs'> = {
      hour,
      provider: str(event['provider'], 'unknown'),
      model: str(event['model'], 'unknown'),
      issueId: str(event['issueId'], 'UNKNOWN'),
      agentId: str(event['agentId'], 'unknown'),
      sessionId: str(event['sessionId'], ''),
      accountKey: typeof event['accountKey'] === 'string' ? event['accountKey'] : null,
      // A correction belongs to priced requests, also when it adds nothing.
      // One that takes late usage out again costs less than 0 (PAN-7898).
      storedPriced: correction || cost > 0 || (lateUsage && cost < 0),
      advisor: event['sessionType'] === 'advisor',
    };
    const key = [row.hour, row.provider, row.model, row.issueId, row.agentId, row.sessionId, row.accountKey ?? '', row.storedPriced ? 1 : 0, row.advisor ? 1 : 0, hasTs && afterMidnightInHour(tsMs, hour) ? 1 : 0]
      .join(KEY_SEPARATOR);
    const ts = hasTs ? tsMs : -1;
    const existing = rowMap.get(key);
    if (existing) {
      existing.cost += cost;
      existing.input += num(event['input']);
      existing.output += num(event['output']);
      existing.cacheRead += num(event['cacheRead']);
      existing.cacheWrite += num(event['cacheWrite']);
      existing.cacheWrite1h += num(event['cacheWrite1h']);
      existing.cacheWriteUnknown += cacheWriteUnknown;
      existing.count += count;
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
      cacheWrite1h: num(event['cacheWrite1h']),
      cacheWriteUnknown,
      count,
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

  /** A hash of the bytes before `end`: an archive that was rewritten in place does not fit it. */
  const hashBefore = async (path: string, end: number): Promise<string> => {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(FINGERPRINT_BYTES, end));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, end - buffer.length);
      return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
    } finally {
      await handle.close();
    }
  };
  const markOf = (kept: KeptLedger) => kept.doubleCounted ?? '';
  const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

  /**
   * Take the kept rows over when they fit this archive. A missing or broken file only means a full read.
   *
   * `since` is for rows that the worker has just read: a correction may have gone on meanwhile, so a mark from then on is
   * good enough. It stays with the rows, and the next catchUp begins again, in the worker and not here (PAN-7841).
   */
  const loadKept = async (path: string, info: { ino: number; size: number }, since?: string): Promise<void> => {
    if (!deps.keptFile) return;
    try {
      const kept = JSON.parse(await readFile(deps.keptFile, 'utf8')) as KeptLedger;
      if (kept.version !== 2 || kept.inode !== info.ino || !(kept.offset > 0) || kept.offset > info.size
        || !(markOf(kept) === doubleCounted || (since !== undefined && markedSize(markOf(kept)) >= markedSize(since))) || kept.timeZone !== timeZone() || kept.retainMs !== retainMs || !Array.isArray(kept.rows)
        || kept.before !== await hashBefore(path, kept.offset)) return;
      for (const [key, row] of kept.rows) rowMap.set(key, row);
      offset = kept.offset;
      oldest = kept.oldest;
      doubleCounted = markOf(kept);
      keptAt = now();
    } catch {
      reset();
    }
  };

  const keepRows = async (path: string, ino: number): Promise<void> => {
    if (!deps.keptFile) return;
    keptAt = now();
    const temporary = `${deps.keptFile}.${randomUUID()}.tmp`;
    try {
      const end = offset - carry.length;
      const before = await hashBefore(path, end);
      const kept: KeptLedger = { version: 2, inode: ino, offset: end, before, doubleCounted, timeZone: timeZone(), retainMs, oldest, rows: [...rowMap] };
      await writeFile(temporary, JSON.stringify(kept), { mode: 0o600 });
      await rename(temporary, deps.keptFile);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      console.warn('[usage-ledger] could not keep the rows:', error instanceof Error ? error.message : String(error));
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
    const mark = await doubleCountedMark(path);
    if (inode !== null && (info.ino !== inode || info.size < offset || mark !== doubleCounted)) reset();
    doubleCounted = mark;
    if (offset === 0) {
      await loadKept(path, info);
      if (deps.rebuild && info.size - offset > REBUILD_BYTES) {
        // When the worker fails, the lines are read here, as before.
        const rebuilt = await deps.rebuild().then(() => true, (error: unknown) => {
          console.warn('[usage-ledger] rebuild failed:', error instanceof Error ? error.message : String(error));
          return false;
        });
        reset();
        info = await stat(path);
        doubleCounted = await doubleCountedMark(path);
        await loadKept(path, info, rebuilt ? mark : undefined);
      }
    }
    inode = info.ino;
    const readFrom = offset;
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
    // A long read is always kept: the worker leaves its rows to the main thread this way.
    if (offset > 0 && (now() - keptAt >= KEEP_EVERY_MS || offset - readFrom > REBUILD_BYTES)) await keepRows(path, info.ino);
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

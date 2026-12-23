/**
 * PAN-5847: persistence for 5-minute resource history buckets at
 * `<OVERDECK_HOME>/metrics/resources-history.jsonl`, so a dashboard reload keeps
 * the 24h and 7d history.
 *
 * One JSON line per bucket: `{"v":1,"t":<ms>,"n":<int>,"avg":{…},"max":{…},"min":{…}}`,
 * metrics with no value omitted; `min` holds only `memAvailable` (PAN-7055) and
 * older lines have none. The open bucket is written about once a minute under
 * its own `t` and again when it closes. `cpu`, `mem`, `swap`, `disk` and
 * `cpuPsi` are percentages, `memAvailable` and `swapUsed` GiB, `cost` USD per
 * hour. Loading skips bad lines, drops buckets older
 * than 7 days and dedupes by `t` (the last line wins, because two dashboard
 * generations can overlap during `pan reload`). Appends are fsynced: the last
 * lines before a freeze are the ones an operator needs.
 *
 * Disk work runs on one serialized promise chain with `fs/promises` only. Every
 * error is logged with a `[resources-history]` prefix and never thrown.
 */
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../../../../lib/paths.js';
import { HISTORY_METRICS, type HistoryBucket, type HistoryMetric } from './history-store.js';

export const RESOURCE_HISTORY_FILE = 'resources-history.jsonl';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface PersistedBucketsLoad {
  /** Buckets inside the 7-day window, ascending by `t`, one per slot. */
  buckets: HistoryBucket[];
  /** False only when reading failed for a reason other than a missing file. */
  ok: boolean;
  /** True when any line was dropped or deduped, so a rewrite would shrink the file. */
  needsCompaction: boolean;
}

export interface HistoryPersister {
  /** Queue one bucket for append. */
  append(bucket: HistoryBucket): void;
  /** Queue a rewrite of the whole file: write `${filePath}.tmp`, then rename over the file. */
  compact(buckets: readonly HistoryBucket[]): void;
  /** Resolves when every queued write has landed. */
  flush(): Promise<void>;
}

/** Resolved per call so tests that move `OVERDECK_HOME` see the new path. */
export function resourceHistoryPath(): string {
  return join(getOverdeckHome(), 'metrics', RESOURCE_HISTORY_FILE);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function metricValues(value: unknown): Partial<Record<HistoryMetric, number>> {
  const out: Partial<Record<HistoryMetric, number>> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const record = value as Record<string, unknown>;
  for (const metric of HISTORY_METRICS) {
    const v = record[metric];
    if (typeof v === 'number' && Number.isFinite(v)) out[metric] = v;
  }
  return out;
}

function parseLine(line: string): HistoryBucket | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  const { t, n } = record;
  if (typeof t !== 'number' || !Number.isFinite(t)) return null;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const min = metricValues(record.min);
  return {
    t,
    n,
    avg: metricValues(record.avg),
    max: metricValues(record.max),
    ...(Object.keys(min).length > 0 ? { min } : {}),
  };
}

function serialize(bucket: HistoryBucket): string {
  return `${JSON.stringify({ v: 1, t: bucket.t, n: bucket.n, avg: bucket.avg, max: bucket.max, min: bucket.min })}\n`;
}

export async function loadPersistedBuckets(
  nowMs: number,
  filePath: string = resourceHistoryPath(),
): Promise<PersistedBucketsLoad> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { buckets: [], ok: true, needsCompaction: false };
    console.warn('[resources-history] failed to read history file:', errorMessage(error));
    return { buckets: [], ok: false, needsCompaction: false };
  }

  const cutoff = nowMs - RETENTION_MS;
  const bySlot = new Map<number, HistoryBucket>();
  let dropped = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const bucket = parseLine(line);
    if (!bucket || bucket.t < cutoff) {
      dropped = true;
      continue;
    }
    if (bySlot.has(bucket.t)) {
      dropped = true;
      bySlot.delete(bucket.t);
    }
    bySlot.set(bucket.t, bucket);
  }

  // Startup-only sort of at most one week of slots; the sample path never sorts.
  const buckets = [...bySlot.values()].sort((a, b) => a.t - b.t);
  return { buckets, ok: true, needsCompaction: dropped };
}

export function createHistoryPersister(filePath: string = resourceHistoryPath()): HistoryPersister {
  let chain: Promise<void> = Promise.resolve();

  function enqueue(label: string, work: () => Promise<void>): void {
    chain = chain.then(work).catch((error: unknown) => {
      console.warn(`[resources-history] ${label} failed:`, errorMessage(error));
    });
  }

  return {
    append(bucket) {
      const line = serialize(bucket);
      enqueue('append', async () => {
        await mkdir(dirname(filePath), { recursive: true });
        const handle = await open(filePath, 'a');
        try {
          await handle.appendFile(line, 'utf8');
          await handle.datasync();
        } finally {
          await handle.close();
        }
      });
    },

    compact(buckets) {
      const body = buckets.map(serialize).join('');
      enqueue('compact', async () => {
        const tmpPath = `${filePath}.tmp`;
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(tmpPath, body, 'utf8');
        await rename(tmpPath, filePath);
      });
    },

    flush() {
      return chain;
    },
  };
}

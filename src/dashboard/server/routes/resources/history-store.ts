/**
 * PAN-5847: resource history store.
 *
 * Aggregates resource samples on ingest instead of keeping every 3-second
 * sample for 24 hours. Two structures back it:
 *
 * - a raw ring of the last 60 minutes of samples, which feeds the 1h range;
 * - per-metric 5-minute buckets (avg, max, sample count), kept 7 days, which
 *   feed the 24h range directly and the 7d range grouped by hour.
 *
 * Samples arrive in time order, so recording is O(1) amortized: a sample older
 * than the newest one is dropped instead of re-sorting. A metric with no value
 * adds nothing, and a slot with no value for a metric produces no point for it
 * (never 0).
 */

export const HISTORY_METRICS = ['cpu', 'mem', 'swap', 'disk', 'agents', 'containers', 'cpuPsi', 'cost'] as const;
export type HistoryMetric = (typeof HISTORY_METRICS)[number];
export type HistoryRange = '1h' | '24h' | '7d';

export interface ResourceHistorySample {
  timestamp?: string;
  cpuPercent: number;
  memoryPercent: number | null;
  swapPercent?: number | null;
  diskPercent?: number | null;
  runningAgents?: number | null;
  dockerContainers?: number | null;
  /** PAN-4311: CPU PSI `some` averages, percent; null off Linux. */
  psiCpuSomeAvg10?: number | null;
  psiCpuSomeAvg60?: number | null;
  /** Billable token burn plus Fly compute, USD per hour; null when compute is unreadable. */
  costUsdPerHour?: number | null;
}

export interface HistoryBucket {
  /** Slot start, epoch ms. */
  t: number;
  /** Samples in the slot. */
  n: number;
  /** A metric with no value in the slot is absent. */
  avg: Partial<Record<HistoryMetric, number>>;
  max: Partial<Record<HistoryMetric, number>>;
}

export interface HistoryPoint {
  ts: string;
  value: number;
  max: number;
}

export interface HistorySeries {
  resolutionMs: number;
  points: Record<HistoryMetric, HistoryPoint[]>;
}

export interface ResourceHistoryStore {
  record(sample: ResourceHistorySample, nowMs?: number): void;
  /** Merge persisted buckets (ascending by `t`); a slot already in memory wins. */
  loadBuckets(buckets: readonly HistoryBucket[]): void;
  /** Closed 5-minute buckets, ascending; for compaction. */
  closedBuckets(): readonly HistoryBucket[];
  series(range: HistoryRange, nowMs: number): HistorySeries;
  /** Timestamp of the first sample this store recorded. */
  bootedAt(): number | null;
  reset(): void;
}

export interface ResourceHistoryStoreOptions {
  onBucketClosed?: (bucket: HistoryBucket) => void;
}

const MINUTE_MS = 60_000;
const BUCKET_MS = 5 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const RAW_WINDOW_MS = HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
const BUCKET_RETENTION_MS = 7 * DAY_MS;

const RANGE_SPEC: Record<HistoryRange, { windowMs: number; resolutionMs: number; maxPoints: number }> = {
  '1h': { windowMs: HOUR_MS, resolutionMs: MINUTE_MS, maxPoints: 60 },
  '24h': { windowMs: DAY_MS, resolutionMs: BUCKET_MS, maxPoints: 288 },
  '7d': { windowMs: BUCKET_RETENTION_MS, resolutionMs: HOUR_MS, maxPoints: 168 },
};

type MetricValues = Partial<Record<HistoryMetric, number>>;

interface RawSample {
  ts: number;
  values: MetricValues;
}

/** Running sums for one slot. */
interface Accumulator {
  t: number;
  n: number;
  sum: MetricValues;
  count: MetricValues;
  max: MetricValues;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sampleValues(sample: ResourceHistorySample): MetricValues {
  const raw: Record<HistoryMetric, number | null> = {
    cpu: finiteOrNull(sample.cpuPercent),
    mem: finiteOrNull(sample.memoryPercent),
    swap: finiteOrNull(sample.swapPercent),
    disk: finiteOrNull(sample.diskPercent),
    agents: finiteOrNull(sample.runningAgents),
    containers: finiteOrNull(sample.dockerContainers),
    cpuPsi: finiteOrNull(sample.psiCpuSomeAvg60),
    cost: finiteOrNull(sample.costUsdPerHour),
  };
  const values: MetricValues = {};
  for (const metric of HISTORY_METRICS) {
    const value = raw[metric];
    if (value !== null) values[metric] = value;
  }
  return values;
}

function newAccumulator(t: number): Accumulator {
  return { t, n: 0, sum: {}, count: {}, max: {} };
}

function accumulate(acc: Accumulator, values: MetricValues): void {
  acc.n += 1;
  for (const metric of HISTORY_METRICS) {
    const value = values[metric];
    if (value === undefined) continue;
    acc.sum[metric] = (acc.sum[metric] ?? 0) + value;
    acc.count[metric] = (acc.count[metric] ?? 0) + 1;
    const prev = acc.max[metric];
    acc.max[metric] = prev === undefined ? value : Math.max(prev, value);
  }
}

function finalize(acc: Accumulator): HistoryBucket {
  const avg: MetricValues = {};
  const max: MetricValues = {};
  for (const metric of HISTORY_METRICS) {
    const count = acc.count[metric];
    if (!count) continue;
    avg[metric] = round2((acc.sum[metric] ?? 0) / count);
    max[metric] = round2(acc.max[metric] ?? 0);
  }
  return { t: acc.t, n: acc.n, avg, max };
}

function emptyPoints(): Record<HistoryMetric, HistoryPoint[]> {
  const points = {} as Record<HistoryMetric, HistoryPoint[]>;
  for (const metric of HISTORY_METRICS) points[metric] = [];
  return points;
}

/** Turn ascending slot aggregates into per-metric points, keeping the last `maxPoints` slots. */
function toPoints(slots: readonly HistoryBucket[], maxPoints: number): Record<HistoryMetric, HistoryPoint[]> {
  const points = emptyPoints();
  const kept = slots.length > maxPoints ? slots.slice(slots.length - maxPoints) : slots;
  for (const slot of kept) {
    const ts = new Date(slot.t).toISOString();
    for (const metric of HISTORY_METRICS) {
      const value = slot.avg[metric];
      if (value === undefined) continue;
      points[metric].push({ ts, value, max: slot.max[metric] ?? value });
    }
  }
  return points;
}

export function createResourceHistoryStore(options: ResourceHistoryStoreOptions = {}): ResourceHistoryStore {
  let ring: RawSample[] = [];
  let closed: HistoryBucket[] = [];
  let open: Accumulator | null = null;
  let newestTs: number | null = null;
  let firstTs: number | null = null;

  function closeOpenBucket(nowTs: number): void {
    if (!open) return;
    const bucket = finalize(open);
    open = null;
    closed.push(bucket);
    const cutoff = nowTs - BUCKET_RETENTION_MS;
    while (closed.length > 0 && closed[0]!.t < cutoff) closed.shift();
    if (options.onBucketClosed) {
      try {
        options.onBucketClosed(bucket);
      } catch (error) {
        console.warn('[resources-history] onBucketClosed failed:', error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** Closed plus open 5-minute buckets with `t >= cutoff`, ascending. */
  function bucketsSince(cutoff: number): HistoryBucket[] {
    let start = closed.length;
    while (start > 0 && closed[start - 1]!.t >= cutoff) start -= 1;
    const result = closed.slice(start);
    if (open && open.t >= cutoff) result.push(finalize(open));
    return result;
  }

  function rawSlots(cutoff: number): HistoryBucket[] {
    let start = ring.length;
    while (start > 0 && ring[start - 1]!.ts >= cutoff) start -= 1;
    const slots: HistoryBucket[] = [];
    let acc: Accumulator | null = null;
    for (let i = start; i < ring.length; i += 1) {
      const sample = ring[i]!;
      const slot = Math.floor(sample.ts / MINUTE_MS) * MINUTE_MS;
      if (!acc || acc.t !== slot) {
        if (acc) slots.push(finalize(acc));
        acc = newAccumulator(slot);
      }
      accumulate(acc, sample.values);
    }
    if (acc) slots.push(finalize(acc));
    return slots;
  }

  function hourlySlots(buckets: readonly HistoryBucket[]): HistoryBucket[] {
    const slots: HistoryBucket[] = [];
    let hour: number | null = null;
    let sum: MetricValues = {};
    let count: MetricValues = {};
    let max: MetricValues = {};
    let n = 0;
    const flush = (): void => {
      if (hour === null) return;
      const avg: MetricValues = {};
      for (const metric of HISTORY_METRICS) {
        const c = count[metric];
        if (c) avg[metric] = round2((sum[metric] ?? 0) / c);
      }
      slots.push({ t: hour, n, avg, max });
    };
    for (const bucket of buckets) {
      const slot = Math.floor(bucket.t / HOUR_MS) * HOUR_MS;
      if (slot !== hour) {
        flush();
        hour = slot;
        sum = {};
        count = {};
        max = {};
        n = 0;
      }
      n += bucket.n;
      for (const metric of HISTORY_METRICS) {
        const value = bucket.avg[metric];
        if (value === undefined) continue;
        sum[metric] = (sum[metric] ?? 0) + value;
        count[metric] = (count[metric] ?? 0) + 1;
        const bucketMax = bucket.max[metric] ?? value;
        const prev = max[metric];
        max[metric] = prev === undefined ? bucketMax : Math.max(prev, bucketMax);
      }
    }
    flush();
    return slots;
  }

  return {
    record(sample, nowMs) {
      const ts = sample.timestamp ? Date.parse(sample.timestamp) : (nowMs ?? Date.now());
      if (!Number.isFinite(ts)) return;
      if (newestTs !== null && ts < newestTs) return;
      newestTs = ts;
      if (firstTs === null) firstTs = ts;

      const values = sampleValues(sample);
      ring.push({ ts, values });
      const rawCutoff = ts - RAW_WINDOW_MS;
      while (ring.length > 0 && ring[0]!.ts < rawCutoff) ring.shift();

      const slot = Math.floor(ts / BUCKET_MS) * BUCKET_MS;
      if (open && slot > open.t) closeOpenBucket(ts);
      if (!open) open = newAccumulator(slot);
      accumulate(open, values);
    },

    loadBuckets(buckets) {
      const limit = open?.t ?? Number.POSITIVE_INFINITY;
      const merged: HistoryBucket[] = [];
      let i = 0;
      let j = 0;
      while (i < buckets.length || j < closed.length) {
        const incoming = buckets[i];
        const existing = closed[j];
        if (incoming && incoming.t >= limit) {
          i += 1;
          continue;
        }
        if (!existing || (incoming && incoming.t < existing.t)) {
          const last = merged[merged.length - 1];
          if (!last || last.t < incoming!.t) merged.push(incoming!);
          i += 1;
        } else if (!incoming || existing.t < incoming.t) {
          merged.push(existing);
          j += 1;
        } else {
          // Same slot: the bucket already in memory wins.
          merged.push(existing);
          i += 1;
          j += 1;
        }
      }
      closed = merged;
    },

    closedBuckets() {
      return closed;
    },

    series(range, nowMs) {
      const spec = RANGE_SPEC[range];
      const cutoff = nowMs - spec.windowMs;
      const slots = range === '1h'
        ? rawSlots(cutoff)
        : range === '24h'
          ? bucketsSince(cutoff)
          : hourlySlots(bucketsSince(cutoff));
      return { resolutionMs: spec.resolutionMs, points: toPoints(slots, spec.maxPoints) };
    },

    bootedAt() {
      return firstTs;
    },

    reset() {
      ring = [];
      closed = [];
      open = null;
      newestTs = null;
      firstTs = null;
    },
  };
}

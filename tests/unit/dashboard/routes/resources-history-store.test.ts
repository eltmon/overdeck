import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createHistoryPersister,
  loadPersistedBuckets,
  resourceHistoryPath,
} from '../../../../src/dashboard/server/routes/resources/history-persist.js';
import {
  createResourceHistoryStore,
  HISTORY_METRICS,
  type HistoryBucket,
} from '../../../../src/dashboard/server/routes/resources/history-store.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

describe('PAN-5847 resource history store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('series(1h) returns at most 60 one-minute points from 3,600 one-second samples', () => {
    const store = createResourceHistoryStore();
    // Start 30 s into a minute so the samples span 61 minute slots.
    const start = T0 + 30_000;
    for (let i = 0; i < 3_600; i += 1) {
      store.record({ cpuPercent: i % 100, memoryPercent: 50 }, start + i * 1_000);
    }
    const now = start + 3_599 * 1_000;

    const { resolutionMs, points } = store.series('1h', now);

    expect(resolutionMs).toBe(60_000);
    for (const metric of ['cpu', 'mem'] as const) {
      expect(points[metric].length).toBeGreaterThan(0);
      expect(points[metric].length).toBeLessThanOrEqual(60);
      for (const point of points[metric]) {
        expect(Date.parse(point.ts) % MINUTE_MS).toBe(0);
      }
    }
    expect(points.mem.every((point) => point.value === 50 && point.max === 50)).toBe(true);
    // The newest point is the minute holding the newest sample.
    expect(points.cpu.at(-1)!.ts).toBe(iso(Math.floor(now / MINUTE_MS) * MINUTE_MS));
  });

  it('series(24h) returns at most 288 five-minute points from 25 hours of samples', () => {
    const store = createResourceHistoryStore();
    const end = T0 + 25 * HOUR_MS;
    for (let ts = T0; ts <= end; ts += MINUTE_MS) {
      store.record({ cpuPercent: 10, memoryPercent: 20 }, ts);
    }

    const { resolutionMs, points } = store.series('24h', end);

    expect(resolutionMs).toBe(300_000);
    expect(points.cpu.length).toBe(288);
    expect(points.cpu.every((point) => Date.parse(point.ts) % 300_000 === 0)).toBe(true);
    expect(Date.parse(points.cpu[0]!.ts)).toBeGreaterThanOrEqual(end - DAY_MS);
  });

  it('series(7d) returns at most 168 hourly points: mean of member averages, max of member maxes', () => {
    const store = createResourceHistoryStore();
    const end = T0 + 8 * DAY_MS;
    for (let ts = T0; ts <= end; ts += MINUTE_MS) {
      // Five-minute slot k carries cpu = k % 12 for every sample, so each
      // hour's twelve buckets average 0..11 → mean 5.5.
      const k = Math.floor((ts % HOUR_MS) / 300_000);
      store.record({ cpuPercent: k, memoryPercent: 30 }, ts);
    }
    // A second store with one 95% spike inside the last complete hour.
    const spikeMinute = Math.floor(end / HOUR_MS) * HOUR_MS - 30 * MINUTE_MS;
    const spikeStore = createResourceHistoryStore();
    for (let ts = end - 3 * HOUR_MS; ts <= end; ts += MINUTE_MS) {
      spikeStore.record({ cpuPercent: 10, memoryPercent: 30 }, ts);
      if (ts === spikeMinute) spikeStore.record({ cpuPercent: 95, memoryPercent: 30 }, ts + 1_000);
    }

    const { resolutionMs, points } = store.series('7d', end);

    expect(resolutionMs).toBe(3_600_000);
    expect(points.cpu.length).toBeLessThanOrEqual(168);
    expect(points.cpu.length).toBeGreaterThan(160);
    expect(points.cpu.every((point) => Date.parse(point.ts) % HOUR_MS === 0)).toBe(true);
    const fullHour = points.cpu.at(-2)!;
    expect(fullHour.value).toBe(5.5);
    expect(fullHour.max).toBe(11);

    const spikeHour = spikeStore.series('7d', end).points.cpu.find(
      (point) => point.ts === iso(Math.floor(spikeMinute / HOUR_MS) * HOUR_MS),
    )!;
    expect(spikeHour.max).toBe(95);
    expect(spikeHour.value).toBeLessThan(20);
  });

  it('a null memoryPercent yields no mem point for its slot while cpu is present', () => {
    const store = createResourceHistoryStore();
    store.record({ cpuPercent: 40, memoryPercent: null }, T0);
    store.record({ cpuPercent: 42, memoryPercent: null }, T0 + MINUTE_MS);
    store.record({ cpuPercent: 10, memoryPercent: 60 }, T0 + 5 * MINUTE_MS);

    const { points } = store.series('24h', T0 + 5 * MINUTE_MS);

    expect(points.cpu.map((point) => point.ts)).toEqual([iso(T0), iso(T0 + 5 * MINUTE_MS)]);
    expect(points.mem.map((point) => point.ts)).toEqual([iso(T0 + 5 * MINUTE_MS)]);
    expect(points.mem.some((point) => point.value === 0)).toBe(false);
    expect(points.swap).toEqual([]);
  });

  it('drops a sample older than the newest recorded sample', () => {
    const store = createResourceHistoryStore();
    store.record({ cpuPercent: 10, memoryPercent: 20 }, T0 + 2 * MINUTE_MS);
    const before = {
      '1h': store.series('1h', T0 + 2 * MINUTE_MS),
      '24h': store.series('24h', T0 + 2 * MINUTE_MS),
    };

    store.record({ cpuPercent: 99, memoryPercent: 99 }, T0 + MINUTE_MS);
    store.record({ timestamp: iso(T0), cpuPercent: 99, memoryPercent: 99 });

    expect(store.series('1h', T0 + 2 * MINUTE_MS)).toEqual(before['1h']);
    expect(store.series('24h', T0 + 2 * MINUTE_MS)).toEqual(before['24h']);
  });

  it('calls onBucketClosed once with t, n, avg and max when a later slot starts', () => {
    const closed: HistoryBucket[] = [];
    const store = createResourceHistoryStore({ onBucketClosed: (bucket) => closed.push(bucket) });

    store.record({ cpuPercent: 10, memoryPercent: 40, runningAgents: 2 }, T0);
    store.record({ cpuPercent: 30, memoryPercent: null, runningAgents: 4 }, T0 + MINUTE_MS);
    store.record({ cpuPercent: 20, memoryPercent: 50 }, T0 + 4 * MINUTE_MS);
    expect(closed).toEqual([]);

    store.record({ cpuPercent: 5, memoryPercent: 5 }, T0 + 5 * MINUTE_MS);
    store.record({ cpuPercent: 6, memoryPercent: 6 }, T0 + 6 * MINUTE_MS);

    expect(closed).toEqual([{
      t: T0,
      n: 3,
      avg: { cpu: 20, mem: 45, agents: 3 },
      max: { cpu: 30, mem: 50, agents: 4 },
    }]);
    expect(store.closedBuckets()).toEqual(closed);
  });

  it('keeps recording when onBucketClosed throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = createResourceHistoryStore({ onBucketClosed: () => { throw new Error('disk full'); } });

    store.record({ cpuPercent: 10, memoryPercent: 20 }, T0);
    store.record({ cpuPercent: 10, memoryPercent: 20 }, T0 + 5 * MINUTE_MS);

    expect(store.closedBuckets()).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[resources-history]'), 'disk full');
    warn.mockRestore();
  });

  it('maps every sample field to its metric', () => {
    const store = createResourceHistoryStore();
    store.record({
      cpuPercent: 1,
      memoryPercent: 2,
      swapPercent: 3,
      diskPercent: 4,
      runningAgents: 5,
      dockerContainers: 6,
      psiCpuSomeAvg10: 99,
      psiCpuSomeAvg60: 7,
      costUsdPerHour: 8,
      memoryAvailableGib: 9,
      swapUsedGib: 10,
    }, T0);

    const { points } = store.series('1h', T0);

    expect(HISTORY_METRICS.map((metric) => points[metric][0]?.value)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('loadBuckets merges persisted buckets and keeps the in-memory slot', () => {
    const store = createResourceHistoryStore();
    store.record({ cpuPercent: 50, memoryPercent: 50 }, T0);
    store.record({ cpuPercent: 50, memoryPercent: 50 }, T0 + 5 * MINUTE_MS);
    expect(store.bootedAt()).toBe(T0);

    store.loadBuckets([
      { t: T0 - 10 * MINUTE_MS, n: 1, avg: { cpu: 1 }, max: { cpu: 1 } },
      { t: T0 - 5 * MINUTE_MS, n: 1, avg: { cpu: 2 }, max: { cpu: 2 } },
      { t: T0, n: 1, avg: { cpu: 3 }, max: { cpu: 3 } },
    ]);

    expect(store.closedBuckets().map((bucket) => [bucket.t, bucket.avg.cpu])).toEqual([
      [T0 - 10 * MINUTE_MS, 1],
      [T0 - 5 * MINUTE_MS, 2],
      [T0, 50],
    ]);
    expect(store.series('24h', T0 + 5 * MINUTE_MS).points.cpu.map((point) => point.value)).toEqual([1, 2, 50, 50]);
  });

  it('keeps the low of available memory in every range (PAN-7055)', () => {
    const store = createResourceHistoryStore();
    store.record({ memoryAvailableGib: 20 }, T0);
    store.record({ memoryAvailableGib: 0.7 }, T0 + 15_000);
    store.record({ cpuPercent: 5 }, T0 + 30_000);
    store.record({ memoryAvailableGib: 21.3 }, T0 + 45_000);

    for (const range of ['1h', '24h', '7d'] as const) {
      expect(store.series(range, T0 + MINUTE_MS).points.memAvailable).toEqual([
        expect.objectContaining({ value: 14, max: 21.3, min: 0.7 }),
      ]);
    }
    expect(store.series('24h', T0 + MINUTE_MS).points.cpu[0]).not.toHaveProperty('min');
  });

  it('hands out the open bucket at most once a minute (PAN-7055)', () => {
    const progress: HistoryBucket[] = [];
    const store = createResourceHistoryStore({ onBucketProgress: (bucket) => progress.push(bucket) });
    for (let ts = T0; ts < T0 + 5 * MINUTE_MS; ts += 15_000) store.record({ memoryAvailableGib: 1 }, ts);

    expect(progress.map((bucket) => [bucket.t, bucket.n])).toEqual([[T0, 5], [T0, 9], [T0, 13], [T0, 17]]);
  });

  it('a restart inside a slot continues the persisted part, whichever comes first (PAN-7055)', () => {
    const persisted: HistoryBucket = {
      t: T0, n: 3, avg: { cpu: 10, memAvailable: 1 }, max: { cpu: 90, memAvailable: 2 }, min: { memAvailable: 0.5 },
    };
    const merged = { t: T0, n: 4, avg: { cpu: 15, memAvailable: 2 }, max: { cpu: 90, memAvailable: 5 }, min: { memAvailable: 0.5 } };
    const sample = { cpuPercent: 30, memoryAvailableGib: 5 };

    for (const loadFirst of [true, false]) {
      const closed: HistoryBucket[] = [];
      const store = createResourceHistoryStore({ onBucketClosed: (bucket) => closed.push(bucket) });
      if (loadFirst) store.loadBuckets([persisted]);
      store.record(sample, T0 + 2 * MINUTE_MS);
      if (!loadFirst) store.loadBuckets([persisted]);
      store.record(sample, T0 + 5 * MINUTE_MS);
      expect(closed).toEqual([merged]);
      expect(store.closedBuckets()).toEqual([merged]);
    }
  });

  it('reset clears samples, buckets and bootedAt', () => {
    const store = createResourceHistoryStore();
    store.record({ cpuPercent: 50, memoryPercent: 50 }, T0);
    store.reset();

    expect(store.bootedAt()).toBeNull();
    expect(store.series('24h', T0).points.cpu).toEqual([]);
    store.record({ cpuPercent: 1, memoryPercent: 1 }, T0 - HOUR_MS);
    expect(store.series('1h', T0 - HOUR_MS).points.cpu).toHaveLength(1);
  });
});

describe('PAN-5847 resource history persistence', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-5847-history-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function line(bucket: Record<string, unknown>): string {
    return JSON.stringify(bucket);
  }

  it('resolves the default path under OVERDECK_HOME/metrics', () => {
    expect(resourceHistoryPath()).toMatch(/[\\/]metrics[\\/]resources-history\.jsonl$/);
  });

  it('skips bad lines, drops buckets older than 7 days, keeps the later duplicate and sorts ascending', async () => {
    const filePath = join(dir, 'history.jsonl');
    const now = T0 + 8 * DAY_MS;
    await writeFile(filePath, [
      line({ v: 1, t: now - 10 * MINUTE_MS, n: 2, avg: { cpu: 1 }, max: { cpu: 2 } }),
      '{not json',
      line({ v: 1, t: now - 8 * DAY_MS, n: 1, avg: { cpu: 9 }, max: { cpu: 9 } }),
      line({ v: 1, t: now - 20 * MINUTE_MS, n: 1, avg: { cpu: 3 }, max: { cpu: 3 } }),
      line({ v: 1, t: now - 10 * MINUTE_MS, n: 4, avg: { cpu: 5, bogus: 1 }, max: { cpu: 6 } }),
      line({ v: 2, t: now - 30 * MINUTE_MS, n: 1, avg: {}, max: {} }),
      line({ v: 1, t: 'soon', n: 1, avg: {}, max: {} }),
      '',
    ].join('\n'));

    const load = await loadPersistedBuckets(now, filePath);

    expect(load.ok).toBe(true);
    expect(load.needsCompaction).toBe(true);
    expect(load.buckets).toEqual([
      { t: now - 20 * MINUTE_MS, n: 1, avg: { cpu: 3 }, max: { cpu: 3 } },
      { t: now - 10 * MINUTE_MS, n: 4, avg: { cpu: 5 }, max: { cpu: 6 } },
    ]);
  });

  it('a clean file needs no compaction', async () => {
    const filePath = join(dir, 'history.jsonl');
    await writeFile(filePath, `${line({ v: 1, t: T0, n: 1, avg: { cpu: 1 }, max: { cpu: 1 } })}\n`);

    const load = await loadPersistedBuckets(T0, filePath);

    expect(load).toEqual({ buckets: [{ t: T0, n: 1, avg: { cpu: 1 }, max: { cpu: 1 } }], ok: true, needsCompaction: false });
  });

  it('a missing file loads as ok and empty without a warning; an unreadable path is not ok and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await loadPersistedBuckets(T0, join(dir, 'missing.jsonl'))).toEqual({ buckets: [], ok: true, needsCompaction: false });
    expect(warn).not.toHaveBeenCalled();

    const asDirectory = join(dir, 'is-a-dir.jsonl');
    await mkdir(asDirectory);
    const load = await loadPersistedBuckets(T0, asDirectory);

    expect(load.ok).toBe(false);
    expect(load.buckets).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[resources-history\]/), expect.any(String));
  });

  it('append then flush writes one JSON line per bucket, creating the directory', async () => {
    const filePath = join(dir, 'metrics', 'history.jsonl');
    const persister = createHistoryPersister(filePath);

    persister.append({ t: T0, n: 3, avg: { cpu: 20, mem: 45 }, max: { cpu: 30, mem: 50 } });
    persister.append({ t: T0 + 5 * MINUTE_MS, n: 1, avg: { cpu: 5 }, max: { cpu: 5 } });
    await persister.flush();

    const lines = (await readFile(filePath, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => [l.v, l.t])).toEqual([[1, T0], [1, T0 + 5 * MINUTE_MS]]);
    expect(lines[1]).toEqual({ v: 1, t: T0 + 5 * MINUTE_MS, n: 1, avg: { cpu: 5 }, max: { cpu: 5 } });
    expect(await loadPersistedBuckets(T0 + 10 * MINUTE_MS, filePath)).toMatchObject({ ok: true, needsCompaction: false });
  });

  it('compact rewrites the file with exactly the given buckets', async () => {
    const filePath = join(dir, 'history.jsonl');
    const persister = createHistoryPersister(filePath);
    persister.append({ t: T0, n: 1, avg: { cpu: 1 }, max: { cpu: 1 } });
    persister.append({ t: T0, n: 2, avg: { cpu: 2 }, max: { cpu: 2 } });

    persister.compact([{ t: T0, n: 2, avg: { cpu: 2 }, max: { cpu: 2 } }]);
    await persister.flush();

    expect(await readFile(filePath, 'utf8')).toBe(`${line({ v: 1, t: T0, n: 2, avg: { cpu: 2 }, max: { cpu: 2 } })}\n`);
  });

  it('a write into an unwritable directory warns with [resources-history] and flush does not throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // A regular file where the directory should be: mkdir and appendFile fail even as root.
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'x');
    const persister = createHistoryPersister(join(blocker, 'metrics', 'history.jsonl'));

    persister.append({ t: T0, n: 1, avg: { cpu: 1 }, max: { cpu: 1 } });
    persister.compact([]);
    await expect(persister.flush()).resolves.toBeUndefined();

    // The compact still ran after the failed append: the chain survives a failure.
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.every(([message]) => String(message).startsWith('[resources-history]'))).toBe(true);

  });
});

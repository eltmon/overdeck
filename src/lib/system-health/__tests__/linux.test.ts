import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildProcessTreeIndex,
  collectDescendantPids,
  createHostHealthCollector,
} from '../collector.js';
import type { InotifySample } from '../inotify.js';
import {
  createLinuxHostHealthCollector,
  INOTIFY_REFRESH_MS,
  INOTIFY_WAIT_MS,
  parseMemoryPressure,
  type LinuxCollectorAdapters,
} from '../linux.js';

const MEMINFO = [
  'MemTotal:       16777216 kB',
  'MemAvailable:    8388608 kB',
  'SwapTotal:       4194304 kB',
  'SwapFree:        2097152 kB',
  'Committed_AS:   12582912 kB',
  'CommitLimit:    16777216 kB',
].join('\n');

const QUIET_PRESSURE = [
  'some avg10=0.00 avg60=0.01 avg300=0.02 total=1000',
  'full avg10=0.00 avg60=0.00 avg300=0.00 total=10',
].join('\n');

const FIRST_CPU = [
  'cpu  100 0 100 700 100 0 0 0 0 0',
  'cpu0 50 0 50 350 50 0 0 0 0 0',
  'cpu1 50 0 50 350 50 0 0 0 0 0',
].join('\n');

const SECOND_CPU = [
  'cpu  150 0 150 800 100 0 0 0 0 0',
  'cpu0 75 0 75 400 50 0 0 0 0 0',
  'cpu1 75 0 75 400 50 0 0 0 0 0',
].join('\n');

function adapters(
  overrides: Partial<Record<string, string[]>> = {},
): LinuxCollectorAdapters {
  const fixtures: Record<string, string[]> = {
    '/proc/meminfo': [MEMINFO, MEMINFO],
    '/proc/stat': [FIRST_CPU, SECOND_CPU],
    '/proc/pressure/memory': [QUIET_PRESSURE, QUIET_PRESSURE],
    '/proc/vmstat': ['pswpin 100\npswpout 200', 'pswpin 100\npswpout 200'],
    '/proc/loadavg': ['4.00 3.00 2.00 1/100 1', '4.00 3.00 2.00 1/100 1'],
    ...overrides,
  };
  const reads = new Map<string, number>();

  return {
    async readFile(path) {
      const index = reads.get(path) ?? 0;
      reads.set(path, index + 1);
      const value = fixtures[path]?.[index];
      if (value == null) throw new Error(`No fixture for ${path} read ${index}`);
      return value;
    },
    async readPageSizeBytes() {
      return 4096;
    },
    // One minute per completed sample, however often a sample reads the clock:
    // each sample reads /proc/meminfo exactly once, after taking sampledAtMs.
    now() {
      return (reads.get('/proc/meminfo') ?? 0) * 60_000;
    },
    async sampleInotify() {
      return null;
    },
  };
}

function expectAvailable(signal: { status: string; value?: number }, value: number): void {
  expect(signal).toEqual({ status: 'available', value });
}

describe('Linux host health collector', () => {
  it('keeps historical swap occupancy diagnostic when current pressure is quiet', async () => {
    const collector = createLinuxHostHealthCollector(adapters());
    const first = await collector.sample();
    const second = await collector.sample(first);

    expectAvailable(second.swapUsedPercent, 50);
    expectAvailable(second.memoryPressureSomeAvg10, 0);
    expectAvailable(second.memoryPressureFullAvg10, 0);
    expectAvailable(second.swapActivityBytesPerMinute, 0);
    expectAvailable(second.cpuPercent, 50);
    expectAvailable(second.loadAverage1m, 4);
    expectAvailable(second.loadPerCore1m, 2);
  });

  it('exposes elevated PSI and sustained swap-counter deltas as current pressure', async () => {
    const collector = createLinuxHostHealthCollector(adapters({
      '/proc/pressure/memory': [
        QUIET_PRESSURE,
        'some avg10=2.50 avg60=1.00 avg300=0.50 total=2000\n'
          + 'full avg10=0.25 avg60=0.10 avg300=0.05 total=100',
      ],
      '/proc/vmstat': ['pswpin 100\npswpout 200', 'pswpin 300\npswpout 400'],
    }));
    const first = await collector.sample();
    const second = await collector.sample(first);

    expectAvailable(second.memoryPressureSomeAvg10, 2.5);
    expectAvailable(second.memoryPressureFullAvg10, 0.25);
    expectAvailable(second.swapActivityBytesPerMinute, 1_638_400);
  });

  it('marks missing or malformed PSI unavailable instead of reporting zero', async () => {
    const missing = createLinuxHostHealthCollector(adapters({
      '/proc/pressure/memory': [],
    }));
    const missingSample = await missing.sample();
    expect(missingSample.memoryPressureSomeAvg10.status).toBe('unavailable');
    expect(missingSample.memoryPressureFullAvg10.status).toBe('unavailable');

    expect(parseMemoryPressure('some avg10=broken avg60=0 total=1')).toEqual({});
    const malformed = createLinuxHostHealthCollector(adapters({
      '/proc/pressure/memory': [
        'some avg10=broken avg60=0 total=1\nfull avg10=-1 avg60=0 total=1',
      ],
    }));
    const malformedSample = await malformed.sample();
    expect(malformedSample.memoryPressureSomeAvg10.status).toBe('unavailable');
    expect(malformedSample.memoryPressureFullAvg10.status).toBe('unavailable');
  });

  it('handles a host with no configured swap without inventing activity', async () => {
    const noSwapMemInfo = MEMINFO
      .replace('SwapTotal:       4194304 kB', 'SwapTotal:             0 kB')
      .replace('SwapFree:        2097152 kB', 'SwapFree:              0 kB');
    const collector = createLinuxHostHealthCollector(adapters({
      '/proc/meminfo': [noSwapMemInfo, noSwapMemInfo],
    }));
    const first = await collector.sample();
    const second = await collector.sample(first);

    expectAvailable(second.swapTotalBytes, 0);
    expectAvailable(second.swapUsedBytes, 0);
    expectAvailable(second.swapUsedPercent, 0);
    expectAvailable(second.swapActivityBytesPerMinute, 0);
  });

  it('exposes inotify watch usage from the /proc scanner', async () => {
    const collector = createLinuxHostHealthCollector({
      ...adapters(),
      async sampleInotify() {
        return {
          watchesUsed: 943_718,
          watchesMax: 1_048_576,
          instancesUsed: 80,
          instancesMax: 8_192,
          topConsumers: [],
        };
      },
    });

    const sample = await collector.sample();
    expectAvailable(sample.inotifyWatchesUsed, 943_718);
    expectAvailable(sample.inotifyWatchesMax, 1_048_576);
    expectAvailable(sample.inotifyWatchesUsedPercent, 90);
  });

  it('selects Linux and unsupported collectors by platform', async () => {
    const linux = createLinuxHostHealthCollector(adapters());
    expect(createHostHealthCollector({ platform: 'linux', linux })).toBe(linux);

    const unsupported = createHostHealthCollector({ platform: 'freebsd' });
    expect(unsupported.platform).toBe('unsupported');
    expect((await unsupported.sample()).cpuPercent.status).toBe('unavailable');
  });

  it('indexes parent-child relationships once for descendant traversal', () => {
    const index = buildProcessTreeIndex([
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10 },
      { pid: 12, ppid: 10 },
      { pid: 13, ppid: 11 },
      { pid: 20, ppid: 1 },
    ]);

    expect(collectDescendantPids(10, index)).toEqual(new Set([10, 11, 12, 13]));
    expect(index.childrenByParent.get(10)).toEqual([11, 12]);
  });
});

describe('inotify cache and single-flight (PAN-6482)', () => {
  const INOTIFY: InotifySample = {
    watchesUsed: 70_000,
    watchesMax: 1_048_576,
    instancesUsed: 300,
    instancesMax: 8_192,
    topConsumers: [],
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Fixed /proc fixtures on every read, a settable clock and a controllable inotify scan. */
  function controllable() {
    let clockMs = 0;
    const pending: Array<(sample: InotifySample | null) => void> = [];
    const sampleInotify = vi.fn(() => new Promise<InotifySample | null>((resolve) => {
      pending.push(resolve);
    }));
    const fixtures: Record<string, string> = {
      '/proc/meminfo': MEMINFO,
      '/proc/stat': FIRST_CPU,
      '/proc/pressure/memory': QUIET_PRESSURE,
      '/proc/vmstat': 'pswpin 100\npswpout 200',
      '/proc/loadavg': '4.00 3.00 2.00 1/100 1',
    };
    const adapters: LinuxCollectorAdapters = {
      async readFile(path) {
        const value = fixtures[path];
        if (value == null) throw new Error(`No fixture for ${path}`);
        return value;
      },
      async readPageSizeBytes() {
        return 4096;
      },
      now: () => clockMs,
      sampleInotify,
    };
    return {
      collector: createLinuxHostHealthCollector(adapters),
      sampleInotify,
      setClock(ms: number) {
        clockMs = ms;
      },
      /** Settles the oldest pending scan. */
      finishScan(sample: InotifySample | null) {
        pending.shift()!(sample);
      },
    };
  }

  it('stamps the cache on completion so a scan slower than 60 s is cached for a full 60 s after finishing', async () => {
    const host = controllable();
    const first = host.collector.sample();
    await vi.advanceTimersByTimeAsync(INOTIFY_WAIT_MS);
    expect((await first).inotifyWatchesUsed.status).toBe('unavailable');

    // The scan started at 0 s and finishes at 90 s.
    host.setClock(90_000);
    host.finishScan(INOTIFY);
    await vi.advanceTimersByTimeAsync(0);

    host.setClock(90_000 + INOTIFY_REFRESH_MS - 1);
    const cached = await host.collector.sample();
    expectAvailable(cached.inotifyWatchesUsed, 70_000);
    expect(host.sampleInotify).toHaveBeenCalledTimes(1);

    host.setClock(90_000 + INOTIFY_REFRESH_MS);
    const refreshing = host.collector.sample();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.sampleInotify).toHaveBeenCalledTimes(2);
    host.finishScan({ ...INOTIFY, watchesUsed: 71_000 });
    expectAvailable((await refreshing).inotifyWatchesUsed, 71_000);
  });

  it('deduplicates concurrent scans and never blocks a second caller on an in-flight scan', async () => {
    const host = controllable();
    let firstDone = false;
    const first = host.collector.sample().then((sample) => {
      firstDone = true;
      return sample;
    });

    const second = await host.collector.sample();
    expect(firstDone).toBe(false);
    expect(host.sampleInotify).toHaveBeenCalledTimes(1);
    expect(second.inotifyWatchesUsed.status).toBe('unavailable');
    expectAvailable(second.memoryUsedPercent, 50);
    expectAvailable(second.loadAverage1m, 4);

    host.finishScan(INOTIFY);
    expectAvailable((await first).inotifyWatchesUsed, 70_000);
    expect(host.sampleInotify).toHaveBeenCalledTimes(1);
  });

  it('bounds the initiating sample wait to INOTIFY_WAIT_MS when the scan hangs, then caches its late result', async () => {
    const host = controllable();
    let done = false;
    const first = host.collector.sample().then((sample) => {
      done = true;
      return sample;
    });

    await vi.advanceTimersByTimeAsync(INOTIFY_WAIT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    const bounded = await first;
    expect(bounded.inotifyWatchesUsed.status).toBe('unavailable');
    expectAvailable(bounded.memoryUsedPercent, 50);
    expectAvailable(bounded.loadAverage1m, 4);

    host.setClock(20_000);
    host.finishScan(INOTIFY);
    await vi.advanceTimersByTimeAsync(0);

    host.setClock(30_000);
    const later = await host.collector.sample();
    expectAvailable(later.inotifyWatchesUsed, 70_000);
    expect(host.sampleInotify).toHaveBeenCalledTimes(1);
  });
});

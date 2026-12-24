import { readFile } from 'node:fs/promises';
import type { CpuInfo } from 'node:os';

import { describe, expect, it } from 'vitest';

import {
  computeDarwinAvailableMemoryBytes,
  createDarwinHostHealthCollector,
  parseDarwinMemoryPressure,
  parseDarwinPressureLevel,
  parseDarwinSwapUsage,
  parseDarwinVmStat,
  type DarwinCollectorAdapters,
} from '../darwin.js';
import {
  MAC_16_BUSY,
  MAC_32_FILE_CACHE,
  MAC_32_INTEL,
  MAC_48_COMFORTABLE,
  MAC_48_SWAPPING,
  MAC_READINGS,
  vmStatOutput,
} from './fixtures/mac-memory-readings.js';

const GIB = 1024 ** 3;
const PRESSURE_COLON = [
  'The system has 17179869184 (1048576 pages with a page size of 16384).',
  'System-wide memory free percentage: 50%',
].join('\n');
const PRESSURE_EQUALS = 'System-wide memory free percentage = 50%';
const VM_STAT_FIRST = [
  'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
  'Pages free:                               100.',
  'Pages inactive:                           200.',
  'Pages speculative:                         50.',
  'Pages purgeable:                           30.',
  'File-backed pages:                        220.',
  'Swapins:                                  100.',
  'Swapouts:                                 200.',
].join('\n');
const SWAP_USAGE = 'total = 4096.00M  used = 2048.00M  free = 2048.00M  (encrypted)';

function cpuInfo(idle: number, user: number, sys: number): CpuInfo[] {
  return [0, 1].map(() => ({
    model: 'fixture',
    speed: 3000,
    times: { idle, user, sys, nice: 0, irq: 100 },
  }));
}

interface AdapterOptions {
  pressure?: Array<string | Error>;
  vmStat?: Array<string | Error>;
  swap?: Array<string | Error>;
  cpu?: CpuInfo[][];
  loadAverage1m?: number;
}

function adapters(options: AdapterOptions = {}): DarwinCollectorAdapters {
  const outputs: Record<string, Array<string | Error>> = {
    memory_pressure: options.pressure ?? [PRESSURE_COLON, PRESSURE_EQUALS],
    vm_stat: options.vmStat ?? [VM_STAT_FIRST, VM_STAT_FIRST],
    sysctl: options.swap ?? [SWAP_USAGE, SWAP_USAGE],
  };
  const commandReads = new Map<string, number>();
  const cpuSnapshots = options.cpu ?? [cpuInfo(700, 100, 100), cpuInfo(800, 150, 150)];
  let cpuRead = 0;
  let now = 0;

  return {
    async execFile(command, _args, timeoutMs) {
      expect(timeoutMs).toBe(5000);
      const index = commandReads.get(command) ?? 0;
      commandReads.set(command, index + 1);
      const output = outputs[command]?.[index];
      if (output instanceof Error) throw output;
      if (output == null) throw new Error(`No ${command} fixture at ${index}`);
      return output;
    },
    cpus() {
      const value = cpuSnapshots[cpuRead++];
      if (!value) throw new Error('No CPU fixture');
      return value;
    },
    loadAverage1m() {
      return options.loadAverage1m ?? 12;
    },
    totalMemoryBytes() {
      return 16 * GIB;
    },
    now() {
      const value = now;
      now += 60_000;
      return value;
    },
  };
}

function expectAvailable(signal: { status: string; value?: number }, value: number): void {
  expect(signal).toEqual({ status: 'available', value });
}

describe('macOS host health collector', () => {
  it('keeps swap occupancy diagnostic when current memory pressure is healthy', async () => {
    const collector = createDarwinHostHealthCollector(adapters());
    const first = await collector.sample();
    const second = await collector.sample(first);

    expectAvailable(first.memoryPressureFreePercent, 50);
    expectAvailable(second.memoryPressureFreePercent, 50);
    expectAvailable(second.swapUsedPercent, 50);
    expectAvailable(second.swapActivityBytesPerMinute, 0);
    expectAvailable(second.cpuPercent, 50);
    expectAvailable(second.loadAverage1m, 12);
    expect(second.cpuPercent).not.toEqual(second.loadAverage1m);
  });

  it.each([
    ['warning', 10],
    ['critical', 5],
  ])('exposes the %s pressure-band observation', async (_band, freePercent) => {
    const collector = createDarwinHostHealthCollector(adapters({
      pressure: [`System-wide memory free percentage: ${freePercent}%`],
      vmStat: [VM_STAT_FIRST],
      swap: [SWAP_USAGE],
      cpu: [cpuInfo(700, 100, 100)],
    }));

    expectAvailable((await collector.sample()).memoryPressureFreePercent, freePercent);
  });

  it('fails closed for malformed pressure, vm_stat, and swap output', async () => {
    expect(parseDarwinMemoryPressure('memory information unavailable')).toBeNull();
    expect(parseDarwinVmStat('Pages free: 100.')).toBeNull();
    expect(parseDarwinSwapUsage('total = unknown')).toBeNull();

    const collector = createDarwinHostHealthCollector(adapters({
      pressure: ['memory information unavailable'],
      vmStat: ['Pages free: 100.'],
      swap: ['total = unknown'],
      cpu: [cpuInfo(700, 100, 100)],
    }));
    const sample = await collector.sample();

    expect(sample.memoryPressureFreePercent.status).toBe('unavailable');
    expect(sample.availableMemoryBytes.status).toBe('unavailable');
    expect(sample.swapActivityBytesPerMinute.status).toBe('unavailable');
    expect(sample.swapUsedPercent.status).toBe('unavailable');
  });

  it('reads available memory from vm_stat, whatever memory_pressure says (PAN-7076)', async () => {
    const collector = createDarwinHostHealthCollector(adapters({ pressure: [PRESSURE_COLON, new Error('command unavailable')] }));
    const first = await collector.sample();
    const second = await collector.sample(first);

    expectAvailable(first.memoryPressureFreePercent, 50);
    expect(second.memoryPressureFreePercent.status).toBe('unavailable');
    expectAvailable(first.availableMemoryBytes, 350 * 4096);
    expectAvailable(second.availableMemoryBytes, 350 * 4096);
  });

  it('leaves available and used memory unknown when vm_stat fails, instead of using memory_pressure (PAN-7076)', async () => {
    const sample = await createDarwinHostHealthCollector(adapters({ vmStat: [new Error('timed out')] })).sample();

    expectAvailable(sample.memoryPressureFreePercent, 50);
    expect([sample.availableMemoryBytes.status, sample.usedMemoryBytes.status, sample.memoryUsedPercent.status])
      .toEqual(['unavailable', 'unavailable', 'unavailable']);
  });

  it('requires consecutive CPU time snapshots instead of substituting load average', async () => {
    const collector = createDarwinHostHealthCollector(adapters({ loadAverage1m: 12 }));
    const first = await collector.sample();
    const second = await collector.sample(first);

    expect(first.cpuPercent.status).toBe('unavailable');
    expectAvailable(second.cpuPercent, 50);
    expectAvailable(second.loadPerCore1m, 6);
  });
});

describe('computeDarwinAvailableMemoryBytes (PAN-7076)', () => {
  const gib = (reading: (typeof MAC_READINGS)[number]) =>
    computeDarwinAvailableMemoryBytes(vmStatOutput(reading), reading.totalGb * GIB)! / GIB;

  it('adds free, file-backed and purgeable pages at 16 KB (Apple Silicon) and 4 KB (Intel)', () => {
    expect(computeDarwinAvailableMemoryBytes(vmStatOutput(MAC_48_COMFORTABLE), 48 * GIB))
      .toBe((9006 + 1706985 + 28256) * 16384);
    expect(computeDarwinAvailableMemoryBytes(vmStatOutput(MAC_32_INTEL), 32 * GIB))
      .toBe((2350636 + 1348187 + 181497) * 4096);
  });

  it('reads complete vm_stat output from a Mac that also prints tag-storage counters', async () => {
    const output = await readFile(new URL('./fixtures/vm-stat-48gb-m5-mac.txt', import.meta.url), 'utf-8');
    expect(output).toContain('Pages tag-storage free:');
    expect(computeDarwinAvailableMemoryBytes(output, 48 * GIB)).toBe((12687 + 405608 + 25316) * 16384);
    expect(parseDarwinVmStat(vmStatOutput(MAC_48_SWAPPING))).toEqual(parseDarwinVmStat(output));
  });

  it('matches what Activity Monitor showed on the recorded Intel Mac', () => {
    // Physical Memory 32.00 GB, Memory Used 17.39 GB.
    expect(Math.abs(gib(MAC_32_INTEL) - (32 - 17.39))).toBeLessThan(0.3);
  });

  it('counts a large file cache as available', () => {
    expect(gib(MAC_32_FILE_CACHE)).toBeCloseTo(17.4, 1);
    expect(gib(MAC_48_COMFORTABLE)).toBeCloseTo(26.6, 1);
  });

  it('does not count app memory that memory_pressure calls free', () => {
    expect(MAC_16_BUSY.freePercent! / 100 * 16).toBeCloseTo(5.9, 1);
    expect(gib(MAC_16_BUSY)).toBeCloseTo(2.1, 1);
  });

  it.each(MAC_READINGS)('$name: speculative pages are inside the file cache, and the sum leaves app, wired and compressed memory out', (reading) => {
    const { fileBacked, anonymous, active, inactive, speculative } = reading;
    expect(Math.abs(fileBacked + anonymous - (active + inactive + speculative))).toBeLessThanOrEqual(1);
    const inUseGib = (anonymous - reading.purgeable + reading.wired + reading.compressor) * reading.pageSize / GIB;
    // The rest is memory macOS reserves before vm_stat counts pages.
    expect(gib(reading) + inUseGib).toBeLessThanOrEqual(reading.totalGb);
    expect(gib(reading) + inUseGib).toBeGreaterThan(reading.totalGb - 1);
  });

  it.each([
    ['vm_stat did not answer', null, 16 * GIB],
    ['vm_stat printed nothing', '', 16 * GIB],
    ['a counter is missing', vmStatOutput(MAC_16_BUSY).replace(/^File-backed pages.*\n/m, ''), 16 * GIB],
    ['every counter is 0', vmStatOutput({ ...MAC_16_BUSY, free: 0, fileBacked: 0, purgeable: 0 }), 16 * GIB],
    ['the sum is above total memory', vmStatOutput(MAC_48_COMFORTABLE), 16 * GIB],
    ['total memory is unknown', vmStatOutput(MAC_16_BUSY), Number.NaN],
  ])('is unknown when %s', (_case, output, totalMemoryBytes) => {
    expect(computeDarwinAvailableMemoryBytes(output, totalMemoryBytes)).toBeNull();
  });
});

describe('parseDarwinPressureLevel', () => {
  it.each([
    ['1\n', 'normal'],
    ['2', 'warn'],
    ['4', 'critical'],
    ['0', null],
    ['', null],
  ])('parses %j as %s', (input, expected) => {
    expect(parseDarwinPressureLevel(input)).toBe(expected);
  });
});

import type { CpuInfo } from 'node:os';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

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

const VM_STAT_16GB_MAC_FIXTURE = fileURLToPath(new URL('./fixtures/vm-stat-16gb-mac.txt', import.meta.url));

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

  it('falls back to vm_stat memory totals when memory_pressure is unavailable', async () => {
    const collector = createDarwinHostHealthCollector(adapters({
      pressure: [new Error('command unavailable')],
      vmStat: [VM_STAT_FIRST],
      swap: [SWAP_USAGE],
      cpu: [cpuInfo(700, 100, 100)],
    }));
    const sample = await collector.sample();

    expect(sample.memoryPressureFreePercent.status).toBe('unavailable');
    expectAvailable(sample.availableMemoryBytes, 350 * 4096);
  });

  it('reports memory apps are not using beside the memory_pressure figure, which counts app pages as free (PAN-7055)', async () => {
    const vmStat = await readFile(VM_STAT_16GB_MAC_FIXTURE, 'utf-8');
    const sample = await createDarwinHostHealthCollector(adapters({ vmStat: [vmStat] })).sample();

    expectAvailable(sample.availableMemoryBytes, 8 * GIB); // memory_pressure says 50 % free
    expectAvailable(sample.unusedMemoryBytes!, 16 * GIB - (3_000_000 - 200_000 + 700_000 + 65_160) * 4096);
  });

  it('leaves unused memory unknown when vm_stat fails or lacks its fields (PAN-7055)', async () => {
    const collector = createDarwinHostHealthCollector(adapters({ vmStat: [new Error('timed out'), VM_STAT_FIRST] }));
    const failed = await collector.sample();
    const partial = await collector.sample(failed);
    expect([failed.unusedMemoryBytes?.status, partial.unusedMemoryBytes?.status]).toEqual(['unavailable', 'unavailable']);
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

describe('parseDarwinVmStat activity-monitor formula', () => {
  it('uses the Activity Monitor formula when a total is given and all its fields are present', async () => {
    const content = await readFile(VM_STAT_16GB_MAC_FIXTURE, 'utf-8');
    const totalMemoryBytes = 16 * GIB;

    const withTotal = parseDarwinVmStat(content, totalMemoryBytes);
    expect(withTotal?.availableMemoryBytes).toBe(2_576_973_824);
    expect(withTotal?.availableSource).toBe('activity-monitor');

    const withoutTotal = parseDarwinVmStat(content);
    expect(withoutTotal?.availableMemoryBytes).toBe(1_073_741_824);
    expect(withoutTotal?.availableSource).toBe('free-inactive-speculative');
  });
});

describe('computeDarwinAvailableMemoryBytes', () => {
  it('prefers the memory_pressure free percentage of total', () => {
    const result = computeDarwinAvailableMemoryBytes({
      pressureOutput: 'System-wide memory free percentage: 15%',
      vmStatOutput: VM_STAT_FIRST,
      totalMemoryBytes: 16 * GIB,
    });
    expect(result).toBe(Math.round(16 * GIB * 15 / 100));
  });

  it('falls back to vm_stat when the pressure output is null', () => {
    const result = computeDarwinAvailableMemoryBytes({
      pressureOutput: null,
      vmStatOutput: VM_STAT_FIRST,
      totalMemoryBytes: 16 * GIB,
    });
    expect(result).toBe(350 * 4096);
  });

  it('returns null when both outputs are null', () => {
    const result = computeDarwinAvailableMemoryBytes({
      pressureOutput: null,
      vmStatOutput: null,
      totalMemoryBytes: 16 * GIB,
    });
    expect(result).toBeNull();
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

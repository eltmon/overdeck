import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildCapacityForecast,
  persistStackForecastPeak,
  recordStackForecastSample,
  resetCapacityForecastForTests,
  setForecastStateFileForTests,
  type HostVitalsSnapshot,
  type ResourceStack,
} from '../../../../src/dashboard/server/routes/resources.js';

afterEach(() => {
  resetCapacityForecastForTests();
});

describe('capacity forecast resources payload', () => {
  it('persists a stopped stack peak and predicts from its last run', () => {
    useTempForecastStore();
    const running = stack('PAN-1', { status: 'running', memoryBytes: 3 * 1024 ** 3, cpuPercent: 18 });
    recordStackForecastSample([running]);
    persistStackForecastPeak(stack('PAN-1', { status: 'stopped' }));

    const forecast = buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() });

    expect(forecast.stacks[0]).toMatchObject({
      stackId: 'PAN-1',
      predictedRamBytes: 3 * 1024 ** 3,
      predictedLoad: 18,
      approximate: true,
      source: 'last-run-peak',
    });
  });

  it('reads the peaks file once: after the first buildCapacityForecast, deleting the file leaves later forecasts unchanged, and persistStackForecastPeak\'s record shows in the next forecast (PAN-6438)', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'forecast-test-')), 'peaks.json');
    writeFileSync(file, JSON.stringify({
      peaks: {
        'PAN-1': {
          stackId: 'PAN-1',
          issueId: 'PAN-1',
          composeProject: 'feature-pan-1',
          peakRamBytes: 2 * 1024 ** 3,
          peakCpuPercent: 10,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      },
    }));
    setForecastStateFileForTests(file);

    const first = buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() });
    rmSync(file);
    const second = buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() });

    expect(second.stacks[0]).toEqual(first.stacks[0]);
    expect(second.stacks[0]).toMatchObject({ predictedRamBytes: 2 * 1024 ** 3, source: 'last-run-peak' });

    persistStackForecastPeak(stack('PAN-2', { status: 'stopped', memoryBytes: 4 * 1024 ** 3 }));
    const third = buildCapacityForecast([stack('PAN-2', { status: 'stopped' })], { hostVitals: hostVitals() });
    expect(third.stacks[0]).toMatchObject({ stackId: 'PAN-2', predictedRamBytes: 4 * 1024 ** 3, source: 'last-run-peak' });
  });

  it('does not cache an unreadable peaks file: the next forecast reads it again (PAN-6438)', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'forecast-test-')), 'peaks.json');
    writeFileSync(file, '{ not json');
    setForecastStateFileForTests(file);
    const first = buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() });
    expect(first.stacks[0]?.source).not.toBe('last-run-peak');

    writeFileSync(file, JSON.stringify({
      peaks: {
        'PAN-1': {
          stackId: 'PAN-1', issueId: 'PAN-1', composeProject: 'feature-pan-1',
          peakRamBytes: 2 * 1024 ** 3, peakCpuPercent: 10, updatedAt: '2026-12-01T00:00:00.000Z',
        },
      },
    }));
    const second = buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() });

    expect(second.stacks[0]).toMatchObject({ predictedRamBytes: 2 * 1024 ** 3, source: 'last-run-peak' });
  });

  it('reads the new file after setForecastStateFileForTests points somewhere else (PAN-6438)', () => {
    useTempForecastStore();
    persistStackForecastPeak(stack('PAN-1', { status: 'stopped', memoryBytes: 3 * 1024 ** 3 }));
    expect(buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() }).stacks[0])
      .toMatchObject({ source: 'last-run-peak' });

    useTempForecastStore();
    const forecast = buildCapacityForecast([stack('PAN-1', { status: 'stopped' })], { hostVitals: hostVitals() });

    expect(forecast.stacks[0]?.source).not.toBe('last-run-peak');
  });

  it('uses the fleet median peak for stacks with no recorded history', () => {
    useTempForecastStore();
    for (const [id, memoryBytes] of [['PAN-1', 1], ['PAN-2', 3], ['PAN-3', 5]] as const) {
      persistStackForecastPeak(stack(id, { status: 'stopped', memoryBytes: memoryBytes * 1024 ** 3 }));
    }

    const forecast = buildCapacityForecast([stack('PAN-NEW', { status: 'stopped' })], { hostVitals: hostVitals() });

    expect(forecast.stacks[0]).toMatchObject({
      stackId: 'PAN-NEW',
      predictedRamBytes: 3 * 1024 ** 3,
      source: 'fleet-median',
    });
  });

  it('returns headroom from hostVitals free RAM and CPU load headroom', () => {
    const forecast = buildCapacityForecast([], {
      hostVitals: hostVitals({ availableBytes: 7 * 1024 ** 3, cpuPercent: 42 }),
    });

    expect(forecast.headroom).toEqual({
      freeRamBytes: 7 * 1024 ** 3,
      loadHeadroom: 58,
    });
  });
});

function useTempForecastStore() {
  setForecastStateFileForTests(join(mkdtempSync(join(tmpdir(), 'forecast-test-')), 'peaks.json'));
}

function stack(id: string, options: { status: 'running' | 'stopped'; memoryBytes?: number; cpuPercent?: number }): ResourceStack {
  return {
    id,
    issueId: id,
    issueTitle: `${id} stack`,
    composeProject: `feature-${id.toLowerCase()}`,
    serviceCount: 1,
    services: [{
      id: `${id}-api`,
      name: `${id.toLowerCase()}-api`,
      cpuPercent: options.cpuPercent ?? 1,
      memoryUsage: options.memoryBytes ?? 512 * 1024 ** 2,
      memoryLimit: 4 * 1024 ** 3,
      status: options.status,
    }],
    aggregates: {
      cpuPercent: options.cpuPercent ?? 1,
      memoryBytes: options.memoryBytes ?? 512 * 1024 ** 2,
      diskBytes: 0,
    },
    state: 'working',
  };
}

function hostVitals(overrides: { availableBytes?: number; cpuPercent?: number } = {}): HostVitalsSnapshot {
  return {
    stale: false,
    cpu: { percent: overrides.cpuPercent ?? 0, load: [0, 0, 0], spark: [] },
    mem: { usedBytes: 1, availableBytes: overrides.availableBytes ?? 1, swapUsedBytes: 0, swapTotalBytes: 0 },
    disk: { usedBytes: 0, freeBytes: 0, reclaimableBytes: 0 },
    docker: { containers: 0, running: 0, stacks: 0, networks: 0, networkPool: { used: 0, total: 31 }, stale: false },
    agents: { live: 0, working: 0, blocked: 0, idle: 0, finished: 0, burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 0 },
  };
}

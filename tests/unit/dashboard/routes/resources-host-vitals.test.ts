import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildHostVitalsSnapshot,
  resetHostVitalsForTests,
} from '../../../../src/dashboard/server/routes/resources.js';

const NOW_MS = Date.parse('2026-07-07T12:00:00.000Z');

afterEach(() => {
  resetHostVitalsForTests();
  vi.useRealTimers();
});

describe('host vitals resources payload', () => {
  it('returns the expected hostVitals field groups', () => {
    const snapshot = buildHostVitalsSnapshot({
      nowMs: NOW_MS,
      hostMetrics: hostMetrics({
        cpuPercent: 42.4,
        usedMemoryBytes: 8,
        availableMemoryBytes: 4,
        swapUsedBytes: 1,
        swapTotalBytes: 2,
      }),
      loadAverage: [1.1, 2.2, 3.3],
      disk: {
        usedBytes: 100,
        freeBytes: 50,
      },
      containers: [
        container('a', 'running', 'pan'),
        container('b', 'stopped', 'pan'),
        container('c', 'running', 'other'),
      ],
      networkCount: 7,
      agents: [
        agent('agent-working', 'working'),
        agent('agent-done', 'done'),
      ],
      agentFleet: {
        burnUsdPerHour: 1.5,
        totalUsd: 4.2,
      },
    });

    expect(snapshot).toMatchObject({
      cpu: {
        percent: 42.4,
        load: [1.1, 2.2, 3.3],
      },
      mem: {
        usedBytes: 8,
        availableBytes: 4,
        swapUsedBytes: 1,
      },
      disk: {
        usedBytes: 100,
        freeBytes: 50,
        reclaimableBytes: 0,
      },
      docker: {
        containers: 3,
        running: 2,
        stacks: 2,
        networks: 7,
        networkPool: { used: 7, total: 31 },
      },
      agents: {
        live: 2,
        working: 1,
        finished: 1,
        burnUsdPerHour: 1.5,
      },
    });
    expect(snapshot.cpu.spark).toHaveLength(1);
  });

  it('breaks live agents down into working/blocked/idle/finished, folding unknown into idle (PAN-5843)', () => {
    const snapshot = buildHostVitalsSnapshot({
      nowMs: NOW_MS,
      agents: [
        agent('a1', 'working'),
        agent('a2', 'working'),
        agent('a3', 'blocked'),
        agent('a4', 'idle'),
        agent('a5', 'unknown'),
        agent('a6', 'done'),
        agent('a7', 'done'),
        agent('a8', 'done'),
        agent('a9', 'exited'),
      ],
    });

    expect(snapshot.agents).toMatchObject({ live: 8, working: 2, blocked: 1, idle: 2, finished: 3 });
  });

  it('rounds each load-average entry to 2 decimals, and nulls a non-finite one (PAN-5843)', () => {
    const rounded = buildHostVitalsSnapshot({ nowMs: NOW_MS, loadAverage: [4.031, 9.85, 13.5] });
    expect(rounded.cpu.load).toEqual([4.03, 9.85, 13.5]);

    const partial = buildHostVitalsSnapshot({ nowMs: NOW_MS, loadAverage: [NaN, 1, 2] });
    expect(partial.cpu.load).toEqual([null, 1, 2]);
  });

  it('preserves unavailable accepted metrics instead of fabricating measured zeroes', () => {
    const snapshot = buildHostVitalsSnapshot({
      nowMs: NOW_MS,
      hostMetrics: hostMetrics({
        cpuPercent: null,
        usedMemoryBytes: null,
        availableMemoryBytes: null,
        swapUsedBytes: null,
        swapTotalBytes: null,
      }),
      loadAverage: [NaN, NaN, NaN],
    });

    expect(snapshot.cpu).toMatchObject({
      percent: null,
      load: [null, null, null],
      spark: [],
    });
    expect(snapshot.mem).toEqual({
      usedBytes: null,
      availableBytes: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
    });
  });

  it('marks stale when docker counts fail and preserves the last cached counts', () => {
    buildHostVitalsSnapshot({
      nowMs: NOW_MS,
      hostMetrics: hostMetrics(),
      containers: [
        container('a', 'running', 'pan'),
        container('b', 'stopped', 'pan'),
      ],
      networkCount: 3,
    });

    const stale = buildHostVitalsSnapshot({
      nowMs: NOW_MS + 5_000,
      hostMetrics: hostMetrics(),
      dockerStale: true,
      containers: [],
      networkCount: 0,
    });

    expect(stale.stale).toBe(true);
    expect(stale.docker).toMatchObject({
      containers: 2,
      running: 1,
      stacks: 1,
      networks: 3,
      stale: true,
    });
  });

  it('caps cpu.spark at 30 points after 35 collector ticks', async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 35; i += 1) {
      buildHostVitalsSnapshot({
        nowMs: NOW_MS + i * 5_000,
        hostMetrics: hostMetrics({ cpuPercent: i }),
      });
      await vi.advanceTimersByTimeAsync(5_000);
    }

    const snapshot = buildHostVitalsSnapshot({
      nowMs: NOW_MS + 35 * 5_000,
      hostMetrics: hostMetrics({ cpuPercent: 35 }),
    });

    expect(snapshot.cpu.spark).toHaveLength(30);
    expect(snapshot.cpu.spark[0]).toBe(6);
    expect(snapshot.cpu.spark.at(-1)).toBe(35);
  });
});

function hostMetrics(overrides: Record<string, number | null> = {}) {
  return {
    cpuPercent: 0,
    loadAverage1m: 0,
    loadPerCore1m: 0,
    totalMemoryBytes: 0,
    usedMemoryBytes: 0,
    availableMemoryBytes: 0,
    memoryUsedPercent: 0,
    memoryPressureSomeAvg10: 0,
    memoryPressureFullAvg10: 0,
    memoryPressureFreePercent: null,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapUsedPercent: 0,
    swapActivityBytesPerMinute: 0,
    committedMemoryBytes: 0,
    commitLimitBytes: 0,
    virtualCommitmentPercent: 0,
    ...overrides,
  };
}

function container(id: string, status: string, project: string) {
  return {
    id,
    status,
    labels: {
      'com.docker.compose.project': project,
    },
  };
}

function agent(id: string, state: 'working' | 'blocked' | 'idle' | 'done' | 'exited' | 'unknown') {
  return { id, state };
}

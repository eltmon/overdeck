import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StoredEvent } from '../../../../src/dashboard/server/event-store.js';
import {
  buildResourceHistoryResponse,
  flushResourceHistoryForTests,
  getResourceHistoryEffect,
  recordHostMemorySample,
  recordResourceHistorySample,
  resetResourceHistorySamples,
  resolveAnnotationTarget,
  startResourceHistory,
} from '../../../../src/dashboard/server/routes/resources/history.js';
import { unavailableHostSample } from '../../../../src/lib/system-health/collector.js';
import { available, unavailable, type HostMetricSample } from '../../../../src/lib/system-health/types.js';
import { EventStoreService } from '../../../../src/dashboard/server/services/domain-services.js';

function activityEvent(
  sequence: number,
  timestamp: string,
  payload: Record<string, unknown>,
): StoredEvent {
  return {
    sequence,
    type: 'activity.entry',
    timestamp,
    payload,
  };
}

function resourceEvent(sequence: number, timestamp: string, message: string): StoredEvent {
  return activityEvent(sequence, timestamp, {
    message,
    details: { category: 'resources', targetKind: 'host-process', targetId: 'host' },
  });
}

async function readJsonBody(response: { body: unknown }): Promise<Record<string, unknown>> {
  const raw = response.body as { body: Uint8Array } | null;
  const text = raw?.body ? new TextDecoder().decode(raw.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('PAN-2464 resources history', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T12:00:00Z'));
    resetResourceHistorySamples();
  });

  afterEach(() => {
    resetResourceHistorySamples();
    vi.useRealTimers();
  });

  it('returns cpu and mem series capped at 288 points with startedAt marking coverage', () => {
    for (let i = 0; i < 300; i += 1) {
      recordResourceHistorySample({
        timestamp: new Date(Date.now() + i * 60_000).toISOString(),
        cpuPercent: i % 100,
        memoryPercent: 40 + (i % 20),
      });
    }

    const response = buildResourceHistoryResponse('24h', [], Date.parse('2026-07-07T17:00:00Z'));

    expect(response.startedAt).toBe('2026-07-07T12:00:00.000Z');
    expect(response.endsAt).toBe('2026-07-07T17:00:00.000Z');
    expect(response.cpu.length).toBe(60);
    expect(response.mem.length).toBe(60);
    expect(response.cpu[0]).toEqual({ ts: '2026-07-07T12:00:00.000Z', value: 2, max: 4 });
  });

  it('returns resource annotations inside 24h, oldest first, and excludes non-resource or old events', () => {
    const events = [
      activityEvent(1, '2026-07-07T11:50:00.000Z', {
        message: 'Load 45 spike - vitest workers',
        details: {
          category: 'resources',
          targetKind: 'host-process',
          targetId: 'agent-pan-2341-test',
        },
      }),
      activityEvent(2, '2026-07-07T11:45:00.000Z', {
        message: 'Review started',
        details: {
          category: 'pipeline',
          targetKind: 'issue',
          targetId: 'PAN-1',
        },
      }),
      activityEvent(3, '2026-07-06T11:59:59.000Z', {
        message: 'Old reclaim',
        details: {
          category: 'resources',
          targetKind: 'stack',
          targetId: 'MIN-854',
        },
      }),
      activityEvent(4, '2026-07-07T11:40:00.000Z', {
        message: 'Stack stopped',
        details: JSON.stringify({
          category: 'resources',
          targetKind: 'stack',
          targetId: 'MIN-860',
        }),
      }),
    ];

    const response = buildResourceHistoryResponse('24h', events, Date.now(), () => null);

    expect(response.annotations).toEqual([
      {
        ts: '2026-07-07T11:40:00.000Z',
        label: 'Stack stopped',
        targetKind: 'stack',
        targetId: 'MIN-860',
        target: { issueId: 'MIN-860', agentId: null, conversationName: null, processLabel: null, pids: [] },
      },
      {
        ts: '2026-07-07T11:50:00.000Z',
        label: 'Load 45 spike - vitest workers',
        targetKind: 'host-process',
        targetId: 'agent-pan-2341-test',
        target: { issueId: null, agentId: null, conversationName: null, processLabel: null, pids: [] },
      },
    ]);
  });

  it('preserves only the trailing 24h after 30 fake-timer hours of accumulation', () => {
    for (let i = 0; i <= 30 * 12; i += 1) {
      recordResourceHistorySample({
        cpuPercent: i % 100,
        memoryPercent: 50,
      });
      vi.advanceTimersByTime(5 * 60_000);
    }

    const response = buildResourceHistoryResponse('24h', [], Date.now());

    expect(response.cpu).toHaveLength(288);
    expect(response.mem).toHaveLength(288);
    expect(response.startedAt).toBe('2026-07-07T18:05:00.000Z');
    expect(response.cpu[0]?.ts).toBe('2026-07-07T18:05:00.000Z');
    expect(response.cpu.at(-1)?.ts).toBe('2026-07-08T18:00:00.000Z');
  });
});

describe('PAN-5847 resources history ranges', () => {
  const NOW = Date.parse('2026-12-03T12:00:00Z');
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    resetResourceHistorySamples();
  });

  afterEach(() => {
    resetResourceHistorySamples();
    vi.useRealTimers();
  });

  function recordEveryMinute(fromMs: number, toMs: number): void {
    for (let ts = fromMs; ts <= toMs; ts += 60_000) {
      recordResourceHistorySample({
        timestamp: new Date(ts).toISOString(),
        cpuPercent: 20,
        memoryPercent: 50,
        swapPercent: 5,
        runningAgents: 3,
        costUsdPerHour: 1.25,
      });
    }
  }

  it('7d answers range, hourly resolution and the ten-key series', () => {
    recordEveryMinute(NOW - 3 * 24 * HOUR, NOW);

    const response = buildResourceHistoryResponse('7d', [], NOW);

    expect(response.range).toBe('7d');
    expect(response.resolutionMs).toBe(3_600_000);
    expect(Object.keys(response.series).sort()).toEqual(
      ['agents', 'containers', 'cost', 'cpu', 'cpuPsi', 'disk', 'mem', 'memAvailable', 'swap', 'swapUsed'],
    );
    expect(response.series.cpu.length).toBeLessThanOrEqual(168);
    expect(response.series.cpu.length).toBeGreaterThan(70);
    expect(response.series.cost[0]?.value).toBe(1.25);
    expect(response.series.disk).toEqual([]);
    expect(response.bootedAt).toBe(new Date(NOW - 3 * 24 * HOUR).toISOString());
  });

  it('1h answers one-minute resolution; 24h keeps top-level cpu, mem and cpuPsi aliases', () => {
    for (let ts = NOW - 2 * HOUR; ts <= NOW; ts += 60_000) {
      recordResourceHistorySample({
        timestamp: new Date(ts).toISOString(),
        cpuPercent: 20,
        memoryPercent: 50,
        psiCpuSomeAvg60: 7,
      });
    }

    const hour = buildResourceHistoryResponse('1h', [], NOW);
    const day = buildResourceHistoryResponse('24h', [], NOW);

    expect(hour.range).toBe('1h');
    expect(hour.resolutionMs).toBe(60_000);
    expect(hour.series.cpu.length).toBeLessThanOrEqual(60);
    expect(day.resolutionMs).toBe(300_000);
    expect(day.cpu).toEqual(day.series.cpu);
    expect(day.mem).toEqual(day.series.mem);
    expect(day.cpuPsi).toEqual(day.series.cpuPsi);
    expect(day.cpuPsi.length).toBeGreaterThan(0);
  });

  it('a 3-day-old annotation is in the 7d response and not in the 24h response', () => {
    const events = [
      resourceEvent(1, new Date(NOW - 3 * 24 * HOUR).toISOString(), 'Old spike'),
      resourceEvent(2, new Date(NOW - HOUR).toISOString(), 'Recent spike'),
    ];

    expect(buildResourceHistoryResponse('7d', events, NOW).annotations.map((a) => a.label))
      .toEqual(['Old spike', 'Recent spike']);
    expect(buildResourceHistoryResponse('24h', events, NOW).annotations.map((a) => a.label))
      .toEqual(['Recent spike']);
  });

  it('the route answers 400 for an unknown range and queries annotations bounded by the range', async () => {
    const queryByTypeSince = vi.fn((_type: string, _since: number, _options?: unknown) => Effect.succeed([
      resourceEvent(1, new Date(NOW - 3 * 24 * HOUR).toISOString(), 'Old spike'),
    ]));
    const layer = Layer.succeed(EventStoreService, { queryByTypeSince } as never);
    const run = (range: string) => Effect.runPromise(Effect.provide(getResourceHistoryEffect(range), layer));

    const bad = await run('2d');
    expect(bad.status).toBe(400);
    expect(await readJsonBody(bad)).toEqual({ error: 'range must be 1h, 24h or 7d' });
    expect(queryByTypeSince).not.toHaveBeenCalled();

    const week = await run('7d');
    expect(week.status).toBe(200);
    const body = await readJsonBody(week);
    expect(body['range']).toBe('7d');
    expect((body['annotations'] as unknown[])).toHaveLength(1);
    expect(queryByTypeSince).toHaveBeenCalledWith('activity.entry', NOW - 7 * 24 * HOUR, {
      limit: 500,
      payloadEquals: { path: '$.details.category', value: 'resources' },
    });
  });
});

describe('PAN-5847 annotation targets', () => {
  const noConversation = () => null;

  it('a spike attributed to agent-min-1169 resolves issue MIN-1169', () => {
    const target = resolveAnnotationTarget({
      category: 'resources',
      targetKind: 'host-process',
      targetId: 'java',
      attributedAgentId: 'agent-min-1169',
      processGroups: [{ label: 'java', pids: [501] }],
    }, noConversation);

    expect(target).toEqual({
      issueId: 'MIN-1169',
      agentId: 'agent-min-1169',
      conversationName: null,
      processLabel: 'java',
      pids: [501],
    });
  });

  it('a runaway conversation target resolves the agent and the conversation name, no issue', () => {
    const target = resolveAnnotationTarget({
      category: 'resources',
      targetKind: 'runaway-process',
      targetId: 'conv-20261128-8041',
      pgid: 4242,
    }, noConversation);

    expect(target).toEqual({
      issueId: null,
      agentId: 'conv-20261128-8041',
      conversationName: '20261128-8041',
      processLabel: null,
      pids: [4242],
    });
  });

  it('prefers the stored conversation name and looks each one up once per response', () => {
    const lookup = vi.fn((agentId: string) => (agentId === 'conv-20261128-8041' ? 'release-notes' : null));
    const event = (sequence: number) => activityEvent(sequence, new Date(Date.now() - 1000 * sequence).toISOString(), {
      message: 'Runaway',
      details: { category: 'resources', targetKind: 'runaway-process', targetId: 'conv-20261128-8041' },
    });

    const response = buildResourceHistoryResponse('24h', [event(1), event(2)], Date.now(), lookup);

    expect(response.annotations.map((a) => a.target.conversationName)).toEqual(['release-notes', 'release-notes']);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('an unattributed spike keeps issue, agent and conversation null and carries the top group pids', () => {
    const target = resolveAnnotationTarget({
      category: 'resources',
      targetKind: 'host-process',
      targetId: 'chrome-headless',
      processGroups: [
        { label: 'chrome-headless', pids: [11, 12, 'x'] },
        { label: 'bash', pids: [99] },
      ],
    }, noConversation);

    expect(target).toEqual({
      issueId: null,
      agentId: null,
      conversationName: null,
      processLabel: 'chrome-headless',
      pids: [11, 12],
    });
  });

  it('an agent id with a slot suffix still yields its issue', () => {
    expect(resolveAnnotationTarget({
      targetKind: 'host-process',
      targetId: 'host',
      attributedAgentId: 'agent-pan-5448-slot-1',
    }, noConversation).issueId).toBe('PAN-5448');
  });

  it('an attributed issue id wins, and a non-agent runaway owner is not an agent', () => {
    expect(resolveAnnotationTarget({
      targetKind: 'host-process',
      targetId: 'host',
      attributedAgentId: 'agent-pan-1',
      attributedIssueId: 'MIN-7',
    }, noConversation).issueId).toBe('MIN-7');
    expect(resolveAnnotationTarget({
      targetKind: 'runaway-process',
      targetId: 'chrome headless',
    }, noConversation)).toMatchObject({ agentId: null, issueId: null });
  });
});

const GIB = 1024 ** 3;

/** A 48 GiB Mac where `memory_pressure` calls 88 % free and Activity Monitor's sum leaves `unused`. */
function darwinSample(unused: number | null): HostMetricSample {
  return {
    ...unavailableHostSample('darwin', 0, 'not in this test'),
    totalMemoryBytes: available(48 * GIB),
    availableMemoryBytes: available(0.88 * 48 * GIB),
    unusedMemoryBytes: unused === null ? unavailable('vm_stat timed out') : available(unused),
    swapTotalBytes: available(8 * GIB),
    swapUsedBytes: available(6 * GIB),
  };
}

describe('PAN-7055 host memory samples', () => {
  const NOW = Date.UTC(2026, 11, 23, 16, 0);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetResourceHistorySamples();
  });
  afterEach(() => {
    resetResourceHistorySamples();
    vi.useRealTimers();
  });
  const series = () => buildResourceHistoryResponse('1h', [], NOW).series;

  it('on macOS counts app memory as used, not the memory_pressure figure', () => {
    recordHostMemorySample(darwinSample(12 * GIB));
    expect(series().mem[0]?.value).toBe(75);
    expect(series().memAvailable[0]).toMatchObject({ value: 12, min: 12 });
    expect(series().swapUsed[0]?.value).toBe(6);
  });

  it('on macOS leaves memory out when vm_stat did not answer, and keeps swap', () => {
    recordHostMemorySample(darwinSample(null));
    expect(series().mem).toEqual([]);
    expect(series().memAvailable).toEqual([]);
    expect(series().swap[0]?.value).toBe(75);
  });

  it('on Linux reads MemAvailable, and a host without swap has no swap percentage', () => {
    recordHostMemorySample({
      ...unavailableHostSample('linux', 0, 'not in this test'),
      totalMemoryBytes: available(64 * GIB),
      availableMemoryBytes: available(16 * GIB),
      swapTotalBytes: available(0),
      swapUsedBytes: available(0),
    });
    expect(series().mem[0]?.value).toBe(75);
    expect(series().memAvailable[0]?.value).toBe(16);
    expect(series().swap).toEqual([]);
  });

  it('records nothing when nothing could be read', () => {
    recordHostMemorySample(unavailableHostSample('darwin', 0, 'timed out'));
    expect(buildResourceHistoryResponse('1h', [], NOW).bootedAt).toBeNull();
  });
});

describe('PAN-5847 resources history persistence', () => {
  let home: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    // Real file I/O: real timers, never the real home.
    vi.useRealTimers();
    resetResourceHistorySamples();
    home = await mkdtemp(join(tmpdir(), 'pan-5847-history-home-'));
    originalHome = process.env['OVERDECK_HOME'];
    process.env['OVERDECK_HOME'] = home;
  });

  afterEach(async () => {
    await flushResourceHistoryForTests();
    resetResourceHistorySamples();
    if (originalHome === undefined) delete process.env['OVERDECK_HOME'];
    else process.env['OVERDECK_HOME'] = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it('startResourceHistory loads persisted buckets into the next 24h response and persists new ones', async () => {
    const now = Date.now();
    const slot = Math.floor((now - 60 * 60 * 1000) / 300_000) * 300_000;
    const filePath = join(home, 'metrics', 'resources-history.jsonl');
    await mkdir(join(home, 'metrics'), { recursive: true });
    await writeFile(filePath, [
      JSON.stringify({ v: 1, t: slot - 300_000, n: 100, avg: { cpu: 11, mem: 41 }, max: { cpu: 21, mem: 42 } }),
      JSON.stringify({ v: 1, t: slot, n: 100, avg: { cpu: 12, mem: 43 }, max: { cpu: 22, mem: 44 } }),
      '',
    ].join('\n'));

    await startResourceHistory();
    const response = buildResourceHistoryResponse('24h', [], now);

    expect(response.series.cpu).toEqual([
      { ts: new Date(slot - 300_000).toISOString(), value: 11, max: 21 },
      { ts: new Date(slot).toISOString(), value: 12, max: 22 },
    ]);
    expect(response.mem.map((point) => point.value)).toEqual([41, 43]);

    // Closing a live bucket appends it to the same file.
    const liveSlot = Math.floor(now / 300_000) * 300_000;
    recordResourceHistorySample({ timestamp: new Date(liveSlot).toISOString(), cpuPercent: 30, memoryPercent: 60 });
    recordResourceHistorySample({ timestamp: new Date(liveSlot + 300_000).toISOString(), cpuPercent: 30, memoryPercent: 60 });
    await flushResourceHistoryForTests();

    const lines = (await readFile(filePath, 'utf8')).split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2]!)).toEqual({ v: 1, t: liveSlot, n: 1, avg: { cpu: 30, mem: 60 }, max: { cpu: 30, mem: 60 } });
  });

  it('writes host memory to disk before its slot closes (PAN-7055)', async () => {
    await startResourceHistory();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const slot = Date.UTC(2026, 11, 23, 16, 50);
      vi.setSystemTime(slot);
      recordHostMemorySample(darwinSample(8 * GIB));
      vi.setSystemTime(slot + 60_000);
      recordHostMemorySample(darwinSample(0.7 * GIB));
      await flushResourceHistoryForTests();

      const lines = (await readFile(join(home, 'metrics', 'resources-history.jsonl'), 'utf8')).split('\n').filter(Boolean);
      expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([{
        v: 1,
        t: slot,
        n: 2,
        avg: { mem: 90.94, swap: 75, memAvailable: 4.35, swapUsed: 6 },
        max: { mem: 98.54, swap: 75, memAvailable: 8, swapUsed: 6 },
        min: { memAvailable: 0.7 },
      }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('compacts at load only when the load dropped or deduped lines', async () => {
    const now = Date.now();
    const slot = Math.floor((now - 60 * 60 * 1000) / 300_000) * 300_000;
    const filePath = join(home, 'metrics', 'resources-history.jsonl');
    await mkdir(join(home, 'metrics'), { recursive: true });
    await writeFile(filePath, [
      JSON.stringify({ v: 1, t: slot, n: 1, avg: { cpu: 1 }, max: { cpu: 1 } }),
      'garbage',
      JSON.stringify({ v: 1, t: slot, n: 2, avg: { cpu: 2 }, max: { cpu: 2 } }),
      '',
    ].join('\n'));

    await startResourceHistory();
    await flushResourceHistoryForTests();

    expect(await readFile(filePath, 'utf8')).toBe(
      `${JSON.stringify({ v: 1, t: slot, n: 2, avg: { cpu: 2 }, max: { cpu: 2 } })}\n`,
    );
  });

  it('without startResourceHistory, closed buckets never touch disk', async () => {
    recordResourceHistorySample({ timestamp: new Date(0).toISOString(), cpuPercent: 1, memoryPercent: 1 });
    recordResourceHistorySample({ timestamp: new Date(600_000).toISOString(), cpuPercent: 1, memoryPercent: 1 });
    await flushResourceHistoryForTests();

    await expect(readFile(join(home, 'metrics', 'resources-history.jsonl'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('PAN-4311 CPU PSI history', () => {
  const NOW = Date.parse('2026-09-28T12:00:00Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    resetResourceHistorySamples();
  });

  afterEach(() => {
    resetResourceHistorySamples();
    vi.useRealTimers();
  });

  it('carries CPU PSI some avg60 as the cpuPsi series', () => {
    recordResourceHistorySample({ cpuPercent: 30, memoryPercent: 50, psiCpuSomeAvg10: 12, psiCpuSomeAvg60: 40 });

    const response = buildResourceHistoryResponse('24h', [], NOW);

    expect(response.cpuPsi).toEqual([{ ts: '2026-09-28T12:00:00.000Z', value: 40, max: 40 }]);
    expect(response.cpu).toEqual([{ ts: '2026-09-28T12:00:00.000Z', value: 30, max: 30 }]);
    expect(response.mem).toEqual([{ ts: '2026-09-28T12:00:00.000Z', value: 50, max: 50 }]);
  });

  it('returns an empty cpuPsi series when PSI was never available', () => {
    recordResourceHistorySample({ cpuPercent: 30, memoryPercent: 50, psiCpuSomeAvg10: null, psiCpuSomeAvg60: null });
    recordResourceHistorySample({ cpuPercent: 20, memoryPercent: 50 });

    const response = buildResourceHistoryResponse('24h', [], NOW);

    expect(response.cpuPsi).toEqual([]);
    expect(response.cpu).toEqual([{ ts: '2026-09-28T12:00:00.000Z', value: 25, max: 30 }]);
  });

  it('averages only the samples that carry PSI within a bucket', () => {
    recordResourceHistorySample({ cpuPercent: 10, memoryPercent: 50, psiCpuSomeAvg60: 20 });
    recordResourceHistorySample({ cpuPercent: 10, memoryPercent: 50, psiCpuSomeAvg60: null });
    recordResourceHistorySample({ cpuPercent: 10, memoryPercent: 50, psiCpuSomeAvg60: 60 });

    expect(buildResourceHistoryResponse('24h', [], NOW).cpuPsi).toEqual([{ ts: '2026-09-28T12:00:00.000Z', value: 40, max: 60 }]);
  });
});

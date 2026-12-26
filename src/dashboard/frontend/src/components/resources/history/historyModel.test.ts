import { describe, expect, it } from 'vitest';

import {
  clusterMarkers,
  DEFAULT_VISIBLE,
  findGaps,
  formatTick,
  formatValue,
  type HistoryPoint,
  nearestPoint,
  niceMax,
  normalizeHistory,
  segments,
  SERIES,
  timeTicks,
} from './historyModel';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-03T00:00:00.000Z'); // a Thursday

function point(t: number, value = 10, max = value): HistoryPoint {
  return { ts: new Date(t).toISOString(), value, max };
}

function every5Min(from: number, to: number): HistoryPoint[] {
  const points: HistoryPoint[] = [];
  for (let t = from; t <= to; t += 5 * MIN) points.push(point(t));
  return points;
}

describe('historyModel', () => {
  it('normalizes the pre-PAN-5847 shape into cpu and mem series with empty others and default targets', () => {
    const history = normalizeHistory({
      startedAt: '2026-12-03T00:00:00.000Z',
      cpu: [{ ts: '2026-12-03T00:00:00.000Z', value: 12 }],
      mem: [{ ts: '2026-12-03T00:00:00.000Z', value: 40 }],
      annotations: [{ ts: '2026-12-03T00:01:00.000Z', label: 'Load spike', targetKind: 'host-process', targetId: 'host' }],
    }, '24h', T0 + HOUR);

    expect(history.series.cpu).toEqual([{ ts: '2026-12-03T00:00:00.000Z', value: 12, max: 12 }]);
    expect(history.series.mem).toEqual([{ ts: '2026-12-03T00:00:00.000Z', value: 40, max: 40 }]);
    for (const metric of ['swap', 'disk', 'agents', 'containers', 'cpuPsi', 'cost', 'memAvailable', 'swapUsed'] as const) {
      expect(history.series[metric]).toEqual([]);
    }
    expect(history.annotations[0]!.target).toEqual({
      issueId: null, agentId: null, conversationName: null, processLabel: null, pids: [],
    });
    expect(history.resolutionMs).toBe(300_000);
    expect(history.bootedAt).toBeNull();
    expect(history.endsAt).toBe(new Date(T0 + HOUR).toISOString());
  });

  it('keeps the low of available memory and formats it in GiB (PAN-7055)', () => {
    const ts = '2026-12-03T00:00:00.000Z';
    const history = normalizeHistory({ series: { memAvailable: [{ ts, value: 9.5, max: 12, min: 0.7 }] } }, '24h', T0);
    expect(history.series.memAvailable).toEqual([{ ts, value: 9.5, max: 12, min: 0.7 }]);
    expect(formatValue('memAvailable', 0.7)).toBe('0.7 GiB');
  });

  it('prefers the new series object and keeps targets and max', () => {
    const history = normalizeHistory({
      range: '7d',
      resolutionMs: 3_600_000,
      startedAt: '2026-12-01T00:00:00.000Z',
      endsAt: '2026-12-03T00:00:00.000Z',
      bootedAt: '2026-12-02T00:00:00.000Z',
      series: { cpu: [{ ts: '2026-12-02T00:00:00.000Z', value: 5, max: 90 }], cost: [{ ts: '2026-12-02T00:00:00.000Z', value: 1.2, max: 1.2 }] },
      cpu: [{ ts: 'ignored', value: 1 }],
      mem: [],
      annotations: [
        { ts: '2026-12-02T05:00:00.000Z', label: 'B', targetKind: 'x', targetId: 'y', target: { issueId: 'PAN-1', agentId: 'agent-pan-1', conversationName: null, processLabel: 'java', pids: [3, 'x'] } },
        { ts: '2026-12-02T01:00:00.000Z', label: 'A', targetKind: 'x', targetId: 'y' },
      ],
    }, '7d');

    expect(history.series.cpu).toEqual([{ ts: '2026-12-02T00:00:00.000Z', value: 5, max: 90 }]);
    expect(history.series.cost).toHaveLength(1);
    expect(history.bootedAt).toBe('2026-12-02T00:00:00.000Z');
    expect(history.annotations.map((a) => a.label)).toEqual(['A', 'B']);
    expect(history.annotations[1]!.target).toEqual({ issueId: 'PAN-1', agentId: 'agent-pan-1', conversationName: null, processLabel: 'java', pids: [3] });
  });

  it('splits a series at a 40-minute hole and labels the gap', () => {
    const points = [...every5Min(T0, T0 + 30 * MIN), ...every5Min(T0 + 70 * MIN, T0 + 90 * MIN)];
    const base = normalizeHistory({ startedAt: '', cpu: points, mem: [], annotations: [] }, '24h', T0 + 90 * MIN);

    expect(segments(points, 300_000)).toHaveLength(2);

    const gaps = findGaps(base, DEFAULT_VISIBLE, T0, T0 + 90 * MIN);
    expect(gaps).toEqual([{ start: T0 + 35 * MIN, end: T0 + 70 * MIN, label: 'No data 00:35–01:10 UTC' }]);

    const restarted = findGaps({ ...base, bootedAt: new Date(T0 + 71 * MIN).toISOString() }, DEFAULT_VISIBLE, T0, T0 + 90 * MIN);
    expect(restarted).toHaveLength(1);
    expect(restarted[0]!.label).toBe('No data: the dashboard restarted at 01:11');
  });

  it('labels a leading gap and ignores series that are hidden', () => {
    const history = normalizeHistory({
      startedAt: '',
      cpu: every5Min(T0 + 2 * HOUR, T0 + 3 * HOUR),
      mem: [],
      series: { cpu: every5Min(T0 + 2 * HOUR, T0 + 3 * HOUR), swap: every5Min(T0, T0 + 3 * HOUR) },
      annotations: [],
    }, '24h');

    expect(findGaps(history, new Set(['cpu']), T0, T0 + 3 * HOUR)).toEqual([
      { start: T0, end: T0 + 2 * HOUR, label: 'No data before 02:00' },
    ]);
    expect(findGaps(history, new Set(['cpu', 'swap']), T0, T0 + 3 * HOUR)).toEqual([]);
  });

  it('clusters markers within 16 px and numbers them oldest first', () => {
    const annotations = [0, 10, 40].map((x, i) => ({
      ts: new Date(T0 + x * MIN).toISOString(),
      label: `A${i + 1}`,
      targetKind: 'host-process',
      targetId: 'host',
    }));
    const xOf = (t: number) => (t - T0) / MIN;

    const clusters = clusterMarkers([...annotations].reverse(), xOf);

    expect(clusters.map((c) => c.numbers)).toEqual([[1, 2], [3]]);
    expect(clusters.map((c) => c.x)).toEqual([0, 40]);

    const inGap = clusterMarkers(annotations, xOf, 16, [{ start: T0 + 30 * MIN, end: T0 + 50 * MIN, label: '' }]);
    expect(inGap.map((c) => c.inGap)).toEqual([false, true]);
  });

  it('formats ticks in UTC and values by unit', () => {
    expect(formatTick('24h', T0 + 13 * HOUR + 5 * MIN)).toBe('13:05');
    expect(formatTick('1h', T0 + 9 * MIN)).toBe('00:09');
    expect(formatTick('7d', T0 + 13 * HOUR)).toBe('Thu 3');

    const series = (id: string) => SERIES.find((s) => s.id === id)!;
    expect(formatValue(series('cpu'), 12.46)).toBe('12.5%');
    expect(formatValue(series('agents'), 7.2)).toBe('7');
    expect(formatValue('cost', 1.234)).toBe('$1.23/h');
    expect(formatValue('cpu', null)).toBe('no data');
  });

  it('places ticks on step multiples, doubled when narrow', () => {
    expect(timeTicks('24h', T0 + MIN, T0 + 12 * HOUR, false)).toEqual([3, 6, 9, 12].map((h) => T0 + h * HOUR));
    expect(timeTicks('24h', T0 + MIN, T0 + 12 * HOUR, true)).toEqual([6, 12].map((h) => T0 + h * HOUR));
  });

  it('rounds axis maxima up and never below the floor', () => {
    expect(niceMax(3, 10)).toBe(10);
    expect(niceMax(13, 10)).toBe(20);
    expect(niceMax(41, 10)).toBe(50);
    expect(niceMax(61, 10)).toBe(100);
    expect(niceMax(0.4, 1)).toBe(1);
    expect(niceMax(2.6, 1)).toBe(5);
  });

  it('finds the nearest point within two resolutions', () => {
    const points = every5Min(T0, T0 + 30 * MIN);

    expect(nearestPoint(points, T0 + 7 * MIN, 300_000)?.ts).toBe(new Date(T0 + 5 * MIN).toISOString());
    expect(nearestPoint(points, T0 + 45 * MIN, 300_000)).toBeNull();
    expect(nearestPoint([], T0, 300_000)).toBeNull();
  });
});

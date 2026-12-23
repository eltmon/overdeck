/**
 * PAN-5847: the pure model behind the Resources history chart: series
 * definitions, ranges, response normalization, time ticks, gaps, marker
 * clusters and value formatting. No React; every time is UTC.
 */
import type { DisplayCurrency } from '@overdeck/contracts';
import { formatCost } from '../../../lib/displayCurrency';
import type {
  ResourceHistoryAnnotation,
  ResourceHistoryAnnotationTarget,
  ResourceHistoryMetric,
  ResourceHistoryRange,
} from '../../../types';

export type SeriesId = 'cpu' | 'mem' | 'swap' | 'disk' | 'memAvailable' | 'swapUsed' | 'agents' | 'containers' | 'cost';
export type SeriesPanel = 'pct' | 'gib' | 'cnt' | 'usd';

export interface SeriesDef {
  id: SeriesId;
  label: string;
  unit: '%' | 'GiB' | '' | '$/h';
  panel: SeriesPanel;
  /** CSS custom property name, e.g. `--info`. */
  color: string;
  /** SVG stroke-dasharray; empty for a solid line. */
  dash: string;
}

export const SERIES: readonly SeriesDef[] = [
  { id: 'cpu', label: 'CPU', unit: '%', panel: 'pct', color: '--info', dash: '' },
  { id: 'mem', label: 'Memory used', unit: '%', panel: 'pct', color: '--foreground', dash: '' },
  { id: 'swap', label: 'Swap used', unit: '%', panel: 'pct', color: '--body-foreground', dash: '6 4' },
  { id: 'disk', label: 'Disk used', unit: '%', panel: 'pct', color: '--muted-foreground', dash: '1.5 3.5' },
  { id: 'memAvailable', label: 'Memory available', unit: 'GiB', panel: 'gib', color: '--foreground', dash: '' },
  { id: 'swapUsed', label: 'Swap used', unit: 'GiB', panel: 'gib', color: '--body-foreground', dash: '6 4' },
  { id: 'agents', label: 'Running agents', unit: '', panel: 'cnt', color: '--foreground', dash: '' },
  { id: 'containers', label: 'Docker containers', unit: '', panel: 'cnt', color: '--muted-foreground', dash: '6 4' },
  { id: 'cost', label: 'Cost', unit: '$/h', panel: 'usd', color: '--signal-cost', dash: '' },
];

export const DEFAULT_VISIBLE: ReadonlySet<SeriesId> = new Set<SeriesId>(['cpu', 'mem']);

export const RANGES = {
  '1h': { ms: 3_600_000, title: 'Last hour', tickStepMs: 900_000, resolutionMs: 60_000, refreshMs: 15_000 },
  '24h': { ms: 86_400_000, title: 'Last 24h', tickStepMs: 10_800_000, resolutionMs: 300_000, refreshMs: 60_000 },
  '7d': { ms: 604_800_000, title: 'Last 7 days', tickStepMs: 86_400_000, resolutionMs: 3_600_000, refreshMs: 300_000 },
} as const;

export const HISTORY_METRICS: readonly ResourceHistoryMetric[] = [
  'cpu', 'mem', 'swap', 'disk', 'agents', 'containers', 'cpuPsi', 'cost', 'memAvailable', 'swapUsed',
];

export interface HistoryPoint {
  ts: string;
  value: number;
  max: number;
  /** Smallest sample in the slot; only on `memAvailable` points. */
  min?: number;
}

export interface HistoryAnnotation extends ResourceHistoryAnnotation {
  target: ResourceHistoryAnnotationTarget;
}

/** The strict shape the chart and section read; every field is present. */
export interface NormalizedHistory {
  range: ResourceHistoryRange;
  resolutionMs: number;
  startedAt: string;
  endsAt: string;
  bootedAt: string | null;
  series: Record<ResourceHistoryMetric, HistoryPoint[]>;
  /** Oldest first, so marker numbers are chronological. */
  annotations: HistoryAnnotation[];
}

export interface HistoryGap {
  start: number;
  end: number;
  label: string;
}

export interface MarkerCluster {
  x: number;
  /** 1-based, chronological annotation numbers. */
  numbers: number[];
  inGap: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function toPoints(value: unknown): HistoryPoint[] {
  if (!Array.isArray(value)) return [];
  const points: HistoryPoint[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const { ts, value: v, max, min } = record;
    if (typeof ts !== 'string' || typeof v !== 'number' || !Number.isFinite(v)) continue;
    points.push({
      ts,
      value: v,
      max: typeof max === 'number' && Number.isFinite(max) ? max : v,
      ...(typeof min === 'number' && Number.isFinite(min) ? { min } : {}),
    });
  }
  return points;
}

function emptyTarget(): ResourceHistoryAnnotationTarget {
  return { issueId: null, agentId: null, conversationName: null, processLabel: null, pids: [] };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function toTarget(value: unknown): ResourceHistoryAnnotationTarget {
  const record = asRecord(value);
  if (!record) return emptyTarget();
  return {
    issueId: stringOrNull(record['issueId']),
    agentId: stringOrNull(record['agentId']),
    conversationName: stringOrNull(record['conversationName']),
    processLabel: stringOrNull(record['processLabel']),
    pids: Array.isArray(record['pids'])
      ? record['pids'].filter((pid): pid is number => typeof pid === 'number' && Number.isFinite(pid))
      : [],
  };
}

function toAnnotations(value: unknown): HistoryAnnotation[] {
  if (!Array.isArray(value)) return [];
  const annotations: HistoryAnnotation[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const { ts, label, targetKind, targetId } = record;
    if (typeof ts !== 'string' || !Number.isFinite(Date.parse(ts))) continue;
    annotations.push({
      ts,
      label: typeof label === 'string' ? label : '',
      targetKind: typeof targetKind === 'string' ? targetKind : '',
      targetId: typeof targetId === 'string' ? targetId : '',
      target: toTarget(record['target']),
    });
  }
  // Stable sort: equal timestamps keep the server's order.
  return annotations.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/**
 * Normalize a history response. Tolerates the pre-PAN-5847 shape
 * `{ startedAt, cpu, mem, annotations }`: missing series are empty, a point's
 * `max` defaults to its value, and a missing annotation target has null ids.
 */
export function normalizeHistory(
  raw: unknown,
  range: ResourceHistoryRange,
  nowMs: number = Date.now(),
): NormalizedHistory {
  const record = asRecord(raw) ?? {};
  const rawSeries = asRecord(record['series']) ?? {};
  const series = {} as Record<ResourceHistoryMetric, HistoryPoint[]>;
  for (const metric of HISTORY_METRICS) series[metric] = toPoints(rawSeries[metric]);
  for (const metric of ['cpu', 'mem', 'cpuPsi'] as const) {
    if (rawSeries[metric] === undefined) series[metric] = toPoints(record[metric]);
  }

  const endsAt = typeof record['endsAt'] === 'string' ? record['endsAt'] : new Date(nowMs).toISOString();
  const resolutionMs = typeof record['resolutionMs'] === 'number' && record['resolutionMs'] > 0
    ? record['resolutionMs']
    : RANGES[range].resolutionMs;

  return {
    range,
    resolutionMs,
    startedAt: typeof record['startedAt'] === 'string' ? record['startedAt'] : endsAt,
    endsAt,
    bootedAt: typeof record['bootedAt'] === 'string' ? record['bootedAt'] : null,
    series,
    annotations: toAnnotations(record['annotations']),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** `HH:MM`, UTC. */
export function formatHHMM(t: number): string {
  const d = new Date(t);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** `Ddd D`, UTC, e.g. `Thu 3`. */
export function formatDay(t: number): string {
  const d = new Date(t);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}`;
}

/** Tick label: `HH:MM` for 1h and 24h, `Ddd D` for 7d. */
export function formatTick(range: ResourceHistoryRange, t: number): string {
  return range === '7d' ? formatDay(t) : formatHHMM(t);
}

/** Multiples of the range's tick step (doubled when narrow) inside [t0, t1]. */
export function timeTicks(range: ResourceHistoryRange, t0: number, t1: number, narrow: boolean): number[] {
  const step = RANGES[range].tickStepMs * (narrow ? 2 : 1);
  const ticks: number[] = [];
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) ticks.push(t);
  return ticks;
}

/** A round axis maximum at or above `n`, never below `floor`. */
export function niceMax(n: number, floor: number): number {
  if (!(n > floor)) return floor;
  const p = 10 ** Math.floor(Math.log10(n));
  const m = Math.ceil(n / p);
  return (m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

/** Split a series into runs; a run ends where the next point is more than 2 × resolution later. */
export function segments(points: readonly HistoryPoint[], resolutionMs: number): HistoryPoint[][] {
  const runs: HistoryPoint[][] = [];
  let run: HistoryPoint[] = [];
  let prev: number | null = null;
  for (const point of points) {
    const t = Date.parse(point.ts);
    if (prev !== null && t - prev > 2 * resolutionMs) {
      runs.push(run);
      run = [];
    }
    run.push(point);
    prev = t;
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/**
 * Stretches with no point in any visible series: a leading gap when the first
 * point is more than 2 × resolution after `t0`, and every inner gap wider than
 * 2 × resolution. An inner gap that ends within one resolution of `bootedAt`
 * is a dashboard restart.
 */
export function findGaps(
  history: NormalizedHistory,
  visible: ReadonlySet<SeriesId>,
  t0: number,
  t1: number,
): HistoryGap[] {
  const res = history.resolutionMs;
  const times = new Set<number>();
  for (const id of visible) {
    for (const point of history.series[id]) {
      const t = Date.parse(point.ts);
      if (t >= t0 && t <= t1) times.add(t);
    }
  }
  if (times.size === 0) return [];
  const sorted = [...times].sort((a, b) => a - b);
  const bootedAt = history.bootedAt ? Date.parse(history.bootedAt) : null;

  const gaps: HistoryGap[] = [];
  const first = sorted[0]!;
  if (first - t0 > 2 * res) {
    gaps.push({ start: t0, end: first, label: `No data before ${formatHHMM(first)}` });
  }
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const next = sorted[i]!;
    if (next - prev <= 2 * res) continue;
    const start = prev + res;
    const restarted = bootedAt !== null && Math.abs(next - bootedAt) <= res;
    gaps.push({
      start,
      end: next,
      label: restarted
        ? `No data: the dashboard restarted at ${formatHHMM(bootedAt)}`
        : `No data ${formatHHMM(start)}–${formatHHMM(next)} UTC`,
    });
  }
  return gaps;
}

/**
 * Number annotations 1..N oldest first and merge consecutive ones whose x is
 * within `minPx` of their cluster's first x.
 */
export function clusterMarkers(
  annotations: readonly ResourceHistoryAnnotation[],
  xOf: (t: number) => number,
  minPx = 16,
  gaps: readonly HistoryGap[] = [],
): MarkerCluster[] {
  const ordered = annotations
    .map((annotation, index) => ({ t: Date.parse(annotation.ts), index }))
    .sort((a, b) => a.t - b.t || a.index - b.index);
  const clusters: MarkerCluster[] = [];
  let current: (MarkerCluster & { t: number }) | null = null;
  ordered.forEach(({ t }, i) => {
    const x = xOf(t);
    if (current && Math.abs(x - current.x) <= minPx) {
      current.numbers.push(i + 1);
      return;
    }
    current = { x, numbers: [i + 1], inGap: gaps.some((gap) => t > gap.start && t < gap.end), t };
    clusters.push(current);
  });
  return clusters.map(({ x, numbers, inGap }) => ({ x, numbers, inGap }));
}

/** The point nearest `t`, if it lies within 2 × resolution. */
export function nearestPoint(points: readonly HistoryPoint[], t: number, resolutionMs: number): HistoryPoint | null {
  let best: HistoryPoint | null = null;
  let bestDistance = Infinity;
  for (const point of points) {
    const distance = Math.abs(Date.parse(point.ts) - t);
    if (distance < bestDistance) {
      best = point;
      bestDistance = distance;
    }
  }
  return best && bestDistance <= 2 * resolutionMs ? best : null;
}

/** `12.5%`, `3.2 GiB`, `7`, `$1.23/h`, or `no data`. */
export function formatValue(series: SeriesDef | SeriesId, v: number | null, display?: DisplayCurrency): string {
  if (v === null || !Number.isFinite(v)) return 'no data';
  const def = typeof series === 'string' ? SERIES.find((s) => s.id === series) : series;
  if (def?.unit === '%') return `${v.toFixed(1)}%`;
  if (def?.unit === 'GiB') return `${v.toFixed(1)} GiB`;
  if (def?.unit === '$/h') return `${formatCost(v, undefined, display)}/h`;
  return String(Math.round(v));
}

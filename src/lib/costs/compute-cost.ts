/**
 * Compute cost derivation and attribution (PAN-5841).
 *
 * Dollars are derived on every read from the compute event log (compute-events.ts), the Fly price table
 * (compute-pricing.ts) and `now`; nothing stores a figure, so a config price override applies to history at once.
 * Every function here except readComputeCostSnapshot is pure and takes `now` as a parameter.
 *
 * Each machine's whole cost goes to one bucket: the first issue assigned to it, else CONVERSATIONS for a linked
 * machine (`overdeck-machine-*`), else UNATTRIBUTED. Figures are estimates: Fly has no billing API for Machines.
 */

import { loadConfigSync } from '../config.js';
import { NO_ISSUE_BUCKETS } from './attribution.js';
import {
  readComputeEvents,
  type ComputeEvent,
  type ComputeGuest,
  type ComputeLifecycleKind,
  type ComputeProvider,
} from './compute-events.js';
import { priceFlyGuest, resolveFlyPricing, type FlyPriceTable } from './compute-pricing.js';

export type ComputeState = 'running' | 'stopped' | 'destroyed';

export interface ComputeMachineSummary {
  provider: ComputeProvider;
  appName: string;
  machineId: string;
  machineName: string | null;
  region: string | null;
  guest: ComputeGuest | null;
  state: ComputeState;
  firstEventAt: number;
  lastStateEventAt: number;
  destroyedAt: number | null;
  /** The first 'assigned' event's issue. */
  issueId: string | null;
}

export interface ComputeMachineCost extends ComputeMachineSummary {
  bucket: string;
  runningSeconds: number;
  stoppedSeconds: number;
  mtdRunningSeconds: number;
  mtdStoppedSeconds: number;
  hourlyRunningUsd: number | null;
  costUsd: number | null;
  monthToDateUsd: number | null;
  priced: boolean;
  unpricedReason: string | null;
  regionPriced: boolean;
}

export interface ComputeCostSnapshot {
  estimate: true;
  generatedAt: string;
  pricing: {
    checkedOn: string;
    source: string;
    baseRegion: string;
    secondsPerMonth: number;
    overridden: boolean;
    warnings: string[];
  };
  machines: ComputeMachineCost[];
  totals: {
    runningMachines: number;
    hourlyRunningUsd: number;
    costUsd: number;
    monthToDateUsd: number;
    unpricedMachines: number;
  };
}

const STATE_OF: Record<ComputeLifecycleKind, ComputeState> = {
  created: 'running',
  started: 'running',
  stopped: 'stopped',
  suspended: 'stopped',
  destroyed: 'destroyed',
};

interface Segment {
  state: 'running' | 'stopped';
  start: number;
  end: number;
}

interface MachineTimeline {
  summary: ComputeMachineSummary;
  segments: Segment[];
}

function byTsThenId(a: ComputeEvent, b: ComputeEvent): number {
  return a.ts - b.ts || a.id - b.id;
}

function groupByMachine(events: ComputeEvent[]): ComputeEvent[][] {
  const groups = new Map<string, ComputeEvent[]>();
  for (const event of events) {
    const key = `${event.provider}\u0000${event.machineId}`;
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  return [...groups.values()].map((group) => group.sort(byTsThenId));
}

function newest<T>(events: ComputeEvent[], pick: (event: ComputeEvent) => T | null): T | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const value = pick(events[i]!);
    if (value !== null) return value;
  }
  return null;
}

function buildTimeline(events: ComputeEvent[], now: number): MachineTimeline | null {
  const stateEvents: Array<{ kind: ComputeLifecycleKind; ts: number }> = [];
  for (const event of events) {
    if (event.kind === 'assigned') continue;
    stateEvents.push({ kind: event.kind, ts: event.ts });
    if (event.kind === 'destroyed') break;
  }
  const last = stateEvents.at(-1);
  if (!last) return null;

  const segments: Segment[] = [];
  for (let i = 0; i < stateEvents.length; i += 1) {
    const current = stateEvents[i]!;
    const state = STATE_OF[current.kind];
    if (state === 'destroyed') break;
    const end = stateEvents[i + 1]?.ts ?? now;
    segments.push({ state, start: current.ts, end });
  }

  const first = events[0]!;
  return {
    summary: {
      provider: first.provider,
      appName: newest(events, (e) => e.appName) ?? first.appName,
      machineId: first.machineId,
      machineName: newest(events, (e) => e.machineName),
      region: newest(events, (e) => e.region),
      guest: newest(events, (e) => e.guest),
      state: STATE_OF[last.kind],
      firstEventAt: first.ts,
      lastStateEventAt: last.ts,
      destroyedAt: last.kind === 'destroyed' ? last.ts : null,
      issueId: events.find((e) => e.kind === 'assigned' && e.issueId !== null)?.issueId ?? null,
    },
    segments,
  };
}

function timelines(events: ComputeEvent[], now: number): MachineTimeline[] {
  const result: MachineTimeline[] = [];
  for (const group of groupByMachine(events)) {
    const timeline = buildTimeline(group, now);
    if (timeline) result.push(timeline);
  }
  return result;
}

/** One summary per machine that has at least one lifecycle event; machines with only owner events are omitted. */
export function summarizeComputeMachines(events: ComputeEvent[], now: number): ComputeMachineSummary[] {
  return timelines(events, now).map((t) => t.summary);
}

function bucketFor(summary: ComputeMachineSummary): string {
  if (summary.issueId) return summary.issueId;
  if (summary.machineName?.startsWith('overdeck-machine-')) return NO_ISSUE_BUCKETS.conversations;
  return NO_ISSUE_BUCKETS.unattributed;
}

function seconds(segments: Segment[], state: Segment['state'], from: number, to: number): number {
  let ms = 0;
  for (const segment of segments) {
    if (segment.state !== state) continue;
    const start = Math.max(segment.start, from);
    const end = Math.min(segment.end, to);
    if (end > start) ms += end - start;
  }
  return ms / 1000;
}

/** Price every machine's running and stopped time, all-time and month to date (from 00:00 UTC on day 1). */
export function deriveComputeCosts(events: ComputeEvent[], table: FlyPriceTable, now: number): ComputeMachineCost[] {
  const date = new Date(now);
  const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);

  return timelines(events, now).map(({ summary, segments }) => {
    const runningSeconds = seconds(segments, 'running', -Infinity, Infinity);
    const stoppedSeconds = seconds(segments, 'stopped', -Infinity, Infinity);
    const mtdRunningSeconds = seconds(segments, 'running', monthStart, now);
    const mtdStoppedSeconds = seconds(segments, 'stopped', monthStart, now);
    const price = priceFlyGuest(summary.guest, summary.region, table);
    const base = { ...summary, bucket: bucketFor(summary), runningSeconds, stoppedSeconds, mtdRunningSeconds, mtdStoppedSeconds };

    if (price.ok) {
      return {
        ...base,
        hourlyRunningUsd: price.runningUsdPerSecond * 3600,
        costUsd: runningSeconds * price.runningUsdPerSecond + stoppedSeconds * price.stoppedUsdPerSecond,
        monthToDateUsd: mtdRunningSeconds * price.runningUsdPerSecond + mtdStoppedSeconds * price.stoppedUsdPerSecond,
        priced: true,
        unpricedReason: null,
        regionPriced: price.regionPriced,
      };
    }
    if (runningSeconds > 0) {
      return {
        ...base,
        hourlyRunningUsd: null,
        costUsd: null,
        monthToDateUsd: null,
        priced: false,
        unpricedReason: price.reason,
        regionPriced: false,
      };
    }
    return {
      ...base,
      hourlyRunningUsd: null,
      costUsd: stoppedSeconds * price.stoppedUsdPerSecond,
      monthToDateUsd: mtdStoppedSeconds * price.stoppedUsdPerSecond,
      priced: true,
      unpricedReason: null,
      regionPriced: false,
    };
  });
}

/**
 * Sum each bucket's priced cost. Unpriced machines and machines that cost nothing (such as one seen only as
 * destroyed) add nothing, so they never create an empty by-issue row.
 */
export function computeCostByBucket(machines: ComputeMachineCost[]): Record<string, number> {
  const byBucket: Record<string, number> = {};
  for (const machine of machines) {
    if (machine.costUsd === null || machine.costUsd === 0) continue;
    byBucket[machine.bucket] = (byBucket[machine.bucket] ?? 0) + machine.costUsd;
  }
  return byBucket;
}

/**
 * Give each issue row its bucket's compute cost (0 when none), then append a row for each bucket that has compute
 * cost but no issue row. `totalCost` is left alone: it keeps meaning token cost.
 */
export function attachComputeCost<T extends { issueId: string; totalCost: number }>(
  issues: T[],
  byBucket: Record<string, number>,
  emptyRow: (issueId: string) => T,
): Array<T & { computeCost: number }> {
  const seen = new Set<string>();
  const result: Array<T & { computeCost: number }> = issues.map((issue) => {
    const key = issue.issueId.toUpperCase();
    seen.add(key);
    return { ...issue, computeCost: byBucket[key] ?? 0 };
  });
  for (const [bucket, computeCost] of Object.entries(byBucket)) {
    if (seen.has(bucket)) continue;
    result.push({ ...emptyRow(bucket), computeCost });
  }
  return result;
}

/** Read the compute event log and config, and price every machine. Makes no Fly API call. */
export function readComputeCostSnapshot(now: number): ComputeCostSnapshot {
  const resolved = resolveFlyPricing(loadConfigSync().remote?.fly?.pricing);
  const { table } = resolved;
  const machines = deriveComputeCosts(readComputeEvents(), table, now);

  let runningMachines = 0;
  let hourlyRunningUsd = 0;
  let costUsd = 0;
  let monthToDateUsd = 0;
  let unpricedMachines = 0;
  for (const machine of machines) {
    if (machine.state === 'running') {
      runningMachines += 1;
      if (machine.priced && machine.hourlyRunningUsd !== null) hourlyRunningUsd += machine.hourlyRunningUsd;
    }
    if (machine.costUsd !== null) costUsd += machine.costUsd;
    if (machine.monthToDateUsd !== null) monthToDateUsd += machine.monthToDateUsd;
    if (!machine.priced) unpricedMachines += 1;
  }

  return {
    estimate: true,
    generatedAt: new Date(now).toISOString(),
    pricing: {
      checkedOn: table.checkedOn,
      source: table.source,
      baseRegion: table.baseRegion,
      secondsPerMonth: table.secondsPerMonth,
      overridden: resolved.overridden,
      warnings: resolved.warnings,
    },
    machines,
    totals: { runningMachines, hourlyRunningUsd, costUsd, monthToDateUsd, unpricedMachines },
  };
}

import { describe, expect, it } from 'vitest';

import { attachComputeCost, computeCostByBucket, deriveComputeCosts, summarizeComputeMachines } from '../compute-cost.js';
import type { ComputeEvent, ComputeEventKind, ComputeGuest } from '../compute-events.js';
import { FLY_PRICE_TABLE } from '../compute-pricing.js';

const SHARED_2X = { cpuKind: 'shared', cpus: 2, memoryMb: 2048 };
const SECONDS_PER_MONTH = 2_592_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

let nextId = 1;
function ev(kind: ComputeEventKind, ts: number, overrides: Partial<ComputeEvent> = {}): ComputeEvent {
  const id = nextId;
  nextId += 1;
  return {
    id,
    provider: 'fly-machine',
    appName: 'app',
    machineId: 'm-1',
    machineName: 'pan-pan-9-vm',
    kind,
    region: 'iad',
    guest: kind === 'assigned' ? null : (SHARED_2X as ComputeGuest),
    issueId: null,
    source: 'action',
    ts,
    recordedAt: ts,
    ...overrides,
  };
}

describe('deriveComputeCosts', () => {
  it('sums running and stopped time up to the destroy and prices both', () => {
    const events = [ev('created', T0), ev('stopped', T0 + HOUR), ev('destroyed', T0 + 2 * HOUR)];

    const [machine] = deriveComputeCosts(events, FLY_PRICE_TABLE, T0 + 10 * HOUR);

    expect(machine).toMatchObject({
      runningSeconds: 3600,
      stoppedSeconds: 3600,
      state: 'destroyed',
      destroyedAt: T0 + 2 * HOUR,
      priced: true,
      regionPriced: true,
    });
    const expected = (3600 * 13.39) / SECONDS_PER_MONTH + (3600 * 8 * 0.15) / SECONDS_PER_MONTH;
    expect(Math.abs(machine!.costUsd! - expected)).toBeLessThan(1e-9);
    expect(machine!.hourlyRunningUsd).toBeCloseTo((13.39 / SECONDS_PER_MONTH) * 3600, 12);
  });

  it('ends an open running segment at now', () => {
    const [machine] = deriveComputeCosts([ev('created', T0)], FLY_PRICE_TABLE, T0 + 2 * HOUR);

    expect(machine).toMatchObject({ state: 'running', runningSeconds: 7200, stoppedSeconds: 0 });
  });

  it('counts month-to-date time only from 00:00 UTC on day 1', () => {
    const start = Date.UTC(2026, 10, 28, 0, 0, 0);
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);

    const [machine] = deriveComputeCosts([ev('created', start)], FLY_PRICE_TABLE, now);

    expect(machine!.runningSeconds).toBe((now - start) / 1000);
    expect(machine!.mtdRunningSeconds).toBe((now - Date.UTC(2026, 11, 1)) / 1000);
    expect(machine!.monthToDateUsd).toBeCloseTo((machine!.mtdRunningSeconds * 13.39) / SECONDS_PER_MONTH, 9);
  });

  it('charges the first assigned issue, else CONVERSATIONS for linked machines, else UNATTRIBUTED', () => {
    const owned = deriveComputeCosts(
      [
        ev('created', T0),
        ev('assigned', T0 + 1, { issueId: 'PAN-1' }),
        ev('assigned', T0 + 2, { issueId: 'PAN-2' }),
      ],
      FLY_PRICE_TABLE,
      T0 + HOUR,
    );
    expect(owned[0]).toMatchObject({ issueId: 'PAN-1', bucket: 'PAN-1' });

    const linked = deriveComputeCosts(
      [ev('created', T0, { machineId: 'm-2', machineName: 'overdeck-machine-ab12cd34' })],
      FLY_PRICE_TABLE,
      T0 + HOUR,
    );
    expect(linked[0]!.bucket).toBe('CONVERSATIONS');

    const legacy = deriveComputeCosts([ev('created', T0, { machineId: 'm-3' })], FLY_PRICE_TABLE, T0 + HOUR);
    expect(legacy[0]!.bucket).toBe('UNATTRIBUTED');
  });

  it('leaves a guest with no price row unpriced when it ran', () => {
    const guest = { cpuKind: 'shared', cpus: 4, memoryMb: 1024 };
    const [machine] = deriveComputeCosts([ev('created', T0, { guest })], FLY_PRICE_TABLE, T0 + HOUR);

    expect(machine).toMatchObject({ costUsd: null, monthToDateUsd: null, hourlyRunningUsd: null, priced: false });
    expect(machine!.unpricedReason).toContain('shared-cpu-4x');
  });

  it('prices stopped-only time even without a guest', () => {
    const [machine] = deriveComputeCosts([ev('stopped', T0, { guest: null })], FLY_PRICE_TABLE, T0 + HOUR);

    expect(machine).toMatchObject({ priced: true, runningSeconds: 0, stoppedSeconds: 3600 });
    expect(machine!.costUsd).toBeCloseTo((3600 * 8 * 0.15) / SECONDS_PER_MONTH, 12);
  });
});

describe('summarizeComputeMachines', () => {
  it('omits machines with only owner events and keeps the newest non-null details', () => {
    const summaries = summarizeComputeMachines(
      [
        ev('assigned', T0, { machineId: 'owner-only', issueId: 'PAN-3' }),
        ev('created', T0, { region: null, guest: null }),
        ev('stopped', T0 + HOUR, { region: 'fra', guest: null, machineName: null }),
      ],
      T0 + 2 * HOUR,
    );

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      machineId: 'm-1',
      state: 'stopped',
      region: 'fra',
      machineName: 'pan-pan-9-vm',
      guest: null,
      firstEventAt: T0,
      lastStateEventAt: T0 + HOUR,
    });
  });
});

describe('computeCostByBucket and attachComputeCost', () => {
  it('sums priced costs per bucket and skips unpriced machines', () => {
    const machines = deriveComputeCosts(
      [
        ev('created', T0, { machineId: 'a', issueId: null }),
        ev('assigned', T0, { machineId: 'a', issueId: 'PAN-1' }),
        ev('created', T0, { machineId: 'b', guest: { cpuKind: 'shared', cpus: 4, memoryMb: 1024 } }),
      ],
      FLY_PRICE_TABLE,
      T0 + HOUR,
    );

    expect(Object.keys(computeCostByBucket(machines))).toEqual(['PAN-1']);
  });

  it('adds no bucket for a machine that cost nothing', () => {
    const machines = deriveComputeCosts([ev('destroyed', T0, { machineId: 'gone' })], FLY_PRICE_TABLE, T0 + HOUR);

    expect(machines[0]!.costUsd).toBe(0);
    expect(computeCostByBucket(machines)).toEqual({});
  });

  it('adds computeCost to issue rows and appends compute-only buckets last', () => {
    const rows = [{ issueId: 'PAN-1', totalCost: 2 }];
    const emptyRow = (issueId: string) => ({ issueId, totalCost: 0 });

    const result = attachComputeCost(rows, { 'PAN-1': 0.5, CONVERSATIONS: 0.25 }, emptyRow);

    expect(result).toEqual([
      { issueId: 'PAN-1', totalCost: 2, computeCost: 0.5 },
      { issueId: 'CONVERSATIONS', totalCost: 0, computeCost: 0.25 },
    ]);
  });
});

import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  appendComputeEvent,
  computeEventsPath,
  readComputeEvents,
  readComputeEventsAsync,
  recordComputeOwner,
  recordFlyLifecycleAction,
  type NewComputeEvent,
} from '../compute-events.js';

function event(overrides: Partial<NewComputeEvent> = {}): NewComputeEvent {
  return {
    provider: 'fly-machine',
    appName: 'overdeck-app',
    machineId: 'm-1',
    machineName: 'overdeck-machine-abcd1234',
    kind: 'created',
    region: 'iad',
    guest: { cpuKind: 'shared', cpus: 2, memoryMb: 2048 },
    issueId: null,
    source: 'action',
    ts: 1000,
    recordedAt: 1001,
    ...overrides,
  };
}

describe('compute event log', () => {
  beforeEach(() => {
    rmSync(computeEventsPath(), { force: true });
  });

  it('reads [] when the log does not exist', () => {
    expect(readComputeEvents()).toEqual([]);
  });

  it('round-trips every field, keeps a null guest null, and numbers ids by line', async () => {
    const first = event();
    const second = event({ machineId: 'm-2', guest: null, machineName: null, region: null, ts: 2000, recordedAt: 2001 });
    await appendComputeEvent(first);
    await appendComputeEvent(second);

    expect(readComputeEvents()).toEqual([
      { ...first, id: 1 },
      { ...second, id: 2 },
    ]);
  });

  it('sorts by ts, keeping file order for equal ts', async () => {
    await appendComputeEvent(event({ machineId: 'late', ts: 3000 }));
    await appendComputeEvent(event({ machineId: 'tie-a', ts: 1000 }));
    await appendComputeEvent(event({ machineId: 'tie-b', ts: 1000 }));

    expect(readComputeEvents().map((e) => [e.machineId, e.id])).toEqual([
      ['tie-a', 2],
      ['tie-b', 3],
      ['late', 1],
    ]);
  });

  it('skips lines that do not parse or fail validation', () => {
    const path = computeEventsPath();
    mkdirSync(dirname(path), { recursive: true });
    const valid = JSON.stringify({ v: 1, ...event() });
    const badKind = JSON.stringify({ v: 1, ...event(), kind: 'exploded' });
    appendFileSync(path, `${valid}\n{"broken\n${badKind}\n`, 'utf8');

    const events = readComputeEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: 1, kind: 'created' });
  });

  it('reads the same events without blocking', async () => {
    await expect(readComputeEventsAsync()).resolves.toEqual([]);

    await appendComputeEvent(event({ machineId: 'late', ts: 3000 }));
    await appendComputeEvent(event({ machineId: 'early', ts: 1000 }));
    appendFileSync(computeEventsPath(), '{"broken\n', 'utf8');

    await expect(readComputeEventsAsync()).resolves.toEqual(readComputeEvents());
  });

  it('records a lifecycle action as a fly-machine action event at action.at', async () => {
    await recordFlyLifecycleAction({
      kind: 'created',
      appName: 'overdeck-app',
      machineId: 'm-1',
      machineName: 'overdeck-machine-abcd1234',
      region: 'iad',
      guest: { cpuKind: 'shared', cpus: 1, memoryMb: 2048 },
      at: 1000,
    });

    expect(readComputeEvents()).toEqual([
      expect.objectContaining({
        provider: 'fly-machine',
        kind: 'created',
        source: 'action',
        ts: 1000,
        issueId: null,
        machineName: 'overdeck-machine-abcd1234',
        region: 'iad',
        guest: { cpuKind: 'shared', cpus: 1, memoryMb: 2048 },
      }),
    ]);
  });

  it('records an owner as an assigned event with the issue id upper-cased', async () => {
    await recordComputeOwner({ provider: 'fly-machine', appName: 'overdeck-app', machineId: 'm-1', issueId: 'pan-1', ts: 5000 });

    expect(readComputeEvents()).toEqual([
      expect.objectContaining({
        kind: 'assigned',
        source: 'action',
        issueId: 'PAN-1',
        machineId: 'm-1',
        machineName: null,
        region: null,
        guest: null,
        ts: 5000,
      }),
    ]);
  });
});

import { describe, expect, it, vi } from 'vitest';

import type { FlyMachineRecord } from '../../anywhere/fly/machine-store.js';
import type { ComputeEvent, NewComputeEvent } from '../../costs/compute-events.js';
import { FlyApiError } from '../fly-api.js';
import { observeComputeMachines, observeThenSweepFlyMachines, type ComputeObserverDeps } from '../fly-compute-observer.js';

const NOW = 10_000_000;

function running(machineId = 'm-1', ts = 9_000_000): ComputeEvent {
  return {
    id: 1,
    provider: 'fly-machine',
    appName: 'app',
    machineId,
    machineName: 'overdeck-machine-abcd1234',
    kind: 'started',
    region: 'iad',
    guest: { cpuKind: 'shared', cpus: 2, memoryMb: 2048 },
    issueId: null,
    source: 'action',
    ts,
    recordedAt: ts,
  };
}

function record(machineId: string): FlyMachineRecord {
  return {
    id: 'rec',
    linkId: 'link',
    environmentId: 'env',
    machineId,
    machineName: 'overdeck-machine-11112222',
    appName: 'app',
    region: 'iad',
    label: `fly-${machineId}`,
    projectKey: null,
    docker: true,
    codexAuthPath: null,
    createdAt: '2026-12-03T00:00:00.000Z',
  };
}

function harness(options: { events?: ComputeEvent[]; records?: FlyMachineRecord[]; getMachine?: ReturnType<typeof vi.fn> }) {
  const appended: NewComputeEvent[] = [];
  const getMachine = options.getMachine ?? vi.fn();
  const api = vi.fn(async () => ({ getMachine }));
  const deps: Partial<ComputeObserverDeps> = {
    readEvents: () => options.events ?? [],
    append: async (event) => {
      appended.push(event);
    },
    listRecords: async () => options.records ?? [],
    api: api as unknown as ComputeObserverDeps['api'],
    now: () => NOW,
  };
  return { deps, appended, api, getMachine };
}

describe('observeComputeMachines', () => {
  it('builds no Fly client when there is nothing to observe', async () => {
    const { deps, api } = harness({});

    await expect(observeComputeMachines(deps)).resolves.toEqual([]);
    expect(api).not.toHaveBeenCalled();
  });

  it("records a stop at the time of Fly's matching event", async () => {
    const getMachine = vi.fn(async () => ({
      id: 'm-1',
      name: 'overdeck-machine-abcd1234',
      state: 'stopped',
      region: 'iad',
      events: [
        { status: 'stopped', timestamp: 9_500_000 },
        { status: 'started', timestamp: 9_000_000 },
      ],
    }));
    const { deps, appended } = harness({ events: [running()], getMachine });

    const lines = await observeComputeMachines(deps);

    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ kind: 'stopped', source: 'observed', ts: 9_500_000, machineId: 'm-1', appName: 'app' });
    expect(lines).toEqual(['compute observer: m-1 stopped (observed)']);
  });

  it('falls back to updated_at, then to now when updated_at is the zero time', async () => {
    const at = async (updated_at: string) => {
      const getMachine = vi.fn(async () => ({ id: 'm-1', name: 'n', state: 'stopped', region: 'iad', updated_at }));
      const { deps, appended } = harness({ events: [running()], getMachine });
      await observeComputeMachines(deps);
      return appended[0]!.ts;
    };

    expect(await at(new Date(9_600_000).toISOString())).toBe(9_600_000);
    expect(await at('0001-01-01T00:00:00Z')).toBe(NOW);
  });

  it('records a destroy when a tracked machine answers 404', async () => {
    const getMachine = vi.fn(async () => {
      throw new FlyApiError('gone', 404, '');
    });
    const { deps, appended } = harness({ events: [running()], getMachine });

    await observeComputeMachines(deps);

    expect(appended).toEqual([expect.objectContaining({ kind: 'destroyed', source: 'observed', ts: NOW })]);
  });

  it('appends nothing when a running machine is still started', async () => {
    const getMachine = vi.fn(async () => ({
      id: 'm-1',
      name: 'n',
      state: 'started',
      region: 'iad',
      config: { image: 'i', guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 2048 } },
    }));
    const { deps, appended } = harness({ events: [running()], getMachine });

    await expect(observeComputeMachines(deps)).resolves.toEqual([]);
    expect(appended).toEqual([]);
  });

  it('fills in a missing guest once for a tracked machine in the same state', async () => {
    const getMachine = vi.fn(async () => ({
      id: 'm-1',
      name: 'n',
      state: 'started',
      region: 'iad',
      config: { image: 'i', guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 2048 } },
    }));
    const { deps, appended } = harness({ events: [{ ...running(), guest: null }], getMachine });

    await observeComputeMachines(deps);

    expect(appended).toEqual([
      expect.objectContaining({ kind: 'started', ts: NOW, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 2048 } }),
    ]);
  });

  it('records a first sighting of a fly-machines.json record with its guest', async () => {
    const getMachine = vi.fn(async () => ({
      id: 'm-9',
      name: 'overdeck-machine-11112222',
      state: 'started',
      region: 'fra',
      config: { image: 'i', guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 2048 } },
    }));
    const { deps, appended } = harness({ records: [record('m-9')], getMachine });

    await observeComputeMachines(deps);

    expect(appended).toEqual([
      {
        provider: 'fly-machine',
        appName: 'app',
        machineId: 'm-9',
        machineName: 'overdeck-machine-11112222',
        kind: 'started',
        region: 'fra',
        guest: { cpuKind: 'shared', cpus: 2, memoryMb: 2048 },
        issueId: null,
        source: 'observed',
        ts: NOW,
      },
    ]);
  });

  it('ends the pass on a rejected token without appending or asking about later machines', async () => {
    const getMachine = vi.fn(async () => {
      throw new FlyApiError('x', 401, '');
    });
    const { deps, appended } = harness({ events: [running('m-1'), running('m-2')], getMachine });

    const lines = await observeComputeMachines(deps);

    expect(lines.at(-1)).toContain('Fly token rejected');
    expect(appended).toEqual([]);
    expect(getMachine).toHaveBeenCalledTimes(1);
  });
});

describe('observeThenSweepFlyMachines', () => {
  it('still sweeps when the observer throws', async () => {
    const sweep = vi.fn(async () => ['swept']);

    const lines = await observeThenSweepFlyMachines({
      observe: async () => {
        throw new Error('boom');
      },
      sweep,
    });

    expect(sweep).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['compute observer failed: boom', 'swept']);
  });

  it('observes before it sweeps', async () => {
    const order: string[] = [];

    const lines = await observeThenSweepFlyMachines({
      observe: async () => {
        order.push('observe');
        return ['observed'];
      },
      sweep: async () => {
        order.push('sweep');
        return ['swept'];
      },
    });

    expect(order).toEqual(['observe', 'sweep']);
    expect(lines).toEqual(['observed', 'swept']);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FlyMachineRecord } from '../../../../src/lib/anywhere/fly/machine-store.js';
import type { OverdeckConfig } from '../../../../src/lib/config.js';
import type { ComputeEvent } from '../../../../src/lib/costs/compute-events.js';
import type { FlyMachine } from '../../../../src/lib/remote/fly-api.js';
import type { RemoteWorkspaceMetadata } from '../../../../src/lib/remote/interface.js';
import type { RemoteAgentState } from '../../../../src/lib/remote/remote-agents.js';
import {
  collectPaidResources,
  getPaidResourcesSnapshot,
  PAID_RESOURCES_INTERVAL_MS,
  type PaidResourcesDeps,
  type PaidResourcesSnapshot,
  resetPaidResourcesForTests,
  startPaidResourcesCollector,
} from '../../../../src/dashboard/server/routes/resources/paid-resources.js';

/**
 * PAN-5840 WI-1: the paid-resources collector lists only the Fly machines a
 * local store names, resolves their owner by D5, and never calls Fly when the
 * stores are empty. Every store and the Fly client are fakes.
 */

function machine(overrides: Partial<FlyMachine> & { id: string }): FlyMachine {
  return {
    name: `machine-${overrides.id}`,
    state: 'started',
    region: 'iad',
    created_at: '2026-12-03T08:00:00.000Z',
    config: { image: 'img', guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 2048 } },
    ...overrides,
  };
}

function record(overrides: Partial<FlyMachineRecord> & { machineId: string }): FlyMachineRecord {
  return {
    id: `rec-${overrides.machineId}`,
    linkId: 'link-1',
    environmentId: null,
    machineName: `overdeck-machine-${overrides.machineId}`,
    appName: 'overdeck-linked',
    region: 'iad',
    label: `fly-${overrides.machineId}`,
    projectKey: null,
    docker: false,
    codexAuthPath: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function remoteState(overrides: Partial<RemoteAgentState> & { id: string; issueId: string }): RemoteAgentState {
  return {
    vmName: '',
    model: 'claude-opus-5',
    status: 'running',
    startedAt: '2026-12-03T07:00:00.000Z',
    location: 'remote',
    startedBy: 'test',
    ...overrides,
  };
}

function workspace(overrides: Partial<RemoteWorkspaceMetadata> & { issue: string; vmName: string }): RemoteWorkspaceMetadata {
  return {
    id: `ws-${overrides.issue}`,
    provider: 'fly',
    urls: {},
    created: new Date('2026-11-01T00:00:00.000Z'),
    location: 'remote',
    ...overrides,
  };
}

interface Fakes {
  records?: FlyMachineRecord[];
  states?: RemoteAgentState[];
  workspaces?: RemoteWorkspaceMetadata[];
  machinesByApp?: Record<string, FlyMachine[]>;
  listMachines?: (app: string) => Promise<FlyMachine[]>;
  noToken?: boolean;
  config?: OverdeckConfig;
  events?: () => Promise<ComputeEvent[]>;
}

function makeDeps(fakes: Fakes) {
  const listMachines = vi.fn(fakes.listMachines ?? (async (app: string) => fakes.machinesByApp?.[app] ?? []));
  const createClient = vi.fn((_token: string | undefined) => {
    if (fakes.noToken) throw new Error('Fly API token not found. Run `fly auth login`, or set FLY_API_TOKEN.');
    return { listMachines };
  });
  const deps: PaidResourcesDeps = {
    loadConfig: async () => fakes.config ?? ({} as OverdeckConfig),
    listFlyMachineRecords: async () => fakes.records ?? [],
    listRemoteAgentStates: () => fakes.states ?? [],
    listRemoteWorkspaces: () => fakes.workspaces ?? [],
    readComputeEvents: fakes.events ?? (async () => []),
    createClient,
    now: () => new Date('2026-12-03T09:00:00.000Z'),
  };
  return { deps, listMachines, createClient };
}

describe('collectPaidResources', () => {
  it('returns null and never calls Fly when every local store is empty', async () => {
    const { deps, listMachines, createClient } = makeDeps({});
    expect(await collectPaidResources(deps, null)).toBeNull();
    expect(listMachines).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('gives a machine named by an active remote agent and a linked record the issue owner (D5)', async () => {
    const { deps } = makeDeps({
      records: [record({ machineId: 'm1' })],
      states: [remoteState({ id: 'agent-pan-9', issueId: 'pan-9', flyMachineId: 'm1' })],
      machinesByApp: { 'overdeck-linked': [machine({ id: 'm1' })] },
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot?.machines).toHaveLength(1);
    expect(snapshot?.machines[0]).toMatchObject({
      id: 'm1',
      owner: { kind: 'issue', id: 'PAN-9' },
      remoteAgentLive: true,
      ownerHasLiveAgent: false,
    });
  });

  it('gives a record-only machine the linked-machine owner with the record label', async () => {
    const { deps } = makeDeps({
      records: [record({ machineId: 'm2', label: 'fly-m2' })],
      machinesByApp: { 'overdeck-linked': [machine({ id: 'm2' })] },
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot?.machines[0]).toMatchObject({
      owner: { kind: 'linked-machine', id: 'fly-m2' },
      remoteAgentLive: false,
      appName: 'overdeck-linked',
    });
  });

  it('gives a legacy workspace machine matched by vmName the issue owner', async () => {
    const { deps } = makeDeps({
      workspaces: [workspace({ issue: 'pan-4', vmName: 'pan-4-vm', appName: 'legacy-app' })],
      machinesByApp: { 'legacy-app': [machine({ id: 'm4', name: 'pan-4-vm' })] },
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot?.machines[0]).toMatchObject({ owner: { kind: 'issue', id: 'PAN-4' }, remoteAgentLive: false });
  });

  it('omits machines no local store names and machines being destroyed', async () => {
    const { deps } = makeDeps({
      records: [record({ machineId: 'm1' }), record({ machineId: 'm3' })],
      machinesByApp: {
        'overdeck-linked': [
          machine({ id: 'm1' }),
          machine({ id: 'stranger' }),
          machine({ id: 'm3', state: 'destroyed' }),
        ],
      },
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot?.machines.map((m) => m.id)).toEqual(['m1']);
  });

  it('reads size and memory from the Fly guest', async () => {
    const { deps } = makeDeps({
      records: [record({ machineId: 'm1' })],
      machinesByApp: { 'overdeck-linked': [machine({ id: 'm1' })] },
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot?.machines[0]).toMatchObject({ size: 'shared-cpu-2x', memoryMb: 2048 });
    expect(snapshot?.priceSource).toBe("estimates from Fly's price list of 2026-12-03");
    expect(snapshot?.error).toBeNull();
  });

  it('lists the default app for a remote agent with no linked record (D6)', async () => {
    const { deps, listMachines } = makeDeps({
      states: [remoteState({ id: 'agent-pan-7', issueId: 'pan-7', vmName: 'pan-7-vm' })],
      machinesByApp: { 'pan-workspaces': [machine({ id: 'm7', name: 'pan-7-vm' })] },
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(listMachines).toHaveBeenCalledWith('pan-workspaces');
    expect(snapshot?.machines[0]).toMatchObject({ owner: { kind: 'issue', id: 'PAN-7' }, remoteAgentLive: true });
  });

  it('keeps the previous machines and records the error when Fly fails', async () => {
    const good = makeDeps({
      records: [record({ machineId: 'm1' })],
      machinesByApp: { 'overdeck-linked': [machine({ id: 'm1' })] },
    });
    const previous = await collectPaidResources(good.deps, null);
    const bad = makeDeps({
      records: [record({ machineId: 'm1' })],
      listMachines: async () => { throw new Error('Fly API 503'); },
    });
    const snapshot = await collectPaidResources(bad.deps, previous);
    expect(snapshot?.machines.map((m) => m.id)).toEqual(['m1']);
    expect(snapshot?.error).toBe('Fly API 503');
    expect(snapshot?.refreshedAt).toBe(previous?.refreshedAt);
  });

  it('returns null with no token when only legacy workspace YAML names a machine (D7)', async () => {
    const { deps, listMachines } = makeDeps({
      workspaces: [workspace({ issue: 'pan-4', vmName: 'pan-4-vm' })],
      noToken: true,
    });
    expect(await collectPaidResources(deps, null)).toBeNull();
    expect(listMachines).not.toHaveBeenCalled();
  });

  it('returns an error snapshot with no token when a linked record exists', async () => {
    const { deps } = makeDeps({ records: [record({ machineId: 'm1' })], noToken: true });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.machines).toEqual([]);
    expect(snapshot?.error).toMatch(/Fly API token not found/);
  });

  it('returns every active remote agent with its issue id uppercased (D17)', async () => {
    const { deps } = makeDeps({
      states: [remoteState({ id: 'agent-pan-7', issueId: 'pan-7', vmName: 'pan-7-vm', status: 'starting' })],
    });
    const snapshot = await collectPaidResources(deps, null);
    expect(snapshot?.remoteAgents).toEqual([
      { agentId: 'agent-pan-7', issueId: 'PAN-7', model: 'claude-opus-5', status: 'starting', flyMachineId: null },
    ]);
  });

  it('sorts running machines first, then by name', async () => {
    const { deps } = makeDeps({
      records: [record({ machineId: 'a' }), record({ machineId: 'b' }), record({ machineId: 'c' })],
      machinesByApp: {
        'overdeck-linked': [
          machine({ id: 'a', name: 'zeta', state: 'stopped' }),
          machine({ id: 'b', name: 'beta' }),
          machine({ id: 'c', name: 'alpha' }),
        ],
      },
    });
    const snapshot: PaidResourcesSnapshot | null = await collectPaidResources(deps, null);
    expect(snapshot?.machines.map((m) => m.name)).toEqual(['alpha', 'beta', 'zeta']);
  });
});

describe('collectPaidResources prices (PAN-8473)', () => {
  // Fly's price list of 2026-12-03, per month of 30 days (720 hours).
  const RUNNING_PER_HOUR = 13.39 / 720;
  const DISK_PER_HOUR = 1.20 / 720;

  async function priced(overrides: Partial<FlyMachine>, fakes: Fakes = {}) {
    const { deps } = makeDeps({
      records: [record({ machineId: 'm1' })],
      machinesByApp: { 'overdeck-linked': [machine({ id: 'm1', ...overrides })] },
      ...fakes,
    });
    const snapshot = await collectPaidResources(deps, null);
    return { snapshot, row: snapshot!.machines[0]! };
  }

  const started: ComputeEvent = {
    id: 1,
    provider: 'fly-machine',
    appName: 'overdeck-linked',
    machineId: 'm1',
    machineName: null,
    kind: 'started',
    region: 'iad',
    guest: { cpuKind: 'shared', cpus: 2, memoryMb: 2048 },
    issueId: null,
    source: 'action',
    // One hour before the fake clock.
    ts: Date.parse('2026-12-03T08:00:00.000Z'),
    recordedAt: Date.parse('2026-12-03T08:00:00.000Z'),
  };
  const unknownSize = { config: { image: 'img', guest: { cpu_kind: 'shared' as const, cpus: 8, memory_mb: 16384 } } };

  it('prices a running machine per hour', async () => {
    const { row } = await priced({});

    expect(row.usdPerHour).toBeCloseTo(RUNNING_PER_HOUR, 10);
    expect(row.usdMonthToDate).toBeNull();
  });

  it.each(['stopped', 'suspended'])('prices a %s machine by its disk', async (state) => {
    expect((await priced({ state })).row.usdPerHour).toBeCloseTo(DISK_PER_HOUR, 10);
    expect((await priced({ state, ...unknownSize })).row.usdPerHour).toBeCloseTo(DISK_PER_HOUR, 10);
  });

  it('leaves an unknown size unmeasured', async () => {
    expect((await priced(unknownSize)).row.usdPerHour).toBeNull();
  });

  it('takes this month from the event log', async () => {
    const { row } = await priced({}, { events: async () => [started] });

    expect(row.usdMonthToDate).toBeCloseTo(RUNNING_PER_HOUR, 10);
  });

  it('keeps the hourly price when the log cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { snapshot, row } = await priced({}, { events: async () => { throw new Error('EACCES'); } });

    expect(row.usdPerHour).toBeCloseTo(RUNNING_PER_HOUR, 10);
    expect(row.usdMonthToDate).toBeNull();
    expect(snapshot?.error).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('names your own prices', async () => {
    const config = {
      remote: { fly: { pricing: { presets: [{ cpu_kind: 'shared', cpus: 2, memory_mb: 2048, monthly_usd: 7.2 }] } } },
    } as unknown as OverdeckConfig;
    const { snapshot, row } = await priced({}, { config });

    expect(row.usdPerHour).toBeCloseTo(0.01, 10);
    expect(snapshot?.priceSource).toBe("estimates from Fly's price list of 2026-12-03 and your own prices in config.toml");
  });
});

describe('startPaidResourcesCollector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPaidResourcesForTests();
  });

  afterEach(() => {
    resetPaidResourcesForTests();
    vi.useRealTimers();
  });

  it('refreshes once at start and again every 60 s', async () => {
    const { deps, listMachines } = makeDeps({
      records: [record({ machineId: 'm1' })],
      machinesByApp: { 'overdeck-linked': [machine({ id: 'm1' })] },
    });
    const stop = startPaidResourcesCollector(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(listMachines).toHaveBeenCalledTimes(1);
    expect(getPaidResourcesSnapshot()?.machines.map((m) => m.id)).toEqual(['m1']);

    await vi.advanceTimersByTimeAsync(PAID_RESOURCES_INTERVAL_MS);
    expect(listMachines).toHaveBeenCalledTimes(2);
    stop();
  });
});

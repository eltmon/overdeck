import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { computeEventsPath, readComputeEvents } from '../../costs/compute-events.js';
import { FlyApiClient, FlyApiError, createFlyApiClient } from '../fly-api.js';

const fetchMock = vi.fn();

function mockOk(body: unknown = '') {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

function mockError(status: number, body = 'error') {
  fetchMock.mockResolvedValueOnce({ ok: false, status, text: async () => body });
}

describe('FlyApiClient compute recorder', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    rmSync(computeEventsPath(), { force: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('records a created machine with the guest Fly returned', async () => {
    const recordLifecycle = vi.fn();
    const client = new FlyApiClient('tok', { recordLifecycle, now: () => 1_000 });
    mockOk({
      id: 'm-1',
      name: 'overdeck-machine-abcd1234',
      state: 'created',
      region: 'iad',
      config: { image: 'img', guest: { cpu_kind: 'shared', cpus: 2, memory_mb: 2048 } },
    });

    await client.createMachine('app', 'overdeck-machine-abcd1234', { image: 'img' });

    expect(recordLifecycle).toHaveBeenCalledTimes(1);
    expect(recordLifecycle).toHaveBeenCalledWith({
      kind: 'created',
      appName: 'app',
      machineId: 'm-1',
      machineName: 'overdeck-machine-abcd1234',
      region: 'iad',
      guest: { cpuKind: 'shared', cpus: 2, memoryMb: 2048 },
      at: 1_000,
    });
  });

  it('records stopped, started and destroyed after successful calls', async () => {
    const recordLifecycle = vi.fn();
    const client = new FlyApiClient('tok', { recordLifecycle, now: () => 1_000 });
    mockOk();
    mockOk();
    mockOk();

    await client.stopMachine('app', 'm-1');
    await client.startMachine('app', 'm-1');
    await client.destroyMachine('app', 'm-1');

    expect(recordLifecycle.mock.calls.map(([action]) => action)).toEqual(
      (['stopped', 'started', 'destroyed'] as const).map((kind) => ({
        kind,
        appName: 'app',
        machineId: 'm-1',
        machineName: null,
        region: null,
        guest: null,
        at: 1_000,
      })),
    );
  });

  it('records nothing when the lifecycle call fails', async () => {
    const recordLifecycle = vi.fn();
    const client = new FlyApiClient('tok', { recordLifecycle });
    mockError(404, 'not found');

    await expect(client.destroyMachine('app', 'm-1')).rejects.toBeInstanceOf(FlyApiError);
    expect(recordLifecycle).not.toHaveBeenCalled();
  });

  it('logs a recorder failure instead of failing the lifecycle call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new FlyApiClient('tok', { recordLifecycle: () => Promise.reject(new Error('disk full')) });
    mockOk();

    await expect(client.stopMachine('app', 'm-1')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/^\[compute-events\]/);
  });

  it('records nothing for a client built without options', async () => {
    const client = new FlyApiClient('tok');
    mockOk({ id: 'm-1', name: 'n', state: 'created', region: 'iad' });

    await expect(client.createMachine('app', 'n', { image: 'img' })).resolves.toMatchObject({ id: 'm-1' });
    expect(readComputeEvents()).toEqual([]);
  });

  it('createFlyApiClient appends action events to the compute event log', async () => {
    const client = createFlyApiClient('tok');
    mockOk();

    await client.destroyMachine('app', 'm-1');

    const events = readComputeEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'destroyed', source: 'action', appName: 'app', machineId: 'm-1' });
  });
});

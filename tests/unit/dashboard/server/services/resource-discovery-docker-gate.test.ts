import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: mocks.execFile,
}));

import { recordDockerContainerLifecycleSnapshot, resetCachedDockerContainerLifecycleSnapshotForTests } from '../../../../../src/lib/docker-stats.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../../../../../src/lib/host-tools.js';
import { loadDockerContainers } from '../../../../../src/dashboard/server/services/resource-discovery-shared.js';

afterEach(() => {
  resetHostToolsForTests();
  resetCachedDockerContainerLifecycleSnapshotForTests();
  mocks.execFile.mockReset();
});

describe('loadDockerContainers host-tools gate (PAN-5168)', () => {
  it('docker missing → returns [] with 0 execFile calls', async () => {
    setHostToolFinderForTests(() => null);

    const result = await loadDockerContainers();

    expect(result).toEqual([]);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('docker present → execFile receives the resolved path', async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    mocks.execFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, out: unknown) => void) => {
        cb(null, { stdout: 'web\napi\n', stderr: '' });
      },
    );

    const result = await loadDockerContainers();

    expect(result).toEqual(['web', 'api']);
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    expect(mocks.execFile.mock.calls[0]?.[0]).toBe('/fake/bin/docker');
  });

  it("answers from the collector's listing while it is fresh, with only the containers that are up (PAN-5972)", async () => {
    setHostToolFinderForTests(() => '/fake/bin/docker');
    recordDockerContainerLifecycleSnapshot([
      { id: '1', name: 'web', status: 'Up 2 hours (healthy)' },
      { id: '2', name: 'paused', status: 'Up 5 minutes (Paused)' },
      { id: '3', name: 'looping', status: 'Restarting (1) 3 seconds ago' },
      { id: '4', name: 'done', status: 'Exited (0) 3 days ago' },
      { id: '5', name: 'new', status: 'Created' },
    ], new Date().toISOString());

    expect(await loadDockerContainers()).toEqual(['web', 'paused', 'looping']);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});

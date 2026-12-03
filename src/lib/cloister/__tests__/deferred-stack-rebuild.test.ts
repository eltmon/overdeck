import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureGateContainerRunning, type GateContainerDeps } from '../container-gate-readiness.js';
import { rebuildStackAfterDeferral } from '../deferred-stack-rebuild.js';
import type { ComposeContainer } from '../../workspace/stack-reclaim-docker.js';

const ISSUE = 'MIN-1162';
const NAME = 'myn-feature-min-1162-api-1';
const PROJECT = 'myn-feature-min-1162';
const WS = '/projects/myn/workspaces/feature-min-1162';

/** Door deps whose `isRunning` answers from `running` in turn and whose listing is `listed`. */
function doorDeps(running: boolean[], listed: ComposeContainer[], start: { ok: true } | { ok: false; error: string } = { ok: true }): GateContainerDeps {
  let read = 0;
  return {
    isRunning: vi.fn(async () => running[Math.min(read++, running.length - 1)]!),
    listContainers: vi.fn(async () => listed),
    startService: vi.fn(async () => start),
    workspaceProject: vi.fn(() => PROJECT),
    withLock: (async <T>(_path: string, fn: () => Promise<T>) => fn()) as GateContainerDeps['withLock'],
  };
}

const stoppedApi: ComposeContainer = { id: 'abc', name: NAME, state: 'exited', composeProject: PROJECT, composeService: 'api' };

/** The gate result validation.ts builds from a not-ready door answer. */
async function gateFromDoor(d: GateContainerDeps) {
  const readiness = await ensureGateContainerRunning(NAME, WS, d);
  if (readiness.ready) throw new Error('expected a not-ready door answer');
  return { name: 'api-build', infraUnavailable: true, error: readiness.reason, stackBroken: readiness.stackBroken };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('rebuildStackAfterDeferral (PAN-5950)', () => {
  it('starts a stopped gate container and does not rebuild its stack', async () => {
    const door = doorDeps([false, true], [stoppedApi]);
    const gate = await gateFromDoor(door);
    const rebuild = vi.fn();

    await expect(rebuildStackAfterDeferral(ISSUE, gate, 'verification', { rebuild })).resolves.toBe('not-needed');
    expect(door.startService).toHaveBeenCalledExactlyOnceWith(PROJECT, 'api');
    expect(rebuild).not.toHaveBeenCalled();
  });

  it('rebuilds a stack whose gate container is missing', async () => {
    const gate = await gateFromDoor(doorDeps([false], []));
    const rebuild = vi.fn(async () => ({ success: true }));

    await expect(rebuildStackAfterDeferral(ISSUE, gate, 'verification', { rebuild })).resolves.toBe('rebuilt');
    expect(rebuild).toHaveBeenCalledExactlyOnceWith(ISSUE, expect.any(Function));
  });

  it('rebuilds a stack whose stopped container would not start', async () => {
    const door = doorDeps([false, false], [stoppedApi], { ok: false, error: 'dependency failed to start' });
    const gate = await gateFromDoor(door);
    const rebuild = vi.fn(async () => ({ success: true }));

    await expect(rebuildStackAfterDeferral(ISSUE, gate, 'verification', { rebuild })).resolves.toBe('rebuilt');
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it('does not rebuild when the docker daemon is unreachable', async () => {
    const door = doorDeps([], []);
    door.isRunning = vi.fn(async () => null);
    const gate = await gateFromDoor(door);
    const rebuild = vi.fn();

    await expect(rebuildStackAfterDeferral(ISSUE, gate, 'verification', { rebuild })).resolves.toBe('not-needed');
    expect(rebuild).not.toHaveBeenCalled();
  });

  it('does not rebuild a gate result that carries no stackBroken flag', async () => {
    const rebuild = vi.fn();
    await expect(rebuildStackAfterDeferral(ISSUE, { name: 'api-build' }, 'verification', { rebuild })).resolves.toBe('not-needed');
    expect(rebuild).not.toHaveBeenCalled();
  });

  it('reports a failed or throwing rebuild without throwing', async () => {
    const gate = { name: 'api-build', stackBroken: true };
    await expect(rebuildStackAfterDeferral(ISSUE, gate, 'verification', {
      rebuild: vi.fn(async () => ({ success: false, error: 'compose up failed' })),
    })).resolves.toBe('rebuild-failed');
    await expect(rebuildStackAfterDeferral(ISSUE, gate, 'verification', {
      rebuild: vi.fn(async () => { throw new Error('boom'); }),
    })).resolves.toBe('rebuild-failed');
  });
});

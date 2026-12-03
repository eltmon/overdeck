import { describe, expect, it, vi } from 'vitest';

import { ensureGateContainerRunning, type GateContainerDeps } from '../container-gate-readiness.js';
import type { ComposeContainer } from '../../workspace/stack-reclaim-docker.js';

const api = (state: string, composeProject = 'myn-feature-min-1162'): ComposeContainer => ({
  id: 'abc', name: 'myn-feature-min-1162-api-1', state, composeProject, composeService: 'api',
});

/** Deps that record the lock and answer `isRunning` from `running` in turn. */
function deps(running: Array<boolean | null>, overrides: Partial<GateContainerDeps> = {}) {
  let read = 0;
  const lockPaths: string[] = [];
  const d = {
    isRunning: vi.fn(async () => running[Math.min(read++, running.length - 1)]!),
    listContainers: vi.fn(async () => [api('exited')]),
    startProject: vi.fn(async () => ({ ok: true as const })),
    withLock: vi.fn(async <T>(path: string, fn: () => Promise<T>) => { lockPaths.push(path); return fn(); }),
    ...overrides,
  };
  return { d, lockPaths };
}

describe('ensureGateContainerRunning (PAN-5809)', () => {
  it('does nothing more when the container is already running', async () => {
    const { d } = deps([true]);
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d)).resolves.toEqual({ ready: true });
    expect(d.withLock).not.toHaveBeenCalled();
    expect(d.startProject).not.toHaveBeenCalled();
  });

  it('starts a stopped stack with docker compose start, inside the stack lock', async () => {
    const { d, lockPaths } = deps([false, true]);
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d))
      .resolves.toEqual({ ready: true, startedProject: 'myn-feature-min-1162' });
    expect(d.startProject).toHaveBeenCalledExactlyOnceWith('myn-feature-min-1162');
    expect(lockPaths).toEqual(['/ws']);
  });

  it('fails with a clear reason when docker compose start fails', async () => {
    const { d } = deps([false], { startProject: vi.fn(async () => ({ ok: false as const, error: 'no space left on device' })) });
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d)).resolves.toEqual({
      ready: false,
      reason: 'workspace container myn-feature-min-1162-api-1 is not running: docker compose start for myn-feature-min-1162 failed: no space left on device',
    });
  });

  it('fails with a clear reason when the container is still down after the start', async () => {
    const { d } = deps([false, false]);
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d)).resolves.toEqual({
      ready: false,
      reason: 'workspace container myn-feature-min-1162-api-1 is not running: still not running after docker compose start for myn-feature-min-1162',
    });
  });

  it('starts nothing when no container has that name', async () => {
    const { d } = deps([false], { listContainers: vi.fn(async () => []) });
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d)).resolves.toEqual({
      ready: false,
      reason: 'workspace container myn-feature-min-1162-api-1 is not running: no container with that name exists',
    });
    expect(d.startProject).not.toHaveBeenCalled();
  });

  it('refuses a compose project name it will not pass to docker', async () => {
    const { d } = deps([false], { listContainers: vi.fn(async () => [api('exited', 'Bad Project')]) });
    const result = await ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d);
    expect(result.ready).toBe(false);
    expect(d.startProject).not.toHaveBeenCalled();
  });

  it('reports docker unreachable without taking the lock', async () => {
    const { d } = deps([null]);
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d))
      .resolves.toEqual({ ready: false, reason: 'docker daemon unreachable' });
    expect(d.withLock).not.toHaveBeenCalled();
  });

  it('never throws when the stack lock cannot be taken', async () => {
    const { d } = deps([false], { withLock: vi.fn(async () => { throw new Error('stack reclaim lock timed out'); }) });
    await expect(ensureGateContainerRunning('myn-feature-min-1162-api-1', '/ws', d)).resolves.toEqual({
      ready: false,
      reason: 'workspace container myn-feature-min-1162-api-1 is not running: stack reclaim lock timed out',
    });
  });
});

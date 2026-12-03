import { describe, expect, it, vi } from 'vitest';

import { ensureGateContainerRunning, type GateContainerDeps } from '../container-gate-readiness.js';
import type { ComposeContainer } from '../../workspace/stack-reclaim-docker.js';

const NAME = 'myn-feature-min-1162-api-1';
const PROJECT = 'myn-feature-min-1162';
const WS = '/projects/myn/workspaces/feature-min-1162';
const STARTED = `workspace container ${NAME} was stopped; it has been started; re-run the merge`;

const api = (state: string, composeProject = PROJECT): ComposeContainer => ({
  id: 'abc', name: NAME, state, composeProject, composeService: 'api',
});

/** Deps that record the lock and answer `isRunning` from `running` in turn. */
function deps(running: Array<boolean | null>, overrides: Partial<GateContainerDeps> = {}) {
  let read = 0;
  const lockPaths: string[] = [];
  const d = {
    isRunning: vi.fn(async () => running[Math.min(read++, running.length - 1)]!),
    listContainers: vi.fn(async () => [api('exited')]),
    startService: vi.fn(async () => ({ ok: true as const })),
    workspaceProject: vi.fn(() => PROJECT),
    withLock: vi.fn(async <T>(path: string, fn: () => Promise<T>) => { lockPaths.push(path); return fn(); }),
    ...overrides,
  };
  return { d, lockPaths };
}

describe('ensureGateContainerRunning (PAN-5809, PAN-5950 stackBroken)', () => {
  it('is ready, and starts nothing, when the container is already running', async () => {
    const { d } = deps([true]);
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({ ready: true });
    expect(d.withLock).not.toHaveBeenCalled();
    expect(d.startService).not.toHaveBeenCalled();
  });

  it('starts only the gate\'s own service, inside the stack lock, and does not hand the fresh container to the gate', async () => {
    const { d, lockPaths } = deps([false, true]);
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({ ready: false, reason: STARTED, stackBroken: false });
    expect(d.startService).toHaveBeenCalledExactlyOnceWith(PROJECT, 'api');
    expect(d.workspaceProject).toHaveBeenCalledWith(WS);
    expect(lockPaths).toEqual([WS]);
  });

  it('treats a failed start whose container came up anyway as started', async () => {
    const { d } = deps([false, true], { startService: vi.fn(async () => ({ ok: false as const, error: 'timed out' })) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({ ready: false, reason: STARTED, stackBroken: false });
  });

  it('gives the start error when the start failed and the container is still down', async () => {
    const { d } = deps([false, false], { startService: vi.fn(async () => ({ ok: false as const, error: 'no space left on device' })) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: docker compose start api for ${PROJECT} failed: no space left on device`,
      stackBroken: true,
    });
  });

  it('says so when the container is still down after a start that reported success', async () => {
    const { d } = deps([false, false]);
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: still not running after docker compose start api for ${PROJECT}`,
      stackBroken: true,
    });
  });

  it('does not call the stack broken when docker cannot read the container after a failed start (PAN-5950)', async () => {
    const { d } = deps([false, null], { startService: vi.fn(async () => ({ ok: false as const, error: 'Cannot connect to the Docker daemon' })) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: docker could not read its state after docker compose start api for ${PROJECT}`,
      stackBroken: false,
    });
  });

  it('does not call the stack broken when the start is killed at its timeout (PAN-5950)', async () => {
    const { d } = deps([false, false], { startService: vi.fn(async () => ({ ok: false as const, error: 'Command failed', timedOut: true })) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: docker compose start api for ${PROJECT} timed out; it is retried on the next verification`,
      stackBroken: false,
    });
  });

  it('refuses to start a container from another compose project', async () => {
    const { d } = deps([false], { listContainers: vi.fn(async () => [api('exited', 'myn-feature-min-9999')]) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: it belongs to compose project myn-feature-min-9999, not this workspace's ${PROJECT}, so Overdeck will not start it`,
      stackBroken: false,
    });
    expect(d.startService).not.toHaveBeenCalled();
  });

  it('refuses to start when the workspace\'s own project cannot be resolved', async () => {
    const { d } = deps([false], { workspaceProject: vi.fn(() => null) });
    const result = await ensureGateContainerRunning(NAME, WS, d);
    expect(result).toMatchObject({ ready: false, stackBroken: false });
    expect(d.startService).not.toHaveBeenCalled();
  });

  it('starts nothing when no container has that name', async () => {
    const { d } = deps([false], { listContainers: vi.fn(async () => []) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: no container with that name exists`,
      stackBroken: true,
    });
    expect(d.startService).not.toHaveBeenCalled();
  });

  it('refuses a compose project name it will not pass to docker', async () => {
    const { d } = deps([false], { listContainers: vi.fn(async () => [api('exited', 'Bad Project')]) });
    const result = await ensureGateContainerRunning(NAME, WS, d);
    expect(result).toMatchObject({ ready: false, stackBroken: false });
    expect(d.startService).not.toHaveBeenCalled();
  });

  it('reports docker unreachable without taking the lock', async () => {
    const { d } = deps([null]);
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({ ready: false, reason: 'docker daemon unreachable', stackBroken: false });
    expect(d.withLock).not.toHaveBeenCalled();
  });

  it('never throws when the stack lock cannot be taken', async () => {
    const { d } = deps([false], { withLock: vi.fn(async () => { throw new Error('stack reclaim lock timed out'); }) });
    await expect(ensureGateContainerRunning(NAME, WS, d)).resolves.toEqual({
      ready: false,
      reason: `workspace container ${NAME} is not running: stack reclaim lock timed out`,
      stackBroken: false,
    });
  });
});

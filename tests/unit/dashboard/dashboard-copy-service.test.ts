/**
 * PAN-7119 D-9: only the host's primary dashboard that runs from a dashboard
 * copy rewrites the pan shims and removes unused copies, 60 s after boot and
 * every 24 h, and a failed cleanup never takes the dashboard down.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startDashboardCopyService, type DashboardCopyServiceDeps } from '../../../src/dashboard/server/services/dashboard-copy-service.js';

function deps(overrides: Partial<DashboardCopyServiceDeps> = {}) {
  return {
    runsFromCopy: () => true,
    isPeer: () => false,
    hostApiPort: () => 3011,
    writeShims: vi.fn(async () => undefined),
    cleanup: vi.fn(async () => ({ removed: ['/home/u/.overdeck/dashboard-copies/1.0.0-aaaaaaaaaaaa'], kept: [] })),
    log: vi.fn(),
    error: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('startDashboardCopyService', () => {
  it('writes the shims once at start, cleans up after 60 s and then every 24 h', async () => {
    const d = deps();

    expect(startDashboardCopyService(3011, d)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(d.writeShims).toHaveBeenCalledTimes(1);
    expect(d.cleanup).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(59_999);
    expect(d.cleanup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(d.cleanup).toHaveBeenCalledTimes(1);
    expect(d.log).toHaveBeenCalledWith('[dashboard-copies] removed 1 unused: /home/u/.overdeck/dashboard-copies/1.0.0-aaaaaaaaaaaa');

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(d.cleanup).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(d.cleanup).toHaveBeenCalledTimes(3);
    expect(d.writeShims).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['does not run from a copy', { runsFromCopy: () => false }, 3011],
    ['is a peer', { isPeer: () => true }, 3011],
    ['listens on another port', {}, 4011],
  ])('writes and schedules nothing when the dashboard %s', async (_label, override, port) => {
    const d = deps(override);

    expect(startDashboardCopyService(port, d)).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60 * 1000);

    expect(d.writeShims).not.toHaveBeenCalled();
    expect(d.cleanup).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs a failed cleanup and keeps running', async () => {
    const d = deps({ cleanup: vi.fn(async () => { throw new Error('EACCES'); }) });

    startDashboardCopyService(3011, d);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(d.error).toHaveBeenCalledWith('[dashboard-copies] cleanup failed: EACCES');
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(d.cleanup).toHaveBeenCalledTimes(2);
  });

  it('logs a failed shim write', async () => {
    const d = deps({ writeShims: vi.fn(async () => { throw new Error('read-only'); }) });

    startDashboardCopyService(3011, d);
    await vi.advanceTimersByTimeAsync(0);

    expect(d.error).toHaveBeenCalledWith('[dashboard-copies] could not rewrite the pan shims: read-only');
  });
});

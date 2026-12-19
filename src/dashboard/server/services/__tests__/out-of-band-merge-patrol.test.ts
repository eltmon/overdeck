/**
 * PAN-5967: the out-of-band merge patrol's host: one tick per interval, none
 * while the Deacon is frozen, none on a peer dashboard, and no overlapping tick.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bootGates = vi.hoisted(() => ({ isPeerDashboardProcess: vi.fn(() => false) }));
vi.mock('../../../../lib/boot-gates.js', () => bootGates);
vi.mock('../../../../lib/overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: vi.fn(() => false) }));
vi.mock('../../../../lib/cloister/out-of-band-merge-sweep.js', () => ({
  OUT_OF_BAND_MERGE_INTERVAL_MS: 300_000,
  tickOutOfBandMerges: vi.fn(async () => []),
}));

import { startOutOfBandMergePatrol, stopOutOfBandMergePatrol } from '../out-of-band-merge-patrol.js';

const INTERVAL = 300_000;

beforeEach(() => {
  vi.useFakeTimers();
  bootGates.isPeerDashboardProcess.mockReturnValue(false);
});

afterEach(() => {
  stopOutOfBandMergePatrol();
  vi.useRealTimers();
});

describe('startOutOfBandMergePatrol', () => {
  it('runs one tick per interval and logs its actions', async () => {
    const tick = vi.fn(async () => ['MIN-1142: merged outside Overdeck (x) — running the post-merge lifecycle']);
    const log = vi.fn();
    expect(startOutOfBandMergePatrol({ tick, isFrozen: () => false, log })).toBe(true);

    await vi.advanceTimersByTimeAsync(INTERVAL);

    expect(tick).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('[out-of-band-merge] MIN-1142: merged outside Overdeck (x) — running the post-merge lifecycle');
  });

  it('does not tick while the Deacon is frozen', async () => {
    const tick = vi.fn(async () => []);
    startOutOfBandMergePatrol({ tick, isFrozen: () => true });

    await vi.advanceTimersByTimeAsync(3 * INTERVAL);

    expect(tick).not.toHaveBeenCalled();
  });

  it('does not start on a peer dashboard', () => {
    bootGates.isPeerDashboardProcess.mockReturnValue(true);
    expect(startOutOfBandMergePatrol({ tick: vi.fn(async () => []) })).toBe(false);
  });

  it('does not start a second timer', () => {
    expect(startOutOfBandMergePatrol({ tick: vi.fn(async () => []) })).toBe(true);
    expect(startOutOfBandMergePatrol({ tick: vi.fn(async () => []) })).toBe(false);
  });

  it('stops ticking after stopOutOfBandMergePatrol', async () => {
    const tick = vi.fn(async () => []);
    startOutOfBandMergePatrol({ tick, isFrozen: () => false });
    await vi.advanceTimersByTimeAsync(INTERVAL);
    stopOutOfBandMergePatrol();
    await vi.advanceTimersByTimeAsync(3 * INTERVAL);
    expect(tick).toHaveBeenCalledOnce();
  });

  it('skips an interval while the previous tick is still running', async () => {
    let finish: (actions: string[]) => void = () => undefined;
    const tick = vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve; }));
    const log = vi.fn();
    startOutOfBandMergePatrol({ tick, isFrozen: () => false, log });

    await vi.advanceTimersByTimeAsync(INTERVAL);
    await vi.advanceTimersByTimeAsync(INTERVAL);

    expect(tick).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('[out-of-band-merge] previous tick still running, skipping tick');

    finish([]);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(tick).toHaveBeenCalledTimes(2);
    finish([]);
    await vi.advanceTimersByTimeAsync(0);
  });
});

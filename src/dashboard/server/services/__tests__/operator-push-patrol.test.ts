/**
 * PAN-7128 WI-15: the operator-push patrol's host: one tick per interval, none
 * while the Deacon is frozen, none on a peer dashboard or with the env disable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: vi.fn(() => false) }));

import { startOperatorPushPatrol, stopOperatorPushPatrol } from '../operator-push-patrol.js';
import { OPERATOR_PUSH_INTERVAL_MS } from '../../../../lib/cloister/operator-push-tick.js';

const originalDisable = process.env.OVERDECK_DISABLE_OPERATOR_PUSH;

beforeEach(() => {
  vi.useFakeTimers();
  delete process.env.OVERDECK_DISABLE_OPERATOR_PUSH;
});

afterEach(() => {
  stopOperatorPushPatrol();
  vi.useRealTimers();
  if (originalDisable === undefined) delete process.env.OVERDECK_DISABLE_OPERATOR_PUSH;
  else process.env.OVERDECK_DISABLE_OPERATOR_PUSH = originalDisable;
});

describe('startOperatorPushPatrol (PAN-7128)', () => {
  it('runs one tick per interval', async () => {
    const tick = vi.fn(async () => []);
    expect(startOperatorPushPatrol({ tick, isPeer: () => false, isFrozen: () => false })).toBe(true);
    await vi.advanceTimersByTimeAsync(OPERATOR_PUSH_INTERVAL_MS * 2);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('runs no tick while the Deacon is frozen', async () => {
    const tick = vi.fn(async () => []);
    startOperatorPushPatrol({ tick, isPeer: () => false, isFrozen: () => true });
    await vi.advanceTimersByTimeAsync(OPERATOR_PUSH_INTERVAL_MS);
    expect(tick).not.toHaveBeenCalled();
  });

  it('does not start on a peer dashboard or with the env disable (ac4)', () => {
    expect(startOperatorPushPatrol({ tick: vi.fn(async () => []), isPeer: () => true })).toBe(false);
    process.env.OVERDECK_DISABLE_OPERATOR_PUSH = '1';
    expect(startOperatorPushPatrol({ tick: vi.fn(async () => []), isPeer: () => false })).toBe(false);
  });

  it('skips a tick while the previous one still runs', async () => {
    let release!: () => void;
    const tick = vi.fn(() => new Promise<string[]>((resolve) => { release = () => resolve([]); }));
    startOperatorPushPatrol({ tick, isPeer: () => false, isFrozen: () => false, log: () => {} });
    await vi.advanceTimersByTimeAsync(OPERATOR_PUSH_INTERVAL_MS * 2);
    expect(tick).toHaveBeenCalledTimes(1);
    release();
  });
});

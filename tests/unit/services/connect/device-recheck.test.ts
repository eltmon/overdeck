/**
 * PAN-5701: open sockets re-check their device with the account Worker, so a revoked device is
 * dropped even when the revocation push was missed.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DEVICE_RECHECK_MS,
  DEVICE_RECHECK_RETRY_MS,
  DEVICE_UNVERIFIED_LIMIT_MS,
  nextCheckDue,
  nextRecheckAlarmAt,
  recheckDevice,
  recheckIntervalMs,
  type RecheckSocket,
} from '../../../../services/connect/src/device-recheck.ts';

const NOW = 100 * DEVICE_UNVERIFIED_LIMIT_MS;
const status = (active: boolean) => async () => ({ active });
const failing = async (): Promise<{ active: boolean }> => { throw new Error('account down'); };

describe('recheckDevice (connect)', () => {
  it('reports a revoked device once a check is due', async () => {
    expect(await recheckDevice({ deviceId: 'd1', state: { verifiedAt: NOW - DEVICE_RECHECK_MS }, now: NOW, deviceStatus: status(false) })).toEqual({ outcome: 'revoked' });
  });

  it('confirms an active device and schedules the next check', async () => {
    expect(await recheckDevice({ deviceId: 'd1', state: { verifiedAt: 0, nextCheckAt: NOW }, now: NOW, deviceStatus: status(true) }))
      .toEqual({ outcome: 'active', next: { verifiedAt: NOW, nextCheckAt: NOW + DEVICE_RECHECK_MS } });
  });

  it('skips when no check is due or there is no device id, without calling the account Worker', async () => {
    let calls = 0;
    const counted = async () => { calls += 1; return { active: false }; };
    expect(await recheckDevice({ deviceId: 'd1', state: { verifiedAt: NOW, nextCheckAt: NOW + 1 }, now: NOW, deviceStatus: counted })).toEqual({ outcome: 'skip' });
    expect(await recheckDevice({ deviceId: undefined, state: {}, now: NOW, deviceStatus: counted })).toEqual({ outcome: 'skip' });
    expect(calls).toBe(0);
  });

  it('retries a failed check after a minute instead of on every frame', async () => {
    expect(await recheckDevice({ deviceId: 'd1', state: { verifiedAt: NOW - DEVICE_RECHECK_MS, nextCheckAt: NOW }, now: NOW, deviceStatus: failing }))
      .toEqual({ outcome: 'retry', next: { verifiedAt: NOW - DEVICE_RECHECK_MS, nextCheckAt: NOW + DEVICE_RECHECK_RETRY_MS } });
  });

  it('closes a socket with no successful check for a day (its reconnect re-verifies)', async () => {
    expect(await recheckDevice({ deviceId: 'd1', state: { verifiedAt: NOW - DEVICE_UNVERIFIED_LIMIT_MS, nextCheckAt: NOW }, now: NOW, deviceStatus: failing })).toEqual({ outcome: 'revoked' });
  });

  it('closes a socket whose token was rotated away (hash mismatch), PAN-6231', async () => {
    const due = { deviceId: 'd1', state: { verifiedAt: NOW - DEVICE_RECHECK_MS, nextCheckAt: NOW }, now: NOW } as const;
    const current = async () => ({ active: true, tokenHash: 'new-hash' });
    expect(await recheckDevice({ ...due, deviceStatus: current, expectedTokenHash: 'old-hash' })).toEqual({ outcome: 'revoked' });
    // The same hash keeps the socket; a missing tokenHash (older account Worker) skips the check.
    expect(await recheckDevice({ ...due, deviceStatus: current, expectedTokenHash: 'new-hash' })).toMatchObject({ outcome: 'active' });
    expect(await recheckDevice({ ...due, deviceStatus: async () => ({ active: true }), expectedTokenHash: 'old-hash' })).toMatchObject({ outcome: 'active' });
  });

  describe('the plan of the socket (PAN-8156)', () => {
    const due = { deviceId: 'd1', state: { verifiedAt: NOW - DEVICE_RECHECK_MS, nextCheckAt: NOW }, now: NOW } as const;
    const plan = (entitlement?: { plan: string; relay?: boolean; maxDevices?: number | null }) => async () => ({ active: true, entitlement });

    it.each([
      ['bought a plan', 'free', { plan: 'anywhere', relay: false, maxDevices: null }],
      ['added the relay', 'anywhere', { plan: 'anywhere', relay: true, maxDevices: null }],
      ['lost the plan', 'anywhere_relay', { plan: 'free', relay: false, maxDevices: 3 }],
    ] as const)('reports a change when the account %s', async (_name, expectedPlan, entitlement) => {
      expect(await recheckDevice({ ...due, deviceStatus: plan(entitlement), expectedPlan })).toEqual({ outcome: 'plan-changed' });
    });

    it.each([
      ['the same plan', 'anywhere_relay', { plan: 'anywhere', relay: true, maxDevices: null }],
      ['no plan (an expired grant, or an older account Worker)', 'free', undefined],
      ['a plan this Worker does not know', 'free', { plan: 'platinum' }],
    ] as const)('keeps the socket on %s', async (_name, expectedPlan, entitlement) => {
      expect(await recheckDevice({ ...due, deviceStatus: plan(entitlement), expectedPlan })).toMatchObject({ outcome: 'active' });
    });

    it('a revoked device is revoked, whatever its plan', async () => {
      const revoked = async () => ({ active: false, entitlement: { plan: 'anywhere' } });
      expect(await recheckDevice({ ...due, deviceStatus: revoked, expectedPlan: 'free' })).toEqual({ outcome: 'revoked' });
    });
  });

  it('treats a hung deviceStatus as a failed check, so it retries instead of stalling (PAN-6231)', async () => {
    vi.useFakeTimers();
    try {
      const hang = () => new Promise<{ active: boolean }>(() => {}); // never resolves
      const pending = recheckDevice({ deviceId: 'd1', state: { verifiedAt: NOW - DEVICE_RECHECK_MS, nextCheckAt: NOW }, now: NOW, deviceStatus: hang, timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toEqual({ outcome: 'retry', next: { verifiedAt: NOW - DEVICE_RECHECK_MS, nextCheckAt: NOW + DEVICE_RECHECK_RETRY_MS } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the interval seam and computes the due time', () => {
    expect(recheckIntervalMs(undefined)).toBe(DEVICE_RECHECK_MS);
    expect(recheckIntervalMs('0')).toBe(0);
    expect(recheckIntervalMs('nope')).toBe(DEVICE_RECHECK_MS);
    expect(nextCheckDue({ verifiedAt: 10 }, NOW, 5)).toBe(15);
    expect(nextCheckDue({ nextCheckAt: 7 }, NOW)).toBe(7);
  });
});

describe('nextRecheckAlarmAt (connect, PAN-6231)', () => {
  const socket = (over: Partial<RecheckSocket>): RecheckSocket => ({ open: true, deviceId: 'd-1', state: { verifiedAt: NOW }, ...over });

  it('arms no timer for the frame-driven test seam (interval 0)', () => {
    expect(nextRecheckAlarmAt([socket({})], NOW, 0)).toBeNull();
  });

  it('arms the earliest due check, at least a second ahead', () => {
    // Due far in the future: armed at that time.
    expect(nextRecheckAlarmAt([socket({ state: { verifiedAt: NOW } })], NOW, 10_000)).toBe(NOW + 10_000);
    // Already past-due: floored to a second ahead so it cannot spin.
    expect(nextRecheckAlarmAt([socket({ state: { nextCheckAt: NOW - 5_000 } })], NOW, 10_000)).toBe(NOW + 1_000);
  });

  it('skips a closing (non-OPEN) socket, so a revoked client that ignores the close cannot pin the alarm', () => {
    // The only socket is closing and past-due: it is not counted, so no timer is armed.
    expect(nextRecheckAlarmAt([socket({ open: false, state: { nextCheckAt: NOW - 5_000 } })], NOW, 10_000)).toBeNull();
    // A closing past-due socket beside an open one: the alarm follows the open one, not the past time.
    const sockets = [socket({ open: false, deviceId: 'd-closing', state: { nextCheckAt: NOW - 5_000 } }), socket({ deviceId: 'd-open', state: { verifiedAt: NOW } })];
    expect(nextRecheckAlarmAt(sockets, NOW, 10_000)).toBe(NOW + 10_000);
  });

  it('skips a socket with no device id', () => {
    expect(nextRecheckAlarmAt([socket({ deviceId: undefined, state: { nextCheckAt: NOW - 5_000 } })], NOW, 10_000)).toBeNull();
  });
});

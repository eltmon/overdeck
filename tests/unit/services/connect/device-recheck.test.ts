/**
 * PAN-5701: open sockets re-check their device with the account Worker, so a revoked device is
 * dropped even when the revocation push was missed.
 */
import { describe, expect, it } from 'vitest';
import {
  DEVICE_RECHECK_MS,
  DEVICE_RECHECK_RETRY_MS,
  DEVICE_UNVERIFIED_LIMIT_MS,
  nextCheckDue,
  recheckDevice,
  recheckIntervalMs,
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

  it('reads the interval seam and computes the due time', () => {
    expect(recheckIntervalMs(undefined)).toBe(DEVICE_RECHECK_MS);
    expect(recheckIntervalMs('0')).toBe(0);
    expect(recheckIntervalMs('nope')).toBe(DEVICE_RECHECK_MS);
    expect(nextCheckDue({ verifiedAt: 10 }, NOW, 5)).toBe(15);
    expect(nextCheckDue({ nextCheckAt: 7 }, NOW)).toBe(7);
  });
});

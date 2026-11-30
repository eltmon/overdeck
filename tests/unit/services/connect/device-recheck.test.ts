/**
 * PAN-5701: open sockets re-check their device with the account Worker, so a revoked device is
 * dropped even when the revocation push was missed.
 */
import { describe, expect, it } from 'vitest';
import { DEVICE_RECHECK_MS, recheckDevice } from '../../../../services/connect/src/device-recheck.ts';

const NOW = 50 * DEVICE_RECHECK_MS;
const status = (active: boolean) => async () => ({ active });

describe('recheckDevice (connect)', () => {
  it('reports a revoked device once a check is due', async () => {
    expect(await recheckDevice({ deviceId: 'd1', verifiedAt: NOW - DEVICE_RECHECK_MS, now: NOW, deviceStatus: status(false) })).toBe('revoked');
    expect(await recheckDevice({ deviceId: 'd1', verifiedAt: undefined, now: NOW, deviceStatus: status(false) })).toBe('revoked');
  });

  it('confirms an active device', async () => {
    expect(await recheckDevice({ deviceId: 'd1', verifiedAt: 0, now: NOW, deviceStatus: status(true) })).toBe('active');
  });

  it('skips when no check is due, without a device id, or without the RPC', async () => {
    let calls = 0;
    const counted = async () => { calls += 1; return { active: false }; };
    expect(await recheckDevice({ deviceId: 'd1', verifiedAt: NOW - DEVICE_RECHECK_MS + 1, now: NOW, deviceStatus: counted })).toBe('skip');
    expect(await recheckDevice({ deviceId: undefined, verifiedAt: 0, now: NOW, deviceStatus: counted })).toBe('skip');
    expect(calls).toBe(0);
    expect(await recheckDevice({ deviceId: 'd1', verifiedAt: 0, now: NOW, deviceStatus: undefined })).toBe('skip');
  });

  it('fails open when the account Worker errors', async () => {
    const failing = async () => { throw new Error('account down'); };
    expect(await recheckDevice({ deviceId: 'd1', verifiedAt: 0, now: NOW, deviceStatus: failing })).toBe('skip');
  });
});

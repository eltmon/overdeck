/**
 * PAN-5701: the backstop for a missed revocation push. An open socket's device is re-checked with
 * the account Worker at most every DEVICE_RECHECK_MS, on the socket's next frame.
 */
export const DEVICE_RECHECK_MS = 10 * 60 * 1000;

export type RecheckOutcome = 'skip' | 'active' | 'revoked';

/**
 * `skip` when no check is due, there is no device id, or the account Worker has no `deviceStatus`;
 * `active` or `revoked` from the account Worker. An RPC failure is `skip` (fail open: a flaky
 * account Worker must not drop every connection).
 */
export async function recheckDevice(input: {
  deviceId: string | undefined;
  verifiedAt: number | undefined;
  now: number;
  deviceStatus: ((deviceId: string) => Promise<{ active: boolean }>) | undefined;
}): Promise<RecheckOutcome> {
  if (!input.deviceId || !input.deviceStatus || input.now - (input.verifiedAt ?? 0) < DEVICE_RECHECK_MS) return 'skip';
  try {
    return (await input.deviceStatus(input.deviceId)).active ? 'active' : 'revoked';
  } catch {
    return 'skip';
  }
}

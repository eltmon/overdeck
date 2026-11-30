/**
 * PAN-5701: the backstop for a missed revocation push. An open socket's device is re-checked with
 * the account Worker's `deviceStatus` every DEVICE_RECHECK_MS; a failed check retries after
 * DEVICE_RECHECK_RETRY_MS, and a socket with no successful check for DEVICE_UNVERIFIED_LIMIT_MS is
 * closed (its reconnect re-verifies the token at upgrade, so this never strands a valid device).
 */
export const DEVICE_RECHECK_MS = 10 * 60 * 1000;
export const DEVICE_RECHECK_RETRY_MS = 60 * 1000;
export const DEVICE_UNVERIFIED_LIMIT_MS = 24 * 60 * 60 * 1000;

/** Kept in the socket attachment. */
export interface RecheckState {
  /** Last successful check (ms); absent on sockets accepted before PAN-5701. */
  verifiedAt?: number;
  /** When the next check is due (ms). */
  nextCheckAt?: number;
}

export type RecheckResult =
  | { outcome: 'skip' }
  | { outcome: 'active' | 'retry'; next: RecheckState }
  | { outcome: 'revoked' };

/** The `DEVICE_RECHECK_MS` var (a test seam) or the default. */
export function recheckIntervalMs(raw: string | undefined): number {
  const value = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEVICE_RECHECK_MS;
}

/** When the next check is due for `state`. */
export function nextCheckDue(state: RecheckState, now: number, intervalMs = DEVICE_RECHECK_MS): number {
  return state.nextCheckAt ?? (state.verifiedAt ?? now) + intervalMs;
}

export async function recheckDevice(input: {
  deviceId: string | undefined;
  state: RecheckState;
  now: number;
  deviceStatus: (deviceId: string) => Promise<{ active: boolean }>;
  intervalMs?: number;
}): Promise<RecheckResult> {
  const intervalMs = input.intervalMs ?? DEVICE_RECHECK_MS;
  if (!input.deviceId || input.now < nextCheckDue(input.state, input.now, intervalMs)) return { outcome: 'skip' };
  try {
    const { active } = await input.deviceStatus(input.deviceId);
    return active ? { outcome: 'active', next: { verifiedAt: input.now, nextCheckAt: input.now + intervalMs } } : { outcome: 'revoked' };
  } catch {
    if (input.state.verifiedAt !== undefined && input.now - input.state.verifiedAt >= DEVICE_UNVERIFIED_LIMIT_MS) return { outcome: 'revoked' };
    return { outcome: 'retry', next: { verifiedAt: input.state.verifiedAt, nextCheckAt: input.now + DEVICE_RECHECK_RETRY_MS } };
  }
}

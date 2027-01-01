/**
 * PAN-5701: the backstop for a missed revocation push. An open socket's device is re-checked with
 * the account Worker's `deviceStatus` every DEVICE_RECHECK_MS; a failed check retries after
 * DEVICE_RECHECK_RETRY_MS, and a socket with no successful check for DEVICE_UNVERIFIED_LIMIT_MS is
 * closed (its reconnect re-verifies the token at upgrade, so this never strands a valid device).
 *
 * PAN-8156: the same check carries the account's plan. A socket opened on another plan is closed so that it
 * reconnects and its hello stores the new one. This also covers a plan that simply ran out, which no event announces.
 */
import type { ConnectPlan } from '../../../packages/contracts/src/connect.ts';
import { connectPlanOf } from './account.ts';
import type { AccountDeviceStatus } from './account-types.ts';

export const DEVICE_RECHECK_MS = 10 * 60 * 1000;
export const DEVICE_RECHECK_RETRY_MS = 60 * 1000;
/** PAN-6231: a deviceStatus RPC past this is treated as a failed check (retried), so a hung account Worker never stalls the sweep. */
export const DEVICE_STATUS_TIMEOUT_MS = 5 * 1000;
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
  | { outcome: 'revoked' }
  | { outcome: 'plan-changed' };

/** The `DEVICE_RECHECK_MS` var (a test seam) or the default. */
export function recheckIntervalMs(raw: string | undefined): number {
  const value = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEVICE_RECHECK_MS;
}

/** When the next check is due for `state`. */
export function nextCheckDue(state: RecheckState, now: number, intervalMs = DEVICE_RECHECK_MS): number {
  return state.nextCheckAt ?? (state.verifiedAt ?? now) + intervalMs;
}

/** A socket as the alarm scheduler sees it: whether it is OPEN, its device id, and its re-check state. */
export interface RecheckSocket {
  open: boolean;
  deviceId: string | undefined;
  state: RecheckState;
}

/**
 * PAN-6231: when the device-re-check alarm should next fire, or null for no timer. A socket that is
 * not OPEN (e.g. closing because it was just revoked) keeps its past-due check time, so it is
 * skipped — otherwise a client that ignores the close would pin the alarm in the past and spin it.
 * The result is at least a second ahead for the same reason: a socket may go closing between this
 * call and the alarm firing. `intervalMs` of 0 is the frame-driven test seam and arms no timer.
 */
export function nextRecheckAlarmAt(sockets: Iterable<RecheckSocket>, now: number, intervalMs: number): number | null {
  if (intervalMs <= 0) return null;
  let earliest: number | null = null;
  for (const socket of sockets) {
    if (!socket.open || !socket.deviceId) continue;
    const due = nextCheckDue(socket.state, now, intervalMs);
    if (earliest === null || due < earliest) earliest = due;
  }
  return earliest === null ? null : Math.max(now + 1_000, earliest);
}

export async function recheckDevice(input: {
  deviceId: string | undefined;
  state: RecheckState;
  now: number;
  deviceStatus: (deviceId: string) => Promise<AccountDeviceStatus>;
  intervalMs?: number;
  /** PAN-6231: the hash of the token this socket authenticated with; a mismatch means a rotated-away token. */
  expectedTokenHash?: string;
  /** PAN-8156: the plan this socket was opened on. */
  expectedPlan?: ConnectPlan;
  /** PAN-6231: how long to wait for the deviceStatus RPC before treating it as a failed check. */
  timeoutMs?: number;
}): Promise<RecheckResult> {
  const intervalMs = input.intervalMs ?? DEVICE_RECHECK_MS;
  if (!input.deviceId || input.now < nextCheckDue(input.state, input.now, intervalMs)) return { outcome: 'skip' };
  const deviceId = input.deviceId;
  try {
    const status = await withTimeout(() => input.deviceStatus(deviceId), input.timeoutMs ?? DEVICE_STATUS_TIMEOUT_MS);
    if (!status.active) return { outcome: 'revoked' };
    // PAN-6231: the account Worker reports the device's current token hash; a socket on a different
    // (rotated-away) hash is closed. Older account Workers omit tokenHash, so this skips the check.
    if (input.expectedTokenHash !== undefined && status.tokenHash !== undefined && input.expectedTokenHash !== status.tokenHash) {
      return { outcome: 'revoked' };
    }
    // PAN-8156: no plan reported, or one this Worker does not know, is no plan change.
    const plan = connectPlanOf(status.entitlement);
    if (input.expectedPlan !== undefined && plan !== null && plan !== input.expectedPlan) return { outcome: 'plan-changed' };
    return { outcome: 'active', next: { verifiedAt: input.now, nextCheckAt: input.now + intervalMs } };
  } catch {
    if (input.state.verifiedAt !== undefined && input.now - input.state.verifiedAt >= DEVICE_UNVERIFIED_LIMIT_MS) return { outcome: 'revoked' };
    return { outcome: 'retry', next: { verifiedAt: input.state.verifiedAt, nextCheckAt: input.now + DEVICE_RECHECK_RETRY_MS } };
  }
}

/** Runs `fn` but rejects if it takes longer than `ms`, so a hung RPC is treated as a failed check. */
async function withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('deviceStatus timed out')), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Device identity via the account service's `AccountRpc` binding (PAN-4293), typed structurally so
 * this Worker never imports the account Worker's code. Copies services/share/src/account.ts.
 *
 * The plan comes from `entitlement` (PAN-2356 D-2356-3; `anywhere` split by the relay add-on, PAN-4294 D-13). An
 * account service that returns no entitlement, or a plan this Worker does not know, is reported as
 * `account_service_outdated`.
 */
import type { ConnectPlan } from '../../../packages/contracts/src/connect.ts';
import type { AccountBinding, AccountVerifyResult } from './account-types.ts';
import type { ConnectIdentity, Env } from './env.ts';
import { bytesToHex } from './fingerprint.ts';

/** The sha256-hex hash of a device token, the same encoding the account service stores as token_hash (PAN-6231). */
async function tokenHashOf(token: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

export type { AccountBinding, AccountVerifyResult } from './account-types.ts';

export type VerifyIdentityResult =
  | { ok: true; identity: ConnectIdentity }
  | { ok: false; status: 401 | 403 | 503; error: string };

/** A device token: `odd_` + 64 lowercase hex (PAN-4293 TOKEN_RE). */
const DEVICE_BEARER_RE = /^Bearer (odd_[0-9a-f]{64})$/;

/** The phone's subprotocol carrying its device token (PAN-4823 W-CON2): browsers cannot set Authorization on a WebSocket. */
export const BEARER_SUBPROTOCOL_PREFIX = 'overdeck.bearer.';
const DEVICE_TOKEN_RE = /^odd_[0-9a-f]{64}$/;

/**
 * The device token of a directory upgrade and, when it came from the subprotocol, the exact
 * protocol string to echo. `Authorization` wins when present (machines); otherwise the first
 * `overdeck.bearer.` entry of `Sec-WebSocket-Protocol`.
 */
export function directoryToken(headers: Headers): { authorization: string | null; protocol: string | null } {
  const authorization = headers.get('Authorization');
  if (authorization !== null) return { authorization, protocol: null };
  const offered = (headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((p) => p.trim());
  const protocol = offered.find((p) => p.startsWith(BEARER_SUBPROTOCOL_PREFIX)) ?? null;
  if (protocol === null) return { authorization: null, protocol: null };
  const token = protocol.slice(BEARER_SUBPROTOCOL_PREFIX.length);
  return DEVICE_TOKEN_RE.test(token) ? { authorization: `Bearer ${token}`, protocol } : { authorization: null, protocol: null };
}

/** The directory plan for an entitlement: `free`/`tester` as-is, `anywhere` by its relay flag, anything else null. */
export function connectPlanOf(entitlement: { plan: string; relay?: boolean } | undefined): ConnectPlan | null {
  const plan = entitlement?.plan;
  if (plan === 'free' || plan === 'tester') return plan;
  if (plan === 'anywhere') return entitlement?.relay === true ? 'anywhere_relay' : 'anywhere';
  return null;
}

export async function verifyIdentity(env: Env, authorization: string | null): Promise<VerifyIdentityResult> {
  const match = DEVICE_BEARER_RE.exec(authorization ?? '');
  if (!match) return { ok: false, status: 401, error: 'invalid_token' };

  let result: AccountVerifyResult;
  try {
    result = await env.ACCOUNT.verifyDevice(match[1] as string);
  } catch {
    return { ok: false, status: 503, error: 'account_unavailable' };
  }

  if (!result.ok) {
    return { ok: false, status: result.error === 'grant_expired' ? 403 : 401, error: result.error };
  }
  const plan = connectPlanOf(result.entitlement);
  if (plan === null) return { ok: false, status: 503, error: 'account_service_outdated' };
  return {
    ok: true,
    identity: {
      userId: result.userId,
      githubId: result.githubId,
      deviceId: result.deviceId,
      // PAN-5700: null ⇒ the account Worker predates environment ids (registration as before PAN-5700); '' ⇒ it
      // reports the device as unbound (refused); otherwise the device's environment.
      environmentId: typeof result.environmentId === 'string' ? result.environmentId : null,
      plan,
      maxDevices: result.entitlement?.maxDevices ?? null,
      // PAN-6231: the token this socket authenticated with, so the re-check can drop it after a rotation.
      tokenHash: await tokenHashOf(match[1] as string),
    },
  };
}

/**
 * Viewer and host identity via the account service's `AccountRpc` binding (PAN-4293), typed
 * structurally so this Worker never imports the account Worker's code (PRD PAN-658 "Identity").
 *
 * `githubLogin` is optional here because the PAN-4293 contract predates it (D-R3-5): an account
 * service that does not return it yet is reported as `account_service_outdated`, never guessed.
 */
import type { ShareIdentity } from '../../../packages/contracts/src/sharing.ts';
import type { Env } from './env.ts';

export type AccountVerifyResult =
  | {
      ok: true;
      userId: string;
      githubId: number;
      githubLogin?: string;
      deviceId: string;
      /** What the account's plan includes (PAN-8155 reads `relay` only). */
      entitlement?: { relay: boolean };
    }
  | { ok: false; error: 'invalid_token' | 'device_revoked' | 'grant_expired' | 'account_deleted' };

/** AccountRpc.redeemWebCode result (PAN-4481 FR-3); mirrors the account Worker's RedeemResult. */
export type AccountRedeemResult =
  | { ok: true; accessToken: string; deviceId: string; label: string }
  | { ok: false; error: 'invalid_request' | 'invalid_grant' | 'access_denied' };

export interface AccountBinding {
  verifyDevice(token: string): Promise<AccountVerifyResult>;
  /** Exchanges a code issued to this Worker's `/auth/callback` for a `web` device token. */
  redeemWebCode(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<AccountRedeemResult>;
  /** Revokes the device of a valid token. */
  signOutDevice(token: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** PAN-5701: whether a device may still hold open sockets. Optional so an older account Worker keeps working. */
  deviceStatus?(deviceId: string): Promise<{ active: boolean }>;
}

export type VerifyIdentityResult =
  | {
      ok: true;
      identity: ShareIdentity;
      /** PAN-5701: kept off ShareIdentity, which other participants see. */
      deviceId: string;
      /** PAN-8155: the plan includes the relay. Kept off ShareIdentity too. */
      relay: boolean;
    }
  | { ok: false; status: 401 | 403 | 503; error: string };

/** A device token: `odd_` + 64 lowercase hex (PAN-4293 TOKEN_RE). */
const DEVICE_BEARER_RE = /^Bearer (odd_[0-9a-f]{64})$/;

export const GITHUB_AVATAR_BASE = 'https://avatars.githubusercontent.com/u/';

/** `Authorization: Bearer odd_…` → the verified identity. */
export async function verifyIdentity(env: Env, authorization: string | null): Promise<VerifyIdentityResult> {
  const match = DEVICE_BEARER_RE.exec(authorization ?? '');
  if (!match) return { ok: false, status: 401, error: 'invalid_token' };
  return verifyDeviceIdentity(env, match[1] as string);
}

/** A raw device token (from a bearer header or the sealed web session) → the verified identity. */
export async function verifyDeviceIdentity(env: Env, token: string): Promise<VerifyIdentityResult> {
  let result: AccountVerifyResult;
  try {
    result = await env.ACCOUNT.verifyDevice(token);
  } catch {
    return { ok: false, status: 503, error: 'account_unavailable' };
  }

  if (!result.ok) {
    return { ok: false, status: result.error === 'grant_expired' ? 403 : 401, error: result.error };
  }
  if (typeof result.githubLogin !== 'string' || result.githubLogin === '') {
    return { ok: false, status: 503, error: 'account_service_outdated' };
  }
  return {
    ok: true,
    identity: { githubId: result.githubId, login: result.githubLogin, avatarUrl: GITHUB_AVATAR_BASE + result.githubId },
    deviceId: result.deviceId,
    relay: result.entitlement?.relay === true,
  };
}

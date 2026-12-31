/**
 * Types consumed by other hosted services (PRD PAN-4293 §7.8, §7.13, D-16).
 * The hosted vault (PAN-4297) imports VerifyResult, AccountDataHolder and quotaDecision from here;
 * the share Worker (PAN-4481) mirrors RedeemWebCodeInput, RedeemResult and SignOutResult structurally.
 */
import type { Entitlement } from './entitlement.ts';

export type { Entitlement, Lapse } from './entitlement.ts';
export { quotaDecision, DEFAULT_STORAGE_CAP_BYTES, FREE_STORAGE_CAP_BYTES } from './entitlement.ts';
export type { AccountDataHolder } from './env.ts';

export type VerifyError = 'invalid_token' | 'device_revoked' | 'grant_expired' | 'account_deleted';

export type VerifyResult =
  | { ok: true; userId: string; githubId: number; githubLogin: string; deviceId: string; /** PAN-5700: '' when none was recorded. */ environmentId: string; entitlement: Entitlement }
  | { ok: false; error: VerifyError };

/** AccountRpc.redeemWebCode input (PAN-4481 FR-3): the share Worker redeems a code issued to its callback. */
export interface RedeemWebCodeInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

/** The result of redeeming a PKCE authorization code; the same rules and errors as POST /oauth/token. */
export type RedeemResult =
  | { ok: true; accessToken: string; deviceId: string; label: string }
  | { ok: false; error: 'invalid_request' | 'invalid_grant' | 'access_denied' };

/** AccountRpc.redeemConnectCode input (PAN-6957 FR-4): connect redeems an owner-check code issued to its /i/<provider>/owner URL. */
export interface RedeemConnectCodeInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  /** The install link's state, `<accountDoId>.<nonce>`: the code is bound to it. */
  state: string;
}

/** The result of redeeming a connect owner-check code: who the browser signed in as, or why not. */
export type RedeemConnectCodeResult =
  | { ok: true; userId: string; githubLogin: string }
  | { ok: false; error: 'invalid_request' | 'invalid_grant' | 'access_denied' };

/** AccountRpc.signOutDevice result (PAN-4481 FR-4). */
export type SignOutResult = { ok: true } | { ok: false; error: VerifyError };

/**
 * AccountRpc.deviceStatus (PAN-5701): whether a device id may still hold open sockets. PAN-6231: the
 * active result also carries the device's current token hash (sha256 hex), so a caller holding a
 * socket can detect an in-place token rotation (same device id, new token) and close the stale
 * socket. Older callers ignore the field; it is additive.
 *
 * PAN-8156: `entitlement` is the plan verifyDevice would answer now, so the directory can drop a socket that was
 * opened on another plan. It is absent when the account may not sign in any more (verifyDevice: grant_expired),
 * because that is not a plan change.
 */
export type DeviceStatusResult =
  | { active: true; tokenHash?: string; entitlement?: Pick<Entitlement, 'plan' | 'relay' | 'maxDevices'> }
  | { active: false; reason: 'unknown_device' | 'device_revoked' | 'account_deleted' };

/**
 * AccountRpc.vaultEntitlement (PAN-4297): the entitlement of an account by its user id, for the vault's
 * lapse check, which no device token starts. `account_deleted` also stands for an unknown account.
 */
export type VaultEntitlementResult = { ok: true; entitlement: Entitlement } | { ok: false; error: 'account_deleted' | 'no_access' };

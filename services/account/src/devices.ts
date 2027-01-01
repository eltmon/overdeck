/**
 * Device tokens, device records and verifyDevice (PRD PAN-4293 §7.8, D-5, D-6, D-17, D-18).
 *
 * A device token is `odd_` + 64 hex (256 bits); only its SHA-256 hex hash is stored. The plaintext exists
 * only in mintDevice()'s return value. Revocation is a column write, and verification is one D1 lookup
 * with no cache in front of it, so a revoked token is refused on the very next request (FR-5).
 */
import type { DeviceStatusResult, SignOutResult, VaultEntitlementResult, VerifyError, VerifyResult } from './contract.ts';
import { forgetInDirectory } from './directory-forget.ts';
import { randomHex, sha256Hex } from './crypto.ts';
import { billingStateFor, type SubscriptionAccessRow } from './billing/access.ts';
import { entitlementFor, type Entitlement } from './entitlement.ts';
import type { RequestContext } from './env.ts';
import { isOwner, type GrantsContext } from './grants.ts';
import { json } from './http.ts';
import { releaseHostnamesForDevice, releaseHostnamesForUser } from './mcp-hostnames.ts';

export type DeviceContext = GrantsContext;

export const TOKEN_RE = /^odd_[0-9a-f]{64}$/;
export const PLATFORM_RE = /^((linux|darwin|win32)-(x64|arm64)|(ios|android)-arm64|web)$/;
export const ENVIRONMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const LABEL_MAX_LENGTH = 64;
/** D-18: last_used_at is written at most once per device per 5 minutes. */
export const LAST_USED_THROTTLE_MS = 5 * 60_000;

export type RevokedBy = 'user' | 'operator' | 'account-deletion';

export interface DeviceRow {
  device_id: string;
  user_id: string;
  token_hash: string;
  platform: string;
  label: string;
  environment_id: string;
  /** 1 when this device holds its environment (migration 0006). */
  environment_bound: number;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  revoked_by: RevokedBy | null;
  /** When the directory confirmed that it deleted this revoked device's records (migration 0015). */
  directory_forgotten_at: number | null;
}

export function isValidPlatform(platform: string): boolean {
  return PLATFORM_RE.test(platform);
}

export function isValidEnvironmentId(environmentId: string): boolean {
  return ENVIRONMENT_ID_RE.test(environmentId);
}

/** D-17: 1–64 characters after trimming, no control characters. Returns the normalized label or null. */
export function normalizeLabel(label: unknown): string | null {
  if (typeof label !== 'string') return null;
  const trimmed = label.trim();
  if (trimmed.length < 1 || trimmed.length > LABEL_MAX_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/** PAN-7909: the operating system of a desktop platform, else null. */
export function systemName(platform: string): 'Linux' | 'macOS' | 'Windows' | null {
  if (platform.startsWith('linux-')) return 'Linux';
  if (platform.startsWith('darwin-')) return 'macOS';
  if (platform.startsWith('win32-')) return 'Windows';
  return null;
}

/** D-17 default labels: never the hostname. */
export function defaultLabel(platform: string): string {
  if (platform === 'web') return 'Web browser';
  if (platform.startsWith('darwin-')) return 'macOS device';
  if (platform.startsWith('win32-')) return 'Windows device';
  if (platform.startsWith('ios-')) return 'iPhone';
  if (platform.startsWith('android-')) return 'Android phone';
  return 'Linux device';
}

export interface MintedDevice {
  token: string;
  deviceId: string;
  label: string;
}

/**
 * The /oauth/token error for an old client signing in again on a desktop whose environment is held (see
 * mintDevice). Older clients print the error code, so the code itself tells the person what to do.
 */
export const CLIENT_UPDATE_REQUIRED = 'update_overdeck_then_sign_in_again';
export const CLIENT_UPDATE_REQUIRED_DESCRIPTION = 'This version of Overdeck cannot sign in again on this machine. Update Overdeck, then sign in again.';
const DESKTOP_PLATFORM_RE = /^(linux|darwin|win32)-/;

/** The `current_token` field of a /oauth/token body: undefined when the field is absent (an older client). */
export function currentTokenOf(form: URLSearchParams): string | undefined {
  return form.has('current_token') ? (form.get('current_token') ?? '') : undefined;
}

export type MintResult = ({ ok: true } & MintedDevice) | { ok: false; error: typeof CLIENT_UPDATE_REQUIRED };

/**
 * Mints a device token for (userId, environmentId).
 *
 * `currentToken` is the token the signing-in client already holds, if any. When it is the token of an active
 * device of this user in this environment, that device's token is rotated in place (same deviceId and label;
 * the old token stops working). Without that proof nothing existing changes: a new device row is inserted. The
 * new row holds the environment (`environment_bound` = 1, reported by verifyDevice) only when no active device
 * of this user holds it yet. A proven rotation of a device that does not hold it takes it on the same terms. Otherwise it is unbound, and the directory refuses it as a machine until the
 * device holding the environment is revoked and the client signs in again.
 *
 * `currentToken` undefined means the client sent no `current_token` field at all: an Overdeck from before
 * clients sent one. For a desktop platform whose environment is already held, that sign-in is refused with
 * CLIENT_UPDATE_REQUIRED instead of minting an unbound device the client would store and then be refused by
 * the directory. Phones, browsers and current clients (an empty field means "no token") are never refused.
 */
export async function mintDevice(
  rc: DeviceContext,
  userId: string,
  platform: string,
  environmentId: string,
  currentToken?: string | null,
): Promise<MintResult> {
  if (!isValidPlatform(platform)) throw new Error(`mintDevice: invalid platform ${JSON.stringify(platform)}`);
  if (!isValidEnvironmentId(environmentId)) throw new Error('mintDevice: invalid environmentId');
  const token = `odd_${randomHex(32)}`;
  const tokenHash = await sha256Hex(token);
  const db = rc.env.DB;

  // Whether an active device of this user other than `exceptDeviceId` holds the environment.
  const heldByAnother = async (exceptDeviceId: string | null) =>
    (await db
      .prepare('SELECT 1 AS held FROM devices WHERE user_id = ? AND environment_id = ? AND environment_bound = 1 AND revoked_at IS NULL AND device_id != ?')
      .bind(userId, environmentId, exceptDeviceId ?? '')
      .first<{ held: number }>()) !== null;
  const isUniqueViolation = (error: unknown) => /UNIQUE/i.test(error instanceof Error ? error.message : String(error));

  if (typeof currentToken === 'string' && TOKEN_RE.test(currentToken)) {
    const proven = await db
      .prepare(
        'SELECT device_id, label, token_hash, environment_bound FROM devices WHERE user_id = ? AND environment_id = ? AND token_hash = ? AND revoked_at IS NULL',
      )
      .bind(userId, environmentId, await sha256Hex(currentToken))
      .first<{ device_id: string; label: string; token_hash: string; environment_bound: number }>();
    if (proven) {
      // A proven device that does not hold its environment takes it when no other active device does: the same
      // freshly approved sign-in that binds a free environment without proof, so no extra power.
      const bind = proven.environment_bound !== 1 && !(await heldByAnother(proven.device_id));
      // Compare-and-swap on the old hash: two rotations with one proof cannot both win.
      const rotate = (withBind: boolean) =>
        db
          .prepare(
            `UPDATE devices SET token_hash = ?, platform = ?, last_used_at = NULL${withBind ? ', environment_bound = 1' : ''} WHERE device_id = ? AND token_hash = ? AND revoked_at IS NULL`,
          )
          .bind(tokenHash, platform, proven.device_id, proven.token_hash)
          .run();
      let rotated;
      try {
        rotated = await rotate(bind);
      } catch (error) {
        // Another sign-in took the environment between the check and the update: rotate without it.
        if (!bind || !isUniqueViolation(error)) throw error;
        rotated = await rotate(false);
      }
      if (rotated.meta.changes === 1) return { ok: true, token, deviceId: proven.device_id, label: proven.label };
    }
  }

  const deviceId = crypto.randomUUID();
  const label = defaultLabel(platform);
  const insert = (bound: 0 | 1) =>
    db
      .prepare(
        'INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, environment_bound, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(deviceId, userId, tokenHash, platform, label, environmentId, bound, rc.deps.now())
      .run();
  if (await heldByAnother(null)) {
    if (currentToken === undefined && DESKTOP_PLATFORM_RE.test(platform)) return { ok: false, error: CLIENT_UPDATE_REQUIRED };
    await insert(0);
    return { ok: true, token, deviceId, label };
  }
  try {
    await insert(1);
  } catch (error) {
    // A concurrent sign-in took the environment first: this one is unbound.
    if (!isUniqueViolation(error)) throw error;
    await insert(0);
  }
  return { ok: true, token, deviceId, label };
}

/** What decides an account's entitlement, read with ACCESS_COLUMNS. */
interface AccessRow {
  github_id: number;
  deleted_at: number | null;
  grant_github_id: number | null;
  storage_cap_bytes: number | null;
  grant_entitlement: string | null;
  grant_expires_at: number | null;
  /** JSON array of the user's subscription rows (PAN-4294 NFR-7: still one statement). */
  subscriptions_json: string;
}

/** The columns of an AccessRow; needs `users u` and `grants g` in the statement. */
const ACCESS_COLUMNS = `u.github_id, u.deleted_at,
            g.github_id AS grant_github_id, g.storage_cap_bytes, g.entitlement AS grant_entitlement, g.expires_at AS grant_expires_at,
            (SELECT json_group_array(json_object('subscription_id', s.subscription_id, 'product_key', s.product_key,
                     'status', s.status, 'paid_through', s.paid_through, 'founding', s.founding, 'revoked_at', s.revoked_at,
                     'ended_at', s.ended_at))
               FROM subscriptions s WHERE s.user_id = u.user_id) AS subscriptions_json`;

/**
 * The entitlement of an account, and whether its access has ended (D-15). verifyDevice and deviceStatus both use it:
 * with two computations the directory would close a socket for a plan change that its reconnect does not see, again
 * and again (PAN-8156).
 */
function accessOf(rc: DeviceContext, row: AccessRow): { entitlement: Entitlement; owner: boolean; grantExpired: boolean } {
  const now = rc.deps.now();
  const owner = isOwner(rc, row.github_id);
  const grantActive = row.grant_github_id !== null && (row.grant_expires_at === null || row.grant_expires_at > now);
  const billing = billingStateFor(JSON.parse(row.subscriptions_json) as SubscriptionAccessRow[], now);
  const grantPick = grantActive ? { storage_cap_bytes: row.storage_cap_bytes, entitlement: row.grant_entitlement ?? 'tester' } : null;
  // A subscriber stays allowed without a grant, so a lapsed one can always read and export (PAN-4294 FR-7).
  return { entitlement: entitlementFor(grantPick, billing, owner), owner, grantExpired: !owner && !grantActive && !billing.hasLiveRow };
}

interface LookupRow extends AccessRow {
  device_id: string;
  user_id: string;
  environment_id: string;
  environment_bound: number;
  revoked_at: number | null;
  last_used_at: number | null;
  github_login: string;
}

/** Everything a request handler needs about an authenticated device. */
export interface DeviceAuth {
  userId: string;
  githubId: number;
  githubLogin: string;
  deviceId: string;
  /** PAN-5700: the environment the device token was minted for ('' when none was recorded). */
  environmentId: string;
  entitlement: Entitlement;
  /** D-15: true when the account is neither the owner nor holds an unexpired grant nor has a non-revoked subscription. */
  grantExpired: boolean;
  grantExpiresAt: number | null;
}

export type DeviceLookup = { ok: true; auth: DeviceAuth } | { ok: false; error: VerifyError };

/** One D1 lookup by token hash across devices → users → grants (+ subscriptions subquery), then the D-18 last_used_at throttle. */
export async function lookupDevice(rc: DeviceContext, token: string): Promise<DeviceLookup> {
  if (!TOKEN_RE.test(token)) return { ok: false, error: 'invalid_token' };
  const now = rc.deps.now();
  const row = await rc.env.DB.prepare(
    `SELECT d.device_id, d.user_id, d.environment_id, d.environment_bound, d.revoked_at, d.last_used_at,
            u.github_login, ${ACCESS_COLUMNS}
     FROM devices d
     JOIN users u ON u.user_id = d.user_id
     LEFT JOIN grants g ON g.github_id = u.github_id
     WHERE d.token_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<LookupRow>();
  if (!row) return { ok: false, error: 'invalid_token' };
  if (row.deleted_at !== null) return { ok: false, error: 'account_deleted' };
  if (row.revoked_at !== null) return { ok: false, error: 'device_revoked' };

  const { entitlement, owner, grantExpired } = accessOf(rc, row);

  if (row.last_used_at === null || row.last_used_at < now - LAST_USED_THROTTLE_MS) {
    await rc.env.DB.prepare('UPDATE devices SET last_used_at = ? WHERE device_id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
      .bind(now, row.device_id, now - LAST_USED_THROTTLE_MS)
      .run();
  }

  return {
    ok: true,
    auth: {
      userId: row.user_id,
      githubId: row.github_id,
      githubLogin: row.github_login,
      deviceId: row.device_id,
      // '' for a device that does not hold its environment: the directory refuses it as a machine.
      environmentId: row.environment_bound === 1 ? (row.environment_id ?? '') : '',
      entitlement,
      grantExpired,
      grantExpiresAt: owner ? null : row.grant_expires_at,
    },
  };
}

/** FR-6: the AccountRpc.verifyDevice contract. */
export async function verifyDeviceToken(rc: DeviceContext, token: string): Promise<VerifyResult> {
  const found = await lookupDevice(rc, token);
  if (!found.ok) return found;
  if (found.auth.grantExpired) return { ok: false, error: 'grant_expired' };
  const { userId, githubId, githubLogin, deviceId, environmentId, entitlement } = found.auth;
  return { ok: true, userId, githubId, githubLogin, deviceId, environmentId, entitlement };
}

/**
 * AccountRpc.signOutDevice (PAN-4481 FR-4): the device of a valid token revokes itself. A lapsed grant still
 * signs out, so a browser whose grant expired can leave cleanly.
 */
export async function signOutDeviceToken(rc: DeviceContext, token: string): Promise<SignOutResult> {
  const found = await lookupDevice(rc, token);
  if (!found.ok) return found;
  await revokeDevice(rc, found.auth.userId, found.auth.deviceId, 'user');
  return { ok: true };
}

export type AuthenticateResult = { ok: true; auth: DeviceAuth } | { ok: false; response: Response };

/**
 * Reads `Authorization: Bearer odd_…`. invalid_token / device_revoked / account_deleted → 401 with
 * WWW-Authenticate; grant_expired → 403 unless the route allows expired grants (D-15).
 */
export async function authenticateRequest(req: Request, rc: DeviceContext, opts: { allowExpiredGrant?: boolean } = {}): Promise<AuthenticateResult> {
  const header = req.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const found = await lookupDevice(rc, match?.[1] ?? '');
  if (!found.ok) {
    return { ok: false, response: json({ error: found.error }, 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }) };
  }
  if (found.auth.grantExpired && !opts.allowExpiredGrant) {
    return { ok: false, response: json({ error: 'grant_expired' }, 403) };
  }
  return found;
}

/** The user's active devices, oldest first. */
export async function listDevicesForUser(rc: DeviceContext, userId: string): Promise<DeviceRow[]> {
  const { results } = await rc.env.DB.prepare('SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at ASC, device_id ASC')
    .bind(userId)
    .all<DeviceRow>();
  return results;
}

/** PAN-7909: device id to platform, revoked rows included, because a signed-out machine still needs a name. */
export async function devicePlatforms(rc: DeviceContext, userId: string): Promise<Map<string, string>> {
  const { results } = await rc.env.DB.prepare('SELECT device_id, platform FROM devices WHERE user_id = ?')
    .bind(userId)
    .all<{ device_id: string; platform: string }>();
  return new Map(results.map((row) => [row.device_id, row.platform]));
}

/** Renames one of the user's active devices; null when it is not theirs or is revoked. `label` must already be normalized. */
export async function renameDevice(rc: DeviceContext, userId: string, deviceId: string, label: string): Promise<DeviceRow | null> {
  return rc.env.DB.prepare('UPDATE devices SET label = ? WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL RETURNING *')
    .bind(label, deviceId, userId)
    .first<DeviceRow>();
}

/** Revokes one of the user's active devices; false when it is not theirs or already revoked. */
export async function revokeDevice(rc: DeviceContext, userId: string, deviceId: string, revokedBy: RevokedBy = 'user'): Promise<boolean> {
  const result = await rc.env.DB.prepare('UPDATE devices SET revoked_at = ?, revoked_by = ? WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL')
    .bind(rc.deps.now(), revokedBy, deviceId, userId)
    .run();
  const revoked = result.meta.changes > 0;
  // PAN-5490 FR-10: a revoked device's MCP relay hostname is released.
  if (revoked) await releaseHostnamesForDevice(rc, deviceId).run();
  // PAN-5701: a revoked device loses its open directory sockets now, not at its next reconnect.
  // PAN-7699: and its directory records.
  if (revoked) await forgetInDirectory(rc, userId, deviceId);
  return revoked;
}

/** PAN-5701 (AccountRpc.deviceStatus): whether a device id may still hold open sockets, and on which plan (PAN-8156). */
export async function deviceStatus(rc: DeviceContext, deviceId: string): Promise<DeviceStatusResult> {
  const row = await rc.env.DB.prepare(
    `SELECT d.revoked_at, d.token_hash, ${ACCESS_COLUMNS}
     FROM devices d
     JOIN users u ON u.user_id = d.user_id
     LEFT JOIN grants g ON g.github_id = u.github_id
     WHERE d.device_id = ?`,
  )
    .bind(deviceId)
    .first<AccessRow & { revoked_at: number | null; token_hash: string; deleted_at: number | null }>();
  if (!row) return { active: false, reason: 'unknown_device' };
  if (row.deleted_at !== null) return { active: false, reason: 'account_deleted' };
  if (row.revoked_at !== null) return { active: false, reason: 'device_revoked' };
  const { entitlement, grantExpired } = accessOf(rc, row);
  return {
    active: true,
    // PAN-6231: the device's current token hash, so a caller can drop a socket opened on a rotated-away token.
    tokenHash: row.token_hash,
    // Without access entitlementFor answers its default `tester`, which is no plan of this account.
    ...(grantExpired ? {} : { entitlement: { plan: entitlement.plan, relay: entitlement.relay, maxDevices: entitlement.maxDevices } }),
  };
}

/** AccountRpc.vaultEntitlement (PAN-4297): the same rule as for a device token, by user id. */
export async function vaultEntitlement(rc: DeviceContext, userId: string): Promise<VaultEntitlementResult> {
  const row = await rc.env.DB.prepare(`SELECT ${ACCESS_COLUMNS} FROM users u LEFT JOIN grants g ON g.github_id = u.github_id WHERE u.user_id = ?`)
    .bind(userId)
    .first<AccessRow>();
  if (!row || row.deleted_at !== null) return { ok: false, error: 'account_deleted' };
  const { entitlement, grantExpired } = accessOf(rc, row);
  return grantExpired ? { ok: false, error: 'no_access' } : { ok: true, entitlement };
}

/** Revokes every active device of a user at once (operator revoke and account deletion). */
export function revokeAllForUserStatement(rc: DeviceContext, userId: string, revokedBy: RevokedBy): D1PreparedStatement {
  return rc.env.DB.prepare('UPDATE devices SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND revoked_at IS NULL').bind(rc.deps.now(), revokedBy, userId);
}

export async function revokeAllForUser(rc: DeviceContext, userId: string, revokedBy: RevokedBy): Promise<number> {
  const result = await revokeAllForUserStatement(rc, userId, revokedBy).run();
  // PAN-5490 FR-10: every MCP relay hostname of the user is released; releasing nothing is harmless.
  await releaseHostnamesForUser(rc, userId).run();
  if (result.meta.changes > 0) await forgetInDirectory(rc, userId, null);
  return result.meta.changes;
}

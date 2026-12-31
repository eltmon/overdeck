/**
 * The accounts and the plan the operator gives them; in invite mode this list is the allowlist (PRD PAN-4293 §7.12, D-1, D-10, D-11, D-15, D-22).
 *
 * The `grants` table IS the allowlist; only the admin screen writes it. isAllowed() is the gate every
 * sign-in and every token exchange passes before anything is minted. The owner (OWNER_GITHUB_ID) has no
 * grant row and is always allowed. PAN-5455 D-8: an operator revoke also blocks the account in `blocked_accounts`,
 * so it cannot sign in or sign up again; Add, Allow and Unblock lift the block.
 */
import { forgetInDirectory } from './directory-forget.ts';
import type { RequestContext } from './env.ts';
import { releaseHostnamesForGithubId } from './mcp-hostnames.ts';

/** What the allowlist needs from the request: the database, the clock and the owner id. */
export type GrantsContext = Pick<RequestContext, 'env' | 'deps' | 'config'>;

export type GrantedVia = 'admin-add' | 'admin-allow-pending' | 'open-signup';
export type SignInFlow = 'pkce' | 'device';

export interface GrantRow {
  github_id: number;
  github_login: string;
  entitlement: string;
  storage_cap_bytes: number | null;
  note: string | null;
  granted_at: number;
  expires_at: number | null;
  granted_via: GrantedVia;
}

export interface GrantWithStats extends GrantRow {
  active_devices: number;
  last_seen_at: number | null;
}

export interface BlockedAccountRow {
  github_id: number;
  github_login: string;
  blocked_at: number;
}

export interface PendingAttemptRow {
  github_id: number;
  github_login: string;
  first_seen_at: number;
  last_seen_at: number;
  attempts: number;
  last_flow: SignInFlow;
}

export interface GrantOptions {
  note?: string | null;
  expiresAt?: number | null;
  storageCapBytes?: number | null;
}

export function isOwner(rc: Pick<RequestContext, 'config'>, githubId: number): boolean {
  return rc.config.ownerGithubId !== null && rc.config.ownerGithubId === githubId;
}

/** The unexpired grant for a GitHub id, or null. */
export async function getActiveGrant(rc: GrantsContext, githubId: number): Promise<GrantRow | null> {
  return rc.env.DB.prepare('SELECT * FROM grants WHERE github_id = ? AND (expires_at IS NULL OR expires_at > ?)')
    .bind(githubId, rc.deps.now())
    .first<GrantRow>();
}

/** The grant row for a GitHub id whether or not it expired, or null (PAN-4959 FR-4, D-9). */
export async function getGrant(rc: GrantsContext, githubId: number): Promise<GrantRow | null> {
  return rc.env.DB.prepare('SELECT * FROM grants WHERE github_id = ?').bind(githubId).first<GrantRow>();
}

/** D-22: the owner, anyone holding an unexpired grant, or a subscriber with a non-revoked row (PAN-4294 FR-7). */
export async function isAllowed(rc: GrantsContext, githubId: number): Promise<boolean> {
  if (isOwner(rc, githubId)) return true;
  if ((await getActiveGrant(rc, githubId)) !== null) return true;
  const subscriber = await rc.env.DB.prepare(
    'SELECT EXISTS (SELECT 1 FROM subscriptions s JOIN users u ON u.user_id = s.user_id WHERE u.github_id = ? AND s.revoked_at IS NULL) AS found',
  )
    .bind(githubId)
    .first<number>('found');
  return subscriber === 1;
}

/** Upsert: re-adding an account updates its login, note, expiry and cap, drops any pending attempt (§7.12) and lifts a block (PAN-5455 D-8). */
export async function addGrant(
  rc: GrantsContext,
  githubId: number,
  login: string,
  opts: GrantOptions,
  grantedVia: GrantedVia,
): Promise<GrantRow> {
  const now = rc.deps.now();
  const results = await rc.env.DB.batch([
    rc.env.DB.prepare(
      `INSERT INTO grants (github_id, github_login, storage_cap_bytes, note, granted_at, expires_at, granted_via)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (github_id) DO UPDATE SET
         github_login = excluded.github_login,
         storage_cap_bytes = excluded.storage_cap_bytes,
         note = excluded.note,
         granted_at = excluded.granted_at,
         expires_at = excluded.expires_at,
         granted_via = excluded.granted_via
       RETURNING *`,
    ).bind(githubId, login, opts.storageCapBytes ?? null, opts.note ?? null, now, opts.expiresAt ?? null, grantedVia),
    rc.env.DB.prepare('DELETE FROM pending_attempts WHERE github_id = ?').bind(githubId),
    rc.env.DB.prepare('DELETE FROM blocked_accounts WHERE github_id = ?').bind(githubId),
  ]);
  const row = results[0]?.results[0] as GrantRow | undefined;
  if (!row) throw new Error('addGrant: upsert returned no row');
  return row;
}

/**
 * D-15 operator revoke: delete the grant and revoke every active device of that account
 * (`revoked_by = 'operator'`). The users row stays. PAN-5455 D-8: the account is also blocked.
 * Returns true when a grant existed.
 */
export async function revokeGrant(rc: GrantsContext, githubId: number): Promise<boolean> {
  const login =
    (await rc.env.DB.prepare('SELECT github_login FROM grants WHERE github_id = ?').bind(githubId).first<string>('github_login')) ??
    (await rc.env.DB.prepare('SELECT github_login FROM users WHERE github_id = ?').bind(githubId).first<string>('github_login')) ??
    (await rc.env.DB.prepare('SELECT github_login FROM blocked_accounts WHERE github_id = ?').bind(githubId).first<string>('github_login')) ??
    String(githubId);
  return blockAccount(rc, githubId, login);
}

/**
 * PAN-5455 D-8: block a GitHub id. One batch upserts the block row (keeping the first blocked_at), deletes the
 * grant, revokes the account's devices and subscriptions and drops any pending attempt. The owner is never
 * blocked: for the owner the batch has no block row and does the rest. Returns true when a grant existed.
 */
export async function blockAccount(rc: GrantsContext, githubId: number, login: string): Promise<boolean> {
  const now = rc.deps.now();
  const block = isOwner(rc, githubId)
    ? []
    : [
        rc.env.DB.prepare(
          `INSERT INTO blocked_accounts (github_id, github_login, blocked_at) VALUES (?, ?, ?)
           ON CONFLICT (github_id) DO UPDATE SET github_login = excluded.github_login`,
        ).bind(githubId, login, now),
      ];
  const results = await rc.env.DB.batch([
    ...block,
    rc.env.DB.prepare('DELETE FROM grants WHERE github_id = ? RETURNING github_id').bind(githubId),
    rc.env.DB.prepare(
      `UPDATE devices SET revoked_at = ?, revoked_by = 'operator'
       WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM users WHERE github_id = ?)`,
    ).bind(now, githubId),
    // PAN-5490 FR-10: the account's MCP relay hostnames are released with its devices.
    releaseHostnamesForGithubId(rc, githubId),
    // PAN-4294 D-11: a revoked account loses its subscriptions too; the admin handler and the hourly cron send the cancels.
    rc.env.DB.prepare(
      `UPDATE subscriptions SET revoked_at = ?, cancel_requested_at = COALESCE(cancel_requested_at, ?)
       WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM users WHERE github_id = ?)`,
    ).bind(now, now, githubId),
    rc.env.DB.prepare('DELETE FROM pending_attempts WHERE github_id = ?').bind(githubId),
  ]);
  // PAN-5701: the account's open directory sockets close now, not at their next reconnect.
  // PAN-7699: and its client records there are deleted.
  const users = await rc.env.DB.prepare('SELECT user_id FROM users WHERE github_id = ?').bind(githubId).all<{ user_id: string }>();
  for (const { user_id: userId } of users.results ?? []) await forgetInDirectory(rc, userId, null);
  return (results[block.length]?.results.length ?? 0) > 0;
}

/** PAN-5455 D-8: lift a block without granting anything. Returns true when a block row was deleted. */
export async function unblockAccount(rc: GrantsContext, githubId: number): Promise<boolean> {
  const row = await rc.env.DB.prepare('DELETE FROM blocked_accounts WHERE github_id = ? RETURNING github_id').bind(githubId).first();
  return row !== null;
}

export async function isBlocked(rc: GrantsContext, githubId: number): Promise<boolean> {
  const found = await rc.env.DB.prepare('SELECT EXISTS (SELECT 1 FROM blocked_accounts WHERE github_id = ?) AS found').bind(githubId).first<number>('found');
  return found === 1;
}

/** Blocked accounts, newest first. */
export async function listBlockedAccounts(rc: GrantsContext): Promise<BlockedAccountRow[]> {
  const { results } = await rc.env.DB.prepare('SELECT * FROM blocked_accounts ORDER BY blocked_at DESC, github_id ASC').all<BlockedAccountRow>();
  return results;
}

/** D-10: one bounded row per GitHub id; each completed sign-in by a non-allowlisted account bumps it. */
export async function recordPendingAttempt(rc: GrantsContext, githubId: number, login: string, flow: SignInFlow): Promise<void> {
  const now = rc.deps.now();
  await rc.env.DB.prepare(
    `INSERT INTO pending_attempts (github_id, github_login, first_seen_at, last_seen_at, attempts, last_flow)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT (github_id) DO UPDATE SET
       github_login = excluded.github_login,
       last_seen_at = excluded.last_seen_at,
       attempts = pending_attempts.attempts + 1,
       last_flow = excluded.last_flow`,
  )
    .bind(githubId, login, now, now, flow)
    .run();
}

export async function getPendingAttempt(rc: GrantsContext, githubId: number): Promise<PendingAttemptRow | null> {
  return rc.env.DB.prepare('SELECT * FROM pending_attempts WHERE github_id = ?').bind(githubId).first<PendingAttemptRow>();
}

/** Grants newest first, each with its account's active device count and last activity (§7.12 part 3); `limit` caps the rows (PAN-5455 D-11). */
export async function listGrantsWithDeviceStats(rc: GrantsContext, limit?: number): Promise<GrantWithStats[]> {
  const { results } = await rc.env.DB.prepare(
    `SELECT g.*,
            (SELECT COUNT(*) FROM devices d JOIN users u ON u.user_id = d.user_id
              WHERE u.github_id = g.github_id AND d.revoked_at IS NULL) AS active_devices,
            (SELECT MAX(d.last_used_at) FROM devices d JOIN users u ON u.user_id = d.user_id
              WHERE u.github_id = g.github_id AND d.revoked_at IS NULL) AS last_seen_at
     FROM grants g
     ORDER BY g.granted_at DESC, g.github_id ASC${limit === undefined ? '' : '\n     LIMIT ?'}`,
  )
    .bind(...(limit === undefined ? [] : [limit]))
    .all<GrantWithStats>();
  return results;
}

export async function countGrants(rc: GrantsContext): Promise<number> {
  return (await rc.env.DB.prepare('SELECT COUNT(*) AS n FROM grants').first<number>('n')) ?? 0;
}

/** Every grant's GitHub id, for sets that must not depend on the capped table (PAN-5455 D-11). */
export async function listGrantIds(rc: GrantsContext): Promise<number[]> {
  const { results } = await rc.env.DB.prepare('SELECT github_id FROM grants').all<{ github_id: number }>();
  return results.map((r) => r.github_id);
}

export async function listPendingAttempts(rc: GrantsContext): Promise<PendingAttemptRow[]> {
  const { results } = await rc.env.DB.prepare('SELECT * FROM pending_attempts ORDER BY last_seen_at DESC, github_id ASC').all<PendingAttemptRow>();
  return results;
}

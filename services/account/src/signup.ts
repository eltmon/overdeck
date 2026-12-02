/**
 * Open sign-up admission (PRD PAN-5455 D-4 to D-7). In open mode resolveSignIn calls admitOpenSignup for an
 * identity with no active grant that is not blocked: a new account passes the per-IP and global sign-up
 * limits, then gets a free 'open-signup' grant. The admin screen reads the global window through signupWindowUsage.
 */
import type { RequestContext } from './env.ts';
import type { GitHubIdentity } from './github.ts';
import { isBlocked } from './grants.ts';
import { hit, LIMITS } from './rate-limit.ts';

/** The one client key of the 'signup-global' bucket: every new account counts in one row (D-6). */
export const GLOBAL_SIGNUP_KEY = 'global';

export type AdmitResult = { ok: true } | { ok: false; reason: 'signup_limited' | 'account_blocked' };

/**
 * D-4 (d)-(e): admits an identity that has no active grant and is not blocked. A new account (no users row)
 * passes the per-IP bucket, then the global one. The free grant and the pending-row delete are one batch.
 * The upsert overwrites only an expired grant (D-5), and writes nothing for a blocked id, so a block that
 * commits after resolveSignIn's isBlocked check still wins.
 */
export async function admitOpenSignup(rc: RequestContext, identity: GitHubIdentity, isNew: boolean): Promise<AdmitResult> {
  if (isNew) {
    if (!(await hit(rc, 'signup')).ok) return { ok: false, reason: 'signup_limited' };
    if (!(await hit(rc, 'signup-global', GLOBAL_SIGNUP_KEY)).ok) return { ok: false, reason: 'signup_limited' };
  }
  const now = rc.deps.now();
  const results = await rc.env.DB.batch([
    rc.env.DB.prepare(
      `INSERT INTO grants (github_id, github_login, entitlement, storage_cap_bytes, note, granted_at, expires_at, granted_via)
       SELECT ?1, ?2, 'free', NULL, NULL, ?3, NULL, 'open-signup'
       WHERE NOT EXISTS (SELECT 1 FROM blocked_accounts WHERE github_id = ?1)
       ON CONFLICT (github_id) DO UPDATE SET
         github_login = excluded.github_login, entitlement = 'free', storage_cap_bytes = NULL,
         granted_at = excluded.granted_at, expires_at = NULL, granted_via = 'open-signup'
       WHERE grants.expires_at IS NOT NULL AND grants.expires_at <= ?3
       RETURNING github_id`,
    ).bind(identity.githubId, identity.login, now),
    rc.env.DB.prepare('DELETE FROM pending_attempts WHERE github_id = ?').bind(identity.githubId),
  ]);
  // No row written: either a block landed first, or an active grant appeared concurrently (which admits anyway).
  if ((results[0]?.results.length ?? 0) === 0 && (await isBlocked(rc, identity.githubId))) return { ok: false, reason: 'account_blocked' };
  return { ok: true };
}

export interface SignupWindowUsage {
  used: number;
  limit: number;
  resetsAt: number | null;
}

/** The 'signup-global' window for the admin screen; used 0 and resetsAt null when no live window exists. */
export async function signupWindowUsage(rc: Pick<RequestContext, 'env' | 'deps'>): Promise<SignupWindowUsage> {
  const { limit, windowMs } = LIMITS['signup-global'];
  const row = await rc.env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE bucket = 'signup-global' AND client_hash = ?")
    .bind(GLOBAL_SIGNUP_KEY)
    .first<{ window_start: number; count: number }>();
  if (!row || row.window_start <= rc.deps.now() - windowMs) return { used: 0, limit, resetsAt: null };
  return { used: Math.min(row.count, limit), limit, resetsAt: row.window_start + windowMs };
}

/**
 * Account deletion with data-holder fan-out (PRD PAN-4293 §7.10; D-15, D-16; FR-7).
 *
 * Deletion (the account page's Delete, PAN-4959) revokes every device, removes the grant, pending row, web sessions and
 * mcp.overdeck.ai gateway codes (PAN-6242) and opens a deletion job in one batch, then runs the job via ctx.waitUntil. The job asks each bound data holder (billing when Creem is configured,
 * PAN-4294 D-11; the optional VAULT binding; the connect Directory DO through DIRECTORY, PAN-4959 D-4) to delete the
 * user's data; once every holder acked, the user's device and user rows are deleted. The billing holder cancels every
 * live subscription first, so a deleted account is never charged again. Before the holders, each pass removes the
 * account's ids from the rows that stay (forget-accounts.ts, PAN-7698); a job does not complete while that fails.
 * The hourly cron (maintenance.ts) retries jobs that are still open.
 */
import { cancelForUser } from './billing/cancel.ts';
import { parseBillingConfig } from './billing/catalog.ts';
import { authenticateRequest } from './devices.ts';
import { deleteDirectoryAccount } from './directory-view.ts';
import { removeAccountFromOrgs } from './factory-teams.ts';
import { forgetDeletedAccounts } from './forget-accounts.ts';
import type { AccountDataHolder, Env, Handler, RequestContext } from './env.ts';
import { json } from './http.ts';
import { releaseHostnamesForUser } from './mcp-hostnames.ts';

export type DeletionContext = Pick<RequestContext, 'env' | 'deps'>;

export interface DeletionJobRow {
  user_id: string;
  requested_at: number;
  holders_pending: string;
  attempts: number;
  last_error: string | null;
  completed_at: number | null;
}

/** A job that is open this long is overdue: the admin page flags it and the outside check alerts (PAN-7698). */
export const DELETION_OVERDUE_MS = 24 * 3_600_000;

export async function hasOverdueDeletion(rc: DeletionContext): Promise<boolean> {
  const row = await rc.env.DB.prepare('SELECT 1 AS n FROM deletion_jobs WHERE completed_at IS NULL AND requested_at <= ? LIMIT 1')
    .bind(rc.deps.now() - DELETION_OVERDUE_MS)
    .first();
  return row !== null;
}

export const HOLDER_NAMES = ['billing', 'vault', 'directory'] as const;
export type HolderName = (typeof HOLDER_NAMES)[number];

/** Names of the data holders bound in this deployment. */
export function boundHolders(env: Env): HolderName[] {
  return [
    ...(parseBillingConfig(env) !== null ? (['billing'] as const) : []),
    ...(env.VAULT ? (['vault'] as const) : []),
    ...(env.DIRECTORY ? (['directory'] as const) : []),
  ];
}

function holderFor(rc: DeletionContext, name: string): AccountDataHolder | undefined {
  const env = rc.env;
  if (name === 'billing') {
    const cfg = parseBillingConfig(env);
    if (cfg === null) return undefined;
    return {
      deleteAccountData: async (userId) => {
        if (!(await cancelForUser(rc, cfg, userId))) throw new Error('billing cancel pending');
        await env.DB.batch([
          env.DB.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(userId),
          env.DB.prepare('DELETE FROM checkouts WHERE user_id = ?').bind(userId),
        ]);
        return { deleted: true };
      },
    };
  }
  if (name === 'vault') return env.VAULT;
  if (name === 'directory' && env.DIRECTORY) {
    return {
      deleteAccountData: async (userId) => {
        await deleteDirectoryAccount(env, userId);
        return { deleted: true };
      },
    };
  }
  return undefined;
}

function parseHolders(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Marks the account for deletion (idempotent) and returns the job's requested_at. */
export async function requestDeletion(rc: DeletionContext, userId: string): Promise<number> {
  const db = rc.env.DB;
  const now = rc.deps.now();
  const user = await db.prepare('SELECT github_id FROM users WHERE user_id = ?').bind(userId).first<{ github_id: number }>();
  if (!user) throw new Error(`requestDeletion: unknown user ${userId}`);
  // PAN-2608 D-8: leave every org first, so no live org is left without an owner. Idempotent on retry.
  await removeAccountFromOrgs(rc, userId, user.github_id);
  await db.batch([
    db.prepare('UPDATE users SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL').bind(now, userId),
    db.prepare("UPDATE devices SET revoked_at = ?, revoked_by = 'account-deletion' WHERE user_id = ? AND revoked_at IS NULL").bind(now, userId),
    releaseHostnamesForUser(rc, userId),
    db.prepare('DELETE FROM grants WHERE github_id = ?').bind(user.github_id),
    db.prepare('DELETE FROM pending_attempts WHERE github_id = ?').bind(user.github_id),
    db.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM gateway_codes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM connect_codes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM auth_codes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM device_grants WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM sign_in_confirmations WHERE user_id = ?').bind(userId),
    db.prepare('INSERT OR IGNORE INTO deletion_jobs (user_id, requested_at, holders_pending) VALUES (?, ?, ?)').bind(userId, now, JSON.stringify(boundHolders(rc.env))),
  ]);
  const job = await db.prepare('SELECT requested_at FROM deletion_jobs WHERE user_id = ?').bind(userId).first<number>('requested_at');
  if (job === null) throw new Error('requestDeletion: job row missing after insert');
  return job;
}

/** One pass over a job: forget the account in the rows that stay, ask each pending holder; when none remain, delete the user's rows and complete the job. */
export async function runDeletionJob(rc: DeletionContext, userId: string): Promise<DeletionJobRow | null> {
  const db = rc.env.DB;
  const job = await db.prepare('SELECT * FROM deletion_jobs WHERE user_id = ?').bind(userId).first<DeletionJobRow>();
  if (!job || job.completed_at !== null) return job;

  const remaining: string[] = [];
  let attempts = job.attempts;
  let lastError = job.last_error;
  let forgetFailed = false;
  // Before the holders, so a holder that is down does not delay it.
  try {
    await forgetDeletedAccounts(rc);
  } catch (error) {
    forgetFailed = true;
    attempts += 1;
    lastError = `forget rows: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200);
  }
  for (const name of parseHolders(job.holders_pending)) {
    const holder = holderFor(rc, name);
    if (!holder) {
      remaining.push(name);
      lastError = `holder ${name} not bound`;
      continue;
    }
    try {
      await holder.deleteAccountData(userId);
    } catch (error) {
      remaining.push(name);
      attempts += 1;
      lastError = (error instanceof Error ? error.message : String(error)).slice(0, 200);
    }
  }

  if (remaining.length > 0 || forgetFailed) {
    await db.prepare('UPDATE deletion_jobs SET holders_pending = ?, attempts = ?, last_error = ? WHERE user_id = ?')
      .bind(JSON.stringify(remaining), attempts, lastError, userId)
      .run();
  } else {
    await db.batch([
      db.prepare('DELETE FROM devices WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM users WHERE user_id = ?').bind(userId),
      db.prepare("UPDATE deletion_jobs SET completed_at = ?, holders_pending = '[]', attempts = ?, last_error = ? WHERE user_id = ?").bind(rc.deps.now(), attempts, lastError, userId),
    ]);
  }
  return db.prepare('SELECT * FROM deletion_jobs WHERE user_id = ?').bind(userId).first<DeletionJobRow>();
}

/**
 * DELETE /v1/account: a device token may not delete the account (PAN-5888). Deletion is the account page's
 * Delete, behind the web session, CSRF field and Origin check. A valid token gets 403 and nothing changes.
 */
export const requestDeletionHandler: Handler = async (req, rc) => {
  const result = await authenticateRequest(req, rc, { allowExpiredGrant: true });
  if (!result.ok) return result.response;
  return json({ error: 'forbidden' }, 403);
};

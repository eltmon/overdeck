/**
 * Hourly cron (`0 * * * *`): retry open deletion jobs and, when billing is configured, pending Creem cancels
 * (PAN-4294 D-11) and ask Creem about checkouts without an event (PAN-8156), forget deleted accounts in the rows that stay (PAN-7698), push revoked devices the directory has not
 * confirmed (PAN-7699), then purge expired short-lived rows (PRD PAN-4293 §7.10, FR-13). A rate-limit row lives for its
 * bucket's window and at least an hour, so the 24-hour sign-up windows survive the hourly run (PAN-5455 FR-8).
 * Retention boundaries are measured with deps.now(), so tests drive them with an injected clock.
 */
import { runPendingCancels } from './billing/cancel.ts';
import { parseBillingConfig } from './billing/catalog.ts';
import { markPaidCheckouts } from './billing/health.ts';
import { runDeletionJob } from './deletion.ts';
import { forgetRevokedDevices } from './directory-forget.ts';
import type { Deps, Env } from './env.ts';
import { forgetDeletedAccounts } from './forget-accounts.ts';
import { LIMITS } from './rate-limit.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const RETENTION = {
  deviceGrantsAfterExpiryMs: HOUR_MS,
  pendingAttemptsMs: 30 * DAY_MS,
  revokedDevicesMs: 90 * DAY_MS,
  rateLimitWindowsMs: HOUR_MS,
  completedDeletionJobsMs: 30 * DAY_MS,
  billingEventsMs: 30 * DAY_MS,
  billingUnresolvedMs: 30 * DAY_MS,
  checkoutsAfterExpiryMs: 7 * DAY_MS,
} as const;

export interface MaintenanceReport {
  deletionJobsRun: number;
  /** PAN-7699: revoked devices whose directory records were confirmed deleted in this run. */
  directoryForgotten: number;
  purged: Record<
    | 'auth_requests'
    | 'auth_codes'
    | 'sign_in_confirmations'
    | 'gateway_codes'
    | 'connect_codes'
    | 'admin_sessions'
    | 'user_sessions'
    | 'device_grants'
    | 'pending_attempts'
    | 'devices'
    | 'rate_limits'
    | 'deletion_jobs'
    | 'billing_events'
    | 'billing_unresolved'
    | 'checkouts'
    | 'subscriptions',
    number
  >;
}

/** PAN-5455: a bucket's rows live for its own window, never less than an hour, so a 24-hour window survives the hourly cron. */
async function purgeRateLimits(db: D1Database, now: number): Promise<number> {
  const byRetention = new Map<number, string[]>();
  for (const [bucket, { windowMs }] of Object.entries(LIMITS)) {
    const keep = Math.max(RETENTION.rateLimitWindowsMs, windowMs);
    byRetention.set(keep, [...(byRetention.get(keep) ?? []), bucket]);
  }
  let changes = 0;
  for (const [keep, buckets] of byRetention) {
    const marks = buckets.map(() => '?').join(', ');
    changes += (await db.prepare(`DELETE FROM rate_limits WHERE bucket IN (${marks}) AND window_start < ?`).bind(...buckets, now - keep).run()).meta.changes;
  }
  // A bucket name no longer in LIMITS still goes after the one-hour minimum.
  const all = Object.keys(LIMITS);
  const marks = all.map(() => '?').join(', ');
  changes += (await db.prepare(`DELETE FROM rate_limits WHERE bucket NOT IN (${marks}) AND window_start < ?`).bind(...all, now - RETENTION.rateLimitWindowsMs).run()).meta.changes;
  return changes;
}

export async function runMaintenance(env: Env, deps: Deps): Promise<MaintenanceReport> {
  const db = env.DB;
  const now = deps.now();
  const rc = { env, deps };

  const open = await db.prepare('SELECT user_id FROM deletion_jobs WHERE completed_at IS NULL ORDER BY requested_at ASC').all<{ user_id: string }>();
  // One failing job or clean-up must not stop the next job or the purges. No account id goes into the log.
  for (const job of open.results) {
    try {
      await runDeletionJob(rc, job.user_id);
    } catch (error) {
      console.error('deletion job failed', error);
    }
  }
  // Also without an open job: rows of accounts deleted earlier.
  try {
    await forgetDeletedAccounts(rc);
  } catch (error) {
    console.error('forgetting deleted accounts failed', error);
  }

  const billing = parseBillingConfig(env);
  if (billing !== null) {
    await runPendingCancels(rc, billing);
    try {
      await markPaidCheckouts(rc, billing);
    } catch (error) {
      console.error('asking Creem about open checkouts failed', error);
    }
  }

  // Before the purge: a device row that is gone can no longer be pushed.
  let directoryForgotten = 0;
  try {
    directoryForgotten = await forgetRevokedDevices(rc);
  } catch (error) {
    console.error('forgetting revoked devices failed', error);
  }

  const purge = async (sql: string, ...values: number[]) => (await db.prepare(sql).bind(...values).run()).meta.changes;
  const purged: MaintenanceReport['purged'] = {
    auth_requests: await purge('DELETE FROM auth_requests WHERE expires_at < ?', now),
    auth_codes: await purge('DELETE FROM auth_codes WHERE expires_at < ?', now),
    sign_in_confirmations: await purge('DELETE FROM sign_in_confirmations WHERE expires_at < ?', now),
    gateway_codes: await purge('DELETE FROM gateway_codes WHERE expires_at < ?', now),
    connect_codes: await purge('DELETE FROM connect_codes WHERE expires_at < ?', now),
    admin_sessions: await purge('DELETE FROM admin_sessions WHERE expires_at < ?', now),
    user_sessions: await purge('DELETE FROM user_sessions WHERE expires_at < ?', now),
    device_grants: await purge('DELETE FROM device_grants WHERE expires_at < ?', now - RETENTION.deviceGrantsAfterExpiryMs),
    pending_attempts: await purge('DELETE FROM pending_attempts WHERE last_seen_at < ?', now - RETENTION.pendingAttemptsMs),
    devices: await purge('DELETE FROM devices WHERE revoked_at IS NOT NULL AND revoked_at < ?', now - RETENTION.revokedDevicesMs),
    rate_limits: await purgeRateLimits(db, now),
    deletion_jobs: await purge('DELETE FROM deletion_jobs WHERE completed_at IS NOT NULL AND completed_at < ?', now - RETENTION.completedDeletionJobsMs),
    billing_events: await purge('DELETE FROM billing_events WHERE received_at < ?', now - RETENTION.billingEventsMs),
    billing_unresolved: await purge('DELETE FROM billing_unresolved WHERE last_seen_at < ?', now - RETENTION.billingUnresolvedMs),
    checkouts: await purge('DELETE FROM checkouts WHERE completed_at IS NULL AND expires_at < ?', now - RETENTION.checkoutsAfterExpiryMs),
    // A late payment for a deleted account leaves a row whose user is gone (PAN-4294 FR-11); drop it once nothing is left to cancel.
    subscriptions: await purge('DELETE FROM subscriptions WHERE user_id NOT IN (SELECT user_id FROM users) AND (cancel_done_at IS NOT NULL OR cancel_requested_at IS NULL)'),
  };
  return { deletionJobsRun: open.results.length, directoryForgotten, purged };
}

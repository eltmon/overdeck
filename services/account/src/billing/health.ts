/**
 * Whether Creem's webhooks reach this service (PAN-8156 FR-9). A wrong webhook secret or a disabled webhook is silent
 * here: the buyer has paid and no event is stored. Three signs show it, each on its own:
 *
 *  1. an event no account matched, older than an hour and tried again within the last day;
 *  2. a running subscription whose paid time ended more than a day ago, with no news about its renewal;
 *  3. a checkout Creem calls completed (asked once an hour) whose event never arrived.
 *
 * GET /healthz/billing publishes them as one boolean for scripts/ci/account-deletion-watch.mjs; the admin screen
 * lists the rows. Both read the database only.
 */
import type { RequestContext } from '../env.ts';
import type { BillingConfig } from './catalog.ts';
import { checkoutStatus } from './creem.ts';

type HealthContext = Pick<RequestContext, 'env' | 'deps'>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const UNRESOLVED_AFTER_MS = HOUR_MS;
/** An unresolved row stays 30 days, also after a repair, so only one that was tried lately counts. */
export const UNRESOLVED_TRIED_WITHIN_MS = DAY_MS;
export const RENEWAL_OVERDUE_MS = DAY_MS;
/** Creem's last repeat comes about 6.6 hours after the payment. */
export const CHECKOUT_ASK_FROM_MS = HOUR_MS;
export const CHECKOUT_ASK_UNTIL_MS = 8 * HOUR_MS;
export const CHECKOUT_ASK_LIMIT = 20;

export interface OverdueRenewalRow {
  subscription_id: string;
  product_key: string;
  paid_through: number;
  github_login: string | null;
}

export interface UnseenCheckoutRow {
  creem_checkout_id: string;
  created_at: number;
  paid_unseen_at: number;
  github_login: string | null;
}

/** Sign 2. A plan the operator ended or revoked needs no renewal; any other status is news from Creem. */
export async function overdueRenewals(rc: HealthContext): Promise<OverdueRenewalRow[]> {
  const { results } = await rc.env.DB.prepare(
    `SELECT s.subscription_id, s.product_key, s.paid_through, u.github_login
     FROM subscriptions s LEFT JOIN users u ON u.user_id = s.user_id
     WHERE s.status = 'active' AND s.ended_at IS NULL AND s.revoked_at IS NULL AND s.paid_through < ?
     ORDER BY s.paid_through`,
  )
    .bind(rc.deps.now() - RENEWAL_OVERDUE_MS)
    .all<OverdueRenewalRow>();
  return results;
}

/** Sign 3. The event of a checkout, however late, sets `completed_at` and ends it. */
export async function unseenCheckouts(rc: HealthContext): Promise<UnseenCheckoutRow[]> {
  const { results } = await rc.env.DB.prepare(
    `SELECT c.creem_checkout_id, c.created_at, c.paid_unseen_at, u.github_login
     FROM checkouts c LEFT JOIN users u ON u.user_id = c.user_id
     WHERE c.paid_unseen_at IS NOT NULL AND c.completed_at IS NULL
     ORDER BY c.created_at`,
  ).all<UnseenCheckoutRow>();
  return results;
}

async function hasUnresolvedEvent(rc: HealthContext): Promise<boolean> {
  const now = rc.deps.now();
  const row = await rc.env.DB.prepare('SELECT 1 AS n FROM billing_unresolved WHERE first_seen_at < ? AND last_seen_at > ? LIMIT 1')
    .bind(now - UNRESOLVED_AFTER_MS, now - UNRESOLVED_TRIED_WITHIN_MS)
    .first();
  return row !== null;
}

export async function webhooksFailing(rc: HealthContext): Promise<boolean> {
  return (await hasUnresolvedEvent(rc)) || (await overdueRenewals(rc)).length > 0 || (await unseenCheckouts(rc)).length > 0;
}

/**
 * The hourly question behind sign 3. Oldest first: with a full list, each checkout is still asked about before it
 * leaves the window. A request that fails changes nothing; the next run asks again.
 */
export async function markPaidCheckouts(rc: HealthContext, cfg: BillingConfig): Promise<void> {
  const now = rc.deps.now();
  const { results } = await rc.env.DB.prepare(
    `SELECT checkout_id, creem_checkout_id FROM checkouts
     WHERE completed_at IS NULL AND paid_unseen_at IS NULL AND creem_checkout_id IS NOT NULL AND created_at BETWEEN ? AND ?
     ORDER BY created_at LIMIT ${CHECKOUT_ASK_LIMIT}`,
  )
    .bind(now - CHECKOUT_ASK_UNTIL_MS, now - CHECKOUT_ASK_FROM_MS)
    .all<{ checkout_id: string; creem_checkout_id: string }>();
  for (const row of results) {
    if ((await checkoutStatus(cfg, rc.deps, row.creem_checkout_id)) !== 'completed') continue;
    await rc.env.DB.prepare('UPDATE checkouts SET paid_unseen_at = ? WHERE checkout_id = ? AND completed_at IS NULL')
      .bind(rc.deps.now(), row.checkout_id)
      .run();
  }
}

/**
 * The admin screen's billing view (PRD PAN-4294 WI-8, FR-12): a Billing cell per account, the founding count,
 * every paid plan with its End plan button (PAN-8156 FR-7), what the webhook alert is about (FR-9), subscribers without an invite, failing cancels and webhook events no account matched. Shown only when billing
 * is configured. Every dynamic value passes through escapeHtml().
 */
import { formatDate, formatDateTime } from '../admin/screen.ts';
import type { RequestContext } from '../env.ts';
import { escapeHtml } from '../pages.ts';
import { billingStateFor, type BillingState, type SubscriptionRow } from './access.ts';
import { FOUNDING_LIMIT, isProductKey, PRODUCTS, type ProductKey } from './catalog.ts';
import { overdueRenewals, unseenCheckouts, type OverdueRenewalRow, type UnseenCheckoutRow } from './health.ts';

export const FAILING_CANCELS_HEADING = 'Subscription cancels failing';
export const FAILING_CANCELS_NOTE = 'Cancel these by hand in the Creem dashboard.';
export const UNMATCHED_HEADING = 'Webhook events not matched to an account';
export const UNMATCHED_NOTE = 'Creem stops after five attempts, about 6.6 hours. Correct the cause, then send the event again from the Creem dashboard.';
export const OVERDUE_RENEWALS_HEADING = 'Running subscriptions without news about their renewal';
export const OVERDUE_RENEWALS_NOTE = 'The paid time ended more than 24 hours ago. Compare with Creem: send the missing event again, or end the plan here if Creem no longer has it.';
export const UNSEEN_CHECKOUTS_HEADING = 'Paid checkouts without a webhook event';
export const UNSEEN_CHECKOUTS_NOTE = 'These people have paid and still have no plan. Correct the webhook, then send the event again from the Creem dashboard.';
export const NO_INVITE_HEADING = 'Subscribers without an invite';
export const PAID_PLANS_HEADING = 'Paid plans';
export const PAID_PLANS_NOTE = 'End plan stops the paid access now and cancels the subscription at Creem. The account and its sign-in stay. It does not refund: do that in the Creem dashboard first.';
export const END_PLAN_BUTTON = 'End plan';

export function foundingSoldText(sold: number): string {
  return `Founding places sold: ${sold} of ${FOUNDING_LIMIT}`;
}

/** "Anywhere annual with the relay", "Founding annual", "Anywhere monthly". */
export function adminProductLabel(key: ProductKey): string {
  const p = PRODUCTS[key];
  return `${p.founding ? 'Founding' : 'Anywhere'} ${p.interval === 'month' ? 'monthly' : 'annual'}${p.relay ? ' with the relay' : ''}`;
}

export function billingCellText(state: BillingState | undefined): string {
  if (state === undefined) return '—';
  if (state.paid !== null) {
    if (state.pastDue) return 'Past due';
    return `${adminProductLabel(state.paid.productKey)}, paid through ${formatDate(state.paid.paidThrough)}`;
  }
  if (state.lapse !== null) return `Lapsed on ${formatDate(state.lapse.lapsedAt)}`;
  return '—';
}

interface SubscriberRow extends SubscriptionRow {
  github_id: number;
  github_login: string;
}

interface FailingCancelRow {
  subscription_id: string;
  user_id: string;
  github_login: string | null;
  cancel_attempts: number;
  cancel_error: string;
}

interface UnresolvedRow {
  event_id: string;
  event_type: string;
  subscription_id: string | null;
  first_seen_at: number;
  attempts: number;
}

export interface AdminBilling {
  /** Billing state per GitHub id, for every account with a subscription row. */
  byGithubId: Map<number, BillingState>;
  logins: Map<number, string>;
  /** Every subscription that gives paid access now. Not limited to the accounts the capped table shows. */
  paidPlans: SubscriberRow[];
  foundingSold: number;
  failingCancels: FailingCancelRow[];
  unresolved: UnresolvedRow[];
  overdueRenewals: OverdueRenewalRow[];
  unseenCheckouts: UnseenCheckoutRow[];
}

export async function loadAdminBilling(rc: Pick<RequestContext, 'env' | 'deps'>): Promise<AdminBilling> {
  const db = rc.env.DB;
  const now = rc.deps.now();
  const subscribers = await db
    .prepare('SELECT s.*, u.github_id, u.github_login FROM subscriptions s JOIN users u ON u.user_id = s.user_id')
    .all<SubscriberRow>();
  const grouped = new Map<number, SubscriberRow[]>();
  const logins = new Map<number, string>();
  for (const row of subscribers.results) {
    grouped.set(row.github_id, [...(grouped.get(row.github_id) ?? []), row]);
    logins.set(row.github_id, row.github_login);
  }
  const byGithubId = new Map<number, BillingState>();
  for (const [githubId, rows] of grouped) byGithubId.set(githubId, billingStateFor(rows, now));
  const paidPlans = subscribers.results.filter((row) => billingStateFor([row], now).paid !== null);
  const foundingSold = (await db.prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE founding = 1').first<number>('n')) ?? 0;
  const failingCancels = await db
    .prepare(
      `SELECT s.subscription_id, s.user_id, u.github_login, s.cancel_attempts, s.cancel_error
       FROM subscriptions s LEFT JOIN users u ON u.user_id = s.user_id
       WHERE s.cancel_error IS NOT NULL AND s.cancel_done_at IS NULL
       ORDER BY s.cancel_requested_at`,
    )
    .all<FailingCancelRow>();
  const unresolved = await db
    .prepare('SELECT event_id, event_type, subscription_id, first_seen_at, attempts FROM billing_unresolved ORDER BY first_seen_at')
    .all<UnresolvedRow>();
  return { byGithubId, logins, paidPlans, foundingSold, failingCancels: failingCancels.results, unresolved: unresolved.results, overdueRenewals: await overdueRenewals(rc), unseenCheckouts: await unseenCheckouts(rc) };
}

function endPlanForm(subscriptionId: string, csrf: string): string {
  return `<form class="inline" method="post" action="/admin/subscriptions/${escapeHtml(encodeURIComponent(subscriptionId))}/end"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">${escapeHtml(END_PLAN_BUTTON)}</button></form>`;
}

function overdueRenewalsTable(renewals: readonly OverdueRenewalRow[], csrf: string): string {
  const rows = renewals
    .map((r) => {
      const plan = isProductKey(r.product_key) ? adminProductLabel(r.product_key) : r.product_key;
      return `<tr><td>${escapeHtml(r.github_login ?? '—')}</td><td>${escapeHtml(r.subscription_id)}</td><td>${escapeHtml(plan)}</td><td>${escapeHtml(formatDate(r.paid_through))}</td><td>${endPlanForm(r.subscription_id, csrf)}</td></tr>`;
    })
    .join('\n');
  return `<h2>${escapeHtml(OVERDUE_RENEWALS_HEADING)}</h2>
<p class="warn">${escapeHtml(OVERDUE_RENEWALS_NOTE)}</p>
<table>
<thead><tr><th>Login</th><th>Subscription</th><th>Plan</th><th>Paid through</th><th></th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

function unseenCheckoutsTable(checkouts: readonly UnseenCheckoutRow[]): string {
  const rows = checkouts
    .map(
      (c) =>
        `<tr><td>${escapeHtml(c.github_login ?? '—')}</td><td>${escapeHtml(c.creem_checkout_id)}</td><td>${escapeHtml(formatDateTime(c.created_at))}</td><td>${escapeHtml(formatDateTime(c.paid_unseen_at))}</td></tr>`,
    )
    .join('\n');
  return `<h2>${escapeHtml(UNSEEN_CHECKOUTS_HEADING)}</h2>
<p class="warn">${escapeHtml(UNSEEN_CHECKOUTS_NOTE)}</p>
<table>
<thead><tr><th>Login</th><th>Checkout</th><th>Started</th><th>Noticed</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

function paidPlansTable(plans: readonly SubscriberRow[], csrf: string, now: number): string {
  const rows = plans
    .map(
      (row) => `<tr><td>${escapeHtml(row.github_login)}</td><td>${escapeHtml(row.subscription_id)}</td><td>${escapeHtml(billingCellText(billingStateFor([row], now)))}</td>
<td>${endPlanForm(row.subscription_id, csrf)}</td></tr>`,
    )
    .join('\n');
  return `<h2>${escapeHtml(PAID_PLANS_HEADING)}</h2>
<p class="muted">${escapeHtml(PAID_PLANS_NOTE)}</p>
<table>
<thead><tr><th>Login</th><th>Subscription</th><th>Billing</th><th></th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

/** The tables below the allowlist: paid plans, subscribers without a grant row, failing cancels and what the webhook alert is about. */
export function adminBillingSections(view: AdminBilling, grantedIds: ReadonlySet<number>, csrf: string, now: number): string {
  const parts: string[] = [];
  if (view.paidPlans.length > 0) parts.push(paidPlansTable(view.paidPlans, csrf, now));
  const noInvite = [...view.byGithubId.entries()].filter(([githubId]) => !grantedIds.has(githubId));
  if (noInvite.length > 0) {
    const rows = noInvite
      .map(
        ([githubId, state]) =>
          `<tr><td>${escapeHtml(view.logins.get(githubId) ?? '')}</td><td>${escapeHtml(githubId)}</td><td>${escapeHtml(billingCellText(state))}</td></tr>`,
      )
      .join('\n');
    parts.push(`<h2>${escapeHtml(NO_INVITE_HEADING)}</h2>
<table>
<thead><tr><th>Login</th><th>GitHub id</th><th>Billing</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`);
  }
  if (view.failingCancels.length > 0) {
    const rows = view.failingCancels
      .map(
        (c) =>
          `<tr><td>${escapeHtml(c.github_login ?? c.user_id)}</td><td>${escapeHtml(c.subscription_id)}</td><td>${escapeHtml(c.cancel_attempts)}</td><td>${escapeHtml(c.cancel_error)}</td></tr>`,
      )
      .join('\n');
    parts.push(`<h2>${escapeHtml(FAILING_CANCELS_HEADING)}</h2>
<p class="warn">${escapeHtml(FAILING_CANCELS_NOTE)}</p>
<table>
<thead><tr><th>Login</th><th>Subscription</th><th>Attempts</th><th>Error</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`);
  }
  if (view.unresolved.length > 0) {
    const rows = view.unresolved
      .map(
        (u) =>
          `<tr><td>${escapeHtml(u.event_id)}</td><td>${escapeHtml(u.event_type)}</td><td>${escapeHtml(u.subscription_id ?? '—')}</td><td>${escapeHtml(formatDateTime(u.first_seen_at))}</td><td>${escapeHtml(u.attempts)}</td></tr>`,
      )
      .join('\n');
    parts.push(`<h2>${escapeHtml(UNMATCHED_HEADING)}</h2>
<p class="muted">${escapeHtml(UNMATCHED_NOTE)}</p>
<table>
<thead><tr><th>Event</th><th>Type</th><th>Subscription</th><th>First seen</th><th>Attempts</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`);
  }
  if (view.overdueRenewals.length > 0) parts.push(overdueRenewalsTable(view.overdueRenewals, csrf));
  if (view.unseenCheckouts.length > 0) parts.push(unseenCheckoutsTable(view.unseenCheckouts));
  return parts.join('\n');
}

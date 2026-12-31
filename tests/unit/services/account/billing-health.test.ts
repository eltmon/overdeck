/** PAN-8156 FR-9: the three signs of failing webhooks, their boolean, the hourly question and the admin tables. */
import { describe, expect, it, vi } from 'vitest';
import {
  OVERDUE_RENEWALS_HEADING,
  UNMATCHED_NOTE,
  UNSEEN_CHECKOUTS_HEADING,
} from '../../../../services/account/src/billing/admin-view.ts';
import { CHECKOUT_ASK_LIMIT } from '../../../../services/account/src/billing/health.ts';
import { runMaintenance } from '../../../../services/account/src/maintenance.ts';
import { makeAdminClient } from './helpers/admin.ts';
import { billingEnv, fakeCreem, postWebhook, seedSubscription, TEST_PRODUCT_IDS, type CreemRoute } from './helpers/billing.ts';
import { call, dbOf, makeDeps, makeEnv } from './helpers/harness.ts';

const NOW = Date.UTC(2026, 11, 1, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function setup(checkout?: CreemRoute) {
  const creem = fakeCreem(checkout ? { 'GET /v1/checkouts': checkout } : {});
  const env = makeEnv(billingEnv());
  const deps = makeDeps({ now: NOW, fetch: creem.fetch });
  const db = dbOf(env);
  await db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u1', 100, 'alice', NOW).run();
  const health = async () => (await call('GET', '/healthz/billing', { env, deps })).json();
  const failing = async () => ((await health()) as { failing: boolean }).failing;
  const unresolved = (first: number, last: number) =>
    db.prepare('INSERT INTO billing_unresolved (event_id, event_type, subscription_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').bind('evt_1', 'subscription.paid', 'sub_x', first, last).run();
  const checkoutRow = (id: string, createdAt: number, columns: { creemId?: string | null; completedAt?: number; unseenAt?: number } = {}) =>
    db
      .prepare('INSERT INTO checkouts (checkout_id, user_id, product_key, creem_checkout_id, created_at, expires_at, completed_at, paid_unseen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, 'u1', 'anywhere_annual', columns.creemId === undefined ? `ch_${id}` : columns.creemId, createdAt, createdAt + HOUR, columns.completedAt ?? null, columns.unseenAt ?? null)
      .run();
  const marked = async () => (await db.prepare('SELECT checkout_id FROM checkouts WHERE paid_unseen_at IS NOT NULL ORDER BY checkout_id').all<{ checkout_id: string }>()).results.map((r) => r.checkout_id);
  return { creem, env, deps, db, health, failing, unresolved, checkoutRow, marked };
}

describe('GET /healthz/billing (PAN-8156)', () => {
  it('answers ok and failing only, and asks Creem nothing', async () => {
    const { creem, health, checkoutRow } = await setup();
    expect(await health()).toEqual({ ok: true, failing: false });
    await checkoutRow('a', NOW - 2 * HOUR, { unseenAt: NOW - HOUR });
    expect(await health()).toEqual({ ok: true, failing: true });
    expect(creem.requests).toEqual([]);
  });

  it.each([
    ['younger than an hour', NOW - HOUR + 1, NOW, false],
    ['older than an hour and tried just now', NOW - HOUR - 1, NOW, true],
    ['last tried 23 hours ago', NOW - 30 * HOUR, NOW - 23 * HOUR, true],
    ['left over from an outage that was repaired', NOW - 3 * DAY, NOW - DAY, false],
  ])('an unmatched event %s: failing is %s', async (_name, first, last, expected) => {
    const { failing, unresolved } = await setup();
    await unresolved(first, last);
    expect(await failing()).toBe(expected);
  });

  it.each([
    ['active, with paid time left', { status: 'active', paidThrough: NOW + DAY }, false],
    ['active, ended 23 hours ago', { status: 'active', paidThrough: NOW - 23 * HOUR }, false],
    ['active, ended 25 hours ago without news', { status: 'active', paidThrough: NOW - 25 * HOUR }, true],
    ['ended by the operator', { status: 'active', paidThrough: NOW - 25 * HOUR, endedAt: NOW - 30 * DAY }, false],
    ['revoked', { status: 'active', paidThrough: NOW - 25 * HOUR, revokedAt: NOW - 30 * DAY }, false],
    ['cancelled and past its end', { status: 'canceled', paidThrough: NOW - 25 * HOUR }, false],
    ['past due: Creem did report', { status: 'past_due', paidThrough: NOW - 25 * HOUR }, false],
  ])('a subscription that is %s', async (_name, seed, expected) => {
    const { env, failing } = await setup();
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u1', ...seed });
    expect(await failing()).toBe(expected);
  });
});

describe('the hourly question about open checkouts (PAN-8156)', () => {
  const answer = (statuses: Record<string, string>): CreemRoute => (req) => {
    const id = new URLSearchParams(req.query).get('checkout_id') ?? '';
    return statuses[id] === undefined ? { status: 500, body: {} } : { status: 200, body: { id, status: statuses[id] } };
  };

  it('marks a checkout Creem calls completed; the late event sets failing back to false', async () => {
    const { env, deps, failing, checkoutRow, marked } = await setup(answer({ ch_a: 'completed', ch_b: 'pending' }));
    await checkoutRow('a', NOW - 2 * HOUR);
    await checkoutRow('b', NOW - 2 * HOUR);
    expect(await failing()).toBe(false);
    await runMaintenance(env, deps);
    expect(await marked()).toEqual(['a']);
    expect(await failing()).toBe(true);

    const res = await postWebhook(env, deps, {
      id: 'evt_late', eventType: 'checkout.completed', created_at: NOW,
      object: { id: 'ch_a', request_id: 'a', subscription: 'sub_1', product: TEST_PRODUCT_IDS.anywhere_annual },
    });
    expect(res.status).toBe(200);
    expect(await failing()).toBe(false);
  });

  it('asks only about checkouts between 1 and 8 hours old that have no event and are not marked yet', async () => {
    const { creem, env, deps, checkoutRow } = await setup(answer({}));
    await checkoutRow('young', NOW - HOUR + 1);
    await checkoutRow('one_hour', NOW - HOUR);
    await checkoutRow('eight_hours', NOW - 8 * HOUR);
    await checkoutRow('old', NOW - 8 * HOUR - 1);
    await checkoutRow('done', NOW - 2 * HOUR, { completedAt: NOW - 2 * HOUR });
    await checkoutRow('marked', NOW - 2 * HOUR, { unseenAt: NOW - HOUR });
    await checkoutRow('never_at_creem', NOW - 2 * HOUR, { creemId: null });
    await runMaintenance(env, deps);
    expect(creem.requests.map((r) => `${r.method} ${r.query}`)).toEqual(['GET checkout_id=ch_eight_hours', 'GET checkout_id=ch_one_hour']);
  });

  it('asks at most 20 a run, and a failed request changes nothing and does not stop the others', async () => {
    const { creem, env, deps, checkoutRow, marked } = await setup(answer({ ch_05: 'completed' }));
    for (let i = 0; i < CHECKOUT_ASK_LIMIT + 5; i++) await checkoutRow(String(i).padStart(2, '0'), NOW - 7 * HOUR + i);
    await runMaintenance(env, deps);
    expect(CHECKOUT_ASK_LIMIT).toBe(20);
    expect(creem.requests).toHaveLength(20);
    expect(await marked()).toEqual(['05']);
  });

  it('an error here does not stop the purges of the hourly run', async () => {
    const { env, deps, db, checkoutRow } = await setup(answer({ ch_a: 'completed' }));
    await checkoutRow('a', NOW - 2 * HOUR);
    await db.prepare("CREATE TRIGGER broken BEFORE UPDATE ON checkouts BEGIN SELECT RAISE(ABORT, 'broken'); END").run();
    await db.prepare("INSERT INTO billing_events (event_id, event_type, received_at) VALUES ('evt_old', 't', 1)").run();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await runMaintenance(env, deps)).purged.billing_events).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});

describe('the rows behind the alert on the admin screen (PAN-8156)', () => {
  it('lists them with their notes, and End plan takes a renewal without news off the list', async () => {
    const { env, deps, failing, unresolved, checkoutRow } = await setup();
    const admin = await makeAdminClient(env, deps);
    const clean = await (await admin.get()).text();
    expect(clean).not.toContain(OVERDUE_RENEWALS_HEADING);
    expect(clean).not.toContain(UNSEEN_CHECKOUTS_HEADING);

    await unresolved(NOW - 2 * DAY, NOW - 2 * DAY);
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u1', paidThrough: Date.UTC(2026, 10, 20) });
    await checkoutRow('a', NOW - 3 * HOUR, { unseenAt: NOW - 2 * HOUR });
    const page = await (await admin.get()).text();
    expect(page).toContain(UNMATCHED_NOTE);
    expect(UNMATCHED_NOTE).toContain('Creem stops after five attempts, about 6.6 hours.');
    expect(page).toContain(`<h2>${OVERDUE_RENEWALS_HEADING}</h2>`);
    expect(page).toContain('<tr><td>alice</td><td>sub_1</td><td>Anywhere annual</td><td>2026-11-20</td><td><form');
    expect(page).toContain(`<h2>${UNSEEN_CHECKOUTS_HEADING}</h2>`);
    expect(page).toContain('<tr><td>alice</td><td>ch_a</td><td>2026-12-01 09:00 UTC</td><td>2026-12-01 10:00 UTC</td></tr>');

    await admin.post('/admin/subscriptions/sub_1/end');
    expect(await (await admin.get()).text()).not.toContain(OVERDUE_RENEWALS_HEADING);
    expect(await failing()).toBe(true); // the checkout is still open
  });
});

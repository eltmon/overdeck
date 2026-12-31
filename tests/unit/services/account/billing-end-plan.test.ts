/**
 * End plan on the admin screen (PAN-8156 FR-7): one paid plan stops, the account stays.
 */
import { describe, expect, it } from 'vitest';
import { END_PLAN_BUTTON, PAID_PLANS_HEADING } from '../../../../services/account/src/billing/admin-view.ts';
import { mintDevice, verifyDeviceToken } from '../../../../services/account/src/devices.ts';
import { addGrant, getActiveGrant, isAllowed } from '../../../../services/account/src/grants.ts';
import { makeAdminClient } from './helpers/admin.ts';
import { billingEnv, fakeCreem, postWebhook, seedSubscription, TEST_PRODUCT_IDS } from './helpers/billing.ts';
import { call, dbOf, fakeCtx, form, makeDeps, makeEnv, makeRc, TEST_BASE_URL } from './helpers/harness.ts';

const NOW = Date.UTC(2026, 11, 1, 12);
const DAY = 86_400_000;
const END = '/admin/subscriptions/sub_1/end';

/** An account paying for an annual plan with the relay, one signed-in machine, and an admin session. */
async function setup(cancelStatus = 200) {
  const creem = fakeCreem({ 'POST /v1/subscriptions/sub_1/cancel': () => ({ status: cancelStatus, body: { id: 'sub_1' } }) });
  const env = makeEnv(billingEnv());
  const deps = makeDeps({ now: NOW, fetch: creem.fetch });
  const rc = makeRc({ env, deps });
  const admin = await makeAdminClient(env, deps);
  await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-alice', 100, 'alice', NOW).run();
  await seedSubscription(env, { subscriptionId: 'sub_1', userId: 'u-alice', productKey: 'anywhere_annual_relay', paidThrough: NOW + 300 * DAY });
  const device = await mintDevice(rc, 'u-alice', 'linux-x64', '11111111-2222-4333-8444-555555555555');
  if (!device.ok) throw new Error(device.error);
  const plan = async () => {
    const found = await verifyDeviceToken(rc, device.token);
    return found.ok ? found.entitlement : found.error;
  };
  const row = () => env.DB.prepare('SELECT ended_at, cancel_requested_at, cancel_done_at, cancel_attempts, revoked_at FROM subscriptions').first();
  const end = async (path = END) => {
    const ctx = fakeCtx();
    const res = await admin.post(path, {}, { ctx });
    await ctx.drain();
    return res;
  };
  return { creem, env, deps, rc, admin, db: dbOf(env), plan, row, end };
}

const paidAgain = {
  id: 'evt_late',
  eventType: 'subscription.paid',
  created_at: NOW + 1_000,
  object: {
    id: 'sub_1', object: 'subscription', status: 'active', product: TEST_PRODUCT_IDS.anywhere_annual_relay, customer: 'cust_u-alice',
    current_period_end_date: new Date(NOW + 700 * DAY).toISOString(),
  },
};

describe('End plan (PAN-8156)', () => {
  it('ends the paid access, cancels at Creem and keeps the sign-in of a buyer without an invite', async () => {
    const { creem, rc, plan, row, end } = await setup();
    expect(await plan()).toMatchObject({ plan: 'anywhere', relay: true });
    const res = await end();
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/admin');
    expect(await row()).toEqual({ ended_at: NOW, cancel_requested_at: NOW, cancel_done_at: NOW, cancel_attempts: 0, revoked_at: null });
    expect(creem.requests).toEqual([expect.objectContaining({ path: '/v1/subscriptions/sub_1/cancel', body: { mode: 'immediate' } })]);
    expect(await plan()).toMatchObject({ plan: 'free', relay: false, inbox: false, lapse: { lapsedAt: NOW } });
    expect(await isAllowed(rc, 100)).toBe(true);
  });

  it('keeps the invite, so an invited buyer is a tester again', async () => {
    const { rc, plan, end } = await setup();
    await addGrant(rc, 100, 'alice', { note: 'kept' }, 'admin-add');
    await end();
    expect(await getActiveGrant(rc, 100)).toMatchObject({ note: 'kept' });
    expect(await plan()).toMatchObject({ plan: 'tester' });
  });

  it('a later subscription.paid does not restore the plan', async () => {
    const { env, deps, db, plan, end } = await setup();
    await end();
    expect((await postWebhook(env, deps, paidAgain)).status).toBe(200);
    expect(await db.prepare('SELECT ended_at, paid_through, status FROM subscriptions').first()).toEqual({ ended_at: NOW, paid_through: NOW + 700 * DAY, status: 'active' });
    expect(await plan()).toMatchObject({ plan: 'free', lapse: { lapsedAt: NOW } });
  });

  it('a second click changes nothing', async () => {
    const { creem, deps, row, end } = await setup(500);
    await end();
    const first = await row();
    // The failed cancel stays pending for the hourly run.
    expect(first).toMatchObject({ ended_at: NOW, cancel_done_at: null, cancel_attempts: 1 });
    deps.clock.advance(60_000);
    expect((await end()).status).toBe(303);
    expect(await row()).toEqual(first);
    expect(creem.requests).toHaveLength(1);
  });

  it('sends no cancel for a subscription Creem already cancelled', async () => {
    const { creem, db, plan, row, end } = await setup();
    await db.prepare("UPDATE subscriptions SET status = 'canceled'").run();
    await end();
    expect(await row()).toMatchObject({ ended_at: NOW, cancel_requested_at: null });
    expect(await plan()).toMatchObject({ plan: 'free' });
    expect(creem.requests).toEqual([]);
  });

  it('without an admin session, with a wrong csrf value or from another origin it persists nothing', async () => {
    const { creem, env, deps, admin, plan, row } = await setup();
    const before = await row();
    const body = form({ csrf: admin.csrf });
    const anonymous = await call('POST', END, { env, deps, headers: { ...body.headers, Origin: TEST_BASE_URL }, body: body.body });
    expect(await anonymous.text()).toContain('Sign in with GitHub');
    expect((await admin.post(END, {}, { csrf: 'wrong' })).status).toBe(403);
    expect((await admin.post(END, {}, { csrf: null })).status).toBe(403);
    expect((await admin.post(END, {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect(await row()).toEqual(before);
    expect(await plan()).toMatchObject({ plan: 'anywhere' });
    expect(creem.requests).toEqual([]);
  });

  it('the admin screen offers it for each paid plan, and no longer after it', async () => {
    const { env, admin, end } = await setup();
    await seedSubscription(env, { subscriptionId: 'sub_old', userId: 'u-alice', status: 'canceled', paidThrough: NOW + DAY });
    await seedSubscription(env, { subscriptionId: 'sub_gone', userId: 'u-alice', status: 'expired', paidThrough: NOW - DAY });
    const page = await (await admin.get()).text();
    expect(page).toContain(`<h2>${PAID_PLANS_HEADING}</h2>`);
    expect(page).toContain(`action="${END}"`);
    expect(page).toContain('action="/admin/subscriptions/sub_old/end"');
    expect(page).not.toContain('action="/admin/subscriptions/sub_gone/end"');
    await end();
    await end('/admin/subscriptions/sub_old/end');
    const after = await (await admin.get()).text();
    expect(after).not.toContain(`>${END_PLAN_BUTTON}</button>`);
    expect(after).toContain('Lapsed on 2026-12-01');
  });
});

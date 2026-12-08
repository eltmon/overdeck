// PAN-5455: open sign-up — the SIGNUP_MODE switch, admission, refusal pages and open-mode copy.
import { describe, expect, it } from 'vitest';
import { BILLING_NOT_AVAILABLE_MESSAGE, PAID_PLANS_NOT_AVAILABLE_MESSAGE } from '../../../../services/account/src/account-page/page.ts';
import { SIGN_IN_OPEN_TEXT } from '../../../../services/account/src/account-page/session.ts';
import { lookupDevice } from '../../../../services/account/src/devices.ts';
import { FREE_PLAN_MAX_MACHINES, FREE_STORAGE_CAP_BYTES } from '../../../../services/account/src/entitlement.ts';
import { parseConfig, parseSignupMode, type Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { addGrant, blockAccount, getPendingAttempt, recordPendingAttempt } from '../../../../services/account/src/grants.ts';
import { BLOCKED_TEXT, INVITE_ONLY_TEXT, SIGNUP_PAUSED_TEXT } from '../../../../services/account/src/pages.ts';
import { resolveSignIn } from '../../../../services/account/src/sign-in.ts';
import { admitOpenSignup, GLOBAL_SIGNUP_KEY, signupWindowUsage } from '../../../../services/account/src/signup.ts';
import { makeAccountClient } from './helpers/account.ts';
import { billingEnv, fakeCreem, postWebhook, TEST_PRODUCT_IDS } from './helpers/billing.ts';
import { githubMock } from './helpers/github-mock.ts';
import { call, dbOf, form, makeDeps, makeEnv, makeRc, TEST_BASE_URL, type TestDeps } from './helpers/harness.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 9, 1, 12);
const STRANGER: GitHubIdentity = { githubId: 4242, login: 'stranger' };

/** A RequestContext for resolveSignIn in the given mode, with a shared clock and a client IP. */
function modeSetup(mode: 'open' | 'invite' | undefined, identity: GitHubIdentity = STRANGER) {
  const env = makeEnv(mode === undefined ? {} : { SIGNUP_MODE: mode });
  const deps = makeDeps({ now: NOW, fetch: githubMock({ identity }).fetch });
  const rcFor = (clientIp = '198.51.100.1') => makeRc({ env, deps, clientIp });
  return { env, deps, db: dbOf(env), rc: rcFor(), rcFor };
}

const idOf = (n: number): GitHubIdentity => ({ githubId: 10_000 + n, login: `new${n}` });

async function grantOf(db: ReturnType<typeof dbOf>, githubId: number) {
  return db.prepare('SELECT entitlement, granted_via, expires_at, note, storage_cap_bytes, granted_at FROM grants WHERE github_id = ?').bind(githubId).first();
}

async function count(db: ReturnType<typeof dbOf>, sql: string, ...binds: unknown[]): Promise<number> {
  return (await db.prepare(sql).bind(...binds).first<number>('n')) ?? 0;
}

const PKCE_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PKCE_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const LOOPBACK = 'http://127.0.0.1:4567/callback';

/** GET /auth/start, then the GitHub callback; returns the redirect back to the loopback client. */
async function pkceSignIn(env: Env, deps: TestDeps): Promise<URL> {
  const q = new URLSearchParams({
    redirect_uri: LOOPBACK,
    state: 'client-state',
    code_challenge: PKCE_CHALLENGE,
    code_challenge_method: 'S256',
    platform: 'linux-x64',
    environment_id: '11111111-2222-4333-8444-555555555555',
  });
  const start = await call('GET', `/auth/start?${q.toString()}`, { env, deps, ip: '192.0.2.1' });
  const state = /__Host-od_state=([0-9a-f]{64});/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  const cb = await call('GET', `/auth/github/callback?code=gh-code&state=${state}`, { env, deps, ip: '192.0.2.1', headers: { Cookie: `__Host-od_state=${state}` } });
  if (cb.status === 302) return new URL(cb.headers.get('Location') ?? '');
  // A local sign-in now stops at the Authorize step (PAN-6231); confirm it same-origin and follow the completion page.
  const f = form({ confirm_token: /name="confirm_token" value="([0-9a-f]{64})"/.exec(await cb.text())?.[1] ?? '' });
  const done = await call('POST', '/auth/confirm', { env, deps, ip: '192.0.2.1', headers: { ...f.headers, Origin: TEST_BASE_URL }, body: f.body });
  return new URL((/content="0; url=([^"]+)"/.exec(await done.text())?.[1] ?? '').replace(/&amp;/g, '&'));
}

describe('SIGNUP_MODE (PAN-5455)', () => {
  it('fails closed to invite and keeps an unknown raw value for the admin warning (D-3)', () => {
    expect(parseSignupMode(undefined)).toEqual({ mode: 'invite', unknown: null });
    expect(parseSignupMode('')).toEqual({ mode: 'invite', unknown: null });
    expect(parseSignupMode('invite')).toEqual({ mode: 'invite', unknown: null });
    expect(parseSignupMode(' Open ')).toEqual({ mode: 'open', unknown: null });
    expect(parseSignupMode('opne')).toEqual({ mode: 'invite', unknown: 'opne' });
  });

  it('an unknown value never makes the service unconfigured', () => {
    const result = parseConfig(makeEnv({ SIGNUP_MODE: 'opne' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.signupMode).toBe('invite');
    expect(result.config.signupModeUnknown).toBe('opne');
  });

  it('unset SIGNUP_MODE parses as invite', () => {
    const result = parseConfig(makeEnv());
    expect(result.ok && result.config.signupMode).toBe('invite');
    expect(result.ok && result.config.signupModeUnknown).toBeNull();
  });
});

describe('open sign-up admission (PAN-5455)', () => {
  it('open mode: a new identity through pkce gets a code, a free open-signup grant and a free-plan device', async () => {
    const { env, deps, db, rc } = modeSetup('open');
    const back = await pkceSignIn(env, deps);
    const code = back.searchParams.get('code') ?? '';
    expect(code).toMatch(/^odc_/);
    expect(await grantOf(db, STRANGER.githubId)).toMatchObject({ entitlement: 'free', granted_via: 'open-signup', expires_at: null, storage_cap_bytes: null });

    const token = await call('POST', '/oauth/token', {
      env,
      deps,
      ip: '192.0.2.1',
      ...form({ grant_type: 'authorization_code', redirect_uri: LOOPBACK, code_verifier: PKCE_VERIFIER, code }),
    });
    expect(token.status).toBe(200);
    const { access_token } = (await token.json()) as { access_token: string };
    const found = await lookupDevice(rc, access_token);
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.auth.grantExpired).toBe(false);
    expect(found.auth.entitlement).toMatchObject({ plan: 'free', maxDevices: FREE_PLAN_MAX_MACHINES, storageBytesCap: FREE_STORAGE_CAP_BYTES });
    expect(FREE_PLAN_MAX_MACHINES).toBe(3);
    expect(FREE_STORAGE_CAP_BYTES).toBe(1024 ** 3);
  });

  it('open mode: device and account (flow null) admit a new identity too', async () => {
    const { rc, db } = modeSetup('open');
    expect(await resolveSignIn(rc, idOf(1), 'device')).toMatchObject({ allowed: true });
    expect(await resolveSignIn(rc, idOf(2), null)).toMatchObject({ allowed: true });
    for (const n of [1, 2]) expect(await grantOf(db, idOf(n).githubId)).toMatchObject({ entitlement: 'free', granted_via: 'open-signup' });
    expect(await count(db, 'SELECT COUNT(*) AS n FROM pending_attempts')).toBe(0);
  });

  it('open mode: an active tester grant stays tester', async () => {
    const { rc, db } = modeSetup('open');
    await addGrant(rc, STRANGER.githubId, 'stranger', { note: 'friend' }, 'admin-add');
    const before = await grantOf(db, STRANGER.githubId);
    expect(await resolveSignIn(rc, STRANGER, 'pkce')).toMatchObject({ allowed: true });
    expect(await grantOf(db, STRANGER.githubId)).toEqual(before);
    expect(before).toMatchObject({ entitlement: 'tester', granted_via: 'admin-add' });
  });

  it('open mode: an expired tester grant of an existing user becomes free open-signup, keeps its note and does not count', async () => {
    const { rc, db, deps } = modeSetup('open');
    await resolveSignIn(makeRc({ env: rc.env, deps, clientIp: '203.0.113.50' }), STRANGER, 'pkce'); // users row via a first open sign-in
    await db.prepare('DELETE FROM rate_limits').run();
    await addGrant(rc, STRANGER.githubId, 'stranger', { note: 'old tester', expiresAt: NOW - HOUR, storageCapBytes: 2048 }, 'admin-add');
    await db.prepare("UPDATE grants SET entitlement = 'tester' WHERE github_id = ?").bind(STRANGER.githubId).run();
    deps.clock.advance(HOUR);

    expect(await resolveSignIn(rc, STRANGER, 'pkce')).toMatchObject({ allowed: true });
    expect(await grantOf(db, STRANGER.githubId)).toEqual({
      entitlement: 'free',
      granted_via: 'open-signup',
      expires_at: null,
      note: 'old tester',
      storage_cap_bytes: null,
      granted_at: NOW + HOUR,
    });
    expect(await count(db, "SELECT COUNT(*) AS n FROM rate_limits WHERE bucket IN ('signup', 'signup-global')")).toBe(0);
  });

  it('open mode: the 6th new account from one IP in 24 hours is refused, another IP is admitted, and the window resets', async () => {
    const { db, deps, rcFor } = modeSetup('open');
    const ipA = rcFor('198.51.100.1');
    for (let n = 1; n <= 5; n++) expect(await resolveSignIn(ipA, idOf(n), 'pkce'), `account ${n}`).toMatchObject({ allowed: true });

    const sixth = idOf(6);
    expect(await resolveSignIn(ipA, sixth, 'pkce')).toEqual({ allowed: false, reason: 'signup_limited' });
    expect(await grantOf(db, sixth.githubId)).toBeNull();
    expect(await count(db, 'SELECT COUNT(*) AS n FROM users WHERE github_id = ?', sixth.githubId)).toBe(0);
    expect(await getPendingAttempt(ipA, sixth.githubId)).toBeNull();

    expect(await resolveSignIn(rcFor('198.51.100.2'), sixth, 'pkce')).toMatchObject({ allowed: true });

    deps.clock.advance(DAY);
    expect(await resolveSignIn(ipA, idOf(7), 'pkce')).toMatchObject({ allowed: true });
  });

  it('open mode: the global cap refuses a new account, but an existing user with an expired grant is still admitted', async () => {
    const { rc, db, deps } = modeSetup('open');
    await db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-old', 777, 'old', NOW).run();
    await addGrant(rc, 777, 'old', { expiresAt: NOW - HOUR }, 'admin-add');
    await db.prepare("INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES ('signup-global', ?, ?, 200)").bind(GLOBAL_SIGNUP_KEY, NOW - HOUR).run();

    expect(await resolveSignIn(rc, idOf(1), 'pkce')).toEqual({ allowed: false, reason: 'signup_limited' });
    expect(await grantOf(db, idOf(1).githubId)).toBeNull();
    expect(await resolveSignIn(rc, { githubId: 777, login: 'old' }, 'pkce')).toEqual({ allowed: true, userId: 'u-old' });
    expect(await signupWindowUsage({ env: rc.env, deps })).toEqual({ used: 200, limit: 200, resetsAt: NOW - HOUR + DAY });
  });

  it('open mode: a blocked identity gets account_blocked and leaves no pending row', async () => {
    const { rc, db } = modeSetup('open');
    await blockAccount(rc, STRANGER.githubId, 'stranger');
    expect(await resolveSignIn(rc, STRANGER, 'pkce')).toEqual({ allowed: false, reason: 'account_blocked' });
    expect(await getPendingAttempt(rc, STRANGER.githubId)).toBeNull();
    expect(await grantOf(db, STRANGER.githubId)).toBeNull();
    expect(await count(db, 'SELECT COUNT(*) AS n FROM users')).toBe(0);
  });

  it('invite mode: a new identity gets invite_only and one pending row; a blocked one gets invite_only and none', async () => {
    for (const mode of [undefined, 'invite'] as const) {
      const { env, deps, rc, db } = modeSetup(mode);
      const back = await pkceSignIn(env, deps);
      expect(back.searchParams.get('error_description')).toBe('invite_only');
      expect(await getPendingAttempt(rc, STRANGER.githubId)).toMatchObject({ attempts: 1, last_flow: 'pkce' });
      expect(await grantOf(db, STRANGER.githubId)).toBeNull();

      const blocked = idOf(9);
      await blockAccount(rc, blocked.githubId, blocked.login);
      expect(await resolveSignIn(rc, blocked, 'device')).toEqual({ allowed: false, reason: 'invite_only' });
      expect(await getPendingAttempt(rc, blocked.githubId)).toBeNull();
      expect(await count(db, "SELECT COUNT(*) AS n FROM rate_limits WHERE bucket IN ('signup', 'signup-global')")).toBe(0);
    }
  });

  it('open mode: a block that lands after the isBlocked check still wins, and no grant is written', async () => {
    const { rc, db } = modeSetup('open');
    await blockAccount(rc, STRANGER.githubId, 'stranger'); // as if the operator blocked between check and insert
    expect(await admitOpenSignup(rc, STRANGER, true)).toEqual({ ok: false, reason: 'account_blocked' });
    expect(await grantOf(db, STRANGER.githubId)).toBeNull();
    expect(await admitOpenSignup(rc, idOf(1), true)).toEqual({ ok: true });
  });

  it('open mode: an existing pending row for the admitted id is deleted', async () => {
    const { rc } = modeSetup('open');
    await recordPendingAttempt(rc, STRANGER.githubId, 'stranger', 'pkce');
    expect(await resolveSignIn(rc, STRANGER, 'pkce')).toMatchObject({ allowed: true });
    expect(await getPendingAttempt(rc, STRANGER.githubId)).toBeNull();
  });
});

const BROWSER_IP = '198.51.100.50';
const withOrigin = (f: { body: string; headers: Record<string, string> }) => ({ body: f.body, headers: { ...f.headers, Origin: TEST_BASE_URL } });

/** POST /oauth/device/code, then the browser confirm and GitHub callback; returns the callback page and the grant hash. */
async function deviceApprove(env: Env, deps: TestDeps): Promise<Response> {
  const issued = await call('POST', '/oauth/device/code', { env, deps, ip: '192.0.2.50', ...form({ platform: 'linux-x64', environment_id: '11111111-2222-4333-8444-555555555555' }) });
  const { user_code } = (await issued.json()) as { user_code: string };
  const confirm = await call('POST', '/activate/confirm', { env, deps, ip: BROWSER_IP, ...withOrigin(form({ user_code })) });
  expect(confirm.status).toBe(302);
  const state = /__Host-od_state=([0-9a-f]{64});/.exec(confirm.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  return call('GET', `/auth/github/callback?code=gh&state=${state}`, { env, deps, ip: BROWSER_IP, headers: { Cookie: `__Host-od_state=${state}` } });
}

/** POST /account/login, then the GitHub callback. */
async function accountSignIn(env: Env, deps: TestDeps): Promise<Response> {
  const login = await call('POST', '/account/login', { env, deps, ip: '203.0.113.7', headers: { Origin: TEST_BASE_URL } });
  expect(login.status).toBe(302);
  const state = /__Host-od_state=([0-9a-f]{64});/.exec(login.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  return call('GET', `/auth/github/callback?code=gh&state=${state}`, { env, deps, ip: '203.0.113.7', headers: { Cookie: `__Host-od_state=${state}` } });
}

describe('refusal pages (PAN-5455)', () => {
  it('device flow: a blocked id gets the 403 blocked page and a denied grant in open mode, the invite-only page in invite mode', async () => {
    for (const mode of ['open', 'invite'] as const) {
      const { env, deps, rc, db } = modeSetup(mode);
      await blockAccount(rc, STRANGER.githubId, 'stranger');
      const page = await deviceApprove(env, deps);
      expect(page.status).toBe(403);
      const body = await page.text();
      if (mode === 'open') {
        expect(body).toContain(BLOCKED_TEXT);
        expect(body).not.toContain(INVITE_ONLY_TEXT);
      } else {
        expect(body).toContain(INVITE_ONLY_TEXT);
        expect(body).not.toContain(BLOCKED_TEXT);
      }
      expect(await db.prepare('SELECT status FROM device_grants').first<string>('status')).toBe('denied');
      expect(await getPendingAttempt(rc, STRANGER.githubId)).toBeNull();
    }
  });

  it('device flow: a new account over the sign-up limit gets the 429 sign-up paused page in open mode', async () => {
    const { env, deps, db } = modeSetup('open');
    await db.prepare("INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES ('signup-global', ?, ?, 200)").bind(GLOBAL_SIGNUP_KEY, NOW).run();
    const page = await deviceApprove(env, deps);
    expect(page.status).toBe(429);
    expect(await page.text()).toContain(SIGNUP_PAUSED_TEXT);
    expect(await db.prepare('SELECT status FROM device_grants').first<string>('status')).toBe('denied');
    expect(await grantOf(db, STRANGER.githubId)).toBeNull();
  });

  it('account page: a new id in open mode gets a session and a free grant', async () => {
    const { env, deps, db } = modeSetup('open');
    const res = await accountSignIn(env, deps);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/account');
    expect(res.headers.get('Set-Cookie') ?? '').toMatch(/__Host-od_account=[0-9a-f]{64};/);
    expect(await grantOf(db, STRANGER.githubId)).toMatchObject({ entitlement: 'free', granted_via: 'open-signup' });
  });

  it('account page: blocked and limited ids get their pages in open mode', async () => {
    const blocked = modeSetup('open');
    await blockAccount(blocked.rc, STRANGER.githubId, 'stranger');
    const blockedPage = await accountSignIn(blocked.env, blocked.deps);
    expect(blockedPage.status).toBe(403);
    expect(await blockedPage.text()).toContain(BLOCKED_TEXT);

    const limited = modeSetup('open');
    await limited.db.prepare("INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES ('signup-global', ?, ?, 200)").bind(GLOBAL_SIGNUP_KEY, NOW).run();
    const limitedPage = await accountSignIn(limited.env, limited.deps);
    expect(limitedPage.status).toBe(429);
    expect(await limitedPage.text()).toContain(SIGNUP_PAUSED_TEXT);
  });

  it('account page: in invite mode a new id gets the invite-only page and no pending row', async () => {
    const { env, deps, db } = modeSetup('invite');
    const res = await accountSignIn(env, deps);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(INVITE_ONLY_TEXT);
    expect(await count(db, 'SELECT COUNT(*) AS n FROM pending_attempts')).toBe(0);
    expect(await count(db, 'SELECT COUNT(*) AS n FROM users')).toBe(0);
  });

  it('GET /account without a cookie names free sign-up only in open mode', async () => {
    const open = modeSetup('open');
    expect(await (await call('GET', '/account', { env: open.env, deps: open.deps })).text()).toContain(SIGN_IN_OPEN_TEXT);
    for (const mode of ['invite', undefined] as const) {
      const other = modeSetup(mode);
      const body = await (await call('GET', '/account', { env: other.env, deps: other.deps })).text();
      expect(body).not.toContain(SIGN_IN_OPEN_TEXT);
      expect(body).toContain('Sign in to see your plan, relay use and machines.');
    }
  });
});

describe('account page copy in open mode (PAN-5455)', () => {
  it('with billing off, a free user sees "not available yet" and no invite-only line', async () => {
    const { env, deps, rc } = modeSetup('open');
    await rc.env.DB.prepare("INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (?, ?, 'free', ?, 'open-signup')")
      .bind(STRANGER.githubId, STRANGER.login, NOW)
      .run();
    const client = await makeAccountClient(env, deps, 'u-free', STRANGER);
    const res = await client.get();
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(PAID_PLANS_NOT_AVAILABLE_MESSAGE);
    expect(body).toContain(BILLING_NOT_AVAILABLE_MESSAGE);
    expect(body).not.toContain('invite-only');
  });

  it('with billing on, the relay section drops the "not available" line in open mode and keeps the invite line in invite mode', async () => {
    const view = { machines: [], relay: { month: '2026-10', bytesUsed: 0, capBytes: 50e9, stopped: false } };
    const directory = {
      idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
      get: () => ({ fetch: async () => Response.json(view) }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;
    for (const mode of ['open', 'invite'] as const) {
      const env = makeEnv(billingEnv({ SIGNUP_MODE: mode, DIRECTORY: directory }));
      const deps = makeDeps({ now: NOW });
      await env.DB.prepare("INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (?, ?, 'free', ?, 'admin-add')")
        .bind(STRANGER.githubId, STRANGER.login, NOW)
        .run();
      const body = await (await (await makeAccountClient(env, deps, 'u-free', STRANGER)).get()).text();
      expect(body).toContain('<h2>Relay</h2>');
      expect(body).not.toContain(PAID_PLANS_NOT_AVAILABLE_MESSAGE);
      if (mode === 'open') expect(body).not.toContain('Extra traffic:');
      else expect(body).toContain('Extra traffic: Paid plans are invite-only for now.');
    }
  });

  it('an open-signup account can check out, and its subscription.active webhook is not refused (FR-15)', async () => {
    const creem = fakeCreem({
      'POST /v1/checkouts': () => ({ status: 200, body: { id: 'ch_1', status: 'pending', checkout_url: 'https://pay.creem.test/ch_1' } }),
    });
    const env = makeEnv(billingEnv({ SIGNUP_MODE: 'open' }));
    const deps = makeDeps({ now: NOW, fetch: creem.fetch });
    const rc = makeRc({ env, deps });
    const admitted = await resolveSignIn(rc, STRANGER, 'pkce');
    expect(admitted.allowed).toBe(true);
    if (!admitted.allowed) return;
    expect(await grantOf(dbOf(env), STRANGER.githubId)).toMatchObject({ entitlement: 'free', granted_via: 'open-signup' });

    const client = await makeAccountClient(env, deps, admitted.userId, STRANGER);
    const checkout = await client.post('/account/billing/checkout', { plan: 'annual' });
    expect(checkout.status).toBe(200);
    expect(await count(dbOf(env), 'SELECT COUNT(*) AS n FROM checkouts WHERE user_id = ?', admitted.userId)).toBe(1);

    const hook = await postWebhook(env, deps, {
      id: 'evt_open_1',
      eventType: 'subscription.active',
      created_at: NOW,
      object: {
        id: 'sub_open',
        object: 'subscription',
        status: 'active',
        product: { id: TEST_PRODUCT_IDS.anywhere_annual },
        customer: { id: 'cust_open' },
        current_period_end_date: '2027-11-16T12:00:00.000Z',
        metadata: { overdeck_user_id: admitted.userId },
      },
    });
    expect(hook.status).toBe(200);
    expect(await dbOf(env).prepare('SELECT user_id, revoked_at FROM subscriptions WHERE subscription_id = ?').bind('sub_open').first()).toEqual({
      user_id: admitted.userId,
      revoked_at: null,
    });
  });
});

// PAN-5455: open sign-up — the SIGNUP_MODE switch, admission, refusal pages and open-mode copy.
import { describe, expect, it } from 'vitest';
import { lookupDevice } from '../../../../services/account/src/devices.ts';
import { FREE_PLAN_MAX_MACHINES, FREE_STORAGE_CAP_BYTES } from '../../../../services/account/src/entitlement.ts';
import { parseConfig, parseSignupMode, type Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { addGrant, blockAccount, getPendingAttempt, recordPendingAttempt } from '../../../../services/account/src/grants.ts';
import { resolveSignIn } from '../../../../services/account/src/sign-in.ts';
import { GLOBAL_SIGNUP_KEY, signupWindowUsage } from '../../../../services/account/src/signup.ts';
import { githubMock } from './helpers/github-mock.ts';
import { call, dbOf, form, makeDeps, makeEnv, makeRc, type TestDeps } from './helpers/harness.ts';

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
  expect(cb.status).toBe(302);
  return new URL(cb.headers.get('Location') ?? '');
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

  it('open mode: an existing pending row for the admitted id is deleted', async () => {
    const { rc } = modeSetup('open');
    await recordPendingAttempt(rc, STRANGER.githubId, 'stranger', 'pkce');
    expect(await resolveSignIn(rc, STRANGER, 'pkce')).toMatchObject({ allowed: true });
    expect(await getPendingAttempt(rc, STRANGER.githubId)).toBeNull();
  });
});

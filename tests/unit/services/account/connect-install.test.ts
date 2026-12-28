// PAN-6957: GET /auth/connect-install, the owner check for connect.overdeck.ai integration install links.
import { describe, expect, it } from 'vitest';
import { CONNECT_CODE_TTL_MS, parseConnectInstallConfig, redeemConnectCode } from '../../../../services/account/src/connect-install.ts';
import { sha256Hex } from '../../../../services/account/src/crypto.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import type { GitHubIdentity } from '../../../../services/account/src/github.ts';
import { dumpAllTables } from './helpers/d1.ts';
import { githubMock, MOCK_ACCESS_TOKEN, type GitHubMock, type GitHubMockOptions } from './helpers/github-mock.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc, TEST_OWNER_GITHUB_ID, type TestDeps } from './helpers/harness.ts';

const CONNECT_BASE = 'https://connect.test';
const JIRA_OWNER = `${CONNECT_BASE}/i/jira/owner`;
// RFC 7636 appendix B vector.
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const STATE = `${'ab'.repeat(32)}.${'0123456789abcdef'.repeat(2)}`;
const OWNER: GitHubIdentity = { githubId: TEST_OWNER_GITHUB_ID, login: 'owner' };
const STRANGER: GitHubIdentity = { githubId: 4242, login: 'stranger' };

interface Setup {
  env: Env;
  deps: TestDeps;
  gh: GitHubMock;
}

function setup(mock: GitHubMockOptions = {}, envOverrides: Partial<Env> = {}): Setup {
  const env = makeEnv({ CONNECT_BASE_URL: CONNECT_BASE, ...envOverrides });
  const gh = githubMock({ identity: OWNER, ...mock });
  const deps = makeDeps({ now: Date.UTC(2026, 11, 20, 12), fetch: gh.fetch });
  return { env, deps, gh };
}

async function seedUser(s: Setup, userId: string, identity: GitHubIdentity, deletedAt: number | null = null) {
  await dbOf(s.env)
    .prepare('INSERT INTO users (user_id, github_id, github_login, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)')
    .bind(userId, identity.githubId, identity.login, 1, deletedAt)
    .run();
}

function startPath(overrides: Record<string, string | null> = {}): string {
  const params: Record<string, string | null> = {
    redirect_uri: JIRA_OWNER,
    state: STATE,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) q.set(k, v);
  return `/auth/connect-install?${q.toString()}`;
}

/** GET /auth/connect-install, then the GitHub callback. Returns the callback response. */
async function signIn(s: Setup, query: Record<string, string> = { code: 'gh-code' }, path = startPath()): Promise<Response> {
  const start = await call('GET', path, { env: s.env, deps: s.deps, ip: '192.0.2.1' });
  if (start.status !== 302) throw new Error(`connect-install start answered ${start.status}`);
  const state = /__Host-od_state=([0-9a-f]{64});/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
  const q = new URLSearchParams({ ...query, state });
  return call('GET', `/auth/github/callback?${q.toString()}`, { env: s.env, deps: s.deps, ip: '192.0.2.1', headers: { Cookie: `__Host-od_state=${state}` } });
}

const count = async (s: Setup, table: string) => dbOf(s.env).prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n');

describe('parseConnectInstallConfig (PAN-6957 D-12)', () => {
  it('builds the three owner URLs from an https origin', () => {
    expect(parseConnectInstallConfig(makeEnv({ CONNECT_BASE_URL: ' https://connect.test ' }))).toEqual({
      baseUrl: CONNECT_BASE,
      callbacks: [`${CONNECT_BASE}/i/linear/owner`, `${CONNECT_BASE}/i/slack/owner`, `${CONNECT_BASE}/i/jira/owner`, `${CONNECT_BASE}/i/google-chat/owner`],
    });
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['http', 'http://connect.test'],
    ['with a path', 'https://connect.test/x'],
    ['with a query', 'https://connect.test/?a=1'],
    ['with credentials', 'https://u:p@connect.test'],
    ['not a URL', 'connect'],
  ])('is null when CONNECT_BASE_URL is %s', (_label, value) => {
    expect(parseConnectInstallConfig(makeEnv({ CONNECT_BASE_URL: value }))).toBeNull();
  });
});

describe('GET /auth/connect-install and the connect-install callback (PAN-6957)', () => {
  it('a valid start redirects to GitHub with the default scope, one connect-install row and the state cookie', async () => {
    const s = setup();
    const res = await call('GET', startPath(), { env: s.env, deps: s.deps });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('Location') ?? '');
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('scope')).toBe('read:user');
    expect(res.headers.get('Set-Cookie')).toMatch(/^__Host-od_state=[0-9a-f]{64};/);
    const rows = (await dbOf(s.env).prepare('SELECT purpose, payload FROM auth_requests').all<{ purpose: string; payload: string }>()).results;
    expect(rows.map((r) => r.purpose)).toEqual(['connect-install']);
    expect(JSON.parse(rows[0]?.payload ?? '{}')).toEqual({ redirectUri: JIRA_OWNER, clientState: STATE, codeChallenge: CHALLENGE });
  });

  it.each(['linear', 'slack', 'jira', 'google-chat'])('accepts the %s owner URL', async (provider) => {
    const s = setup();
    const res = await call('GET', startPath({ redirect_uri: `${CONNECT_BASE}/i/${provider}/owner` }), { env: s.env, deps: s.deps });
    expect(res.status).toBe(302);
  });

  it.each([
    ['a missing redirect_uri', { redirect_uri: null }],
    ['redirect_uri on another path', { redirect_uri: `${CONNECT_BASE}/i/jira/callback` }],
    ['redirect_uri for another provider', { redirect_uri: `${CONNECT_BASE}/i/github/owner` }],
    ['redirect_uri on another origin', { redirect_uri: 'https://evil.test/i/jira/owner' }],
    ['redirect_uri with a query', { redirect_uri: `${JIRA_OWNER}?x=1` }],
    ['a missing state', { state: null }],
    ['a state with no dot', { state: 'ab'.repeat(48) }],
    ['a state in upper case', { state: STATE.toUpperCase() }],
    ['a state with a short nonce', { state: `${'ab'.repeat(32)}.${'0'.repeat(31)}` }],
    ['a missing challenge', { code_challenge: null }],
    ['a 42-character challenge', { code_challenge: CHALLENGE.slice(0, 42) }],
    ['code_challenge_method=plain', { code_challenge_method: 'plain' }],
    ['a missing code_challenge_method', { code_challenge_method: null }],
  ])('refuses %s with a 400 page, no redirect and no auth_requests row', async (_label, overrides) => {
    const s = setup();
    const res = await call('GET', startPath(overrides), { env: s.env, deps: s.deps });
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(await res.text()).toContain('Start again from Overdeck.');
    expect(await count(s, 'auth_requests')).toBe(0);
  });

  it.each([
    ['unset', undefined],
    ['http', 'http://connect.test'],
    ['with a path', 'https://connect.test/x'],
  ])('answers a 503 page with no auth_requests row when CONNECT_BASE_URL is %s', async (_label, value) => {
    const s = setup({}, { CONNECT_BASE_URL: value });
    const res = await call('GET', startPath(), { env: s.env, deps: s.deps });
    expect(res.status).toBe(503);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(await res.text()).toContain('Sign-in for integrations is not available right now. Try again later.');
    expect(await count(s, 'auth_requests')).toBe(0);
  });

  it('an allowed user gets an odci_ code and the same state, one hashed connect_codes row, and no device, grant or users row', async () => {
    const s = setup();
    await seedUser(s, 'u-owner', OWNER);
    const usersBefore = await count(s, 'users');
    const grantsBefore = await count(s, 'grants');

    const res = await signIn(s);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location') ?? '');
    expect(back.origin + back.pathname).toBe(JIRA_OWNER);
    expect(back.searchParams.get('state')).toBe(STATE);
    expect(back.searchParams.get('error')).toBeNull();
    const code = back.searchParams.get('code') ?? '';
    expect(code).toMatch(/^odci_[0-9a-f]{64}$/);

    const rows = (await dbOf(s.env).prepare('SELECT * FROM connect_codes').all()).results;
    expect(rows).toEqual([
      {
        code_hash: await sha256Hex(code),
        user_id: 'u-owner',
        github_login: OWNER.login,
        client_state: STATE,
        code_challenge: CHALLENGE,
        redirect_uri: JIRA_OWNER,
        expires_at: s.deps.now() + CONNECT_CODE_TTL_MS,
      },
    ]);
    expect(CONNECT_CODE_TTL_MS).toBe(300_000);
    expect(await count(s, 'devices')).toBe(0);
    expect(await count(s, 'device_grants')).toBe(0);
    expect(await count(s, 'grants')).toBe(grantsBefore);
    expect(await count(s, 'users')).toBe(usersBefore);
    expect(await count(s, 'user_sessions')).toBe(0);

    const dump = dumpAllTables(dbOf(s.env));
    expect(dump).not.toContain(MOCK_ACCESS_TOKEN);
    expect(dump).not.toContain(code);
  });

  it('a grant holder with a users row is allowed', async () => {
    const s = setup({ identity: STRANGER });
    await seedUser(s, 'u-granted', STRANGER);
    await dbOf(s.env)
      .prepare("INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (?, ?, 'free', ?, 'admin-add')")
      .bind(STRANGER.githubId, STRANGER.login, 1)
      .run();
    const back = new URL((await signIn(s)).headers.get('Location') ?? '');
    expect(back.searchParams.get('code')).toMatch(/^odci_/);
    expect((await dbOf(s.env).prepare('SELECT user_id FROM connect_codes').all()).results).toEqual([{ user_id: 'u-granted' }]);
  });

  it.each([
    ['invite mode', {}],
    ['open sign-up mode', { SIGNUP_MODE: 'open' }],
  ])('a GitHub id with no users row is refused with no_account in %s and nothing is written', async (_label, envOverrides) => {
    const s = setup({ identity: STRANGER }, envOverrides);
    const res = await signIn(s);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location') ?? '');
    expect(back.origin + back.pathname).toBe(JIRA_OWNER);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('error_description')).toBe('no_account');
    expect(back.searchParams.get('state')).toBe(STATE);
    expect(back.searchParams.get('code')).toBeNull();
    expect(await count(s, 'users')).toBe(0);
    expect(await count(s, 'pending_attempts')).toBe(0);
    expect(await count(s, 'grants')).toBe(0);
    expect(await count(s, 'connect_codes')).toBe(0);
  });

  it('the owner GitHub id with no users row is refused with no_account', async () => {
    const s = setup();
    const back = new URL((await signIn(s)).headers.get('Location') ?? '');
    expect(back.searchParams.get('error_description')).toBe('no_account');
    expect(await count(s, 'users')).toBe(0);
  });

  it('a users row without a grant is refused with no_account', async () => {
    const s = setup({ identity: STRANGER });
    await seedUser(s, 'u-lapsed', STRANGER);
    const back = new URL((await signIn(s)).headers.get('Location') ?? '');
    expect(back.searchParams.get('error_description')).toBe('no_account');
    expect(await count(s, 'connect_codes')).toBe(0);
    expect(await count(s, 'pending_attempts')).toBe(0);
  });

  it('an account mid-deletion is refused with no_account', async () => {
    const s = setup();
    await seedUser(s, 'u-owner', OWNER, 5);
    const back = new URL((await signIn(s)).headers.get('Location') ?? '');
    expect(back.searchParams.get('error_description')).toBe('no_account');
    expect(await count(s, 'connect_codes')).toBe(0);
  });

  it('a cancel on GitHub redirects back with error_description=github_denied', async () => {
    const s = setup();
    await seedUser(s, 'u-owner', OWNER);
    const res = await signIn(s, { error: 'access_denied' });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location') ?? '');
    expect(back.origin + back.pathname).toBe(JIRA_OWNER);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('error_description')).toBe('github_denied');
    expect(back.searchParams.get('state')).toBe(STATE);
    expect(await count(s, 'connect_codes')).toBe(0);
  });

  it('a callback after CONNECT_BASE_URL was removed answers 503 and stores no code', async () => {
    const s = setup();
    await seedUser(s, 'u-owner', OWNER);
    const start = await call('GET', startPath(), { env: s.env, deps: s.deps, ip: '192.0.2.1' });
    const state = /__Host-od_state=([0-9a-f]{64});/.exec(start.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
    const env = { ...s.env, CONNECT_BASE_URL: undefined };
    const res = await call('GET', `/auth/github/callback?code=gh-code&state=${state}`, { env, deps: s.deps, ip: '192.0.2.1', headers: { Cookie: `__Host-od_state=${state}` } });
    expect(res.status).toBe(503);
    expect(res.headers.get('Location')).toBeNull();
    expect(await count(s, 'connect_codes')).toBe(0);
  });
});

describe('AccountRpc.redeemConnectCode (PAN-6957 FR-4)', () => {
  /** A minted code for STRANGER, who holds a grant: returns the setup, the code and a redeem helper. */
  async function minted() {
    const s = setup({ identity: STRANGER });
    await seedUser(s, 'u-granted', STRANGER);
    await dbOf(s.env)
      .prepare("INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (?, ?, 'free', ?, 'admin-add')")
      .bind(STRANGER.githubId, STRANGER.login, 1)
      .run();
    const code = new URL((await signIn(s)).headers.get('Location') ?? '').searchParams.get('code') ?? '';
    expect(code).toMatch(/^odci_/);
    const redeem = (overrides: Partial<{ code: string; codeVerifier: string; redirectUri: string; state: string }> = {}) =>
      redeemConnectCode(makeRc({ env: s.env, deps: s.deps }), { code, codeVerifier: VERIFIER, redirectUri: JIRA_OWNER, state: STATE, ...overrides });
    return { s, code, redeem };
  }

  it('answers the user id and login once and deletes the row; a second redeem is invalid_grant', async () => {
    const { s, redeem } = await minted();
    expect(await redeem()).toEqual({ ok: true, userId: 'u-granted', githubLogin: STRANGER.login });
    expect(await count(s, 'connect_codes')).toBe(0);
    expect(await redeem()).toEqual({ ok: false, error: 'invalid_grant' });
  });

  it.each([
    ['a wrong verifier', { codeVerifier: 'x'.repeat(43) }],
    ['a malformed verifier', { codeVerifier: 'short' }],
    ['a wrong state', { state: `${'cd'.repeat(32)}.${'0123456789abcdef'.repeat(2)}` }],
    ['another owner URL', { redirectUri: `${CONNECT_BASE}/i/linear/owner` }],
  ])('%s answers invalid_grant and the row is gone', async (_label, overrides) => {
    const { s, redeem } = await minted();
    expect(await redeem(overrides)).toEqual({ ok: false, error: 'invalid_grant' });
    expect(await count(s, 'connect_codes')).toBe(0);
    expect(await redeem()).toEqual({ ok: false, error: 'invalid_grant' });
  });

  it('an expired row answers invalid_grant and the row is gone', async () => {
    const { s, redeem } = await minted();
    s.deps.clock.advance(CONNECT_CODE_TTL_MS);
    expect(await redeem()).toEqual({ ok: false, error: 'invalid_grant' });
    expect(await count(s, 'connect_codes')).toBe(0);
  });

  it('an unknown code answers invalid_grant', async () => {
    const { redeem } = await minted();
    expect(await redeem({ code: `odci_${'0'.repeat(64)}` })).toEqual({ ok: false, error: 'invalid_grant' });
  });

  it('a grant revoked after GitHub answers access_denied', async () => {
    const { s, redeem } = await minted();
    await dbOf(s.env).prepare('DELETE FROM grants WHERE github_id = ?').bind(STRANGER.githubId).run();
    expect(await redeem()).toEqual({ ok: false, error: 'access_denied' });
    expect(await count(s, 'connect_codes')).toBe(0);
  });

  it('an account deleted after GitHub answers access_denied', async () => {
    const { s, redeem } = await minted();
    await dbOf(s.env).prepare('UPDATE users SET deleted_at = 1 WHERE user_id = ?').bind('u-granted').run();
    expect(await redeem()).toEqual({ ok: false, error: 'access_denied' });
  });

  it.each([
    ['a redirect URI outside the owner URLs', { redirectUri: 'https://evil.test/i/jira/owner' }],
    ['an empty code', { code: '' }],
  ])('%s answers invalid_request and keeps the row', async (_label, overrides) => {
    const { s, redeem } = await minted();
    expect(await redeem(overrides)).toEqual({ ok: false, error: 'invalid_request' });
    expect(await count(s, 'connect_codes')).toBe(1);
    expect((await redeem()).ok).toBe(true);
  });

  it('answers invalid_request when CONNECT_BASE_URL is unset', async () => {
    const { s, code } = await minted();
    const rc = makeRc({ env: { ...s.env, CONNECT_BASE_URL: undefined }, deps: s.deps });
    expect(await redeemConnectCode(rc, { code, codeVerifier: VERIFIER, redirectUri: JIRA_OWNER, state: STATE })).toEqual({ ok: false, error: 'invalid_request' });
  });
});

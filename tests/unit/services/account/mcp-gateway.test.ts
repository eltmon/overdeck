import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../../../services/account/src/crypto.ts';
import { getPendingAttempt } from '../../../../services/account/src/grants.ts';
import { GATEWAY_CODE_TTL_MS } from '../../../../services/account/src/mcp-gateway.ts';
import { dumpAllTables } from './helpers/d1.ts';
import {
  GATEWAY_CALLBACK,
  GATEWAY_CHALLENGE,
  GATEWAY_STATE,
  gatewaySetup,
  gatewaySignIn,
  gatewayStartPath,
  OWNER,
  PRIMARY_EMAILS,
} from './helpers/gateway.ts';
import { MOCK_ACCESS_TOKEN, type GitHubAnswer } from './helpers/github-mock.ts';
import { call, dbOf, makeRc } from './helpers/harness.ts';
import { eventually } from '../../../helpers/eventually.ts';

const EMAILS_URL = 'https://api.github.com/user/emails';

async function gatewayRows(s: ReturnType<typeof gatewaySetup>) {
  return (await dbOf(s.env).prepare('SELECT * FROM gateway_codes').all()).results as Array<Record<string, unknown>>;
}

describe('GET /auth/mcp-gateway and the mcp-gateway callback (PAN-6242)', () => {
  it.each([
    ['the secret is unset', { MCP_GATEWAY_SECRET: undefined }],
    ['the base URL is http', { MCP_GATEWAY_BASE_URL: 'http://gateway.test' }],
    ['the secret is 16 bytes', { MCP_GATEWAY_SECRET: btoa('0123456789abcdef') }],
    ['the base URL has a path', { MCP_GATEWAY_BASE_URL: 'https://gateway.test/x' }],
  ])('answers 503 mcp_gateway_not_configured when %s', async (_label, overrides) => {
    const s = gatewaySetup({}, overrides);
    const res = await call('GET', gatewayStartPath(), { env: s.env, deps: s.deps });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'mcp_gateway_not_configured' });
  });

  it.each([
    ['redirect_uri on another path', { redirect_uri: 'https://gateway.test/oauth/other' }],
    ['redirect_uri on another origin', { redirect_uri: 'https://evil.test/oauth/account-callback' }],
    ['a missing state', { state: null }],
    ['a 501-character state', { state: 'a'.repeat(501) }],
    ['a 42-character challenge', { code_challenge: GATEWAY_CHALLENGE.slice(0, 42) }],
    ['code_challenge_method=plain', { code_challenge_method: 'plain' }],
  ])('refuses %s with a 400 page, no redirect and no auth_requests row', async (_label, overrides) => {
    const s = gatewaySetup();
    const res = await call('GET', gatewayStartPath(overrides), { env: s.env, deps: s.deps });
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(await dbOf(s.env).prepare('SELECT COUNT(*) AS n FROM auth_requests').first<number>('n')).toBe(0);
  });

  it('a valid start redirects to GitHub with scope read:user user:email, a mcp-gateway row and the state cookie', async () => {
    const s = gatewaySetup();
    const res = await call('GET', gatewayStartPath(), { env: s.env, deps: s.deps });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('Location') ?? '');
    expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(location.searchParams.get('scope')).toBe('read:user user:email');
    expect(res.headers.get('Set-Cookie')).toMatch(/^__Host-od_state=[0-9a-f]{64};/);
    expect((await dbOf(s.env).prepare('SELECT purpose FROM auth_requests').all()).results).toEqual([{ purpose: 'mcp-gateway' }]);
  });

  it('a full sign-in redirects back with an odgw_ code and stores one hashed gateway code with the primary verified email, and no device', async () => {
    const s = gatewaySetup();
    const res = await gatewaySignIn(s);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location') ?? '');
    expect(back.origin + back.pathname).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('state')).toBe(GATEWAY_STATE);
    expect(back.searchParams.get('error')).toBeNull();
    const code = back.searchParams.get('code') ?? '';
    expect(code).toMatch(/^odgw_[0-9a-f]{64}$/);

    const rows = await gatewayRows(s);
    expect(rows).toHaveLength(1);
    const userId = await dbOf(s.env).prepare('SELECT user_id FROM users WHERE github_id = ?').bind(OWNER.githubId).first<string>('user_id');
    expect(rows[0]).toEqual({
      code_hash: await sha256Hex(code),
      user_id: userId,
      github_login: OWNER.login,
      email: 'me@example.test',
      code_challenge: GATEWAY_CHALLENGE,
      redirect_uri: GATEWAY_CALLBACK,
      expires_at: s.deps.now() + GATEWAY_CODE_TTL_MS,
    });
    expect(rows[0]?.expires_at).toBe(s.deps.now() + 300_000);
    expect(await dbOf(s.env).prepare('SELECT COUNT(*) AS n FROM devices').first<number>('n')).toBe(0);
    expect(s.gh.calls.filter((c) => c.url === EMAILS_URL)).toHaveLength(1);

    const dump = dumpAllTables(dbOf(s.env));
    expect(dump).not.toContain(MOCK_ACCESS_TOKEN);
    expect(dump).not.toContain(code);
  });

  it('an unverified primary address falls back to the noreply address', async () => {
    const s = gatewaySetup({ emails: { status: 200, body: [{ email: 'x@example.test', primary: true, verified: false }] } });
    expect((await gatewaySignIn(s)).status).toBe(302);
    expect((await gatewayRows(s)).map((r) => r.email)).toEqual([`${OWNER.githubId}+${OWNER.login}@users.noreply.github.com`]);
  });

  it('a non-allowlisted person in invite mode is refused with invite_only, records a pkce pending attempt and never reads emails', async () => {
    const s = gatewaySetup({ identity: { githubId: 4242, login: 'stranger' }, emails: undefined });
    const res = await gatewaySignIn(s);
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location') ?? '');
    expect(back.origin + back.pathname).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('error_description')).toBe('invite_only');
    expect(back.searchParams.get('state')).toBe(GATEWAY_STATE);
    expect(back.searchParams.get('code')).toBeNull();
    expect(await gatewayRows(s)).toHaveLength(0);
    expect(s.gh.calls.filter((c) => c.url === EMAILS_URL)).toHaveLength(0);
    expect(await getPendingAttempt(makeRc({ env: s.env, deps: s.deps }), 4242)).toMatchObject({ github_login: 'stranger', last_flow: 'pkce' });
  });

  it('a cancel on GitHub redirects back with error_description=github_denied', async () => {
    const s = gatewaySetup();
    const res = await gatewaySignIn(s, { error: 'access_denied' });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location') ?? '');
    expect(back.origin + back.pathname).toBe(GATEWAY_CALLBACK);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('error_description')).toBe('github_denied');
    expect(back.searchParams.get('state')).toBe(GATEWAY_STATE);
  });

  it('a pkce start still asks GitHub for read:user only', async () => {
    const s = gatewaySetup();
    const q = new URLSearchParams({
      redirect_uri: 'http://127.0.0.1:4567/callback',
      state: 's',
      code_challenge: GATEWAY_CHALLENGE,
      code_challenge_method: 'S256',
      platform: 'linux-x64',
      environment_id: '11111111-2222-4333-8444-555555555555',
    });
    const res = await call('GET', `/auth/start?${q.toString()}`, { env: s.env, deps: s.deps });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('Location') ?? '').searchParams.get('scope')).toBe('read:user');
  });
});

describe('mcp-gateway sign-in: a failed email read (PAN-7903)', () => {
  const limited = { status: 429, body: '{}' };
  const goodEmails = { status: 200, body: JSON.stringify((PRIMARY_EMAILS as { body: unknown }).body) };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** `eventually` moves the fake clock over the pauses and the time limit. */
  async function settle(pending: Promise<Response>) {
    let value: Response | undefined;
    void pending.then((res) => {
      value = res;
    });
    return eventually(
      () => {
        expect(value).toBeDefined();
        return value as Response;
      },
      { intervalMs: 100 },
    );
  }

  const emailCallCount = (s: ReturnType<typeof gatewaySetup>) => s.gh.calls.filter((c) => c.url === EMAILS_URL).length;

  it('repeats a limited read and redirects with an odgw_ code', async () => {
    const s = gatewaySetup({ emailAnswers: [limited, goodEmails] });
    const res = await settle(gatewaySignIn(s));
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('Location') ?? '').searchParams.get('code')).toMatch(/^odgw_[0-9a-f]{64}$/);
    expect(emailCallCount(s)).toBe(2);
  });

  it('a read that stays limited gives the page that continues, and that leg finishes the sign-in', async () => {
    const s = gatewaySetup({ emailAnswers: [limited, limited, limited, limited] });
    const res = await settle(gatewaySignIn(s));
    const page = await res.text();
    expect(res.status).toBe(502);
    expect(page).toContain('<h1>GitHub is limiting requests right now</h1>');
    expect(page).toContain('<p>The sign-in is not finished yet. Try again in a moment.</p>');
    expect(page).not.toContain('Nothing was changed');
    expect(page.match(/http-equiv="refresh"/g)).toHaveLength(1);
    expect(page).toContain('Try again</a>');
    expect(await gatewayRows(s)).toHaveLength(0);

    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const state = /^__Host-od_state=([0-9a-f]{64});/.exec(cookies[0] ?? '')?.[1] ?? '';
    expect(state).not.toBe('');

    const next = await settle(
      call('GET', `/auth/github/callback?code=second&state=${state}`, {
        env: s.env,
        deps: s.deps,
        ip: '192.0.2.1',
        headers: { Cookie: `__Host-od_state=${state}` },
      }),
    );
    expect(next.status).toBe(302);
    expect(new URL(next.headers.get('Location') ?? '').searchParams.get('code')).toMatch(/^odgw_[0-9a-f]{64}$/);
    expect(await gatewayRows(s)).toHaveLength(1);
  });

  it.each([
    ['answers 500', { status: 500, body: '{"message":"boom"}' }, 'GitHub did not answer'],
    ['gives no answer', 'hang', 'GitHub did not answer'],
    ['answers 401', { status: 401, body: '{}' }, 'GitHub refused the sign-in'],
  ] as Array<[string, GitHubAnswer, string]>)('a read that %s ends after one call with the button and no refresh', async (_label, answer, heading) => {
    const s = gatewaySetup({ emailAnswers: [answer] });
    const res = await settle(gatewaySignIn(s));
    const page = await res.text();
    expect(res.status).toBe(502);
    expect(res.headers.get('Location')).toBeNull();
    expect(page).toContain(`<h1>${heading}</h1>`);
    expect(page).toContain('<p>The sign-in is not finished yet. Press the button to try again.</p>');
    expect(page).toContain('Try again</a>');
    expect(page).not.toContain('http-equiv="refresh"');
    expect(res.headers.getSetCookie()).toHaveLength(1);
    expect(emailCallCount(s)).toBe(1);
    expect(await gatewayRows(s)).toHaveLength(0);
  });
});

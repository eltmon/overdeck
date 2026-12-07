import { describe, expect, it } from 'vitest';
import { createIdentityClient, s256 } from '../../../../services/mcp-relay/src/gateway/identity.ts';
import { timingSafeEqualStrings } from '../../../../services/account/src/crypto.ts';
import { addGrant, revokeGrant } from '../../../../services/account/src/grants.ts';
import { handle } from '../../../../services/account/src/routes.ts';
import { GATEWAY_BASE, GATEWAY_CALLBACK, GATEWAY_SECRET, GATEWAY_VERIFIER, gatewaySetup, gatewaySignIn, type GatewaySetup } from './helpers/gateway.ts';
import { call, dbOf, fakeCtx, form, makeRc, TEST_BASE_URL } from './helpers/harness.ts';

/** Runs a real gateway sign-in and returns the code from the redirect back to the gateway. */
async function signedInCode(s: GatewaySetup): Promise<string> {
  const res = await gatewaySignIn(s);
  const code = new URL(res.headers.get('Location') ?? '').searchParams.get('code');
  if (!code) throw new Error(`gateway sign-in returned no code (${res.status})`);
  return code;
}

function redeem(s: GatewaySetup, fields: Record<string, string>, authorization: string | null = `Bearer ${GATEWAY_SECRET}`) {
  const body = form({ redirect_uri: GATEWAY_CALLBACK, code_verifier: GATEWAY_VERIFIER, ...fields });
  const headers: Record<string, string> = { ...body.headers };
  if (authorization !== null) headers.Authorization = authorization;
  return call('POST', '/v1/mcp-gateway/identity', { env: s.env, deps: s.deps, body: body.body, headers });
}

async function codeRows(s: GatewaySetup): Promise<number> {
  return (await dbOf(s.env).prepare('SELECT COUNT(*) AS n FROM gateway_codes').first<number>('n')) ?? -1;
}

async function ownerUserId(s: GatewaySetup): Promise<string> {
  return (await dbOf(s.env).prepare('SELECT user_id FROM users WHERE github_id = 1').first<string>('user_id')) ?? '';
}

describe('POST /v1/mcp-gateway/identity (PAN-6242)', () => {
  it('redeems a code once for exactly userId, githubLogin, email and emailVerified, and creates no device', async () => {
    const s = gatewaySetup();
    const code = await signedInCode(s);
    const res = await redeem(s, { code });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: await ownerUserId(s), githubLogin: 'owner', email: 'me@example.test', emailVerified: true });
    expect(await codeRows(s)).toBe(0);
    expect(await dbOf(s.env).prepare('SELECT COUNT(*) AS n FROM devices').first<number>('n')).toBe(0);

    const again = await redeem(s, { code });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: 'invalid_grant' });
  });

  it.each([
    ['no Authorization header', null],
    ['a wrong bearer', 'Bearer wrong'],
    ['a Basic header', `Basic ${btoa(`gateway:${GATEWAY_SECRET}`)}`],
  ])('answers 401 unauthorized for %s and leaves the code row in place', async (_label, authorization) => {
    const s = gatewaySetup();
    const code = await signedInCode(s);
    const res = await redeem(s, { code }, authorization);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    expect(await codeRows(s)).toBe(1);
  });

  it('answers 503 mcp_gateway_not_configured when the secret is unset', async () => {
    const s = gatewaySetup({}, { MCP_GATEWAY_SECRET: undefined });
    const res = await redeem(s, { code: 'odgw_x' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'mcp_gateway_not_configured' });
  });

  it('answers 400 invalid_request for a JSON body or an empty code', async () => {
    const s = gatewaySetup();
    const jsonRes = await call('POST', '/v1/mcp-gateway/identity', {
      env: s.env,
      deps: s.deps,
      body: JSON.stringify({ code: 'odgw_x' }),
      headers: { Authorization: `Bearer ${GATEWAY_SECRET}`, 'Content-Type': 'application/json' },
    });
    expect(jsonRes.status).toBe(400);
    expect(await jsonRes.json()).toEqual({ error: 'invalid_request' });
    const empty = await redeem(s, { code: '' });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: 'invalid_request' });
  });

  it.each([
    ['an expired code', { advance: 300_001 }],
    ['another redirect_uri', { fields: { redirect_uri: `${GATEWAY_BASE}/oauth/other` } }],
    ['a wrong verifier', { fields: { code_verifier: 'x'.repeat(43) } }],
    ['a malformed verifier', { fields: { code_verifier: 'short' } }],
  ])('answers 400 invalid_grant for %s and uses up the code', async (_label, opts: { advance?: number; fields?: Record<string, string> }) => {
    const s = gatewaySetup();
    const code = await signedInCode(s);
    if (opts.advance) s.deps.clock.advance(opts.advance);
    const res = await redeem(s, { code, ...opts.fields });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_grant' });
    expect(await codeRows(s)).toBe(0);
  });

  it('answers 400 access_denied when the account is deleting', async () => {
    const s = gatewaySetup();
    const code = await signedInCode(s);
    await dbOf(s.env).prepare('UPDATE users SET deleted_at = ? WHERE github_id = 1').bind(s.deps.now()).run();
    const res = await redeem(s, { code });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'access_denied' });
  });

  it('answers 400 access_denied when the grant was removed after sign-in (invite mode, not the owner)', async () => {
    const s = gatewaySetup({ identity: { githubId: 100, login: 'alice' } });
    const rc = makeRc({ env: s.env, deps: s.deps });
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    const code = await signedInCode(s);
    await revokeGrant(rc, 100);
    const res = await redeem(s, { code });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'access_denied' });
  });

  it('timingSafeEqualStrings compares by content, whatever the length', async () => {
    expect(await timingSafeEqualStrings('a', 'a')).toBe(true);
    expect(await timingSafeEqualStrings('a', 'b')).toBe(false);
    expect(await timingSafeEqualStrings('a', 'aa')).toBe(false);
  });

  describe('contract with the merged gateway client (services/mcp-relay/src/gateway/identity.ts)', () => {
    function client(s: GatewaySetup, secret = GATEWAY_SECRET) {
      const fetchThroughHandle: typeof fetch = async (input, init) => handle(new Request(input, init), s.env, fakeCtx(), s.deps);
      return createIdentityClient({ accountUrl: TEST_BASE_URL, secret, origin: GATEWAY_BASE, fetch: fetchThroughHandle });
    }

    it('the start URL answers 302 to GitHub', async () => {
      const s = gatewaySetup();
      const res = await call('GET', client(s).startUrl('0123456789abcdef0123456789abcdef', s256(GATEWAY_VERIFIER)).slice(TEST_BASE_URL.length), {
        env: s.env,
        deps: s.deps,
      });
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get('Location') ?? '').origin).toBe('https://github.com');
    });

    it('redeem resolves ok, then invalid_grant on reuse', async () => {
      const s = gatewaySetup();
      const code = await signedInCode(s);
      const c = client(s);
      expect(await c.redeem(code, GATEWAY_VERIFIER)).toEqual({ ok: true, identity: { userId: await ownerUserId(s), githubLogin: 'owner', email: 'me@example.test' } });
      expect(await c.redeem(code, GATEWAY_VERIFIER)).toEqual({ ok: false, reason: 'invalid_grant' });
    });

    it('redeem resolves access_denied for a deleted account', async () => {
      const s = gatewaySetup();
      const code = await signedInCode(s);
      await dbOf(s.env).prepare('UPDATE users SET deleted_at = ? WHERE github_id = 1').bind(s.deps.now()).run();
      expect(await client(s).redeem(code, GATEWAY_VERIFIER)).toEqual({ ok: false, reason: 'access_denied' });
    });

    it('redeem resolves unavailable with a wrong secret', async () => {
      const s = gatewaySetup();
      const code = await signedInCode(s);
      const wrong = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
      expect(await client(s, wrong).redeem(code, GATEWAY_VERIFIER)).toEqual({ ok: false, reason: 'unavailable' });
      expect(await codeRows(s)).toBe(1);
    });
  });
});

/**
 * The operator's "test locally with wrangler/Miniflare" (PRD PAN-4293 §7.15, D-24b, NFR-9).
 *
 * Runs the real Worker in Miniflare (tests/helpers/account/account-worker.ts) in invite mode and drives the PKCE
 * and device flows end to end. Open sign-up has its own file: open-signup-miniflare.test.ts.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE, browserForm, formBody, OWNER_ID, STUB_TOKEN, startAccountWorker, stateFrom, VERIFIER, type AccountWorker } from '../../../helpers/account/account-worker.ts';

const SLOW = 30_000;
const WEBHOOK_SECRET = 'whsec_miniflare';
const PRODUCT_IDS = {
  anywhere_monthly: 'prod_m',
  anywhere_monthly_relay: 'prod_mr',
  anywhere_annual: 'prod_a',
  anywhere_annual_relay: 'prod_ar',
  founding_annual: 'prod_f',
  founding_annual_relay: 'prod_fr',
};

let worker: AccountWorker;

beforeAll(async () => {
  worker = await startAccountWorker({
    // Billing on (PAN-4294); the webhook path makes no Creem call, so the API base is never reached.
    CREEM_API_KEY: 'creem_test_key',
    CREEM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    CREEM_API_BASE: 'https://creem.test',
    CREEM_PRODUCTS: JSON.stringify(PRODUCT_IDS),
  });
}, 180_000);

afterAll(async () => {
  await worker?.dispose();
}, 60_000);

describe('account service on real workerd (PAN-4293 account-miniflare-integration)', () => {
  it('GET /healthz reports configured: true', async () => {
    const res = await worker.req('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, configured: true, mcpRelay: false, gtsEab: false, mcpGateway: false });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  }, SLOW);

  it('the full PKCE flow for the owner ends in a token accepted by /v1/me', async () => {
    worker.identity = { id: OWNER_ID, login: 'owner' };
    const start = await worker.pkceStart();
    expect(start.status).toBe(302);
    expect(start.headers.get('Location')).toContain('https://github.com/login/oauth/authorize?');
    const state = stateFrom(start);
    expect(state).toHaveLength(64);

    // A local sign-in now stops at the Authorize step (PAN-6231): the callback renders it rather than minting.
    const cb = await worker.githubCallback(state);
    expect(cb.status).toBe(200);
    const confirmPage = await cb.text();
    expect(confirmPage).toContain('>Authorize</button>');
    const confirmToken = /name="confirm_token" value="([0-9a-f]{64})"/.exec(confirmPage)?.[1] ?? '';
    expect(confirmToken).toHaveLength(64);

    // A cross-site confirm is refused; the same-origin Authorize mints the code and the completion page navigates to the client.
    expect((await worker.req('/auth/confirm', formBody({ confirm_token: confirmToken }))).status).toBe(403);
    const confirmed = await worker.req('/auth/confirm', browserForm({ confirm_token: confirmToken }));
    expect(confirmed.status).toBe(200);
    const back = new URL((/content="0; url=([^"]+)"/.exec(await confirmed.text())?.[1] ?? '').replace(/&amp;/g, '&'));
    expect(back.origin + back.pathname).toBe('http://127.0.0.1:4567/cb');
    expect(back.searchParams.get('state')).toBe('client-state');
    const code = back.searchParams.get('code') ?? '';
    expect(code).toMatch(/^odc_/);

    const token = await worker.req('/oauth/token', formBody({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: 'http://127.0.0.1:4567/cb' }));
    expect(token.status).toBe(200);
    const body = (await token.json()) as { access_token: string; device_id: string; label: string };
    expect(body.access_token).toMatch(/^odd_[0-9a-f]{64}$/);
    expect(body.label).toBe('Linux device');

    const me = await worker.req('/v1/me', { headers: { Authorization: `Bearer ${body.access_token}` } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ githubId: OWNER_ID, githubLogin: 'owner', deviceId: body.device_id, entitlement: { plan: 'tester', storageBytesCap: 5368709120 }, access: { status: 'active' } });
  }, SLOW);

  it('after the PKCE flow no table holds the stubbed GitHub token', async () => {
    const db = await worker.mf.getD1Database('DB');
    const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
    expect(tables.length).toBe(26); // 0001 creates ten, 0002 adds user_sessions (PAN-4959), 0004 adds four billing tables (PAN-4294), 0007 adds blocked_accounts (PAN-5455), 0009 adds mcp_hostnames (PAN-5490), 0011 adds gateway_codes (PAN-6242), 0012 adds sign_in_confirmations (PAN-6231), 0013 adds six org tables (PAN-2608), 0014 adds connect_codes (PAN-6957)
    let dump = '';
    for (const { name } of tables) dump += JSON.stringify((await db.prepare(`SELECT * FROM "${name}"`).all()).results);
    expect(dump).toContain('"github_login":"owner"');
    expect(dump).not.toContain(STUB_TOKEN);
    expect(dump).not.toContain('gho_');
    expect(dump).not.toContain('odd_');
  }, SLOW);

  it('a non-allowlisted identity ends in the invite-only redirect and a pending attempt', async () => {
    worker.identity = { id: 4242, login: 'stranger' };
    const state = stateFrom(await worker.pkceStart());
    const cb = await worker.githubCallback(state);
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get('Location') ?? '');
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('error_description')).toBe('invite_only');
    expect(back.searchParams.get('code')).toBeNull();
    const db = await worker.mf.getD1Database('DB');
    expect(await db.prepare('SELECT github_login FROM pending_attempts WHERE github_id = ?').bind(4242).first('github_login')).toBe('stranger');
  }, SLOW);

  it('the device flow approves in the browser and the poll returns a token', async () => {
    worker.identity = { id: OWNER_ID, login: 'owner' };
    const issued = await worker.req('/oauth/device/code', { ...formBody({ platform: 'darwin-arm64', environment_id: '66666666-7777-4888-9999-aaaaaaaaaaaa', client_name: 'grok-bot', target_name: 'eltmon-desktop' }), ip: '192.0.2.77', cf: { city: 'Columbus', region: 'Ohio', country: 'US' } } as RequestInit);
    expect(issued.status).toBe(200);
    const code = (await issued.json()) as { device_code: string; user_code: string; verification_uri: string; interval: number };
    expect(code.verification_uri).toBe(`${BASE}/activate`);

    const link = await worker.req(`/activate?user_code=${code.user_code.replace('-', '')}`, { ip: '192.0.2.78' });
    expect(link.status).toBe(200);
    const linkBody = await link.text();
    expect(linkBody).toContain('<strong>grok-bot</strong> (macOS device)');
    expect(linkBody).toContain('eltmon-desktop');
    expect(linkBody).toContain('>Authorize</button>');
    // request.cf survives the body guard's rebuilt Request in workerd (PAN-5701).
    expect(linkBody).toContain('Requested from <strong>Columbus, Ohio, US</strong>');

    const crossSite = await worker.req('/activate/confirm', { ...formBody({ user_code: code.user_code }), ip: '192.0.2.78' });
    expect(crossSite.status).toBe(403);
    const submit = await worker.req('/activate', { ...browserForm({ user_code: code.user_code.toLowerCase() }), ip: '192.0.2.78' });
    expect(submit.status).toBe(200);
    expect(await submit.text()).toContain('macOS device');
    const confirm = await worker.req('/activate/confirm', { ...browserForm({ user_code: code.user_code }), ip: '192.0.2.78' });
    expect(confirm.status).toBe(302);
    const done = await worker.githubCallback(stateFrom(confirm), '192.0.2.78');
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('Device connected');

    // First poll after approval (the pending/slow_down states are covered by the unit tests on an injected clock;
    // polling earlier here would need a real 5-second wait).
    const token = await worker.req('/oauth/token', { ...formBody({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: code.device_code }), ip: '192.0.2.77' });
    expect(token.status).toBe(200);
    const body = (await token.json()) as { access_token: string; label: string };
    expect(body.label).toBe('macOS device');
    const devices = await worker.req('/v1/devices', { headers: { Authorization: `Bearer ${body.access_token}` } });
    expect(devices.status).toBe(200);
  }, SLOW);

  it('the 21st GET /auth/start from one CF-Connecting-IP is 429 with Retry-After', async () => {
    const ip = '203.0.113.200';
    for (let i = 0; i < 20; i++) expect((await worker.pkceStart(ip)).status, `request ${i + 1}`).toBe(302);
    const limited = await worker.pkceStart(ip);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(limited.headers.get('Content-Type')).toContain('text/html');
    expect((await worker.pkceStart('203.0.113.201')).status).toBe(302);
  }, 60_000);

  it('a signed subscription.paid makes the owner anywhere through crypto.subtle and the D1 subquery (PAN-4294)', async () => {
    worker.identity = { id: OWNER_ID, login: 'owner' };
    const back = await worker.pkceSignIn();
    const token = await worker.req(
      '/oauth/token',
      // A current client sends current_token ('' with no token held): this second sign-in for the same environment
      // then adds a device instead of being refused as an older client.
      formBody({ grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', code_verifier: VERIFIER, redirect_uri: 'http://127.0.0.1:4567/cb', current_token: '' }),
    );
    const { access_token: accessToken } = (await token.json()) as { access_token: string };
    const db = await worker.mf.getD1Database('DB');
    const userId = await db.prepare('SELECT user_id FROM users WHERE github_id = ?').bind(OWNER_ID).first<string>('user_id');
    expect(userId).toBeTruthy();

    const body = JSON.stringify({
      id: 'evt_miniflare_1',
      eventType: 'subscription.paid',
      created_at: Date.now(),
      object: {
        id: 'sub_miniflare',
        status: 'active',
        product: { id: PRODUCT_IDS.anywhere_annual_relay },
        customer: { id: 'cust_miniflare' },
        current_period_end_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        metadata: { overdeck_user_id: userId },
      },
    });
    const sign = (payload: string) => createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex');
    const post = (signature: string) => worker.req('/webhooks/creem', { method: 'POST', headers: { 'Content-Type': 'application/json', 'creem-signature': signature }, body });

    const forged = await post(sign(`${body} `));
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ error: 'invalid_signature' });

    const ok = await post(sign(body));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });

    const me = await worker.req('/v1/me', { headers: { Authorization: `Bearer ${accessToken}` } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ entitlement: { plan: 'anywhere', relay: true, inbox: true, storageBytesCap: 100 * 1024 ** 3 } });
  }, SLOW);

  it('OPTIONS is 405 and the stub saw no unexpected outbound request', async () => {
    const res = await worker.req('/v1/me', { method: 'OPTIONS' });
    expect(res.status).toBe(405);
    expect(worker.unexpectedOutbound).toEqual([]);
  }, SLOW);
});

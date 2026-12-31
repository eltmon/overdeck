/**
 * PAN-8155: open sign-up on the real Worker. With SIGNUP_MODE open, a GitHub id nobody listed gets a `free` account
 * through every sign-in flow, the two limits and a block refuse with their own reason, and a listed id keeps `tester`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  browserForm,
  formBody,
  startAccountWorker,
  stateFrom,
  VERIFIER,
  type AccountWorker,
  type PkceClient,
} from '../../../helpers/account/account-worker.ts';

const SLOW = 30_000;
const SHARE = 'https://share.test';
const DAY = 86_400_000;
const DASHBOARD: PkceClient = { redirectUri: 'http://127.0.0.1:3011/oauth/account/callback', platform: 'linux-x64' };
const SHARE_PAGE: PkceClient = { redirectUri: `${SHARE}/auth/callback`, platform: 'web' };
const PHONE: PkceClient = { redirectUri: 'ai.overdeck.app:/oauth/callback', platform: 'ios-arm64' };

let worker: AccountWorker;
let nextId = 5000;

beforeAll(async () => {
  worker = await startAccountWorker({ SIGNUP_MODE: 'open', SHARE_BASE_URL: SHARE });
}, 180_000);

afterAll(async () => {
  await worker?.dispose();
}, 60_000);

/** The next sign-in is a GitHub id the service has never seen. */
function stranger(): number {
  const id = nextId++;
  worker.identity = { id, login: `stranger-${id}` };
  return id;
}

async function planOf(accessToken: string): Promise<{ githubId: number; plan: string; maxDevices: number | null; relay: boolean; inbox: boolean }> {
  const me = await worker.req('/v1/me', { headers: { Authorization: `Bearer ${accessToken}` } });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { githubId: number; entitlement: { plan: string; maxDevices: number | null; relay: boolean; inbox: boolean } };
  const { plan, maxDevices, relay, inbox } = body.entitlement;
  return { githubId: body.githubId, plan, maxDevices, relay, inbox };
}

async function planByPkce(client: PkceClient, ip: string) {
  const back = await worker.pkceSignIn(ip, client);
  expect(back.searchParams.get('error')).toBeNull();
  const token = await worker.req('/oauth/token', {
    ...formBody({ grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', code_verifier: VERIFIER, redirect_uri: client.redirectUri, current_token: '' }),
    ip,
  });
  expect(token.status).toBe(200);
  return planOf(((await token.json()) as { access_token: string }).access_token);
}

/** POST /account/login → GitHub → the callback's answer. */
async function accountPageCallback(ip: string): Promise<Response> {
  return worker.githubCallback(stateFrom(await worker.req('/account/login', { ...browserForm({}), ip })), ip);
}

async function deviceFlow(ip: string): Promise<{ deviceCode: string; callback: Response }> {
  const issued = await worker.req('/oauth/device/code', { ...formBody({ platform: 'darwin-arm64', environment_id: '66666666-7777-4888-9999-aaaaaaaaaaaa' }), ip });
  const code = (await issued.json()) as { device_code: string; user_code: string };
  const confirm = await worker.req('/activate/confirm', { ...browserForm({ user_code: code.user_code }), ip });
  return { deviceCode: code.device_code, callback: await worker.githubCallback(stateFrom(confirm), ip) };
}

/** What each flow answers a refused sign-in: the reason on the redirect, or the page. */
async function refusals(ip: string): Promise<Record<string, string>> {
  const reason = async (client: PkceClient) => (await worker.pkceSignIn(ip, client)).searchParams.get('error_description') ?? 'none';
  const page = async (res: Response) => `${res.status} ${/<h1>([^<]+)<\/h1>/.exec(await res.text())?.[1] ?? ''}`;
  return {
    dashboard: await reason(DASHBOARD),
    share: await reason(SHARE_PAGE),
    phone: await reason(PHONE),
    device: await page((await deviceFlow(ip)).callback),
    account: await page(await accountPageCallback(ip)),
  };
}

const LIMITED = { dashboard: 'signup_limited', share: 'signup_limited', phone: 'signup_limited', device: '429 Sign-up paused', account: '429 Sign-up paused' };
const FREE = { plan: 'free', maxDevices: 3, relay: false, inbox: false };

describe('open sign-up on real workerd (PAN-8155)', () => {
  it.each([
    ['dashboard', DASHBOARD, '198.51.100.1'],
    ['share page', SHARE_PAGE, '198.51.100.2'],
    ['phone app', PHONE, '198.51.100.3'],
  ] as const)('a new GitHub id gets a free account through the %s redirect', async (_name, client, ip) => {
    const githubId = stranger();
    expect(await planByPkce(client, ip)).toEqual({ githubId, ...FREE });
  }, SLOW);

  it('a new GitHub id gets a free account through the device flow', async () => {
    const githubId = stranger();
    const ip = '198.51.100.4';
    const { deviceCode, callback } = await deviceFlow(ip);
    expect(callback.status).toBe(200);
    const token = await worker.req('/oauth/token', { ...formBody({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }), ip });
    expect(token.status).toBe(200);
    expect(await planOf(((await token.json()) as { access_token: string }).access_token)).toEqual({ githubId, ...FREE });
  }, SLOW);

  it('a new GitHub id gets a free account on the account page', async () => {
    stranger();
    const signedIn = await accountPageCallback('198.51.100.5');
    expect(signedIn.status).toBe(302);
    const session = /__Host-od_account=([0-9a-f]{64});/.exec(signedIn.headers.get('Set-Cookie') ?? '')?.[1] ?? '';
    const page = await worker.req('/account', { headers: { Cookie: `__Host-od_account=${session}` } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Free account');
  }, SLOW);

  it('refuses the sixth new id of one IP in every flow, and lets an account that exists sign in', async () => {
    const ip = '198.51.100.6';
    const first = stranger();
    await planByPkce(DASHBOARD, ip);
    for (let n = 2; n <= 5; n++) {
      stranger();
      expect((await worker.pkceSignIn(ip, DASHBOARD)).searchParams.get('code'), `new id ${n}`).toMatch(/^odc_/);
    }
    stranger();
    expect(await refusals(ip)).toEqual(LIMITED);
    worker.identity = { id: first, login: `stranger-${first}` };
    expect(await planByPkce(DASHBOARD, ip)).toMatchObject({ githubId: first, plan: 'free' });
  }, SLOW);

  it('refuses the 201st new id of the day from any IP in every flow', async () => {
    const db = await worker.mf.getD1Database('DB');
    const seed = db.prepare("UPDATE rate_limits SET window_start = ?, count = ? WHERE bucket = 'signup-global' AND client_hash = 'global'");
    const before = await db.prepare("SELECT window_start, count FROM rate_limits WHERE bucket = 'signup-global'").first<{ window_start: number; count: number }>();
    expect(before?.count).toBeGreaterThan(0);
    await seed.bind(Date.now() - DAY / 2, 199).run();
    stranger();
    expect(await planByPkce(DASHBOARD, '198.51.100.7')).toMatchObject({ plan: 'free' });
    stranger();
    expect(await refusals('198.51.100.8')).toEqual(LIMITED);
    await seed.bind(before!.window_start, before!.count).run();
  }, SLOW);

  it('refuses a blocked id with its own reason in every flow', async () => {
    const id = stranger();
    const db = await worker.mf.getD1Database('DB');
    await db.prepare('INSERT INTO blocked_accounts (github_id, github_login, blocked_at) VALUES (?, ?, ?)').bind(id, `stranger-${id}`, Date.now()).run();
    expect(await refusals('198.51.100.9')).toEqual({
      dashboard: 'account_blocked',
      share: 'account_blocked',
      phone: 'account_blocked',
      device: '403 Account blocked',
      account: '403 Account blocked',
    });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM grants WHERE github_id = ?').bind(id).first('n')).toBe(0);
  }, SLOW);

  it('an id on the list keeps the tester plan', async () => {
    const githubId = stranger();
    const db = await worker.mf.getD1Database('DB');
    await db
      .prepare("INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (?, ?, 'tester', ?, 'admin-add')")
      .bind(githubId, `stranger-${githubId}`, Date.now())
      .run();
    expect(await planByPkce(DASHBOARD, '198.51.100.10')).toEqual({ githubId, plan: 'tester', maxDevices: null, relay: true, inbox: true });
    expect(worker.unexpectedOutbound).toEqual([]);
  }, SLOW);
});

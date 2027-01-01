/**
 * PAN-6140 WI-9: the Linear install flow through `handle()`, with a real IntegrationAccountStore
 * (node:sqlite) behind the stub DIRECTORY namespace, a stub INSTALLS namespace and a stub Linear API.
 * PAN-6957 WI-9: a stub ACCOUNT answers the owner check, and `newState` makes a state as /install and
 * /owner leave it for the test browser, whose owner cookie `get` sends unless told not to.
 */
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { handleIntegrationInternal, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
import { ownerCookieName } from '../../../../services/connect/src/integrations/install-owner.ts';
import { LINEAR_APP_SCOPES, LINEAR_GRAPHQL_URL, LINEAR_REVOKE_URL, LINEAR_TOKEN_URL } from '../../../../services/connect/src/integrations/linear-api.ts';
import { cleanName, escapeHtml, htmlPage } from '../../../../services/connect/src/integrations/linear-routes.ts';
import { handle } from '../../../../services/connect/src/routes.ts';

const BASE = 'https://connect.test';
const NOW = Date.UTC(2026, 11, 5, 12);
const DO_ID = 'cd'.repeat(32);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const SECRETS = {
  LINEAR_CLIENT_ID: 'linear-client-id',
  LINEAR_CLIENT_SECRET: 'linear-client-secret',
  LINEAR_WEBHOOK_SECRET: 'linear-webhook-secret',
  INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
};
const USER_CODE = 'user-code-abc123';
const APP_CODE = 'app-code-def456';
/** PAN-6957: the test browser's owner-cookie verifier. */
const VERIFIER = '5a'.repeat(32);
const OWNER_COOKIE = `${ownerCookieName('linear')}=${VERIFIER}`;
const CLEARED_COOKIE = `${ownerCookieName('linear')}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
const ODCI = `odci_${'34'.repeat(32)}`;

function sqlShim(db: DatabaseSync): SqlStorage {
  return {
    exec(query: string, ...bindings: Array<string | number | null | ArrayBuffer>) {
      const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
}

function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

interface InstallCall {
  name: string;
  path: string;
  body: Record<string, unknown>;
}

function setup(options: {
  linear?: boolean;
  appOrg?: string;
  installStatus?: number;
  installAnswer?: (call: InstallCall) => Response;
  limit?: (key: string) => boolean;
} = {}) {
  const clock = { now: NOW };
  const deps0 = { now: () => clock.now, randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const store = new IntegrationAccountStore(sqlShim(new DatabaseSync(':memory:')), deps0);
  const installCalls: InstallCall[] = [];
  const linear = { requests: [] as string[], revoked: [] as string[], tokenForms: [] as URLSearchParams[] };
  const DIRECTORY = {
    idFromString: (hex: string) => {
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError('Invalid Durable Object ID');
      return { hex };
    },
    idFromName: (name: string) => ({ hex: name === 'u-linear' ? DO_ID : 'ef'.repeat(32), toString() { return this.hex; } }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        if (id.hex !== DO_ID) return jsonAnswer({ error: 'unknown_state' }, 404);
        const req = new Request(url, init);
        return handleIntegrationInternal(new URL(url).pathname, req, {
          env: {} as Env,
          store,
          accountDoId: DO_ID,
          broadcastChanged: () => {},
          machine: () => null,
          sendToMachine: () => false,
          rearm: async () => {},
        });
      },
    }),
  } as unknown as DurableObjectNamespace;
  const INSTALLS = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        const call = { name: id.name, path: new URL(url).pathname, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
        installCalls.push(call);
        return options.installAnswer ? options.installAnswer(call) : jsonAnswer({ ok: true }, options.installStatus ?? 200);
      },
    }),
  } as unknown as DurableObjectNamespace;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    linear.requests.push(url);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (url === LINEAR_TOKEN_URL) {
      const form = new URLSearchParams(body);
      linear.tokenForms.push(form);
      const code = form.get('code');
      if (code === USER_CODE) return jsonAnswer({ access_token: 'user-access-token', refresh_token: 'user-refresh-token', expires_in: 86399 });
      if (code === APP_CODE) return jsonAnswer({ access_token: 'app-access-token', refresh_token: 'app-refresh-token', expires_in: 86399 });
      return jsonAnswer({ error: 'invalid_grant' }, 400);
    }
    if (url === LINEAR_GRAPHQL_URL) {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer user-access-token') {
        return jsonAnswer({ data: { viewer: { id: 'user-1', name: 'Ada <Lovelace>', organization: { id: 'org-1', name: 'Acme' } } } });
      }
      if (auth === 'Bearer app-access-token') {
        return jsonAnswer({ data: { viewer: { id: 'app-user-1', organization: { id: options.appOrg ?? 'org-1', name: 'Acme' } } } });
      }
      return jsonAnswer({ errors: [{ message: 'unauthorized' }] }, 401);
    }
    if (url === LINEAR_REVOKE_URL) {
      linear.revoked.push(new URLSearchParams(body).get('token') ?? '');
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
  const limitKeys: string[] = [];
  const INTEGRATION_LIMIT = options.limit
    ? { limit: async ({ key }: { key: string }) => { limitKeys.push(key); return { success: options.limit?.(key) ?? true }; } }
    : undefined;
  const owner = { userId: 'u-linear', githubLogin: 'ada' };
  const ACCOUNT = { redeemConnectCode: async () => ({ ok: true, ...owner }) };
  const env = {
    PUBLIC_BASE_URL: BASE, ACCOUNT_BASE_URL: 'https://account.test', DIRECTORY, INSTALLS, ACCOUNT, INTEGRATION_LIMIT,
    ...(options.linear === false ? {} : SECRETS),
  } as unknown as Env;
  const deps: Deps = { ...deps0, fetch: fetchImpl };
  return {
    clock,
    store,
    owner,
    installCalls,
    linear,
    limitKeys,
    async post(path: string, body: string | Uint8Array, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
      const res = await handle(new Request(`${BASE}${path}`, { method: 'POST', headers, body }), env, deps);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async get(path: string, cookie: string | null = OWNER_COOKIE): Promise<{ status: number; location: string | null; text: string; headers: Headers }> {
      const res = await handle(new Request(`${BASE}${path}`, { headers: cookie === null ? {} : { Cookie: cookie } }), env, deps);
      return { status: res.status, location: res.headers.get('Location'), text: await res.text(), headers: res.headers };
    },
    /** A state begun and verified by the test browser, as /install and /owner leave it. */
    async newState(): Promise<{ state: string; nonce: string }> {
      const { nonce } = await store.createState('linear', ENV_1);
      const nonceHash = await sha256Hex(nonce);
      store.beginOwner(nonceHash, await sha256Hex(VERIFIER), 'linear');
      store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), 'linear');
      return { state: `${DO_ID}.${nonce}`, nonce };
    },
  };
}

type Setup = ReturnType<typeof setup>;

/** The whole flow in a fresh browser: /install, the owner check's return, /identify and /callback. */
async function runFlow(t: Setup, state: string) {
  const install = await t.get(`/i/linear/install?state=${state}`, null);
  const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const owner = await t.get(`/i/linear/owner?code=${ODCI}&state=${state}`, cookie);
  const identify = await t.get(`/i/linear/identify?code=${USER_CODE}&state=${state}`, cookie);
  const callback = await t.get(`/i/linear/callback?code=${APP_CODE}&state=${state}`, cookie);
  return { install, owner, identify, callback, cookie };
}

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Linear install flow (PAN-6140 WI-9)', () => {
  it('runs install → identify → callback and installs once with the app tokens and the identified installer', async () => {
    const t = setup();
    const { state, nonce } = await t.newState();
    const { install, owner, identify, callback } = await runFlow(t, state);

    expect(install.status).toBe(302);
    const check = new URL(install.location ?? '');
    expect(`${check.origin}${check.pathname}`).toBe('https://account.test/auth/connect-install');
    expect(check.searchParams.get('state')).toBe(state);
    expect(check.searchParams.get('redirect_uri')).toBe(`${BASE}/i/linear/owner`);
    expect(owner.status).toBe(302);
    const first = new URL(owner.location ?? '');
    expect(`${first.origin}${first.pathname}`).toBe('https://linear.app/oauth/authorize');
    expect(Object.fromEntries(first.searchParams)).toEqual({
      client_id: 'linear-client-id', redirect_uri: `${BASE}/i/linear/identify`, response_type: 'code', scope: 'read', state,
    });

    expect(identify.status).toBe(302);
    const second = new URL(identify.location ?? '');
    expect(Object.fromEntries(second.searchParams)).toEqual({
      client_id: 'linear-client-id', redirect_uri: `${BASE}/i/linear/callback`, response_type: 'code',
      scope: LINEAR_APP_SCOPES, actor: 'app', prompt: 'consent', state,
    });
    // D-6140-3: the user token is revoked during the identify step.
    expect(t.linear.revoked).toEqual(['user-refresh-token', 'user-access-token']);
    expect(t.linear.tokenForms[0]?.get('redirect_uri')).toBe(`${BASE}/i/linear/identify`);

    expect(callback.status).toBe(200);
    expect(callback.text).toContain('Overdeck is installed in Acme. Delegate an issue to Overdeck, or mention it, to start.');
    expect(callback.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(callback.headers.get('cache-control')).toBe('no-store');
    expect(callback.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.linear.tokenForms[1]?.get('redirect_uri')).toBe(`${BASE}/i/linear/callback`);
    expect(t.installCalls).toEqual([{
      name: 'linear:org-1',
      path: '/install',
      body: {
        accountDoId: DO_ID,
        environmentId: ENV_1,
        workspaceId: 'org-1',
        workspaceName: 'Acme',
        appUserId: 'app-user-1',
        installer: { id: 'user-1', name: 'Ada <Lovelace>' },
        accessToken: 'app-access-token',
        refreshToken: 'app-refresh-token',
        expiresIn: 86399,
      },
    }]);
    expect(t.linear.revoked).not.toContain('app-access-token');

    // The state is spent.
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'new')).toBe('unknown');
    const replay = await t.get(`/i/linear/callback?code=${APP_CODE}&state=${state}`);
    expect(replay.status).toBe(400);
    expect(t.installCalls).toHaveLength(1);
  });

  it('never puts a code, the state nonce or a token in a response body or a log line', async () => {
    const t = setup();
    const { state, nonce } = await t.newState();
    const { install, owner, identify, callback, cookie } = await runFlow(t, state);
    const cancelled = await t.get(`/i/linear/identify?error=access_denied&state=${(await t.newState()).state}`);
    const bodies = [install.text, owner.text, identify.text, callback.text, cancelled.text];
    for (const secret of [USER_CODE, APP_CODE, ODCI, VERIFIER, cookie.split('=')[1] ?? 'x', nonce, 'user-access-token', 'user-refresh-token', 'app-access-token', 'app-refresh-token', 'linear-client-secret']) {
      for (const body of bodies) expect(body).not.toContain(secret);
      for (const line of logs) expect(line).not.toContain(secret);
    }
    expect(logs.length).toBeGreaterThan(0);
  });

  it('answers the expired page to a consumed or 15-minute-old state without calling Linear', async () => {
    const t = setup();
    const { state } = await t.newState();
    await runFlow(t, state);
    const requestsBefore = t.linear.requests.length;
    const consumed = await t.get(`/i/linear/install?state=${state}`);
    expect(consumed.status).toBe(400);
    expect(consumed.text).toContain('This install link has expired. Start again from Overdeck Settings → Anywhere → Integrations.');

    const old = await t.newState();
    t.clock.now = NOW + 900_000;
    const expired = await t.get(`/i/linear/install?state=${old.state}`);
    expect(expired.status).toBe(400);
    expect(expired.text).toContain('This install link has expired.');
    expect(t.linear.requests.length).toBe(requestsBefore);
  });

  it('answers the expired page to a malformed state or one naming no Durable Object', async () => {
    const t = setup();
    for (const state of ['', 'nope', `${'zz'.repeat(32)}.${'a'.repeat(32)}`, `${'ab'.repeat(32)}.${'a'.repeat(32)}`]) {
      const res = await t.get(`/i/linear/install?state=${encodeURIComponent(state)}`);
      expect(res.status, state).toBe(400);
      expect(res.text).toContain('This install link has expired.');
    }
    expect(t.linear.requests).toEqual([]);
  });

  it('refuses an app install into a different organization and installs nothing', async () => {
    const t = setup({ appOrg: 'org-2' });
    const { state, nonce } = await t.newState();
    const { callback } = await runFlow(t, state);
    expect(callback.status).toBe(400);
    expect(callback.text).toContain(
      'You approved Overdeck in a different Linear workspace than the one you signed in to. Start again and pick the same workspace both times.',
    );
    expect(t.installCalls).toEqual([]);
    expect(t.linear.revoked).toEqual(expect.arrayContaining(['app-access-token', 'app-refresh-token']));
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'identified')).toBe('unknown');
  });

  it('answers the cancelled page to ?error=access_denied on identify, and the state stops peeking', async () => {
    const t = setup();
    const { state, nonce } = await t.newState();
    const res = await t.get(`/i/linear/identify?error=access_denied&state=${state}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Install cancelled. Nothing was stored.');
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'new')).toBe('unknown');
    expect(t.linear.requests).toEqual([]);
  });

  it('answers the cancelled page to ?error=access_denied on callback, and the state stops peeking', async () => {
    const t = setup();
    const { state, nonce } = await t.newState();
    await t.get(`/i/linear/identify?code=${USER_CODE}&state=${state}`);
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'identified')).toBe('ok');
    const res = await t.get(`/i/linear/callback?error=access_denied&state=${state}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Install cancelled. Nothing was stored.');
    expect(res.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'identified')).toBe('unknown');
    expect(t.installCalls).toEqual([]);
  });

  it('answers the expired page when callback comes before identify', async () => {
    const t = setup();
    const { state } = await t.newState();
    const res = await t.get(`/i/linear/callback?code=${APP_CODE}&state=${state}`);
    expect(res.status).toBe(400);
    expect(t.linear.requests).toEqual([]);
  });

  it('revokes the app tokens and answers the unavailable page when the install DO fails', async () => {
    const t = setup({ installStatus: 500 });
    const { state } = await t.newState();
    const { callback } = await runFlow(t, state);
    expect(callback.status).toBe(502);
    expect(callback.text).toContain('Linear did not answer.');
    expect(t.linear.revoked).toEqual(expect.arrayContaining(['app-access-token', 'app-refresh-token']));
  });

  it.each([[false, ['app-refresh-token', 'app-access-token']], [true, []]] as const)(
    'a failed install that answers kept %s revokes the app tokens %j (PAN-7695 D-5)',
    async (kept, revoked) => {
      const t = setup({ installAnswer: () => jsonAnswer({ error: 'publish_failed', kept }, 502) });
      const { callback } = await runFlow(t, (await t.newState()).state);
      expect(callback.status).toBe(502);
      expect(callback.text).toContain('Linear did not answer.');
      expect(t.linear.revoked.filter((token) => token.startsWith('app-'))).toEqual(revoked);
    },
  );

  it.each(['identify', 'callback'])('/%s without the owner cookie answers 403, exchanges no Linear code and spends the state (PAN-6957)', async (step) => {
    const t = setup();
    const { state, nonce } = await t.newState();
    if (step === 'callback') await t.get(`/i/linear/identify?code=${USER_CODE}&state=${state}`);
    const stage = step === 'callback' ? 'identified' : 'new';
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), stage)).toBe('ok');
    const before = t.linear.tokenForms.length;
    const res = await t.get(`/i/linear/${step}?code=${step === 'identify' ? USER_CODE : APP_CODE}&state=${state}`, null);
    expect(res.status).toBe(403);
    expect(res.text).toContain('Finish this sign-in in the browser where you opened the link.');
    expect(t.linear.tokenForms.length).toBe(before);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), stage)).toBe('unknown');
    expect(t.installCalls).toEqual([]);
  });

  it("an older install's callback keeps a newer install's owner cookie, and the newer install finishes (PAN-6972)", async () => {
    const t = setup();
    const older = (await t.newState()).state;
    const newer = (await t.newState()).state;
    const install = await t.get(`/i/linear/install?state=${newer}`);
    const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect((await t.get(`/i/linear/owner?code=${ODCI}&state=${newer}`, cookie)).status).toBe(302);
    expect((await t.get(`/i/linear/identify?code=${USER_CODE}&state=${newer}`, cookie)).status).toBe(302);
    // 403: the older state refuses the newer cookie and is spent. 400: the same callback again, now unknown.
    for (const status of [403, 400]) {
      const res = await t.get(`/i/linear/callback?code=${APP_CODE}&state=${older}`, cookie);
      expect(res.status).toBe(status);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    const done = await t.get(`/i/linear/callback?code=${APP_CODE}&state=${newer}`, cookie);
    expect(done.status).toBe(200);
    expect(done.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.installCalls).toHaveLength(1);
  });

  it.each(['identify', 'callback'])('/%s from another browser answers 403 and spends the state', async (step) => {
    const t = setup();
    const { state } = await t.newState();
    if (step === 'callback') await t.get(`/i/linear/identify?code=${USER_CODE}&state=${state}`);
    const before = t.linear.tokenForms.length;
    const res = await t.get(`/i/linear/${step}?code=${USER_CODE}&state=${state}`, `${ownerCookieName('linear')}=${'6b'.repeat(32)}`);
    expect(res.status).toBe(403);
    expect(t.linear.tokenForms.length).toBe(before);
    expect((await t.get(`/i/linear/${step}?code=${USER_CODE}&state=${state}`)).status).toBe(400);
  });

  it('a different overdeck.ai account at /owner gets 403 and the state cannot go on', async () => {
    const t = setup();
    t.owner.userId = 'u-someone-else';
    const { state } = await t.newState();
    const { owner, identify } = await runFlow(t, state);
    expect(owner.status).toBe(403);
    expect(owner.text).toContain('This sign-in link belongs to a different overdeck.ai account');
    expect(identify.status).toBe(400);
    expect(t.linear.requests).toEqual([]);
  });

  it('answers 503 linear_not_configured without the four secrets, and /healthz reports linear', async () => {
    const t = setup({ linear: false });
    for (const path of ['/i/linear/install', '/i/linear/owner', '/i/linear/identify', '/i/linear/callback']) {
      const res = await t.get(`${path}?state=${DO_ID}.${'a'.repeat(32)}`);
      expect(res.status, path).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: 'linear_not_configured' });
    }
    expect(JSON.parse((await t.get('/healthz')).text)).toMatchObject({ linear: false });
    expect(JSON.parse((await setup().get('/healthz')).text)).toMatchObject({ linear: true });
  });
});

describe('Linear route helpers (PAN-6140 WI-9)', () => {
  it('escapes every HTML-significant character', () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
  });

  it('makes a Linear name fit the install record', () => {
    expect(cleanName('  Acme\u0000 Corp\n ', 'fallback')).toBe('Acme Corp');
    expect(cleanName('\u0007\u0008', 'fallback')).toBe('fallback');
    expect(cleanName('x'.repeat(300), 'fallback')).toHaveLength(128);
  });

  it('renders a page with its message escaped and no script', async () => {
    const page = htmlPage(200, 'Overdeck installed', 'Overdeck is installed in <b>Evil</b>.');
    const text = await page.text();
    expect(text).toContain('Overdeck is installed in &lt;b&gt;Evil&lt;/b&gt;.');
    expect(text).not.toContain('<b>Evil</b>');
    expect(text).not.toContain('<script');
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });
});

function sign(body: string | Uint8Array, secret = SECRETS.LINEAR_WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

function agentEvent(action: 'created' | 'prompted', over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'AgentSessionEvent',
    action,
    organizationId: 'org-1',
    oauthClientId: SECRETS.LINEAR_CLIENT_ID,
    appUserId: 'app-user-1',
    webhookTimestamp: NOW,
    agentSession: { id: 'session-1', creatorId: 'user-1', issue: { id: 'issue-1', title: 'Secret roadmap item' } },
    ...over,
  });
}

function signedHeaders(body: string | Uint8Array): Record<string, string> {
  return { 'Content-Type': 'application/json', 'Linear-Signature': sign(body), 'Linear-Event': 'AgentSessionEvent', 'Linear-Delivery': 'd-1' };
}

describe('Linear webhook intake (PAN-6140 WI-10, FR-1, FR-2)', () => {
  it('forwards a signed created event to the install DO named by its organization, once', async () => {
    const t = setup({ installAnswer: () => jsonAnswer({ outcome: 'forwarded' }) });
    const body = agentEvent('created');
    expect(await t.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 200, body: { ok: true } });
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/event', body: { kind: 'created', body } }]);
    expect(t.linear.requests).toEqual([]);
    expect(logs.some((l) => l.includes('linear-webhook') && l.includes('forwarded'))).toBe(true);
  });

  it('forwards a prompted event the same way', async () => {
    const t = setup({ installAnswer: () => jsonAnswer({ outcome: 'held' }) });
    const body = agentEvent('prompted', { agentActivity: { id: 'activity-1', userId: 'user-1' } });
    expect((await t.post('/i/linear/webhook', body, signedHeaders(body))).status).toBe(200);
    expect(t.installCalls[0]?.body).toEqual({ kind: 'prompted', body });
  });

  it('answers 401 to a body with one byte changed, a missing signature or another secret', async () => {
    const t = setup();
    const body = agentEvent('created');
    const tampered = body.replace('Secret roadmap item', 'Secret roadmap itez');
    expect(await t.post('/i/linear/webhook', tampered, signedHeaders(body))).toEqual({ status: 401, body: { error: 'bad_signature' } });
    expect((await t.post('/i/linear/webhook', body, { 'Content-Type': 'application/json' })).status).toBe(401);
    expect((await t.post('/i/linear/webhook', body, { 'Linear-Signature': sign(body, 'another-secret') })).status).toBe(401);
    expect((await t.post('/i/linear/webhook', body, { 'Linear-Signature': 'zz' })).status).toBe(401);
    expect(t.installCalls).toEqual([]);
  });

  it('accepts an upper-case hex signature', async () => {
    const t = setup({ installAnswer: () => jsonAnswer({ outcome: 'forwarded' }) });
    const body = agentEvent('created');
    expect((await t.post('/i/linear/webhook', body, { 'Linear-Signature': sign(body).toUpperCase() })).status).toBe(200);
  });

  it('answers 401 stale to a webhookTimestamp more than 60 s away', async () => {
    const t = setup();
    for (const at of [NOW - 61_000, NOW + 61_000]) {
      const body = agentEvent('created', { webhookTimestamp: at });
      expect(await t.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 401, body: { error: 'stale' } });
    }
    const edge = agentEvent('created', { webhookTimestamp: NOW - 60_000 });
    t.clock.now = NOW;
    expect((await t.post('/i/linear/webhook', edge, signedHeaders(edge))).status).toBe(200);
    expect(t.installCalls).toHaveLength(1);
  });

  it('answers 413 to a 300 KiB body', async () => {
    const t = setup();
    const body = new Uint8Array(300 * 1024).fill(0x20);
    expect(await t.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 413, body: { error: 'too_large' } });
    expect(t.installCalls).toEqual([]);
  });

  it('answers 400 to a signed body that is not a JSON object or has no organization', async () => {
    const t = setup();
    for (const body of ['not json', '[1,2]', JSON.stringify({ type: 'AgentSessionEvent', action: 'created', webhookTimestamp: NOW })]) {
      expect((await t.post('/i/linear/webhook', body, signedHeaders(body))).status, body).toBe(400);
    }
    expect(t.installCalls).toEqual([]);
  });

  it('sends OAuthApp revoked to /revoked and ignores any other event', async () => {
    const t = setup({ installAnswer: () => jsonAnswer({ outcome: 'alive' }) });
    const revoked = JSON.stringify({ type: 'OAuthApp', action: 'revoked', oauthClientId: SECRETS.LINEAR_CLIENT_ID, organizationId: 'org-1', webhookTimestamp: NOW });
    expect(await t.post('/i/linear/webhook', revoked, signedHeaders(revoked))).toEqual({ status: 200, body: { ok: true } });
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/revoked', body: { oauthClientId: SECRETS.LINEAR_CLIENT_ID } }]);

    const issue = JSON.stringify({ type: 'Issue', action: 'update', organizationId: 'org-1', webhookTimestamp: NOW });
    expect(await t.post('/i/linear/webhook', issue, signedHeaders(issue))).toEqual({ status: 200, body: { ignored: true } });
    const updated = agentEvent('created', { action: 'updated' });
    expect(await t.post('/i/linear/webhook', updated, signedHeaders(updated))).toEqual({ status: 200, body: { ignored: true } });
    expect(t.installCalls).toHaveLength(1);
  });

  it('answers 500 when the install DO answers 500 or throws, so Linear retries', async () => {
    const body = agentEvent('created');
    const failing = setup({ installAnswer: () => jsonAnswer({ error: 'forward_failed' }, 500) });
    expect(await failing.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 500, body: { error: 'internal_error' } });
    const throwing = setup({ installAnswer: () => { throw new Error('stub down'); } });
    expect(await throwing.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 500, body: { error: 'internal_error' } });
  });

  it('rate-limits per organizationId', async () => {
    const t = setup({ limit: () => false });
    const body = agentEvent('created');
    expect(await t.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 429, body: { error: 'rate_limited' } });
    expect(t.limitKeys).toEqual(['org-1']);
    expect(t.installCalls).toEqual([]);
  });

  it('answers 503 without the Linear secrets', async () => {
    const t = setup({ linear: false });
    const body = agentEvent('created');
    expect(await t.post('/i/linear/webhook', body, signedHeaders(body))).toEqual({ status: 503, body: { error: 'linear_not_configured' } });
  });

  it('logs no body field, signature or secret', async () => {
    const t = setup({ installAnswer: () => jsonAnswer({ outcome: 'forwarded' }) });
    const body = agentEvent('created');
    await t.post('/i/linear/webhook', body, signedHeaders(body));
    await t.post('/i/linear/webhook', body.replace('Secret', 'Secreu'), signedHeaders(body));
    const stale = agentEvent('created', { webhookTimestamp: NOW - 120_000 });
    await t.post('/i/linear/webhook', stale, signedHeaders(stale));
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      for (const secret of ['Secret roadmap item', 'session-1', 'user-1', 'issue-1', sign(body), SECRETS.LINEAR_WEBHOOK_SECRET, SECRETS.LINEAR_CLIENT_ID]) {
        expect(line).not.toContain(secret);
      }
    }
  });
});

/**
 * PAN-6141 WI-8 to WI-10: the Slack routes through `handle()`, with a real IntegrationAccountStore
 * (node:sqlite) behind the stub DIRECTORY namespace, a stub INSTALLS namespace and a stub Slack API.
 * PAN-6957 WI-8: a stub ACCOUNT answers the owner check, and `newState` makes a state as /install and
 * /owner leave it for the test browser, whose owner cookie `get` sends unless told not to.
 */
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_PROVIDER } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { handleIntegrationInternal, INTEGRATION_STATE_TTL_MS, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
import { ownerCookieName } from '../../../../services/connect/src/integrations/install-owner.ts';
import { SLACK_API_BASE, SLACK_BOT_SCOPES } from '../../../../services/connect/src/integrations/slack-api.ts';
import { handle } from '../../../../services/connect/src/routes.ts';

const BASE = 'https://connect.test';
const NOW = Date.UTC(2026, 11, 15, 12);
const DO_ID = 'cd'.repeat(32);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const SECRETS = {
  SLACK_CLIENT_ID: 'slack-client-id',
  SLACK_CLIENT_SECRET: 'slack-client-secret-value',
  SLACK_SIGNING_SECRET: 'slack-signing-secret-value',
  INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
};
const CODE = 'slack-code-abc123';
/** PAN-6957: the test browser's owner-cookie verifier. */
const VERIFIER = '5a'.repeat(32);
const OWNER_COOKIE = `${ownerCookieName('slack')}=${VERIFIER}`;
const CLEARED_COOKIE = `${ownerCookieName('slack')}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
const ODCI = `odci_${'34'.repeat(32)}`;
// Built at run time: GitHub push protection blocks a literal bot-token fixture.
const BOT_TOKEN = ['xoxb', 'test', '1'].join('-');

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
  provider: string | null;
  body: Record<string, unknown>;
}

const GRANT = {
  ok: true,
  access_token: BOT_TOKEN,
  token_type: 'bot',
  bot_user_id: 'UBOT',
  team: { id: 'T1', name: 'Acme <b>' },
  is_enterprise_install: false,
  authed_user: { id: 'U1' },
};

function setup(options: {
  slack?: boolean;
  grant?: () => Response | Error;
  installAnswer?: (call: InstallCall) => Response | Promise<Response>;
  limit?: (key: string) => boolean;
} = {}) {
  const clock = { now: NOW };
  const deps0 = { now: () => clock.now, randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const store = new IntegrationAccountStore(sqlShim(new DatabaseSync(':memory:')), deps0);
  const installCalls: InstallCall[] = [];
  const slackCalls: Array<{ method: string; body: string }> = [];
  const DIRECTORY = {
    idFromString: (hex: string) => {
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError('Invalid Durable Object ID');
      return { hex };
    },
    idFromName: (name: string) => ({ hex: name === 'u-slack' ? DO_ID : 'ef'.repeat(32), toString() { return this.hex; } }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        if (id.hex !== DO_ID) return jsonAnswer({ error: 'unknown_state' }, 404);
        return handleIntegrationInternal(new URL(url).pathname, new Request(url, init), {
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
        const call = {
          name: id.name,
          path: new URL(url).pathname,
          provider: new Headers(init?.headers).get(HDR_PROVIDER),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        };
        installCalls.push(call);
        return options.installAnswer ? options.installAnswer(call) : jsonAnswer({ ok: true });
      },
    }),
  } as unknown as DurableObjectNamespace;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(SLACK_API_BASE)) throw new Error(`unexpected request to ${url}`);
    const method = url.slice(SLACK_API_BASE.length);
    const body = typeof init?.body === 'string' ? init.body : '';
    slackCalls.push({ method, body });
    if (method === 'oauth.v2.access') {
      const answer = options.grant?.() ?? (new URLSearchParams(body).get('code') === CODE ? jsonAnswer(GRANT) : jsonAnswer({ ok: false, error: 'invalid_code' }));
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (method === 'users.info') return jsonAnswer({ ok: true, user: { name: 'ada', profile: { display_name: 'Ada <Lovelace>' } } });
    return jsonAnswer({ ok: true });
  }) as typeof fetch;
  const limitKeys: string[] = [];
  const INTEGRATION_LIMIT = options.limit
    ? { limit: async ({ key }: { key: string }) => { limitKeys.push(key); return { success: options.limit?.(key) ?? true }; } }
    : undefined;
  const owner = { userId: 'u-slack', githubLogin: 'ada' };
  const ACCOUNT = { redeemConnectCode: async () => ({ ok: true, ...owner }) };
  const env = {
    PUBLIC_BASE_URL: BASE, ACCOUNT_BASE_URL: 'https://account.test', DIRECTORY, INSTALLS, ACCOUNT, INTEGRATION_LIMIT,
    ...(options.slack === false ? {} : SECRETS),
  } as unknown as Env;
  const deps: Deps = { ...deps0, fetch: fetchImpl };
  return {
    clock,
    store,
    owner,
    installCalls,
    slackCalls,
    limitKeys,
    env,
    deps,
    async get(path: string, cookie: string | null = OWNER_COOKIE): Promise<{ status: number; location: string | null; text: string; headers: Headers }> {
      const res = await handle(new Request(`${BASE}${path}`, { headers: cookie === null ? {} : { Cookie: cookie } }), env, deps);
      return { status: res.status, location: res.headers.get('Location'), text: await res.text(), headers: res.headers };
    },
    /** POSTs `body` signed with `secret` at `timestampS` (Unix seconds); `over` replaces headers. */
    async signed(
      path: string,
      body: string | Uint8Array,
      opts: { secret?: string; timestampS?: number; signBody?: string | Uint8Array; headers?: Record<string, string | null>; contentType?: string } = {},
    ): Promise<{ status: number; text: string; headers: Headers }> {
      const timestamp = String(opts.timestampS ?? Math.floor(clock.now / 1000));
      const signature = `v0=${createHmac('sha256', opts.secret ?? SECRETS.SLACK_SIGNING_SECRET)
        .update(Buffer.concat([Buffer.from(`v0:${timestamp}:`), Buffer.from(opts.signBody ?? body)]))
        .digest('hex')}`;
      const headers = new Headers({
        'Content-Type': opts.contentType ?? 'application/json',
        'X-Slack-Request-Timestamp': timestamp,
        'X-Slack-Signature': signature,
      });
      for (const [name, value] of Object.entries(opts.headers ?? {})) {
        if (value === null) headers.delete(name);
        else headers.set(name, value);
      }
      const res = await handle(new Request(`${BASE}${path}`, { method: 'POST', headers, body }), env, deps);
      return { status: res.status, text: await res.text(), headers: res.headers };
    },
    /** A state begun and verified by the test browser, as /install and /owner leave it. */
    async newState(provider: 'linear' | 'slack' = 'slack'): Promise<{ state: string; nonce: string }> {
      const { nonce } = await store.createState(provider, ENV_1);
      const nonceHash = await sha256Hex(nonce);
      store.beginOwner(nonceHash, await sha256Hex(VERIFIER), provider);
      store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider);
      return { state: `${DO_ID}.${nonce}`, nonce };
    },
    /** A fresh state only machine-created, as `integration-install-start` leaves it. */
    async rawState(): Promise<{ state: string; nonce: string }> {
      const { nonce } = await store.createState('slack', ENV_1);
      return { state: `${DO_ID}.${nonce}`, nonce };
    },
  };
}

type Setup = ReturnType<typeof setup>;

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function callback(t: Setup, state: string, code = CODE, cookie: string | null = OWNER_COOKIE): Promise<Awaited<ReturnType<Setup['get']>>> {
  return t.get(`/i/slack/callback?code=${code}&state=${state}`, cookie);
}

/** /install then /owner in a fresh browser; returns its owner cookie and the /owner response. */
async function ownerFlow(t: Setup, state: string): Promise<{ cookie: string; owner: Awaited<ReturnType<Setup['get']>> }> {
  const install = await t.get(`/i/slack/install?state=${state}`, null);
  const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return { cookie, owner: await t.get(`/i/slack/owner?code=${ODCI}&state=${state}`, cookie) };
}

describe('Slack install flow (PAN-6141 WI-8)', () => {
  it('sends a fresh state to the account owner check with the same state (PAN-6957)', async () => {
    const t = setup();
    const { state } = await t.rawState();
    const res = await t.get(`/i/slack/install?state=${state}`, null);
    expect(res.status).toBe(302);
    const target = new URL(res.location ?? '');
    expect(`${target.origin}${target.pathname}`).toBe('https://account.test/auth/connect-install');
    expect(target.searchParams.get('state')).toBe(state);
    expect(target.searchParams.get('redirect_uri')).toBe(`${BASE}/i/slack/owner`);
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-od_install_slack=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=900$/);
    expect(t.slackCalls).toEqual([]);
  });

  it('after the owner check, redirects to Slack with the thirteen scopes, the callback URL and the state', async () => {
    const t = setup();
    const { state } = await t.rawState();
    const res = (await ownerFlow(t, state)).owner;
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const target = new URL(res.location ?? '');
    expect(`${target.origin}${target.pathname}`).toBe('https://slack.com/oauth/v2/authorize');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      client_id: 'slack-client-id',
      scope: SLACK_BOT_SCOPES.join(','),
      redirect_uri: `${BASE}/i/slack/callback`,
      state,
    });
    expect(target.searchParams.get('scope')?.split(',')).toHaveLength(13);
    expect(t.slackCalls).toEqual([]);
  });

  it('answers the expired page to an unknown, malformed, expired or Linear state at /install', async () => {
    const t = setup();
    const linear = await t.newState('linear');
    const old = await t.newState();
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    for (const state of [`${DO_ID}.${'0'.repeat(32)}`, 'nope', old.state, linear.state, `${'ef'.repeat(32)}.${'0'.repeat(32)}`]) {
      const res = await t.get(`/i/slack/install?state=${state}`);
      expect(res.status, state).toBe(400);
      expect(res.text).toContain('This install link has expired.');
    }
  });

  it('installs once from a valid callback and renders the escaped workspace name', async () => {
    const t = setup();
    const { state } = await t.newState();
    const res = await callback(t, state);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Overdeck is installed in Acme &lt;b&gt;. Mention @Overdeck in a channel, or send it a direct message, to start.');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(res.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.installCalls).toEqual([{
      name: 'slack:T1',
      path: '/install',
      provider: 'slack',
      body: {
        accountDoId: DO_ID,
        environmentId: ENV_1,
        workspaceId: 'T1',
        workspaceName: 'Acme <b>',
        appUserId: 'UBOT',
        installer: { id: 'U1', name: 'Ada <Lovelace>' },
        accessToken: BOT_TOKEN,
      },
    }]);
    expect(t.slackCalls.map((c) => c.method)).toEqual(['oauth.v2.access', 'users.info']);
    expect(Object.fromEntries(new URLSearchParams(t.slackCalls[0]?.body))).toEqual({
      code: CODE,
      redirect_uri: `${BASE}/i/slack/callback`,
      client_id: 'slack-client-id',
      client_secret: 'slack-client-secret-value',
    });
  });

  it('answers the expired page to a spent, expired or Linear state and sends no request to Slack', async () => {
    const t = setup();
    const spent = await t.newState();
    expect((await callback(t, spent.state)).status).toBe(200);
    t.slackCalls.length = 0;
    t.installCalls.length = 0;
    expect((await callback(t, spent.state)).text).toContain('This install link has expired.');

    const linear = await t.newState('linear');
    const linearHash = await sha256Hex(linear.nonce);
    const res = await callback(t, linear.state);
    expect(res.status).toBe(400);
    expect(res.text).toContain('This install link has expired.');
    // The Linear state is left for the Linear routes.
    expect(t.store.peekState(linearHash, await sha256Hex(VERIFIER), 'new')).toBe('ok');

    const old = await t.newState();
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    expect((await callback(t, old.state)).status).toBe(400);
    expect((await t.get(`/i/slack/callback?state=${old.state}`)).status).toBe(400);
    expect(t.slackCalls).toEqual([]);
    expect(t.installCalls).toEqual([]);
  });

  it('a cancelled consent spends the state and stores nothing', async () => {
    const t = setup();
    const { state, nonce } = await t.newState();
    const res = await t.get(`/i/slack/callback?error=access_denied&state=${state}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Install cancelled. Nothing was stored.');
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'new', 'slack')).toBe('unknown');
    expect(t.slackCalls).toEqual([]);
  });

  it('answers 502 when the install DO fails and never revokes or uninstalls', async () => {
    const t = setup({ installAnswer: () => jsonAnswer({ error: 'internal_error' }, 500) });
    const { state } = await t.newState();
    const res = await callback(t, state);
    expect(res.status).toBe(502);
    expect(res.text).toContain('Slack did not answer.');
    expect(t.slackCalls.map((c) => c.method)).toEqual(['oauth.v2.access', 'users.info']);
  });

  it('refuses an organization-wide grant with a 400 page and stores nothing', async () => {
    const t = setup({ grant: () => jsonAnswer({ ...GRANT, team: null, is_enterprise_install: true, enterprise: { id: 'E1' } }) });
    const { state } = await t.newState();
    const res = await callback(t, state);
    expect(res.status).toBe(400);
    expect(res.text).toContain('Install Overdeck into one workspace, not the whole organization.');
    expect(t.installCalls).toEqual([]);
    expect(t.slackCalls.map((c) => c.method)).toEqual(['oauth.v2.access']);
  });

  it('maps a refused code to the expired page and an unreachable Slack to the 502 page', async () => {
    const refused = setup({ grant: () => jsonAnswer({ ok: false, error: 'invalid_code' }) });
    expect((await callback(refused, (await refused.newState()).state)).text).toContain('This install link has expired.');
    const down = setup({ grant: () => new Error('offline') });
    const res = await callback(down, (await down.newState()).state);
    expect(res.status).toBe(502);
    expect(res.text).toContain('Slack did not answer.');
    for (const t of [refused, down]) expect(t.installCalls).toEqual([]);
  });

  it('falls back to a generic installer name when users.info fails', async () => {
    const t = setup();
    const original = t.deps.fetch;
    t.deps.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('users.info') ? jsonAnswer({ ok: false, error: 'missing_scope' }) : original(input, init)) as typeof fetch;
    expect((await callback(t, (await t.newState()).state)).status).toBe(200);
    expect(t.installCalls[0]?.body['installer']).toEqual({ id: 'U1', name: 'Slack user' });
  });

  it('a callback without the owner cookie answers 403, asks Slack nothing and spends the state (PAN-6957)', async () => {
    const t = setup();
    const { state, nonce } = await t.newState();
    for (const query of [`code=${CODE}`, 'error=access_denied']) {
      const again = query.startsWith('code') ? state : (await t.newState()).state;
      const res = await t.get(`/i/slack/callback?${query}&state=${again}`, null);
      expect(res.status, query).toBe(403);
      expect(res.text).toContain('Finish this sign-in in the browser where you opened the link.');
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    expect(t.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'new', 'slack')).toBe('unknown');
    expect((await callback(t, state)).text).toContain('This install link has expired.');
    expect(t.slackCalls).toEqual([]);
    expect(t.installCalls).toEqual([]);
  });

  it("an older install's callback keeps a newer install's owner cookie, and the newer install finishes (PAN-6972)", async () => {
    const t = setup();
    const older = (await t.newState()).state;
    const newer = (await t.rawState()).state;
    const { cookie, owner } = await ownerFlow(t, newer);
    expect(owner.status).toBe(302);
    // 403: the older state refuses the newer cookie and is spent. Then the same callback again, now unknown.
    for (const [query, status] of [[`code=${CODE}`, 403], [`code=${CODE}`, 400], ['error=access_denied', 200]] as const) {
      const res = await t.get(`/i/slack/callback?${query}&state=${older}`, cookie);
      expect(res.status, query).toBe(status);
      expect(res.headers.get('set-cookie'), query).toBeNull();
    }
    const done = await callback(t, newer, CODE, cookie);
    expect(done.status).toBe(200);
    expect(done.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.installCalls).toHaveLength(1);
  });

  it('a callback from another browser answers 403 and spends the state', async () => {
    const t = setup();
    const { state } = await t.newState();
    expect((await callback(t, state, CODE, `${ownerCookieName('slack')}=${'6b'.repeat(32)}`)).status).toBe(403);
    expect((await callback(t, state)).status).toBe(400);
    expect(t.slackCalls).toEqual([]);
  });

  it('a different overdeck.ai account at /owner gets 403 and the later callback asks Slack nothing', async () => {
    const t = setup();
    t.owner.userId = 'u-someone-else';
    const { state } = await t.rawState();
    const { cookie, owner } = await ownerFlow(t, state);
    expect(owner.status).toBe(403);
    expect(owner.text).toContain('This sign-in link belongs to a different overdeck.ai account');
    expect((await callback(t, state, CODE, cookie)).status).toBe(400);
    expect(t.slackCalls).toEqual([]);
  });

  it('the full flow install -> owner -> callback installs in one browser', async () => {
    const t = setup();
    const { state } = await t.rawState();
    const { cookie, owner } = await ownerFlow(t, state);
    expect(owner.status).toBe(302);
    const done = await callback(t, state, CODE, cookie);
    expect(done.status).toBe(200);
    expect(done.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.installCalls).toHaveLength(1);
  });

  it('answers 503 slack_not_configured without the Slack secrets', async () => {
    const t = setup({ slack: false });
    for (const path of ['/i/slack/install?state=x', '/i/slack/callback?state=x&code=y']) {
      const res = await t.get(path);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({ error: 'slack_not_configured' });
    }
  });

  it('puts no code, nonce, client secret or token in any page or log line', async () => {
    const t = setup();
    const pages: string[] = [];
    const a = await t.rawState();
    const { cookie, owner } = await ownerFlow(t, a.state);
    const verifier = cookie.split('=')[1] ?? '';
    expect(verifier).toMatch(/^[0-9a-f]{64}$/);
    const done = await callback(t, a.state, CODE, cookie);
    expect(done.status).toBe(200);
    expect(t.installCalls).toHaveLength(1);
    pages.push(owner.text, done.text, (await callback(t, a.state, CODE, cookie)).text);
    const b = await t.newState();
    pages.push((await t.get(`/i/slack/callback?error=access_denied&state=${b.state}`)).text);
    for (const text of [...pages, ...logs]) {
      for (const secret of [CODE, a.nonce, b.nonce, SECRETS.SLACK_CLIENT_SECRET, BOT_TOKEN, VERIFIER, verifier, ODCI]) expect(text).not.toContain(secret);
    }
    expect(logs.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// POST /i/slack/events (PAN-6141 WI-9)

const TS = '1700000000.000100';
const MESSAGE_TEXT = '<@UBOT> fix PAN-123 please';

function mentionPayload(event: Record<string, unknown> = {}, top: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    api_app_id: 'A1',
    event_id: 'Ev1',
    event_time: 1_765_800_000,
    ...top,
    event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: TS, text: MESSAGE_TEXT, ...event },
  });
}

describe('POST /i/slack/events (PAN-6141 WI-9)', () => {
  it('forwards a signed mention to the slack:<team> install DO with the raw body', async () => {
    const t = setup({ limit: () => true });
    const body = mentionPayload();
    const res = await t.signed('/i/slack/events', body);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ ok: true });
    expect(t.installCalls).toEqual([{ name: 'slack:T1', path: '/event', provider: 'slack', body: { body } }]);
    expect(t.limitKeys).toEqual(['slack:T1']);
  });

  it('answers 401 to a changed byte, a missing signature, another secret or a timestamp 301 s away, and calls no Durable Object', async () => {
    const t = setup();
    const body = mentionPayload();
    const nowS = Math.floor(NOW / 1000);
    const attempts = [
      await t.signed('/i/slack/events', body.replace('fix', 'fiX'), { signBody: body }),
      await t.signed('/i/slack/events', body, { headers: { 'X-Slack-Signature': null } }),
      await t.signed('/i/slack/events', body, { headers: { 'X-Slack-Request-Timestamp': null } }),
      await t.signed('/i/slack/events', body, { headers: { 'X-Slack-Signature': `v1=${'0'.repeat(64)}` } }),
      await t.signed('/i/slack/events', body, { secret: 'another-secret' }),
      await t.signed('/i/slack/events', body, { timestampS: nowS - 301 }),
      await t.signed('/i/slack/events', body, { timestampS: nowS + 301 }),
    ];
    expect(attempts.map((a) => a.status)).toEqual([401, 401, 401, 401, 401, 401, 401]);
    expect(attempts.map((a) => JSON.parse(a.text)['error'])).toEqual(['bad_signature', 'bad_signature', 'bad_signature', 'bad_signature', 'bad_signature', 'stale', 'stale']);
    expect(t.installCalls).toEqual([]);
    expect((await t.signed('/i/slack/events', body, { timestampS: nowS - 299 })).status).toBe(200);
  });

  it('echoes a signed url_verification challenge and refuses an unsigned one', async () => {
    const t = setup();
    const body = JSON.stringify({ token: 'legacy', challenge: 'challenge-value', type: 'url_verification' });
    const ok = await t.signed('/i/slack/events', body);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ challenge: 'challenge-value' });
    const unsigned = await t.signed('/i/slack/events', body, { headers: { 'X-Slack-Signature': null } });
    expect(unsigned.status).toBe(401);
    expect(unsigned.text).not.toContain('challenge-value');
    expect(t.installCalls).toEqual([]);
  });

  it('answers ignored to a channel message without a mention, with no Durable Object call and no limiter call', async () => {
    const t = setup({ limit: () => true });
    for (const body of [
      mentionPayload({ type: 'message', channel_type: 'channel', text: 'lunch?' }),
      mentionPayload({ bot_id: 'B1' }),
      mentionPayload({ subtype: 'message_changed' }),
      mentionPayload({ type: 'reaction_added' }),
      JSON.stringify({ type: 'block_actions', team: { id: 'T1' }, user: { id: 'U1' }, channel: { id: 'C1' }, container: { message_ts: TS }, actions: [{ value: 'v', action_ts: TS }] }),
      mentionPayload({ type: 'tokens_revoked', tokens: { oauth: ['U1'] } }),
    ]) {
      const res = await t.signed('/i/slack/events', body);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ignored: true });
    }
    expect(t.installCalls).toEqual([]);
    expect(t.limitKeys).toEqual([]);
  });

  it('answers 500 when the install DO fails or throws, so Slack retries', async () => {
    for (const installAnswer of [() => jsonAnswer({ error: 'forward_failed' }, 500), () => Promise.reject(new Error('down'))]) {
      const t = setup({ installAnswer });
      expect((await t.signed('/i/slack/events', mentionPayload())).status).toBe(500);
    }
    const refused = setup({ installAnswer: () => jsonAnswer({ outcome: 'refused' }) });
    expect((await refused.signed('/i/slack/events', mentionPayload())).status).toBe(200);
  });

  it('answers 429 with Retry-After when the limiter refuses, and counts thread replies apart from mentions', async () => {
    const t = setup({ limit: (key) => key !== 'slack:T1' });
    const refused = await t.signed('/i/slack/events', mentionPayload());
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe('60');
    const reply = await t.signed('/i/slack/events', mentionPayload({ type: 'message', channel_type: 'channel', thread_ts: '1699999999.000001' }));
    expect(reply.status).toBe(200);
    expect(t.limitKeys).toEqual(['slack:T1', 'slack-thread:T1']);
    expect(t.installCalls).toHaveLength(1);
  });

  it('sends app_uninstalled and a bot tokens_revoked to /revoked with the event time in ms', async () => {
    const t = setup({ limit: () => true });
    const uninstalled = JSON.stringify({ type: 'event_callback', team_id: 'T1', event_time: 1_765_800_123, event: { type: 'app_uninstalled' } });
    const revoked = JSON.stringify({ type: 'event_callback', team_id: 'T1', event_time: 1_765_800_124, event: { type: 'tokens_revoked', tokens: { bot: ['UBOT'] } } });
    expect((await t.signed('/i/slack/events', uninstalled)).status).toBe(200);
    expect((await t.signed('/i/slack/events', revoked)).status).toBe(200);
    expect(t.installCalls).toEqual([
      { name: 'slack:T1', path: '/revoked', provider: 'slack', body: { eventTimeMs: 1_765_800_123_000 } },
      { name: 'slack:T1', path: '/revoked', provider: 'slack', body: { eventTimeMs: 1_765_800_124_000 } },
    ]);
    expect(t.limitKeys).toEqual([]);
    const failing = setup({ installAnswer: () => jsonAnswer({ error: 'remove_failed' }, 500) });
    expect((await failing.signed('/i/slack/events', uninstalled)).status).toBe(500);
  });

  it('answers 400 to signed bytes that are not a JSON object, 413 past 256 KiB and 503 without the secrets', async () => {
    const t = setup();
    expect((await t.signed('/i/slack/events', '{not json')).status).toBe(400);
    expect((await t.signed('/i/slack/events', '[1]')).status).toBe(400);
    expect((await t.signed('/i/slack/events', 'x'.repeat(262_145))).status).toBe(413);
    expect((await setup({ slack: false }).signed('/i/slack/events', mentionPayload())).status).toBe(503);
    expect(t.installCalls).toEqual([]);
  });

  it('logs no message text, user id, signature or secret', async () => {
    const t = setup({ limit: () => true });
    const body = mentionPayload();
    const ok = await t.signed('/i/slack/events', body);
    await t.signed('/i/slack/events', body, { secret: 'wrong' });
    await t.signed('/i/slack/events', mentionPayload({ type: 'message', channel_type: 'channel', text: 'private chatter' }));
    const signature = `v0=${createHmac('sha256', SECRETS.SLACK_SIGNING_SECRET).update(`v0:${Math.floor(NOW / 1000)}:${body}`).digest('hex')}`;
    expect(ok.status).toBe(200);
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      for (const secret of [MESSAGE_TEXT, 'fix PAN-123', 'private chatter', 'U1', signature.slice(3), SECRETS.SLACK_SIGNING_SECRET]) {
        expect(line).not.toContain(secret);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// POST /i/slack/interactivity (PAN-6141 WI-10)

function clickPayload(action: Record<string, unknown> = { action_id: 'allow', value: 'tok_abc' }, top: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'block_actions',
    team: { id: 'T1', domain: 'acme' },
    user: { id: 'U1' },
    channel: { id: 'C1' },
    container: { type: 'message', message_ts: TS },
    message: { ts: TS, thread_ts: '1699999999.000001' },
    actions: [{ type: 'button', action_ts: '1700000005.000300', ...action }],
    ...top,
  });
}

const form = (payload: string): string => new URLSearchParams({ payload }).toString();
const FORM = 'application/x-www-form-urlencoded';

describe('POST /i/slack/interactivity (PAN-6141 WI-10)', () => {
  it('forwards a signed click with the payload JSON as body and answers 200 with an empty body', async () => {
    const t = setup({ limit: () => true });
    const payload = clickPayload();
    const res = await t.signed('/i/slack/interactivity', form(payload), { contentType: FORM });
    expect(res.status).toBe(200);
    expect(res.text).toBe('');
    expect(t.installCalls).toEqual([{ name: 'slack:T1', path: '/event', provider: 'slack', body: { body: payload } }]);
    expect(t.limitKeys).toEqual(['slack:T1']);
  });

  it('answers 401 to a forged signature and 400 to a missing or malformed payload field', async () => {
    const t = setup();
    const body = form(clickPayload());
    expect((await t.signed('/i/slack/interactivity', body, { contentType: FORM, secret: 'forged' })).status).toBe(401);
    expect((await t.signed('/i/slack/interactivity', body.replace('tok_abc', 'tok_abd'), { contentType: FORM, signBody: body })).status).toBe(401);
    expect((await t.signed('/i/slack/interactivity', 'other=1', { contentType: FORM })).status).toBe(400);
    expect((await t.signed('/i/slack/interactivity', form('{not json'), { contentType: FORM })).status).toBe(400);
    expect((await t.signed('/i/slack/interactivity', form('[1]'), { contentType: FORM })).status).toBe(400);
    expect(t.installCalls).toEqual([]);
  });

  it('answers 200 without a Durable Object call to a view_submission or a link button', async () => {
    const t = setup({ limit: () => true });
    for (const payload of [
      JSON.stringify({ type: 'view_submission', team: { id: 'T1' }, user: { id: 'U1' }, view: { id: 'V1' } }),
      clickPayload({ action_id: 'docs', url: 'https://example.com' }),
      clickPayload(undefined, { team: null }),
    ]) {
      const res = await t.signed('/i/slack/interactivity', form(payload), { contentType: FORM });
      expect(res.status).toBe(200);
      expect(res.text).toBe('');
    }
    expect(t.installCalls).toEqual([]);
    expect(t.limitKeys).toEqual([]);
  });

  it('answers 500 when the forward fails and 429 when the limiter refuses', async () => {
    for (const installAnswer of [() => jsonAnswer({ error: 'forward_failed' }, 500), () => Promise.reject(new Error('down'))]) {
      const t = setup({ installAnswer });
      expect((await t.signed('/i/slack/interactivity', form(clickPayload()), { contentType: FORM })).status).toBe(500);
    }
    const limited = setup({ limit: () => false });
    const res = await limited.signed('/i/slack/interactivity', form(clickPayload()), { contentType: FORM });
    expect(res.status).toBe(429);
    expect(limited.installCalls).toEqual([]);
  });

  it('logs no button value, user id or signature', async () => {
    const t = setup();
    await t.signed('/i/slack/interactivity', form(clickPayload()), { contentType: FORM });
    await t.signed('/i/slack/interactivity', form(clickPayload()), { contentType: FORM, secret: 'forged' });
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) for (const secret of ['tok_abc', 'U1', SECRETS.SLACK_SIGNING_SECRET]) expect(line).not.toContain(secret);
  });
});

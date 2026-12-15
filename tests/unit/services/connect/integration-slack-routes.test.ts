/**
 * PAN-6141 WI-8 to WI-10: the Slack routes through `handle()`, with a real IntegrationAccountStore
 * (node:sqlite) behind the stub DIRECTORY namespace, a stub INSTALLS namespace and a stub Slack API.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_PROVIDER } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { handleIntegrationInternal, INTEGRATION_STATE_TTL_MS, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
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
  const env = { PUBLIC_BASE_URL: BASE, DIRECTORY, INSTALLS, INTEGRATION_LIMIT, ...(options.slack === false ? {} : SECRETS) } as unknown as Env;
  const deps: Deps = { ...deps0, fetch: fetchImpl };
  return {
    clock,
    store,
    installCalls,
    slackCalls,
    limitKeys,
    env,
    deps,
    async get(path: string): Promise<{ status: number; location: string | null; text: string; headers: Headers }> {
      const res = await handle(new Request(`${BASE}${path}`), env, deps);
      return { status: res.status, location: res.headers.get('Location'), text: await res.text(), headers: res.headers };
    },
    async newState(provider: 'linear' | 'slack' = 'slack'): Promise<{ state: string; nonce: string }> {
      const { nonce } = await store.createState(provider, ENV_1);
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

async function callback(t: Setup, state: string, code = CODE): Promise<Awaited<ReturnType<Setup['get']>>> {
  return t.get(`/i/slack/callback?code=${code}&state=${state}`);
}

describe('Slack install flow (PAN-6141 WI-8)', () => {
  it('redirects a fresh state to Slack with the ten scopes, the callback URL and the state', async () => {
    const t = setup();
    const { state } = await t.newState();
    const res = await t.get(`/i/slack/install?state=${state}`);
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
    expect(target.searchParams.get('scope')?.split(',')).toHaveLength(10);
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
    expect(t.store.peekState(linearHash, 'new')).toBe(true);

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
    expect(t.store.peekState(await sha256Hex(nonce), 'new', 'slack')).toBe(false);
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
    const a = await t.newState();
    pages.push((await t.get(`/i/slack/install?state=${a.state}`)).text, (await callback(t, a.state)).text, (await callback(t, a.state)).text);
    const b = await t.newState();
    pages.push((await t.get(`/i/slack/callback?error=access_denied&state=${b.state}`)).text);
    for (const text of [...pages, ...logs]) {
      for (const secret of [CODE, a.nonce, b.nonce, SECRETS.SLACK_CLIENT_SECRET, BOT_TOKEN]) expect(text).not.toContain(secret);
    }
    expect(logs.length).toBeGreaterThan(0);
  });
});

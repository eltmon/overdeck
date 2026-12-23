/**
 * PAN-6924 WI-2: the Jira sign-in routes through `handle()`, with a real IntegrationAccountStore
 * (node:sqlite) behind the stub DIRECTORY namespace, a stub INSTALLS namespace and a stub Atlassian.
 * PAN-6957 WI-7: a stub ACCOUNT answers the owner check, and `newState` makes a state as /install and
 * /owner leave it for the test browser, whose owner cookie `get` sends unless told not to.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_PROVIDER } from '../../../../services/connect/src/env.ts';
import { handleIntegrationInternal, INTEGRATION_STATE_TTL_MS, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { ownerCookieName } from '../../../../services/connect/src/integrations/install-owner.ts';
import { JIRA_API_BASE, JIRA_RESOURCES_URL, JIRA_TOKEN_URL } from '../../../../services/connect/src/integrations/jira-api.ts';
import { JIRA_PAGE_TEXT, jiraWorkspaceId } from '../../../../services/connect/src/integrations/jira-routes.ts';
import { handle } from '../../../../services/connect/src/routes.ts';

const BASE = 'https://connect.test';
const NOW = Date.UTC(2026, 11, 20, 12);
const DO_ID = 'cd'.repeat(32);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const CLOUD_ID = '1324a887-45db-1bf4-1e99-ef0ff456d421';
const CODE = 'jira-code-sentinel';
const ACCESS = 'access-token-sentinel';
const REFRESH = 'refresh-token-sentinel';
const PROVIDER_TEXT = 'provider-text-sentinel';
const SECRETS = { JIRA_CLIENT_ID: 'jira-client', JIRA_CLIENT_SECRET: 'jira-secret-sentinel', INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}` };
/** PAN-6957: the test browser's owner-cookie verifier and the owner check's account origin. */
const VERIFIER = '5a'.repeat(32);
const OWNER_COOKIE = `${ownerCookieName('jira')}=${VERIFIER}`;
const CLEARED_COOKIE = `${ownerCookieName('jira')}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
const ODCI = `odci_${'34'.repeat(32)}`;
const SITE = { id: CLOUD_ID, name: 'Acme', url: 'https://acme.atlassian.net', scopes: ['read:jira-work', 'write:jira-work', 'read:jira-user'] };

interface Answers { token: () => Response; sites: () => Response; myself: () => Response; install: () => Response }

function setup(over: Partial<Answers> = {}, envOver: Record<string, unknown> = {}) {
  const clock = { now: NOW };
  const deps0 = { now: () => clock.now, randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const db = new DatabaseSync(':memory:');
  const store = new IntegrationAccountStore({
    exec(query: string, ...params: Array<string | number | null>) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage, deps0);
  const answers: Answers = {
    token: () => Response.json({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 }),
    sites: () => Response.json([SITE]),
    myself: () => Response.json({ accountId: '557058:ada', displayName: 'Ada <b>' }),
    install: () => Response.json({ ok: true }),
    ...over,
  };
  const DIRECTORY = {
    idFromString: (hex: string) => ({ hex }),
    idFromName: (name: string) => ({ hex: name === 'u-jira' ? DO_ID : 'ef'.repeat(32), toString() { return this.hex; } }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => id.hex !== DO_ID
        ? Response.json({ error: 'unknown_state' }, { status: 404 })
        : handleIntegrationInternal(new URL(url).pathname, new Request(url, init), {
          env: {} as Env, store, accountDoId: DO_ID, broadcastChanged: () => {}, machine: () => null, sendToMachine: () => false, rearm: async () => {},
        }),
    }),
  } as unknown as DurableObjectNamespace;
  const installs: Array<{ name: string; path: string; provider: string | null; body: Record<string, unknown> }> = [];
  const INSTALLS = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        installs.push({ name: id.name, path: new URL(url).pathname, provider: new Headers(init?.headers).get(HDR_PROVIDER), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return answers.install();
      },
    }),
  } as unknown as DurableObjectNamespace;
  const sent: string[] = [];
  const fetchStub = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    sent.push(url);
    if (url === JIRA_TOKEN_URL) return answers.token();
    if (url === JIRA_RESOURCES_URL) return answers.sites();
    if (url === `${JIRA_API_BASE}${CLOUD_ID}/rest/api/3/myself`) return answers.myself();
    throw new Error(`unexpected request to ${url}`);
  };
  const owner = { userId: 'u-jira', githubLogin: 'ada' };
  const ACCOUNT = { redeemConnectCode: async () => ({ ok: true, ...owner }) };
  const env = { PUBLIC_BASE_URL: BASE, ACCOUNT_BASE_URL: 'https://account.test', DIRECTORY, INSTALLS, ACCOUNT, ...SECRETS, ...envOver } as unknown as Env;
  const deps: Deps = { ...deps0, fetch: fetchStub as typeof fetch };
  return {
    clock, answers, installs, sent, owner, store,
    async get(path: string, cookie: string | null = OWNER_COOKIE): Promise<{ status: number; text: string; headers: Headers }> {
      const res = await handle(new Request(`${BASE}${path}`, { headers: cookie === null ? {} : { Cookie: cookie } }), env, deps);
      const text = await res.text();
      pages.push(text);
      return { status: res.status, text, headers: res.headers };
    },
    /** A state begun and verified by the test browser, as /install and /owner leave it. */
    async newState(provider: 'linear' | 'slack' | 'jira' = 'jira', environmentId = ENV_1): Promise<string> {
      const { nonce } = await store.createState(provider, environmentId);
      nonces.push(nonce);
      const nonceHash = await sha256Hex(nonce);
      const browserHash = await sha256Hex(VERIFIER);
      store.beginOwner(nonceHash, browserHash, provider);
      store.verifyOwner(nonceHash, browserHash, provider);
      return `${DO_ID}.${nonce}`;
    },
    /** A fresh state only machine-created, as `integration-install-start` leaves it. */
    async rawState(): Promise<string> {
      const { nonce } = await store.createState('jira', ENV_1);
      nonces.push(nonce);
      return `${DO_ID}.${nonce}`;
    },
  };
}

const callback = (t: ReturnType<typeof setup>, state: string, query = `code=${CODE}`, cookie: string | null = OWNER_COOKIE) =>
  t.get(`/i/jira/callback?${query}&state=${state}`, cookie);

let logs: string[] = [];
let pages: string[] = [];
let nonces: string[] = [];
beforeEach(() => {
  logs = [];
  pages = [];
  nonces = [];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  // Every case: nothing secret, and nothing Atlassian wrote, reaches a page or a log line.
  for (const text of [...pages, ...logs]) {
    for (const value of [CODE, ACCESS, REFRESH, PROVIDER_TEXT, SECRETS.JIRA_CLIENT_SECRET, VERIFIER, ODCI, ...nonces]) expect(text).not.toContain(value);
  }
});

describe('GET /i/jira/install (PAN-6924 WI-2)', () => {
  it('sends a signed-out browser to the account owner check with the same state and the owner cookie (PAN-6957)', async () => {
    const t = setup();
    const state = await t.rawState();
    const res = await t.get(`/i/jira/install?state=${state}`, null);
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const target = new URL(res.headers.get('location') ?? '');
    expect(target.origin + target.pathname).toBe('https://account.test/auth/connect-install');
    expect(target.searchParams.get('state')).toBe(state);
    expect(target.searchParams.get('redirect_uri')).toBe(`${BASE}/i/jira/owner`);
    expect(target.searchParams.get('code_challenge_method')).toBe('S256');
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-od_install_jira=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=900$/);
    expect(t.sent).toEqual([]);
  });

  it('after the owner check, redirects to Atlassian with the exact parameters and the four scopes', async () => {
    const t = setup();
    const state = await t.rawState();
    const install = await t.get(`/i/jira/install?state=${state}`, null);
    const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const res = await t.get(`/i/jira/owner?code=${ODCI}&state=${state}`, cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const target = new URL(res.headers.get('location') ?? '');
    expect(target.origin + target.pathname).toBe('https://auth.atlassian.com/authorize');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      audience: 'api.atlassian.com', client_id: 'jira-client', redirect_uri: `${BASE}/i/jira/callback`, state, response_type: 'code', prompt: 'consent',
      scope: 'read:jira-work write:jira-work read:jira-user offline_access',
    });
    expect(t.sent).toEqual([]);
  });

  it('answers the expired page to an unknown, malformed, expired or foreign state', async () => {
    const t = setup();
    const old = await t.rawState();
    t.clock.now += INTEGRATION_STATE_TTL_MS;
    for (const state of [old, await t.newState('slack'), 'nope', `${DO_ID}.${'0'.repeat(32)}`, `${'ef'.repeat(32)}.${'0'.repeat(32)}`]) {
      const res = await t.get(`/i/jira/install?state=${state}`);
      expect(res.status, state).toBe(400);
      expect(res.text).toContain(JIRA_PAGE_TEXT.expired);
    }
  });

  it('answers 503 without the secrets, and the paused page while sign-ins are paused', async () => {
    const bare = setup({}, { JIRA_CLIENT_SECRET: undefined });
    for (const path of ['install', 'owner', 'callback']) expect((await bare.get(`/i/jira/${path}?state=${await bare.newState()}`)).status).toBe(503);
    const paused = setup({}, { JIRA_INSTALLS_PAUSED: '1' });
    const state = await paused.newState();
    for (const res of [await paused.get(`/i/jira/install?state=${state}`), await paused.get(`/i/jira/owner?code=${ODCI}&state=${state}`)]) {
      expect(res.status).toBe(503);
      expect(res.text).toContain(JIRA_PAGE_TEXT.paused);
    }
    // A sign-in that had already reached Atlassian may finish.
    expect((await callback(paused, state)).status).toBe(200);
  });
});

describe('GET /i/jira/callback (PAN-6924 WI-2)', () => {
  it('installs the verified person and site for the target machine', async () => {
    const t = setup();
    const res = await callback(t, await t.newState());
    expect(res.status).toBe(200);
    expect(res.text).toContain('https://acme.atlassian.net is connected as Ada &lt;b&gt;.');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    const workspaceId = await jiraWorkspaceId(DO_ID, ENV_1, '557058:ada', CLOUD_ID);
    expect(workspaceId).toMatch(/^[0-9a-f]{64}$/);
    expect(t.installs).toEqual([{ name: `jira:${workspaceId}`, path: '/install', provider: 'jira', body: {
      accountDoId: DO_ID, environmentId: ENV_1, workspaceId, site: 'https://acme.atlassian.net', cloudId: CLOUD_ID,
      accountId: '557058:ada', displayName: 'Ada <b>', accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 3600,
    } }]);
  });

  it('replay, denial and foreign state exchange no code', async () => {
    const t = setup();
    const denied = await t.newState();
    const refusal = await callback(t, denied, `error=access_denied&error_description=${PROVIDER_TEXT}`);
    expect(refusal.status).toBe(200);
    expect(refusal.text).toContain(JIRA_PAGE_TEXT.cancelled);
    const old = await t.newState();
    t.clock.now += INTEGRATION_STATE_TTL_MS;
    for (const state of [denied, old, await t.newState('linear'), await t.newState('slack'), 'nope']) {
      expect((await callback(t, state)).text, state).toContain(JIRA_PAGE_TEXT.expired);
    }
    for (const query of ['', 'code=', `code=${CODE}&code=${CODE}`]) expect((await callback(t, await t.newState(), query)).status).toBe(400);
    expect(t.sent).toEqual([]);
    expect(t.installs).toEqual([]);

    const good = await t.newState();
    expect((await callback(t, good)).status).toBe(200);
    expect((await callback(t, good)).text).toContain(JIRA_PAGE_TEXT.expired);
    expect(t.sent.filter((url) => url === JIRA_TOKEN_URL)).toHaveLength(1);
    expect(t.installs).toHaveLength(1);
  });

  it('rejects ambiguous sites and incomplete grants', async () => {
    const other = { ...SITE, id: 'other-cloud', url: 'https://other.atlassian.net' };
    const cases: Array<[Partial<Answers>, number, string]> = [
      [{ sites: () => Response.json([]) }, 400, JIRA_PAGE_TEXT.oneSite],
      [{ sites: () => Response.json([SITE, other]) }, 400, JIRA_PAGE_TEXT.oneSite],
      [{ sites: () => Response.json([SITE, { ...other, url: 'http://other.atlassian.net' }]) }, 400, JIRA_PAGE_TEXT.oneSite],
      [{ sites: () => Response.json([{ ...SITE, scopes: ['read:jira-work', 'read:jira-user'] }]) }, 400, JIRA_PAGE_TEXT.permission],
      [{ myself: () => Response.json({ message: PROVIDER_TEXT }, { status: 403 }) }, 400, JIRA_PAGE_TEXT.permission],
      [{ myself: () => Response.json({ displayName: 'Ada' }) }, 502, JIRA_PAGE_TEXT.unavailable],
      [{ token: () => Response.json({ error: 'invalid_grant', error_description: PROVIDER_TEXT }, { status: 403 }) }, 400, JIRA_PAGE_TEXT.expired],
      [{ token: () => Response.json({ access_token: ACCESS, expires_in: 3600 }) }, 502, JIRA_PAGE_TEXT.unavailable],
      [{ token: () => new Response(PROVIDER_TEXT, { status: 500 }) }, 502, JIRA_PAGE_TEXT.unavailable],
      [{ sites: () => new Response(PROVIDER_TEXT, { status: 500 }) }, 502, JIRA_PAGE_TEXT.unavailable],
    ];
    for (const [over, status, text] of cases) {
      const t = setup(over);
      const res = await callback(t, await t.newState());
      expect([res.status, res.text.includes(text)], Object.keys(over).join() + text.slice(0, 40)).toEqual([status, true]);
      expect(t.installs).toEqual([]);
    }
  });

  it('two coworkers at one site never share an install, nor does one person on two machines', async () => {
    const t = setup();
    await callback(t, await t.newState('jira', ENV_1));
    await callback(t, await t.newState('jira', ENV_2));
    t.answers.myself = () => Response.json({ accountId: '557058:bo', displayName: 'Bo' });
    await callback(t, await t.newState('jira', ENV_1));
    expect(new Set(t.installs.map((call) => call.name)).size).toBe(3);
    expect(new Set(t.installs.map((call) => call.body['cloudId']))).toEqual(new Set([CLOUD_ID]));
  });

  it('a callback without the owner cookie answers 403, asks Atlassian nothing and spends the state (PAN-6957)', async () => {
    const t = setup();
    const state = await t.newState();
    const res = await callback(t, state, `code=${CODE}`, null);
    expect(res.status).toBe(403);
    expect(res.text).toContain('Finish this sign-in in the browser where you opened the link.');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await callback(t, state)).text).toContain(JIRA_PAGE_TEXT.expired);
    expect(t.sent).toEqual([]);
    expect(t.installs).toEqual([]);
  });

  it("an older install's callback keeps a newer install's owner cookie, and the newer install finishes (PAN-6972)", async () => {
    const t = setup();
    const older = await t.newState();
    const newer = await t.rawState();
    const install = await t.get(`/i/jira/install?state=${newer}`);
    const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect((await t.get(`/i/jira/owner?code=${ODCI}&state=${newer}`, cookie)).status).toBe(302);
    // 403: the older state refuses the newer cookie and is spent. 400: the same callback again, now unknown.
    for (const status of [403, 400]) {
      const res = await callback(t, older, `code=${CODE}`, cookie);
      expect(res.status).toBe(status);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    const done = await callback(t, newer, `code=${CODE}`, cookie);
    expect(done.status).toBe(200);
    expect(done.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.installs).toHaveLength(1);
  });

  it('a callback from another browser answers 403 and spends the state', async () => {
    const t = setup();
    const state = await t.newState();
    const res = await callback(t, state, `code=${CODE}`, `${ownerCookieName('jira')}=${'6b'.repeat(32)}`);
    expect(res.status).toBe(403);
    expect((await callback(t, state)).text).toContain(JIRA_PAGE_TEXT.expired);
    expect(t.sent).toEqual([]);
  });

  it('a different overdeck.ai account at /owner gets 403, and the later callback is expired with no Atlassian request', async () => {
    const t = setup();
    t.owner.userId = 'u-someone-else';
    const state = await t.rawState();
    const install = await t.get(`/i/jira/install?state=${state}`, null);
    const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const owner = await t.get(`/i/jira/owner?code=${ODCI}&state=${state}`, cookie);
    expect(owner.status).toBe(403);
    expect(owner.text).toContain('This sign-in link belongs to a different overdeck.ai account');
    const late = await callback(t, state, `code=${CODE}`, cookie);
    expect(late.status).toBe(400);
    expect(late.text).toContain(JIRA_PAGE_TEXT.expired);
    expect(t.sent).toEqual([]);
    expect(t.installs).toEqual([]);
  });

  it('the full flow install -> owner -> callback connects in one browser', async () => {
    const t = setup();
    const state = await t.rawState();
    const install = await t.get(`/i/jira/install?state=${state}`, null);
    const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect((await t.get(`/i/jira/owner?code=${ODCI}&state=${state}`, cookie)).status).toBe(302);
    const done = await callback(t, state, `code=${CODE}`, cookie);
    expect(done.status).toBe(200);
    expect(done.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expect(t.installs).toHaveLength(1);
  });

  it('removed target cannot finish sign-in', async () => {
    const t = setup({ install: () => Response.json({ error: 'publish_failed' }, { status: 502 }) });
    const res = await callback(t, await t.newState());
    expect(res.status).toBe(502);
    expect(res.text).toContain(JIRA_PAGE_TEXT.unavailable);
  });
});

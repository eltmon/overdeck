/**
 * PAN-6957 WI-6: the owner check's return route `GET /i/<provider>/owner` and `startOwnerCheck`, through
 * `handle()`, with a real IntegrationAccountStore (node:sqlite) behind the stub DIRECTORY namespace and a stub
 * ACCOUNT binding that answers `redeemConnectCode`.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { parseConfig } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { handleIntegrationInternal, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
import { stateOf } from '../../../../services/connect/src/integrations/install-state.ts';
import type { OwnerProvider } from '../../../../services/connect/src/integrations/install-owner.ts';
import { OWNER_PAGE_TEXT, OWNER_PATHS, ownerCookieName, startOwnerCheck } from '../../../../services/connect/src/integrations/install-owner.ts';
import { JIRA_PAUSED_TEXT } from '../../../../services/connect/src/integrations/jira-api.ts';
import { handle } from '../../../../services/connect/src/routes.ts';

const BASE = 'https://connect.test';
const ACCOUNT_BASE = 'https://account.test';
const NOW = Date.UTC(2026, 11, 20, 12);
const DO_ID = 'cd'.repeat(32);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const VERIFIER = 'ab'.repeat(32);
const CODE = `odci_${'12'.repeat(32)}`;
const TOKEN_KEYS = `k1:${Buffer.alloc(32, 1).toString('base64')}`;
const SECRETS = {
  LINEAR_CLIENT_ID: 'linear-client', LINEAR_CLIENT_SECRET: 'linear-secret', LINEAR_WEBHOOK_SECRET: 'linear-hook',
  SLACK_CLIENT_ID: 'slack-client', SLACK_CLIENT_SECRET: 'slack-secret', SLACK_SIGNING_SECRET: 'slack-signing',
  JIRA_CLIENT_ID: 'jira-client', JIRA_CLIENT_SECRET: 'jira-secret',
  GOOGLE_CHAT_PROJECT_NUMBER: '123', GOOGLE_CHAT_CLIENT_ID: 'google-client', GOOGLE_CHAT_CLIENT_SECRET: 'google-secret',
  GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'chat@test.iam.gserviceaccount.com', private_key: 'google-chat-key' }),
  INTEGRATION_TOKEN_KEYS: TOKEN_KEYS,
  ACCOUNT_BASE_URL: ACCOUNT_BASE,
};
const PROVIDERS: OwnerProvider[] = ['linear', 'slack', 'jira', 'google-chat'];
/** Where a verified owner goes: the authorize URL each provider's /install used before PAN-6957. */
const AUTHORIZE: Record<OwnerProvider, { origin: string; redirectUri: string }> = {
  linear: { origin: 'https://linear.app/oauth/authorize', redirectUri: `${BASE}/i/linear/identify` },
  slack: { origin: 'https://slack.com/oauth/v2/authorize', redirectUri: `${BASE}/i/slack/callback` },
  jira: { origin: 'https://auth.atlassian.com/authorize', redirectUri: `${BASE}/i/jira/callback` },
  'google-chat': { origin: 'https://accounts.google.com/o/oauth2/v2/auth', redirectUri: `${BASE}/i/google-chat/callback` },
};

type Redeem = (input: Record<string, string>) => Promise<unknown>;

function setup(envOver: Record<string, unknown> = {}) {
  // 32 bytes (the owner verifier) are fixed so the cookie is known; 16 bytes (a state nonce) stay random.
  const deps0 = { now: () => NOW, randomBytes: (n: number) => (n === 32 ? new Uint8Array(n).fill(0xab) : crypto.getRandomValues(new Uint8Array(n))) };
  const db = new DatabaseSync(':memory:');
  const store = new IntegrationAccountStore({
    exec(query: string, ...params: Array<string | number | null>) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage, deps0);
  const DIRECTORY = {
    idFromString: (hex: string) => ({ hex }),
    idFromName: (name: string) => ({ hex: name === 'u-owner' ? DO_ID : 'ef'.repeat(32), toString() { return this.hex; } }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => id.hex !== DO_ID
        ? Response.json({ error: 'unknown_state' }, { status: 404 })
        : handleIntegrationInternal(new URL(url).pathname, new Request(url, init), {
          env: {} as Env, store, accountDoId: DO_ID, broadcastChanged: () => {}, machine: () => null, sendToMachine: () => false, rearm: async () => {},
        }),
    }),
  } as unknown as DurableObjectNamespace;
  const redeemCalls: Array<Record<string, string>> = [];
  const t = {
    redeem: (async () => ({ ok: true, userId: 'u-owner', githubLogin: 'ada' })) as Redeem,
  };
  const ACCOUNT = {
    verifyDevice: async () => ({ ok: false, error: 'invalid_token' }),
    redeemConnectCode: async (input: Record<string, string>) => {
      redeemCalls.push(input);
      return t.redeem(input);
    },
  };
  const env = { PUBLIC_BASE_URL: BASE, DIRECTORY, ACCOUNT, ...SECRETS, ...envOver } as unknown as Env;
  const deps: Deps = { ...deps0, fetch: (async () => { throw new Error('no outbound request expected'); }) as typeof fetch };
  return {
    t, env, deps, store, redeemCalls,
    async get(path: string, cookie: string | null): Promise<{ status: number; text: string; headers: Headers }> {
      const res = await handle(new Request(`${BASE}${path}`, { headers: cookie === null ? {} : { Cookie: cookie } }), env, deps);
      const text = await res.text();
      pages.push(text);
      return { status: res.status, text, headers: res.headers };
    },
    /** A new state of `provider`, begun by the browser holding VERIFIER (as /install does). */
    async begun(provider: OwnerProvider): Promise<{ state: string; nonceHash: string }> {
      const { nonce } = await store.createState(provider, ENV_1);
      const nonceHash = await sha256Hex(nonce);
      expect(store.beginOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe(true);
      secrets.push(nonce, `${DO_ID}.${nonce}`);
      return { state: `${DO_ID}.${nonce}`, nonceHash };
    },
  };
}

const cookieFor = (provider: OwnerProvider, verifier = VERIFIER) => `${ownerCookieName(provider)}=${verifier}`;
const ownerPath = (provider: OwnerProvider, state: string, query = `code=${CODE}`) => `${OWNER_PATHS[provider]}?${query}&state=${state}`;

let logs: string[] = [];
let pages: string[] = [];
let secrets: string[] = [];
beforeEach(() => {
  logs = [];
  pages = [];
  secrets = [CODE, VERIFIER];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  // NFR-2: no page or log line carries a code, the verifier, the state or its nonce.
  for (const text of [...pages, ...logs]) for (const value of secrets) expect(text).not.toContain(value);
});

describe.each(PROVIDERS)('GET /i/%s/owner (PAN-6957 D-8)', (provider) => {
  it('sends a verified owner to the provider authorize URL with the same state', async () => {
    const s = setup();
    const { state, nonceHash } = await s.begun(provider);
    const res = await s.get(ownerPath(provider, state), cookieFor(provider));
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('location') ?? '');
    expect(target.origin + target.pathname).toBe(AUTHORIZE[provider].origin);
    expect(target.searchParams.get('state')).toBe(state);
    expect(target.searchParams.get('redirect_uri')).toBe(AUTHORIZE[provider].redirectUri);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(s.redeemCalls).toEqual([{ code: CODE, codeVerifier: VERIFIER, redirectUri: `${BASE}/i/${provider}/owner`, state }]);
    expect(s.store.peekState(nonceHash, await sha256Hex(VERIFIER), 'new', provider)).toBe('ok');
    expect(logs.join('\n')).toContain(`"outcome":"verified"`);
  });

  it('refuses another account with 403 naming the escaped login and spends the state', async () => {
    const s = setup();
    s.t.redeem = async () => ({ ok: true, userId: 'u-other', githubLogin: 'Eve <b>' });
    const { state, nonceHash } = await s.begun(provider);
    const res = await s.get(ownerPath(provider, state), cookieFor(provider));
    expect(res.status).toBe(403);
    expect(res.text).toContain('This sign-in link belongs to a different overdeck.ai account');
    expect(res.text).toContain('GitHub signed you in as Eve &lt;b&gt;.');
    expect(res.text).not.toContain('Eve <b>');
    expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');
  });

  it('refuses a request without the owner cookie with 403 and spends the state, without redeeming', async () => {
    const s = setup();
    const { state, nonceHash } = await s.begun(provider);
    for (const cookie of [null, cookieFor(provider, 'AB'.repeat(32)), `${ownerCookieName(provider === 'jira' ? 'slack' : 'jira')}=${VERIFIER}`]) {
      const again = await s.begun(provider);
      const res = await s.get(ownerPath(provider, again.state), cookie);
      expect(res.status, String(cookie)).toBe(403);
      expect(res.text).toContain(OWNER_PAGE_TEXT.otherBrowser);
      expect(s.store.verifyOwner(again.nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');
    }
    expect(s.redeemCalls).toEqual([]);
    expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('ok');
  });

  it('answers github_denied with the 200 cancelled page and no_account with 403, spending the state', async () => {
    const s = setup();
    const denied = await s.begun(provider);
    const cancelled = await s.get(ownerPath(provider, denied.state, 'error=access_denied&error_description=github_denied'), cookieFor(provider));
    expect(cancelled.status).toBe(200);
    expect(cancelled.text).toContain(OWNER_PAGE_TEXT.cancelled);
    expect(s.store.verifyOwner(denied.nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');

    const stranger = await s.begun(provider);
    const refused = await s.get(ownerPath(provider, stranger.state, 'error=access_denied&error_description=no_account'), cookieFor(provider));
    expect(refused.status).toBe(403);
    expect(refused.text).toContain(OWNER_PAGE_TEXT.wrongAccount(null));
    expect(s.store.verifyOwner(stranger.nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');
    expect(s.redeemCalls).toEqual([]);
  });

  it.each([
    ['invalid_grant', 400, OWNER_PAGE_TEXT.expired],
    ['invalid_request', 400, OWNER_PAGE_TEXT.expired],
    ['access_denied', 403, OWNER_PAGE_TEXT.wrongAccount(null)],
  ] as const)('maps a redeem %s to %i and spends the state', async (error, status, text) => {
    const s = setup();
    s.t.redeem = async () => ({ ok: false, error });
    const { state, nonceHash } = await s.begun(provider);
    const res = await s.get(ownerPath(provider, state), cookieFor(provider));
    expect(res.status).toBe(status);
    expect(res.text).toContain(text);
    expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');
  });

  it('answers a missing or doubled code with the expired page and spends the state', async () => {
    const s = setup();
    for (const query of ['x=1', `code=${CODE}&code=${CODE}`, 'code=']) {
      const { state, nonceHash } = await s.begun(provider);
      const res = await s.get(ownerPath(provider, state, query), cookieFor(provider));
      expect(res.status, query).toBe(400);
      expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');
    }
    expect(s.redeemCalls).toEqual([]);
  });

  it('answers 502 when the binding throws or has no redeemConnectCode, and keeps the state', async () => {
    const s = setup();
    s.t.redeem = async () => { throw new Error('rpc down'); };
    const { state, nonceHash } = await s.begun(provider);
    const res = await s.get(ownerPath(provider, state), cookieFor(provider));
    expect(res.status).toBe(502);
    expect(res.text).toContain(OWNER_PAGE_TEXT.unavailable);
    // D-10: the person opens the link again; the state can be begun and verified again.
    expect(s.store.beginOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe(true);
    expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('ok');

    const old = setup({ ACCOUNT: { verifyDevice: async () => ({ ok: false, error: 'invalid_token' }) } });
    const kept = await old.begun(provider);
    expect((await old.get(ownerPath(provider, kept.state), cookieFor(provider))).status).toBe(502);
    expect(old.store.verifyOwner(kept.nonceHash, await sha256Hex(VERIFIER), provider)).toBe('ok');
  });

  it('answers 403 other-browser when the state was begun by another browser', async () => {
    const s = setup();
    const { state, nonceHash } = await s.begun(provider);
    const res = await s.get(ownerPath(provider, state), cookieFor(provider, 'ef'.repeat(32)));
    expect(res.status).toBe(403);
    expect(res.text).toContain(OWNER_PAGE_TEXT.otherBrowser);
    expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('unknown');
  });

  it('answers the expired page to a malformed or unknown state', async () => {
    const s = setup();
    for (const state of ['nope', `${DO_ID}.${'0'.repeat(32)}`, `${'ef'.repeat(32)}.${'0'.repeat(32)}`]) {
      const res = await s.get(ownerPath(provider, state), cookieFor(provider));
      expect(res.status, state).toBe(400);
      expect(res.text).toContain(OWNER_PAGE_TEXT.expired);
    }
  });

  it('answers 503 without ACCOUNT_BASE_URL and keeps the state', async () => {
    const s = setup({ ACCOUNT_BASE_URL: undefined });
    const { state, nonceHash } = await s.begun(provider);
    const res = await s.get(ownerPath(provider, state), cookieFor(provider));
    expect(res.status).toBe(503);
    if (provider === 'jira') expect(res.text).toContain(JIRA_PAUSED_TEXT);
    else expect(res.text).toContain(OWNER_PAGE_TEXT.notAvailable);
    expect(s.store.verifyOwner(nonceHash, await sha256Hex(VERIFIER), provider)).toBe('ok');
  });

  it('gives every page the strict content security policy', async () => {
    const s = setup();
    s.t.redeem = async () => ({ ok: true, userId: 'u-other', githubLogin: 'eve' });
    const { state } = await s.begun(provider);
    for (const res of [
      await s.get(ownerPath(provider, state), cookieFor(provider)),
      await s.get(ownerPath(provider, state), null),
      await s.get(ownerPath(provider, 'nope'), cookieFor(provider)),
    ]) {
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'");
    }
  });
});

describe('GET /i/<provider>/owner configuration gates', () => {
  it('answers the provider not-configured 503 and the Jira paused page', async () => {
    expect((await setup({ LINEAR_CLIENT_ID: undefined }).get(ownerPath('linear', 'nope'), null)).status).toBe(503);
    expect((await setup({ SLACK_CLIENT_ID: undefined }).get(ownerPath('slack', 'nope'), null)).status).toBe(503);
    expect((await setup({ GOOGLE_CHAT_CLIENT_ID: undefined }).get(ownerPath('google-chat', 'nope'), null)).status).toBe(503);
    expect((await setup({ JIRA_CLIENT_ID: undefined }).get(ownerPath('jira', 'nope'), null)).status).toBe(503);
    const paused = await setup({ JIRA_INSTALLS_PAUSED: '1' }).get(ownerPath('jira', 'nope'), null);
    expect(paused.status).toBe(503);
    expect(paused.text).toContain(JIRA_PAUSED_TEXT);
  });
});

describe('startOwnerCheck (PAN-6957 FR-1)', () => {
  async function start(s: ReturnType<typeof setup>, provider: OwnerProvider, state: string) {
    const parsed = parseConfig(s.env);
    if (!parsed.ok) throw new Error('config');
    const rc = { env: s.env, config: parsed.config, deps: s.deps, params: {} };
    const installState = await stateOf(rc, new URL(`${BASE}/i/${provider}/install?state=${state}`));
    if (installState === null) throw new Error('state');
    return startOwnerCheck(rc, installState, provider);
  }

  it.each(PROVIDERS)('begins the owner row, sets the %s cookie and redirects to the account owner check', async (provider) => {
    const s = setup();
    const { nonce } = await s.store.createState(provider, ENV_1);
    const state = `${DO_ID}.${nonce}`;
    secrets.push(nonce);
    const res = await start(s, provider, state);
    expect(res?.status).toBe(302);
    const target = new URL(res?.headers.get('location') ?? '');
    expect(target.origin + target.pathname).toBe(`${ACCOUNT_BASE}/auth/connect-install`);
    // The verifier is 32 bytes of 0xab: its S256 challenge is base64url(sha256('abab…')).
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER)));
    const challenge = Buffer.from(digest).toString('base64url');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      redirect_uri: `${BASE}/i/${provider}/owner`, state, code_challenge: challenge, code_challenge_method: 'S256',
    });
    expect(res?.headers.get('set-cookie')).toBe(`${ownerCookieName(provider)}=${VERIFIER}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900`);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(res?.headers.get('referrer-policy')).toBe('no-referrer');
    // owner-begin stored only the hash; the state is not verified yet.
    expect(s.store.peekState(await sha256Hex(nonce), await sha256Hex(VERIFIER), 'new', provider)).toBe('not_owner');
  });

  it('answers null for an unknown state and 503 without ACCOUNT_BASE_URL', async () => {
    const s = setup();
    expect(await start(s, 'linear', `${DO_ID}.${'0'.repeat(32)}`)).toBeNull();
    const off = setup({ ACCOUNT_BASE_URL: undefined });
    const { nonce } = await off.store.createState('linear', ENV_1);
    const res = await start(off, 'linear', `${DO_ID}.${nonce}`);
    expect(res?.status).toBe(503);
    expect(await res?.text()).toContain(OWNER_PAGE_TEXT.notAvailable);
  });
});

import { describe, expect, it } from 'vitest';
import type { AccountBinding, AccountVerifyResult } from '../../../../services/connect/src/account.ts';
import { directoryToken, verifyIdentity } from '../../../../services/connect/src/account.ts';
import type { ConnectIdentity, Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_IDENTITY, parseConfig, parseGoogleChatConfig } from '../../../../services/connect/src/env.ts';
import { handle } from '../../../../services/connect/src/routes.ts';

const BASE = 'https://connect.test';
const TOKEN = `odd_${'a'.repeat(64)}`;
const OTHER_TOKEN = `odd_${'b'.repeat(64)}`;
const deps: Deps = {
  now: () => 1_700_000_000_000,
  fetch: () => Promise.reject(new Error('unexpected outbound fetch')),
  randomBytes: (n) => new Uint8Array(n),
};

const TESTER: AccountVerifyResult = {
  ok: true,
  userId: 'u-1',
  githubId: 1,
  deviceId: 'd-1',
  entitlement: { plan: 'tester', maxDevices: null },
};

function account(result: AccountVerifyResult | (() => Promise<AccountVerifyResult>)): AccountBinding {
  return { verifyDevice: typeof result === 'function' ? result : async () => result };
}

/** A fake DIRECTORY namespace recording the stub name and the forwarded request. */
function fakeDirectory() {
  const calls: Array<{ name: string; path: string; headers: Headers }> = [];
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (input: string, init: RequestInit = {}) => {
        calls.push({ name: id.name, path: new URL(input).pathname, headers: new Headers(init.headers) });
        return new Response(null, { status: 204 });
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, calls };
}

function envWith(over: Partial<Env> = {}): Env {
  return {
    DIRECTORY: fakeDirectory().ns,
    INSTALLS: {} as DurableObjectNamespace,
    ACCOUNT: account(TESTER),
    PUBLIC_BASE_URL: BASE,
    STUN_URLS: 'stun:stun.cloudflare.com:3478',
    ...over,
  };
}

const upgrade = (authorization?: string): RequestInit => ({
  headers: { Upgrade: 'websocket', ...(authorization ? { Authorization: authorization } : {}) },
});

describe('connect routes (PAN-2356 WI-3)', () => {
  it('answers 404 to /revoke-device on the public Worker: only the account Worker reaches it (PAN-5701)', async () => {
    for (const method of ['GET', 'POST']) {
      const res = await handle(new Request(`${BASE}/revoke-device`, { method, body: method === 'POST' ? '{"deviceId":null}' : undefined }), envWith(), deps);
      expect(res.status, method).toBe(404);
    }
  });

  it('GET /healthz reports configuration and TURN without revealing values', async () => {
    const res = await handle(new Request(`${BASE}/healthz`), envWith(), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, configured: true, turn: false, apns: false, fcm: false, linear: false, slack: false, jira: false, googleChat: false });

    const withTurn = await handle(new Request(`${BASE}/healthz`), envWith({ TURN_KEY_ID: 'k', TURN_KEY_API_TOKEN: 't' }), deps);
    expect(await withTurn.json()).toEqual({ ok: true, configured: true, turn: true, apns: false, fcm: false, linear: false, slack: false, jira: false, googleChat: false });
  });

  it('GET /healthz reports APNs and FCM when their secrets parse, without revealing values (PAN-4830)', async () => {
    const secrets = {
      APNS_KEY_P8: 'apns-p8-secret-value',
      APNS_KEY_ID: 'apns-key-id-value',
      APNS_TEAM_ID: 'apns-team-id-value',
      FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'fcm-email-value@test', private_key: 'fcm-private-key-value' }),
      FCM_PROJECT_ID: 'fcm-project-id-value',
    };
    const res = await handle(new Request(`${BASE}/healthz`), envWith(secrets), deps);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, configured: true, turn: false, apns: true, fcm: true, linear: false, slack: false, jira: false, googleChat: false });
    for (const value of ['apns-p8-secret-value', 'apns-key-id-value', 'apns-team-id-value', 'fcm-email-value', 'fcm-private-key-value', 'fcm-project-id-value']) {
      expect(text).not.toContain(value);
    }
  });

  it('GET /healthz reports Linear only when all four of its secrets are set, without revealing values (PAN-6140)', async () => {
    const secrets = {
      LINEAR_CLIENT_ID: 'linear-client-id-value',
      LINEAR_CLIENT_SECRET: 'linear-client-secret-value',
      LINEAR_WEBHOOK_SECRET: 'linear-webhook-secret-value',
      INTEGRATION_TOKEN_KEYS: 'k1:token-keys-value',
    };
    const res = await handle(new Request(`${BASE}/healthz`), envWith(secrets), deps);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, configured: true, turn: false, apns: false, fcm: false, linear: true, slack: false, jira: false, googleChat: false });
    for (const value of Object.values(secrets)) expect(text).not.toContain(value);

    const partial = await handle(new Request(`${BASE}/healthz`), envWith({ ...secrets, INTEGRATION_TOKEN_KEYS: ' ' }), deps);
    expect(await partial.json()).toMatchObject({ linear: false });
  });

  it('GET /healthz reports Google Chat only when its four values parse and PUBLIC_BASE_URL is https (PAN-7672, PAN-7717)', async () => {
    const values = {
      GOOGLE_CHAT_PROJECT_NUMBER: '123456789012', GOOGLE_CHAT_CLIENT_ID: 'google-client-id-value', GOOGLE_CHAT_CLIENT_SECRET: 'google-client-secret-value',
      GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'chat-email-value@test', private_key: 'chat-private-key-value' }),
    };
    const text = await (await handle(new Request(`${BASE}/healthz`), envWith(values), deps)).text();
    const others = { ok: true, configured: true, turn: false, apns: false, fcm: false, linear: false, slack: false, jira: false };
    expect(JSON.parse(text)).toEqual({ ...others, googleChat: true });
    for (const value of [...Object.values(values), 'chat-email-value', 'chat-private-key-value']) expect(text).not.toContain(value);

    const missing = Object.keys(values).flatMap((name) => [{ ...values, [name]: ' ' }, { ...values, [name]: undefined }]);
    const malformed = ['not json', '"text"', '{"client_email":"a@b"}', '{"client_email":" ","private_key":"k"}'].map((json) => ({ ...values, GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: json }));
    for (const env of [...missing, ...malformed, { ...values, GOOGLE_CHAT_PROJECT_NUMBER: 'my-project' }, { ...values, PUBLIC_BASE_URL: 'http://connect.test' }]) {
      expect(await (await handle(new Request(`${BASE}/healthz`), envWith(env), deps)).json()).toEqual({ ...others, googleChat: false });
      expect(parseGoogleChatConfig(envWith(env))).toBeNull();
    }
    expect(parseGoogleChatConfig(envWith(values))?.senderEmail).toBe('service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com');
  });

  it('GET /healthz reports Slack only when all four of its secrets are set, without revealing values (PAN-6141)', async () => {
    const secrets = {
      SLACK_CLIENT_ID: 'slack-client-id-value',
      SLACK_CLIENT_SECRET: 'slack-client-secret-value',
      SLACK_SIGNING_SECRET: 'slack-signing-secret-value',
      INTEGRATION_TOKEN_KEYS: 'k1:token-keys-value',
    };
    const res = await handle(new Request(`${BASE}/healthz`), envWith(secrets), deps);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, configured: true, turn: false, apns: false, fcm: false, linear: false, slack: true, jira: false, googleChat: false });
    for (const value of Object.values(secrets)) expect(text).not.toContain(value);

    for (const name of Object.keys(secrets)) {
      for (const missing of [undefined, '', '  ']) {
        const partial = await handle(new Request(`${BASE}/healthz`), envWith({ ...secrets, [name]: missing }), deps);
        expect(await partial.json(), `${name}=${String(missing)}`).toMatchObject({ linear: false, slack: false });
      }
    }

    const both = await handle(
      new Request(`${BASE}/healthz`),
      envWith({ ...secrets, LINEAR_CLIENT_ID: 'l', LINEAR_CLIENT_SECRET: 'l', LINEAR_WEBHOOK_SECRET: 'l' }),
      deps,
    );
    expect(await both.json()).toMatchObject({ linear: true, slack: true });
    const linearOnly = await handle(
      new Request(`${BASE}/healthz`),
      envWith({ ...secrets, SLACK_SIGNING_SECRET: undefined, LINEAR_CLIENT_ID: 'l', LINEAR_CLIENT_SECRET: 'l', LINEAR_WEBHOOK_SECRET: 'l' }),
      deps,
    );
    expect(await linearOnly.json()).toMatchObject({ linear: true, slack: false });
  });

  it('answers an unknown path with 404 JSON and a wrong method with 405', async () => {
    const res = await handle(new Request(`${BASE}/nope`), envWith(), deps);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    const post = await handle(new Request(`${BASE}/v1/directory`, { method: 'POST' }), envWith(), deps);
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
  });

  it('refuses the directory socket with 401 without a token and 403 on grant_expired', async () => {
    const none = await handle(new Request(`${BASE}/v1/directory`, upgrade()), envWith(), deps);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'invalid_token' });

    const expired = envWith({ ACCOUNT: account({ ok: false, error: 'grant_expired' }) });
    const res = await handle(new Request(`${BASE}/v1/directory`, upgrade(`Bearer ${TOKEN}`)), expired, deps);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'grant_expired' });

    const revoked = envWith({ ACCOUNT: account({ ok: false, error: 'device_revoked' }) });
    expect((await handle(new Request(`${BASE}/v1/directory`, upgrade(`Bearer ${TOKEN}`)), revoked, deps)).status).toBe(401);
  });

  it('hosts do not mix: the files host has the shared files only, and no other host has them (PAN-8329)', async () => {
    const FILES = 'https://files.test';
    const file = `/f/${'a'.repeat(64)}/${'k'.repeat(43)}`;
    const ask = (url: string, over: Partial<Env> = { FILES_BASE_URL: `${FILES}/` }) => handle(new Request(url), envWith(over), deps);
    for (const path of ['/healthz', '/v1/directory', '/i/google-chat/install', '/f', '/f/a', '/']) expect((await ask(FILES + path)).status, path).toBe(404);
    for (const path of [file, `${file}/file`]) {
      const elsewhere = await ask(BASE + path);
      expect([elsewhere.status, await elsewhere.json()], path).toEqual([404, { error: 'not_found' }]);
      // An id that is not one gets the page, and asks no object: INSTALLS here has no method.
      const here = await ask(FILES + path.replace('aaa', 'xyz'));
      expect([here.status, (await here.text()).includes('This link has ended')], path).toEqual([404, true]);
    }
    // Plain http and another port are the files host too, and a key must not travel in the clear.
    for (const base of ['http://files.test', 'https://files.test:8443']) {
      for (const path of ['/healthz', '/i/google-chat/install', file, `${file}/file`]) {
        const res = await ask(base + path);
        expect([res.status, await res.json()], base + path).toEqual([404, { error: 'not_found' }]);
      }
    }
    expect((await ask(`${BASE}/healthz`)).status).toBe(200);
    // Without a usable FILES_BASE_URL nothing changes for the rest.
    for (const FILES_BASE_URL of [undefined, '', 'http://files.test', 'https://files.test/x']) {
      expect(await (await ask(FILES + file, { FILES_BASE_URL })).json()).toEqual({ error: 'not_found' });
      expect((await ask(`${BASE}/healthz`, { FILES_BASE_URL })).status).toBe(200);
    }
  });

  it('answers 426 to a directory request without an upgrade', async () => {
    const res = await handle(new Request(`${BASE}/v1/directory`, { headers: { Authorization: `Bearer ${TOKEN}` } }), envWith(), deps);
    expect(res.status).toBe(426);
  });

  it('forwards a verified socket to the account Durable Object with the identity header', async () => {
    const dir = fakeDirectory();
    const res = await handle(new Request(`${BASE}/v1/directory`, upgrade(`Bearer ${TOKEN}`)), envWith({ DIRECTORY: dir.ns }), deps);
    expect(res.status).toBe(204);
    expect(dir.calls).toHaveLength(1);
    expect(dir.calls[0]?.name).toBe('u-1');
    expect(dir.calls[0]?.path).toBe('/socket');
    const identity = JSON.parse(dir.calls[0]?.headers.get(HDR_IDENTITY) ?? '{}') as ConnectIdentity;
    // PAN-6231: the forwarded identity carries the sha256-hex hash of the verified token, so the DO
    // can detect an in-place token rotation. Computed here independently from the token.
    const tokenHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(TOKEN)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    // PAN-5700: environmentId is null here because the fake account binding records none.
    expect(identity).toEqual({ userId: 'u-1', githubId: 1, deviceId: 'd-1', environmentId: null, plan: 'tester', maxDevices: null, tokenHash });
  });

  it('answers 503 when PUBLIC_BASE_URL is unset, except /healthz', async () => {
    const env = envWith({ PUBLIC_BASE_URL: undefined });
    const res = await handle(new Request(`${BASE}/v1/directory`, upgrade(`Bearer ${TOKEN}`)), env, deps);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not_configured', missing: ['PUBLIC_BASE_URL'] });
    expect(await (await handle(new Request(`${BASE}/healthz`), env, deps)).json()).toMatchObject({ configured: false });
  });

  it('answers 429 when the per-device connect limit is spent', async () => {
    const limiter = { limit: async ({ key }: { key: string }) => ({ success: key !== 'd-1' }) } as unknown as RateLimit;
    const res = await handle(new Request(`${BASE}/v1/directory`, upgrade(`Bearer ${TOKEN}`)), envWith({ CONNECT_LIMIT: limiter }), deps);
    expect(res.status).toBe(429);
  });
});

describe('directory bearer subprotocol (PAN-4829 WI-1)', () => {
  /** An account binding that records every token it was asked to verify. */
  function recordingAccount() {
    const tokens: string[] = [];
    const binding: AccountBinding = {
      verifyDevice: async (token) => {
        tokens.push(token);
        return TESTER;
      },
    };
    return { binding, tokens };
  }

  const withHeaders = (headers: Record<string, string>): RequestInit => ({ headers: { Upgrade: 'websocket', ...headers } });

  it('accepts the device token as the overdeck.bearer subprotocol', async () => {
    const dir = fakeDirectory();
    const acc = recordingAccount();
    const req = new Request(`${BASE}/v1/directory`, withHeaders({ 'Sec-WebSocket-Protocol': `overdeck.bearer.${TOKEN}` }));
    const res = await handle(req, envWith({ DIRECTORY: dir.ns, ACCOUNT: acc.binding }), deps);
    expect(res.status).toBe(204);
    expect(acc.tokens).toEqual([TOKEN]);
    expect(dir.calls).toHaveLength(1);
    const identity = JSON.parse(dir.calls[0]?.headers.get(HDR_IDENTITY) ?? '{}') as ConnectIdentity;
    expect(identity.userId).toBe('u-1');
    // The token never reaches the Durable Object (NFR-4).
    expect([...(dir.calls[0]?.headers.entries() ?? [])].some(([, v]) => v.includes(TOKEN))).toBe(false);
  });

  it('prefers Authorization over the subprotocol', async () => {
    const dir = fakeDirectory();
    const acc = recordingAccount();
    const req = new Request(
      `${BASE}/v1/directory`,
      withHeaders({ Authorization: `Bearer ${TOKEN}`, 'Sec-WebSocket-Protocol': `overdeck.bearer.${OTHER_TOKEN}` }),
    );
    const res = await handle(req, envWith({ DIRECTORY: dir.ns, ACCOUNT: acc.binding }), deps);
    expect(res.status).toBe(204);
    expect(acc.tokens).toEqual([TOKEN]);
  });

  it('refuses a malformed bearer subprotocol with 401', async () => {
    for (const offered of ['overdeck.bearer.odd_short', 'overdeck.bearer.']) {
      const dir = fakeDirectory();
      const acc = recordingAccount();
      const req = new Request(`${BASE}/v1/directory`, withHeaders({ 'Sec-WebSocket-Protocol': offered }));
      const res = await handle(req, envWith({ DIRECTORY: dir.ns, ACCOUNT: acc.binding }), deps);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_token' });
      expect(dir.calls).toHaveLength(0);
      expect(acc.tokens).toEqual([]);
    }
  });

  it('takes the bearer entry from a list', async () => {
    const dir = fakeDirectory();
    const acc = recordingAccount();
    const req = new Request(`${BASE}/v1/directory`, withHeaders({ 'Sec-WebSocket-Protocol': `chat, overdeck.bearer.${TOKEN}` }));
    const res = await handle(req, envWith({ DIRECTORY: dir.ns, ACCOUNT: acc.binding }), deps);
    expect(res.status).toBe(204);
    expect(dir.calls).toHaveLength(1);
    expect(acc.tokens).toEqual([TOKEN]);
  });

  it('directoryToken reads Authorization first, then the first bearer subprotocol entry', () => {
    const headers = (h: Record<string, string>) => new Headers(h);
    expect(directoryToken(headers({ 'Sec-WebSocket-Protocol': `overdeck.bearer.${TOKEN}` }))).toEqual({
      authorization: `Bearer ${TOKEN}`,
      protocol: `overdeck.bearer.${TOKEN}`,
    });
    expect(
      directoryToken(headers({ Authorization: `Bearer ${TOKEN}`, 'Sec-WebSocket-Protocol': `overdeck.bearer.${OTHER_TOKEN}` })),
    ).toEqual({ authorization: `Bearer ${TOKEN}`, protocol: null });
    expect(directoryToken(headers({ 'Sec-WebSocket-Protocol': 'overdeck.bearer.odd_short' }))).toEqual({ authorization: null, protocol: null });
    expect(directoryToken(headers({ 'Sec-WebSocket-Protocol': 'overdeck.bearer.' }))).toEqual({ authorization: null, protocol: null });
    expect(directoryToken(headers({ 'Sec-WebSocket-Protocol': `chat, overdeck.bearer.${TOKEN}` }))).toEqual({
      authorization: `Bearer ${TOKEN}`,
      protocol: `overdeck.bearer.${TOKEN}`,
    });
    expect(directoryToken(headers({}))).toEqual({ authorization: null, protocol: null });
  });
});

describe('verifyIdentity', () => {
  it('maps a thrown account call to 503 account_unavailable', async () => {
    const env = envWith({ ACCOUNT: account(() => Promise.reject(new Error('down'))) });
    expect(await verifyIdentity(env, `Bearer ${TOKEN}`)).toEqual({ ok: false, status: 503, error: 'account_unavailable' });
  });

  it('carries the free plan and its machine limit', async () => {
    const env = envWith({ ACCOUNT: account({ ...TESTER, entitlement: { plan: 'free', maxDevices: 3 } }) });
    expect(await verifyIdentity(env, `Bearer ${TOKEN}`)).toMatchObject({ ok: true, identity: { plan: 'free', maxDevices: 3 } });
  });

  it('reports an account service without an entitlement as outdated', async () => {
    const { entitlement: _omit, ...bare } = TESTER as Extract<AccountVerifyResult, { ok: true }>;
    const env = envWith({ ACCOUNT: account(bare) });
    expect(await verifyIdentity(env, `Bearer ${TOKEN}`)).toEqual({ ok: false, status: 503, error: 'account_service_outdated' });
  });

  it('rejects a malformed bearer', async () => {
    expect(await verifyIdentity(envWith(), 'Bearer odd_short')).toEqual({ ok: false, status: 401, error: 'invalid_token' });
  });
});

describe('parseConfig', () => {
  it('splits STUN_URLS and trims the base URL', () => {
    expect(parseConfig(envWith({ PUBLIC_BASE_URL: 'https://c.test/', STUN_URLS: 'stun:a:1, stun:b:2' }))).toEqual({
      ok: true,
      config: { publicBaseUrl: 'https://c.test', stunUrls: ['stun:a:1', 'stun:b:2'], turn: null },
    });
  });
});

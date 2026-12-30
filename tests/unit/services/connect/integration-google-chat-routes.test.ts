/**
 * PAN-7672 WI-5 and WI-6: the Google Chat routes through `handle()`, with the real connection, route and
 * account state stores behind stub namespaces, and a stub Google.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTEGRATION_BODY_MAX_BYTES } from '../../../../packages/contracts/src/connect.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import type { Env } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { handleIntegrationInternal, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
import { GOOGLE_PERSON_URL, GOOGLE_TOKEN_URL } from '../../../../services/connect/src/integrations/google-chat-api.ts';
import { GOOGLE_CHAT_PAGE_TEXT, GOOGLE_CHAT_TEXT } from '../../../../services/connect/src/integrations/google-chat-routes.ts';
import { GOOGLE_CERTS_URL } from '../../../../services/connect/src/integrations/google-id-token.ts';
import { ownerCookieName } from '../../../../services/connect/src/integrations/install-owner.ts';
import { base64UrlBytes, signingInput } from '../../../../services/connect/src/push/jwt.ts';
import { handle } from '../../../../services/connect/src/routes.ts';
import {
  ACCOUNT_A, ADA, BO, clickEvent, CY, ENV_1, googleChatWorld, jsonAnswer, messageEvent, NOW, type ObjectCall, SENDER_EMAIL, SPACE, sqlShim,
} from './google-chat-harness.ts';

const BASE = 'https://connect.test';
const CODE = ['google', 'code', 'value'].join('-');
const ACCESS_TOKEN = ['google', 'access', 'token'].join('-');
const VERIFIER = '5a'.repeat(32);
const OWNER_COOKIE = `${ownerCookieName('google-chat')}=${VERIFIER}`;

type GoogleAnswer = () => Response | Promise<Response>;

/** Google's signing key, made at run time: a key in a fixture would block the push. */
let signer: CryptoKeyPair;
let jwk: JsonWebKey;
beforeAll(async () => {
  signer = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  jwk = await crypto.subtle.exportKey('jwk', signer.publicKey);
});

async function bearer(claims: Record<string, unknown> = {}): Promise<string> {
  const seconds = NOW / 1000;
  const input = signingInput({ alg: 'RS256', typ: 'JWT', kid: 'k1' }, {
    iss: 'https://accounts.google.com', aud: `${BASE}/i/google-chat/events`, email: SENDER_EMAIL, email_verified: true, iat: seconds, exp: seconds + 3600, ...claims,
  });
  return `Bearer ${input}.${base64UrlBytes(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signer.privateKey, new TextEncoder().encode(input))))}`;
}

function setup(env: Record<string, unknown> = {}, forward: () => Response = () => jsonAnswer({ delivered: true, label: 'Studio' })) {
  const google = {
    calls: [] as Array<{ url: string; init: RequestInit | undefined }>,
    answers: {
      [GOOGLE_CERTS_URL]: () => jsonAnswer({ keys: [{ ...jwk, kid: 'k1', use: 'sig' }] }),
      [GOOGLE_TOKEN_URL]: () => jsonAnswer({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3599 }),
      [GOOGLE_PERSON_URL]: () => jsonAnswer({ resourceName: `people/${ADA}`, etag: 'x', names: [{ displayName: 'Ada <Lovelace>' }] }),
    } as Record<string, GoogleAnswer>,
  };
  const store = new IntegrationAccountStore(sqlShim(new DatabaseSync(':memory:')), { now: () => world.clock.now, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) });
  const world = googleChatWorld({
    env: { ACCOUNT: { redeemConnectCode: async () => ({ ok: true, userId: 'u-1', githubLogin: 'ada' }) }, ...env },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      google.calls.push({ url, init });
      const answer = google.answers[url];
      if (answer === undefined) throw new Error(`unexpected request to ${url}`);
      return answer();
    }) as typeof fetch,
    account: (call: ObjectCall, init: RequestInit) => {
      if (call.path !== '/integration-state') return call.path === '/integration-event' ? forward() : jsonAnswer({ ok: true });
      return handleIntegrationInternal(call.path, new Request(`https://directory${call.path}`, init), {
        env: {} as Env, store, accountDoId: ACCOUNT_A, broadcastChanged: () => {}, machine: () => null, sendToMachine: () => false, rearm: async () => {},
      });
    },
  });
  return {
    ...world,
    google,
    async get(path: string, cookie: string | null = OWNER_COOKIE): Promise<{ status: number; text: string; headers: Headers }> {
      const res = await handle(new Request(`${BASE}${path}`, { headers: cookie === null ? {} : { Cookie: cookie } }), world.env, world.deps);
      return { status: res.status, text: await res.text(), headers: res.headers };
    },
    /** One event from Google; `text` is what the person reads, null when Google shows nothing. */
    async event(body: unknown, authorization?: string | null): Promise<{ status: number; body: unknown; text: string | null }> {
      const auth = authorization === undefined ? await bearer() : authorization;
      const res = await handle(new Request(`${BASE}/i/google-chat/events`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth === null ? {} : { Authorization: auth }) }, body: typeof body === 'string' ? body : JSON.stringify(body),
      }), world.env, world.deps);
      const answer = (await res.json()) as { hostAppDataAction?: { chatDataAction: { createMessageAction: { message: { text: string } } } } };
      return { status: res.status, body: answer, text: answer.hostAppDataAction?.chatDataAction.createMessageAction.message.text ?? null };
    },
    /** The connections that were asked about an event, in order. */
    asked: () => world.objectCalls.filter((call) => call.path === '/event').map((call) => call.name.slice('google-chat:'.length)),
    /** A state as `integration-install-start` leaves it. */
    async freshState(): Promise<string> {
      return `${ACCOUNT_A}.${(await store.createState('google-chat', ENV_1)).nonce}`;
    },
    /** A state whose owner check the test browser has passed. */
    async ownedState(): Promise<string> {
      const { nonce } = await store.createState('google-chat', ENV_1);
      const [nonceHash, browserHash] = [await sha256Hex(nonce), await sha256Hex(VERIFIER)];
      store.beginOwner(nonceHash, browserHash, 'google-chat');
      store.verifyOwner(nonceHash, browserHash, 'google-chat');
      return `${ACCOUNT_A}.${nonce}`;
    },
    connections: () => world.objectCalls.filter((call) => call.path === '/install'),
  };
}

type Setup = ReturnType<typeof setup>;
const callback = (t: Setup, state: string, cookie: string | null = OWNER_COOKIE, query = `code=${CODE}`) => t.get(`/i/google-chat/callback?${query}&state=${state}`, cookie);

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Google sign-in (PAN-7672 WI-5)', () => {
  it('goes from the install link through the owner check to Google and connects the person', async () => {
    const t = setup();
    const state = await t.freshState();
    const install = await t.get(`/i/google-chat/install?state=${state}`, null);
    expect(install.status).toBe(302);
    const check = new URL(install.headers.get('location') ?? '');
    expect(`${check.origin}${check.pathname}`).toBe('https://account.test/auth/connect-install');
    expect(check.searchParams.get('redirect_uri')).toBe(`${BASE}/i/google-chat/owner`);
    const cookie = (install.headers.get('set-cookie') ?? '').split(';')[0]!;

    const owner = await t.get(`/i/google-chat/owner?code=odci_${'34'.repeat(32)}&state=${state}`, cookie);
    const consent = new URL(owner.headers.get('location') ?? '');
    expect(`${consent.origin}${consent.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(consent.searchParams)).toEqual({
      client_id: 'google-client-id', redirect_uri: `${BASE}/i/google-chat/callback`, response_type: 'code',
      scope: 'openid https://www.googleapis.com/auth/userinfo.profile', access_type: 'online', prompt: 'select_account', state,
    });
    expect(t.google.calls).toEqual([]);

    const done = await callback(t, state, cookie);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Connected as Ada &lt;Lovelace&gt;. Mention Overdeck in a Google Chat space, or send it a direct message, to start.');
    expect(done.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(t.connections()).toEqual([{
      name: `google-chat:${ADA}`, path: '/install',
      body: { accountDoId: ACCOUNT_A, environmentId: ENV_1, workspaceId: ADA, workspaceName: 'Ada <Lovelace>', installer: { id: ADA, name: 'Ada <Lovelace>' } },
    }]);
    expect(t.google.calls.map((call) => call.url)).toEqual([GOOGLE_TOKEN_URL, GOOGLE_PERSON_URL]);
    expect(Object.fromEntries(new URLSearchParams(String(t.google.calls[0]?.init?.body)))).toEqual({
      grant_type: 'authorization_code', code: CODE, redirect_uri: `${BASE}/i/google-chat/callback`, client_id: 'google-client-id', client_secret: 'google-client-secret-value',
    });

    // D-4: neither the code nor the token is on the page, in a log line, in storage or in a call to another object.
    const everywhere = [done.text, ...logs, t.stored(), JSON.stringify(t.objectCalls), JSON.stringify(t.accountCalls)].join('\n');
    for (const secret of [CODE, ACCESS_TOKEN, 'google-client-secret-value', state.split('.')[1]!]) expect(everywhere).not.toContain(secret);
  });

  it('stores nothing and asks Google nothing without the right browser or with a spent state', async () => {
    const t = setup();
    for (const cookie of [null, `${ownerCookieName('google-chat')}=${'6b'.repeat(32)}`, `${ownerCookieName('slack')}=${VERIFIER}`]) {
      const state = await t.ownedState();
      const res = await callback(t, state, cookie);
      expect([res.status, res.headers.get('set-cookie')]).toEqual([403, null]);
      // The state is spent, so the right browser cannot use it afterwards either.
      expect((await callback(t, state)).status).toBe(400);
    }
    expect((await callback(t, await t.freshState())).status).toBe(403);
    expect((await callback(t, 'nope')).status).toBe(400);
    expect([t.google.calls, t.connections()]).toEqual([[], []]);

    const used = await t.ownedState();
    expect((await callback(t, used)).status).toBe(200);
    expect((await callback(t, used)).text).toContain('nothing was connected');
    expect(t.connections()).toHaveLength(1);
  });

  it('says that nothing was connected when Google refuses, fails or names nobody', async () => {
    const cases: Array<[string, GoogleAnswer, string]> = [
      [GOOGLE_TOKEN_URL, () => jsonAnswer({ error: 'invalid_grant' }, 400), GOOGLE_CHAT_PAGE_TEXT.expired],
      [GOOGLE_TOKEN_URL, () => jsonAnswer({ error: 'invalid_client' }, 401), GOOGLE_CHAT_PAGE_TEXT.unavailable],
      [GOOGLE_TOKEN_URL, () => jsonAnswer({}), GOOGLE_CHAT_PAGE_TEXT.unavailable],
      [GOOGLE_TOKEN_URL, () => new Response('<html>', { status: 502 }), GOOGLE_CHAT_PAGE_TEXT.unavailable],
      [GOOGLE_PERSON_URL, () => { throw new Error('network'); }, GOOGLE_CHAT_PAGE_TEXT.unavailable],
      [GOOGLE_PERSON_URL, () => jsonAnswer({ error: {} }, 403), GOOGLE_CHAT_PAGE_TEXT.unavailable],
      [GOOGLE_PERSON_URL, () => jsonAnswer({ names: [{ displayName: 'Ada' }] }), GOOGLE_CHAT_PAGE_TEXT.noPerson],
      [GOOGLE_PERSON_URL, () => jsonAnswer({ resourceName: 'people/c1001' }), GOOGLE_CHAT_PAGE_TEXT.noPerson],
    ];
    for (const [url, answer, text] of cases) {
      const t = setup();
      t.google.answers[url] = answer;
      const res = await callback(t, await t.ownedState());
      expect(res.text).toContain(text);
      expect(res.text).toContain('nothing was connected');
      expect(t.connections()).toEqual([]);
    }
  });

  it('gives up after 5 seconds without an answer from Google', async () => {
    for (const url of [GOOGLE_TOKEN_URL, GOOGLE_PERSON_URL]) {
      const t = setup();
      const asked = new Promise<void>((resolve) => { t.google.answers[url] = () => { resolve(); return new Promise<Response>(() => undefined); }; });
      const state = await t.ownedState();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = callback(t, state);
      await asked;
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await pending).text).toContain(GOOGLE_CHAT_PAGE_TEXT.unavailable);
      expect(t.connections()).toEqual([]);
      vi.useRealTimers();
    }
  });

  it('spends the state of a cancelled consent, and names a person without a name', async () => {
    const t = setup();
    const state = await t.ownedState();
    const cancelled = await callback(t, state, OWNER_COOKIE, 'error=access_denied');
    expect([cancelled.status, cancelled.text.includes(GOOGLE_CHAT_PAGE_TEXT.cancelled)]).toEqual([200, true]);
    expect((await callback(t, state)).status).toBe(400);
    expect(t.google.calls).toEqual([]);
    t.google.answers[GOOGLE_PERSON_URL] = () => jsonAnswer({ resourceName: `people/${ADA}` });
    expect((await callback(t, await t.ownedState())).text).toContain('Connected as Google user.');
  });

  it('says so when the connection cannot be stored, and answers 503 without the app\'s values', async () => {
    const t = setup();
    t.intercept.object = () => { throw new Error('unreachable'); };
    const failed = await callback(t, await t.ownedState());
    expect([failed.status, failed.text.includes(GOOGLE_CHAT_PAGE_TEXT.notStored)]).toEqual([502, true]);

    const off = setup({ GOOGLE_CHAT_PROJECT_NUMBER: undefined });
    for (const path of ['install', 'owner', 'callback']) {
      const res = await off.get(`/i/google-chat/${path}?state=x`);
      expect([res.status, JSON.parse(res.text)]).toEqual([503, { error: 'google_chat_not_configured' }]);
    }
  });
});

/** Asserts a 200 with exactly this text, in the one shape Google shows. */
async function says(answer: Promise<{ status: number; body: unknown }>, text: string): Promise<void> {
  expect(await answer).toMatchObject({ status: 200, body: { hostAppDataAction: { chatDataAction: { createMessageAction: { message: { text } } } } } });
}
/** Asserts a 200 that shows nothing. */
async function saysNothing(answer: Promise<{ status: number; body: unknown }>): Promise<void> {
  expect(await answer).toMatchObject({ status: 200, body: {}, text: null });
}
const lifecycle = (payload: 'addedToSpacePayload' | 'removedFromSpacePayload', more: Record<string, unknown> = {}) =>
  ({ chat: { user: { name: `users/${ADA}`, type: 'HUMAN' }, [payload]: { space: { name: `spaces/${SPACE}` }, ...more } } });

describe('POST /i/google-chat/events (PAN-7672 WI-6)', () => {
  it('checks the bearer before it reads the body, and refuses what is not a JSON object', async () => {
    const t = setup();
    let pulled = false;
    const unread = new ReadableStream({ pull(controller) { pulled = true; controller.close(); } }, { highWaterMark: 0 });
    const early = await handle(new Request(`${BASE}/i/google-chat/events`, { method: 'POST', body: unread, duplex: 'half' } as RequestInit), t.env, t.deps);
    expect([early.status, pulled]).toEqual([401, false]);
    for (const auth of [null, 'Bearer x.y.z', await bearer({ aud: 'https://other.test' }), await bearer({ email: 'someone@example.com' })]) {
      expect(await t.event(messageEvent(ADA), auth)).toMatchObject({ status: 401, body: { error: 'bad_token' } });
    }
    for (const body of ['', 'x', '[]', '"x"', 'null']) expect(await t.event(body)).toMatchObject({ status: 400, body: { error: 'bad_json' } });
    expect((await t.event(' '.repeat(INTEGRATION_BODY_MAX_BYTES + 1))).status).toBe(413);
    expect([t.objectCalls, t.accountCalls]).toEqual([[], []]);

    const noKeys = setup();
    noKeys.google.answers[GOOGLE_CERTS_URL] = () => jsonAnswer({}, 500);
    expect((await noKeys.event(messageEvent(ADA))).status).toBe(503);
    expect(noKeys.objectCalls).toEqual([]);
    expect((await setup({ GOOGLE_CHAT_CLIENT_ID: undefined }).event(messageEvent(ADA))).body).toEqual({ error: 'google_chat_not_configured' });
  });

  it('lets an allowed colleague reach the machine of the space, and then by direct message', async () => {
    let delivered = true;
    const t = setup({}, () => jsonAnswer({ delivered, label: 'Studio' }));
    await t.connect(ADA, 'Ada', [BO]);
    await says(t.event(messageEvent(BO)), GOOGLE_CHAT_TEXT.notConnected);
    await says(t.event(messageEvent(BO, { dm: true })), GOOGLE_CHAT_TEXT.notConnected);
    expect(t.envelopes()).toEqual([]);

    await saysNothing(t.event(messageEvent(ADA)));
    await saysNothing(t.event(messageEvent(BO)));
    await saysNothing(t.event(messageEvent(BO, { dm: true })));
    expect(t.envelopes().map((e) => [e['installationId'], e['actorId']])).toEqual([[ADA, ADA], [ADA, BO], [ADA, BO]]);
    delivered = false;
    await says(t.event(messageEvent(BO)), GOOGLE_CHAT_TEXT.offline("Studio (Ada's machine)"));
  });

  it('uses a person\'s own connection first and leaves the space\'s route alone', async () => {
    const t = setup();
    await t.connect(ADA, 'Ada', [BO]);
    await t.connect(BO, 'Bo');
    await t.event(messageEvent(ADA));
    t.objectCalls.length = 0;
    await saysNothing(t.event(messageEvent(BO)));
    expect(t.asked()).toEqual([BO]);
    expect(t.envelopes().at(-1)).toMatchObject({ installationId: BO, actorId: BO });
    expect(await t.route(`space-${SPACE}`)).toBe(ADA);
  });

  it('refuses a stranger by the name of the space\'s person, without formatting characters', async () => {
    const t = setup();
    await t.connect(ADA, '<users/all> *Ada*');
    await says(t.event(messageEvent(CY)), GOOGLE_CHAT_TEXT.notConnected);
    await t.event(messageEvent(ADA));
    await says(t.event(messageEvent(CY)), 'Only people users/all Ada has allowed can use Overdeck here. They can add you in Overdeck Settings.');
    expect(t.envelopes()).toHaveLength(1);
  });

  it('asks only the card\'s connection about a click, and shows nothing for a delivered one', async () => {
    const t = setup();
    await t.connect(ADA, 'Ada', [BO]);
    await t.connect(BO, 'Bo');
    await t.event(messageEvent(ADA));
    t.objectCalls.length = 0;
    await saysNothing(t.event(clickEvent(BO, ADA)));
    await says(t.event(clickEvent(CY, ADA)), GOOGLE_CHAT_TEXT.refused('Ada'));
    await says(t.event(clickEvent(BO, CY)), GOOGLE_CHAT_TEXT.notConnected);
    expect(t.objectCalls.map((call) => [call.name, call.path])).toEqual([ADA, ADA, CY].map((id) => [`google-chat:${id}`, '/event']));
    expect(t.envelopes()).toHaveLength(2);
  });

  it('shows nothing for a repeated or unknown event', async () => {
    const t = setup();
    await t.connect(ADA, 'Ada');
    const event = messageEvent(ADA);
    await t.event(event);
    await saysNothing(t.event(event));
    t.objectCalls.length = 0;
    for (const body of [{}, { chat: {} }, { chat: { appCommandPayload: {} } }]) await saysNothing(t.event(body));
    expect([t.envelopes().length, t.objectCalls]).toEqual([1, []]);
  });

  it('says hello when added, unless a mention added it, and forgets the space when removed', async () => {
    const t = setup();
    await says(t.event(lifecycle('addedToSpacePayload')), GOOGLE_CHAT_TEXT.welcome);
    await saysNothing(t.event(lifecycle('addedToSpacePayload', { interactionAdd: true })));
    const inDirect = { space: { name: `spaces/${SPACE}`, spaceType: 'DIRECT_MESSAGE' } };
    await says(t.event(lifecycle('addedToSpacePayload', inDirect)), GOOGLE_CHAT_TEXT.welcomeDirect);
    await t.connect(ADA, 'Ada', [BO]);
    await t.event(messageEvent(ADA));
    await saysNothing(t.event(lifecycle('removedFromSpacePayload')));
    expect([await t.route(`space-${SPACE}`), t.rows(`google-chat:${ADA}`, 'chat_routes')]).toEqual([null, []]);
    await saysNothing(t.event(lifecycle('removedFromSpacePayload')));
    await says(t.event(messageEvent(BO)), GOOGLE_CHAT_TEXT.notConnected);
  });

  it('tells a space how a real mention looks, and a direct message that it needs none (PAN-8019)', () => {
    expect(GOOGLE_CHAT_TEXT.welcome.split('\n')).toEqual([
      'Hello, this is Overdeck. Mention me with a task to start work on your own machine.',
      'To mention me, type @ and choose Overdeck from the list. A real mention has a light background around the name. A name that is only typed does not reach me.',
    ]);
    expect(GOOGLE_CHAT_TEXT.welcomeDirect).toBe('Hello, this is Overdeck. Write me a task to start work on your own machine. You need no mention here.');
  });

  it('answers 200 with its own text for an offline, full or signed-out machine and for too many requests', async () => {
    const cases: Array<[Response, string]> = [
      [jsonAnswer({ delivered: false, label: 'Studio' }), GOOGLE_CHAT_TEXT.offline('Studio')],
      [jsonAnswer({ error: 'full', label: 'Studio' }, 429), GOOGLE_CHAT_TEXT.full('Studio')],
      [jsonAnswer({ error: 'unknown_machine' }, 404), GOOGLE_CHAT_TEXT.machineGone],
    ];
    for (const [answer, text] of cases) {
      const t = setup({}, () => answer);
      await t.connect(ADA, 'Ada');
      await says(t.event(messageEvent(ADA)), text);
    }
    const keys: string[] = [];
    const limited = setup({ INTEGRATION_LIMIT: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: false }; } } });
    await says(limited.event(messageEvent(ADA)), GOOGLE_CHAT_TEXT.tooMany);
    expect([keys, limited.objectCalls]).toEqual([[`google-chat:${ADA}`], []]);
  });

  it('clears a route whose connection has ended', async () => {
    const t = setup();
    await t.post(`google-chat-route:space-${SPACE}`, '/route-set', { install: ADA });
    await says(t.event(messageEvent(BO)), GOOGLE_CHAT_TEXT.notConnected);
    expect(await t.route(`space-${SPACE}`)).toBeNull();
  });

  it('answers 500 when an object fails, so that Google sends the event again', async () => {
    const failing = setup({}, () => jsonAnswer({}, 500));
    await failing.connect(ADA, 'Ada');
    expect((await failing.event(messageEvent(ADA))).status).toBe(500);
    const t = setup();
    t.intercept.object = () => { throw new Error('unreachable'); };
    expect(await t.event(messageEvent(ADA))).toMatchObject({ status: 500, body: { error: 'internal_error' } });
  });

  it('forwards the rebuilt body, never the tokens in Google\'s', async () => {
    const t = setup();
    await t.connect(ADA, 'Ada');
    const secret = ['system', 'id', 'token'].join('-');
    const event = { ...messageEvent(ADA, { text: 'private words' }), authorizationEventObject: { systemIdToken: secret, userOAuthToken: secret } };
    const authorization = await bearer();
    await t.event(event, authorization);
    expect(t.envelopes()[0]?.['body']).toBe(googleChatForwardBody(event));
    expect(JSON.stringify(t.envelopes())).not.toContain(secret);
    const kept = [t.stored(), JSON.stringify(t.objectCalls), ...logs].join('\n');
    for (const value of [secret, authorization.slice('Bearer '.length)]) expect(kept).not.toContain(value);
    for (const line of logs) expect(line).not.toContain('private words');
    expect(t.stored()).not.toContain('private words');
  });
});

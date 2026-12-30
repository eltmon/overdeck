import { describe, expect, it } from 'vitest';
import type { RoomSnapshot } from '@overdeck/contracts';
import type { AccountBinding, AccountVerifyResult } from '../../../../services/share/src/account.ts';
import { sha256Hex } from '../../../../services/share/src/codes.ts';
import type { Deps, Env, RoomInitBody } from '../../../../services/share/src/env.ts';
import { HDR_HOST_TOKEN_HASH, parseConfig } from '../../../../services/share/src/env.ts';
import { HTML_CSP, invitePageCsp } from '../../../../services/share/src/pages.ts';
import { guardBody, handle, MAX_BODY_BYTES } from '../../../../services/share/src/routes.ts';
import { seal, SESSION_COOKIE } from '../../../../services/share/src/web-auth.ts';

const TEST_BASE_URL = 'https://share.test';
const NOW = 1_700_000_000_000;

/** Deterministic, never-repeating-per-call randomness so successive short codes differ. */
let seq = 0;
const deps: Deps = {
  now: () => NOW,
  fetch: () => Promise.reject(new Error('unexpected outbound fetch')),
  randomBytes: (n) => Uint8Array.from({ length: n }, () => (seq++ * 37) % 252),
};

interface RoomCall {
  name: string;
  path: string;
  method: string;
  headers: Headers;
  body: string;
}

/** A fake ROOMS namespace: one recorded stub per short code, answered by `respond`. */
function fakeRooms(respond: (call: RoomCall) => Response | Promise<Response>) {
  const calls: RoomCall[] = [];
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (input: string, init: RequestInit = {}) => {
        const call: RoomCall = {
          name: id.name,
          path: new URL(input).pathname,
          method: init.method ?? 'GET',
          headers: new Headers(init.headers),
          body: typeof init.body === 'string' ? init.body : '',
        };
        calls.push(call);
        return respond(call);
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, calls };
}

function snapshotFor(init: RoomInitBody): RoomSnapshot {
  return {
    shortCode: init.shortCode,
    scope: init.scope,
    dataOwner: init.dataOwner,
    controllerGithubId: init.dataOwner.githubId,
    hostConnected: false,
    participants: [],
    blocked: [],
  };
}

/** Default DO behavior: init creates, status answers active, nothing else exists. */
function defaultRoom(call: RoomCall): Response {
  if (call.path === '/init') return Response.json(snapshotFor(JSON.parse(call.body) as RoomInitBody), { status: 201 });
  if (call.path === '/status') return Response.json({ status: 'active' });
  return new Response(null, { status: 404 });
}

const DEVICE_TOKEN = 'odd_' + 'a'.repeat(64);
const OWNER_OK: AccountVerifyResult = { ok: true, userId: 'u1', githubId: 42, githubLogin: 'octo', deviceId: 'd1' };

function fakeAccount(result: AccountVerifyResult | Error = OWNER_OK): { binding: AccountBinding; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    binding: {
      verifyDevice: async (token) => {
        calls.push(token);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

/** Fully configured Env. Pass `undefined` for a key to simulate an unset var or secret. */
function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ROOMS: fakeRooms(defaultRoom).ns,
    ACCOUNT: fakeAccount().binding,
    PUBLIC_BASE_URL: TEST_BASE_URL,
    TURN_KEY_ID: 'turn-key-id',
    TURN_KEY_API_TOKEN: 'turn-api-token',
    ...overrides,
  };
}

const seen: Response[] = [];
async function call(method: string, path: string, env: Env = makeEnv(), init: RequestInit = {}): Promise<Response> {
  const res = await handle(new Request(`${TEST_BASE_URL}${path}`, { method, ...init }), env, deps);
  seen.push(res);
  return res;
}

describe('share service route table (PAN-658 share-scaffold)', () => {
  it('GET /healthz reports configured=false and turn=false when PUBLIC_BASE_URL and TURN secrets are unset', async () => {
    const env = makeEnv({ PUBLIC_BASE_URL: undefined, TURN_KEY_ID: undefined, TURN_KEY_API_TOKEN: undefined });
    const res = await call('GET', '/healthz', env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, configured: false, turn: false, web: false });
  });

  it('GET /healthz reports configured=true once PUBLIC_BASE_URL is set', async () => {
    const res = await call('GET', '/healthz', makeEnv({ TURN_KEY_ID: undefined }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, configured: true, turn: false, web: false });
  });

  it('GET /healthz reports turn=true only when both TURN secrets are set', async () => {
    const res = await call('GET', '/healthz');
    expect(await res.json()).toEqual({ ok: true, configured: true, turn: true, web: false });

    const blank = await call('GET', '/healthz', makeEnv({ TURN_KEY_API_TOKEN: '  ' }));
    expect(await blank.json()).toEqual({ ok: true, configured: true, turn: false, web: false });
  });

  it('an unknown path returns 404 not_found', async () => {
    const res = await call('GET', '/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('a wrong method on a known path returns 405 with an Allow header', async () => {
    const res = await call('POST', '/healthz');
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET');
    expect(await res.json()).toEqual({ error: 'method_not_allowed' });
  });

  it('GET /healthz stays 200 when PUBLIC_BASE_URL is missing (it is exempt from the config gate)', async () => {
    const res = await call('GET', '/healthz', makeEnv({ PUBLIC_BASE_URL: '' }));
    expect(res.status).toBe(200);
  });

  it('parseConfig requires only PUBLIC_BASE_URL, strips trailing slashes and leaves TURN optional', () => {
    expect(parseConfig(makeEnv({ PUBLIC_BASE_URL: undefined }))).toEqual({ ok: false, missing: ['PUBLIC_BASE_URL'] });
    expect(parseConfig(makeEnv({ PUBLIC_BASE_URL: 'https://share.test//', TURN_KEY_ID: undefined }))).toEqual({
      ok: true,
      config: { publicBaseUrl: 'https://share.test', turn: null, web: null },
    });
    expect(parseConfig(makeEnv())).toEqual({
      ok: true,
      config: { publicBaseUrl: TEST_BASE_URL, turn: { keyId: 'turn-key-id', apiToken: 'turn-api-token' }, web: null },
    });
  });

  it('the body guard refuses more than 16 KiB with 413 and passes smaller bodies through intact', async () => {
    const big = new Request(`${TEST_BASE_URL}/x`, { method: 'POST', body: 'a'.repeat(MAX_BODY_BYTES + 1) });
    const refused = await guardBody(big);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      seen.push(refused.response);
      expect(refused.response.status).toBe(413);
      expect(await refused.response.json()).toEqual({ error: 'payload_too_large', maxBytes: MAX_BODY_BYTES });
    }

    const small = await guardBody(new Request(`${TEST_BASE_URL}/x`, { method: 'POST', body: 'a'.repeat(MAX_BODY_BYTES) }));
    expect(small.ok).toBe(true);
    if (small.ok) expect((await small.req.text()).length).toBe(MAX_BODY_BYTES);
  });

});

function createBody(scope: unknown = { kind: 'conversation', conversationId: 'c1' }): RequestInit {
  return { headers: { Authorization: `Bearer ${DEVICE_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ scope }) };
}

describe('POST /v1/rooms (PAN-658 share-rooms-http)', () => {
  it('creates a room: 201 with joinUrl, an odh_ host token and the DO snapshot', async () => {
    const rooms = fakeRooms(defaultRoom);
    const account = fakeAccount();
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns, ACCOUNT: account.binding }), createBody());
    expect(res.status).toBe(201);
    const body = (await res.json()) as { shortCode: string; hostToken: string; joinUrl: string; snapshot: RoomSnapshot };
    expect(body.hostToken).toMatch(/^odh_[0-9a-f]{64}$/);
    expect(body.joinUrl).toBe(`${TEST_BASE_URL}/s/${body.shortCode}`);
    expect(body.snapshot.dataOwner).toEqual({ githubId: 42, login: 'octo', avatarUrl: 'https://avatars.githubusercontent.com/u/42' });
    expect(account.calls).toEqual([DEVICE_TOKEN]);

    expect(rooms.calls).toHaveLength(1);
    const init = JSON.parse(rooms.calls[0]?.body ?? '') as RoomInitBody;
    expect(rooms.calls[0]?.name).toBe(body.shortCode);
    expect(rooms.calls[0]?.method).toBe('POST');
    expect(init).toEqual({
      shortCode: body.shortCode,
      scope: { kind: 'conversation', conversationId: 'c1' },
      dataOwner: body.snapshot.dataOwner,
      hostTokenHash: await sha256Hex(body.hostToken),
      createdAt: NOW,
      relay: false,
    });
    expect(rooms.calls[0]?.body).not.toContain(body.hostToken);
  });

  it('passes the relay right of the host to the room, and never to the identity others see (PAN-8155)', async () => {
    const cases: Array<[{ relay: boolean } | undefined, boolean]> = [[{ relay: true }, true], [{ relay: false }, false], [undefined, false]];
    for (const [entitlement, relay] of cases) {
      const rooms = fakeRooms(defaultRoom);
      const account = fakeAccount({ ...OWNER_OK, entitlement } as AccountVerifyResult);
      expect((await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns, ACCOUNT: account.binding }), createBody())).status).toBe(201);
      const init = JSON.parse(rooms.calls[0]?.body ?? '') as RoomInitBody;
      expect(init.relay).toBe(relay);
      expect(Object.keys(init.dataOwner).sort()).toEqual(['avatarUrl', 'githubId', 'login']);
    }
  });

  it('a header without the odd_ prefix is 401 invalid_token and never calls verifyDevice', async () => {
    const account = fakeAccount();
    for (const authorization of ['Bearer odh_' + 'a'.repeat(64), 'Bearer ' + 'a'.repeat(64), `Basic ${DEVICE_TOKEN}`, null]) {
      const init = createBody();
      init.headers = authorization ? { Authorization: authorization } : {};
      const res = await call('POST', '/v1/rooms', makeEnv({ ACCOUNT: account.binding }), init);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_token' });
    }
    expect(account.calls).toEqual([]);
  });

  it('maps account results: grant_expired 403, other errors 401, throw 503, missing login 503', async () => {
    const cases: Array<[AccountVerifyResult | Error, number, string]> = [
      [{ ok: false, error: 'grant_expired' }, 403, 'grant_expired'],
      [{ ok: false, error: 'device_revoked' }, 401, 'device_revoked'],
      [{ ok: false, error: 'account_deleted' }, 401, 'account_deleted'],
      [new Error('binding down'), 503, 'account_unavailable'],
      [{ ok: true, userId: 'u1', githubId: 42, deviceId: 'd1' }, 503, 'account_service_outdated'],
      [{ ok: true, userId: 'u1', githubId: 42, githubLogin: '', deviceId: 'd1' }, 503, 'account_service_outdated'],
    ];
    for (const [result, status, error] of cases) {
      const rooms = fakeRooms(defaultRoom);
      const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns, ACCOUNT: fakeAccount(result).binding }), createBody());
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
      expect(rooms.calls).toEqual([]);
    }
  });

  it('a refused rate limit is 429 rate_limited with Retry-After: 60, keyed by githubId', async () => {
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } as unknown as RateLimit;
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOM_CREATE_LIMIT: limiter }), createBody());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(await res.json()).toEqual({ error: 'rate_limited' });
    expect(keys).toEqual(['42']);
  });

  it('an invalid scope or body is 400 invalid_request', async () => {
    const scopes: unknown[] = [
      null,
      'c1',
      { kind: 'task', conversationId: 'c1' },
      { kind: 'conversation' },
      { kind: 'conversation', conversationId: '' },
      { kind: 'conversation', conversationId: 'x'.repeat(201) },
      { kind: 'conversation', conversationId: 'bad\nid' },
      { kind: 'conversation', conversationId: 'bad\u0085id' },
      { kind: 'conversation', conversationId: 7 },
    ];
    for (const scope of scopes) {
      const res = await call('POST', '/v1/rooms', makeEnv(), createBody(scope));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request' });
    }
    for (const body of ['{', '{}', '[]', 'null']) {
      const res = await call('POST', '/v1/rooms', makeEnv(), { headers: { Authorization: `Bearer ${DEVICE_TOKEN}` }, body });
      expect(res.status).toBe(400);
    }
  });

  it('creates a room for a timelapse scope (PAN-6708)', async () => {
    const rooms = fakeRooms(defaultRoom);
    const scope = { kind: 'timelapse', targetId: 'project:alpha' };
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns }), createBody(scope));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { snapshot: RoomSnapshot };
    expect(body.snapshot.scope).toEqual(scope);
    const workspace = await call('POST', '/v1/rooms', makeEnv({ ROOMS: fakeRooms(defaultRoom).ns }), createBody({ kind: 'timelapse', targetId: 'workspace:ws-1' }));
    expect(workspace.status).toBe(201);
  });

  it('refuses a timelapse target id without a known prefix, with a control character or over 200 characters', async () => {
    const scopes: unknown[] = [
      { kind: 'timelapse', targetId: 'issue:PAN-1' },
      { kind: 'timelapse', targetId: 'alpha' },
      { kind: 'timelapse', targetId: 'project:' },
      { kind: 'timelapse', targetId: 'project:bad\nid' },
      { kind: 'timelapse', targetId: 'workspace:bad\u0085id' },
      { kind: 'timelapse', targetId: `project:${'x'.repeat(193)}` },
      { kind: 'timelapse', conversationId: 'project:alpha' },
      { kind: 'timelapse', targetId: 7 },
    ];
    for (const scope of scopes) {
      const res = await call('POST', '/v1/rooms', makeEnv(), createBody(scope));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request' });
    }
  });

  it('drops extra keys from a timelapse scope', async () => {
    const rooms = fakeRooms(defaultRoom);
    const id = `workspace:${'w'.repeat(190)}`;
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns }), createBody({ kind: 'timelapse', targetId: id, conversationId: 'c1', extra: 1 }));
    expect(res.status).toBe(201);
    expect((JSON.parse(rooms.calls[0]?.body ?? '') as RoomInitBody).scope).toEqual({ kind: 'timelapse', targetId: id });
  });

  it('accepts a 200-character conversation id and drops extra scope keys', async () => {
    const rooms = fakeRooms(defaultRoom);
    const id = 'c'.repeat(200);
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns }), createBody({ kind: 'conversation', conversationId: id, extra: 1 }));
    expect(res.status).toBe(201);
    expect((JSON.parse(rooms.calls[0]?.body ?? '') as RoomInitBody).scope).toEqual({ kind: 'conversation', conversationId: id });
  });

  it('retries with a fresh code when the DO answers 409, then gives up with 503 after 3 retries', async () => {
    let collisions = 1;
    const rooms = fakeRooms((c) => (c.path === '/init' && collisions-- > 0 ? new Response(null, { status: 409 }) : defaultRoom(c)));
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns }), createBody());
    expect(res.status).toBe(201);
    expect(rooms.calls).toHaveLength(2);
    expect(rooms.calls[0]?.name).not.toBe(rooms.calls[1]?.name);
    expect(((await res.json()) as { shortCode: string }).shortCode).toBe(rooms.calls[1]?.name);

    const full = fakeRooms(() => new Response(null, { status: 409 }));
    const exhausted = await call('POST', '/v1/rooms', makeEnv({ ROOMS: full.ns }), createBody());
    expect(exhausted.status).toBe(503);
    expect(await exhausted.json()).toEqual({ error: 'code_space_exhausted' });
    expect(full.calls).toHaveLength(4);
  });

  it('an unexpected DO status is 503 room_unavailable', async () => {
    const rooms = fakeRooms(() => new Response(null, { status: 500 }));
    const res = await call('POST', '/v1/rooms', makeEnv({ ROOMS: rooms.ns }), createBody());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'room_unavailable' });
  });

  it('without PUBLIC_BASE_URL it is 503 not_configured before any identity check', async () => {
    const account = fakeAccount();
    const res = await call('POST', '/v1/rooms', makeEnv({ PUBLIC_BASE_URL: undefined, ACCOUNT: account.binding }), createBody());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not_configured', missing: ['PUBLIC_BASE_URL'] });
    expect(account.calls).toEqual([]);
  });

  it('a body over 16 KiB is 413 before the handler runs', async () => {
    const account = fakeAccount();
    const init = createBody({ kind: 'conversation', conversationId: 'x'.repeat(MAX_BODY_BYTES) });
    const res = await call('POST', '/v1/rooms', makeEnv({ ACCOUNT: account.binding }), init);
    expect(res.status).toBe(413);
    expect(account.calls).toEqual([]);
  });

  it('GET /v1/rooms is 405 with Allow: POST', async () => {
    const res = await call('GET', '/v1/rooms');
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });
});

describe('DELETE /v1/rooms/:code', () => {
  const HOST_TOKEN = 'odh_' + 'b'.repeat(64);

  async function roomsAcceptingHostToken() {
    const hash = await sha256Hex(HOST_TOKEN);
    return fakeRooms((c) => new Response(null, { status: c.path === '/delete' && c.headers.get(HDR_HOST_TOKEN_HASH) === hash ? 204 : 404 }));
  }

  it('the right host token ends the room with 204; the DO receives only the hash', async () => {
    const rooms = await roomsAcceptingHostToken();
    const res = await call('DELETE', '/v1/rooms/bcdf-ghjk', makeEnv({ ROOMS: rooms.ns }), { headers: { Authorization: `Bearer ${HOST_TOKEN}` } });
    expect(res.status).toBe(204);
    expect(rooms.calls).toHaveLength(1);
    expect(rooms.calls[0]).toMatchObject({ name: 'BCDFGHJK', path: '/delete', method: 'POST' });
    expect(rooms.calls[0]?.headers.get(HDR_HOST_TOKEN_HASH)).toBe(await sha256Hex(HOST_TOKEN));
    expect([...(rooms.calls[0]?.headers.values() ?? [])].join(' ')).not.toContain(HOST_TOKEN);
  });

  it('a wrong host token or an unknown code is 404 not_found', async () => {
    const rooms = await roomsAcceptingHostToken();
    const wrong = await call('DELETE', '/v1/rooms/BCDFGHJK', makeEnv({ ROOMS: rooms.ns }), {
      headers: { Authorization: `Bearer odh_${'c'.repeat(64)}` },
    });
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not_found' });

    const malformedCode = await call('DELETE', '/v1/rooms/NOPE', makeEnv({ ROOMS: rooms.ns }), { headers: { Authorization: `Bearer ${HOST_TOKEN}` } });
    expect(malformedCode.status).toBe(404);
    expect(rooms.calls).toHaveLength(1);
  });

  it('a missing or malformed host token is 401 invalid_token without reaching the DO', async () => {
    const rooms = await roomsAcceptingHostToken();
    for (const headers of [{}, { Authorization: `Bearer ${DEVICE_TOKEN}` }, { Authorization: 'Bearer odh_XYZ' }]) {
      const res = await call('DELETE', '/v1/rooms/BCDFGHJK', makeEnv({ ROOMS: rooms.ns }), { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_token' });
    }
    expect(rooms.calls).toEqual([]);
  });
});

describe('GET /s/:code', () => {
  it('an active room returns the localhost-detect invite page with a nonce\'d script and no room data', async () => {
    const rooms = fakeRooms(defaultRoom);
    const res = await call('GET', '/s/bcdf-ghjk', makeEnv({ ROOMS: rooms.ns }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    const text = await res.text();
    const nonce = /<script nonce="([^"]+)">/.exec(text)?.[1];
    expect(nonce).toBeTruthy();
    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toBe(invitePageCsp(nonce as string));
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).toContain('connect-src http://localhost:3011 http://127.0.0.1:3011');
    expect(text).toContain('You were invited to a shared Overdeck session');
    expect(text).toContain('<title>Shared session');
    expect(text).toContain('"BCDFGHJK"');
    expect(text).toContain('href="http://localhost:3011/#/shared/BCDFGHJK"');
    expect(text).toContain('pan up');
    expect(text).toContain('pan join BCDFGHJK');
    expect(text).toContain('npx @overdeck/core join BCDFGHJK');
    expect(text.match(/<script/g)).toHaveLength(1);
    // Still no room data: no host login and no scope.
    expect(text).not.toContain('octo');
    expect(text).not.toContain('conversationId');
    expect(rooms.calls).toEqual([expect.objectContaining({ name: 'BCDFGHJK', path: '/status', method: 'GET' })]);
  });

  it('two invite pages get different nonces', async () => {
    const rooms = fakeRooms(defaultRoom);
    const nonces: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const text = await (await call('GET', '/s/BCDFGHJK', makeEnv({ ROOMS: rooms.ns }))).text();
      nonces.push(/<script nonce="([^"]+)">/.exec(text)?.[1] ?? '');
    }
    expect(nonces[0]).not.toBe('');
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  it('an unknown code returns a 404 page that reveals nothing about the code', async () => {
    const rooms = fakeRooms(() => new Response(null, { status: 404 }));
    const res = await call('GET', '/s/BCDFGHJK', makeEnv({ ROOMS: rooms.ns }));
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    const text = await res.text();
    expect(text).toContain('This share link has ended or does not exist.');
    expect(text).not.toContain('BCDFGHJK');
    expect(text).not.toContain('pan join');
    expect(res.headers.get('Content-Security-Policy')).toBe(HTML_CSP);
    expect(HTML_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    expect(text).not.toContain('<script');
  });

  it('an ended room and a malformed code both return the 404 page; a malformed code never reaches the DO', async () => {
    const ended = fakeRooms(() => Response.json({ status: 'ended' }));
    expect((await call('GET', '/s/BCDFGHJK', makeEnv({ ROOMS: ended.ns }))).status).toBe(404);

    const rooms = fakeRooms(defaultRoom);
    const malformed = await call('GET', '/s/%3Cscript%3E', makeEnv({ ROOMS: rooms.ns }));
    expect(malformed.status).toBe(404);
    expect(await malformed.text()).not.toContain('<script>');
    expect(rooms.calls).toEqual([]);
  });
});

describe('GET /v1/rooms/:code/host and /join (upgrade routes)', () => {
  const upgrade = (authorization: string) => ({ headers: { Upgrade: 'websocket', Authorization: authorization } });
  const HOST_AUTH = `Bearer odh_${'b'.repeat(64)}`;
  const DEVICE_AUTH = `Bearer ${DEVICE_TOKEN}`;

  it('without an Upgrade header both answer 426; with v other than 1 both answer 400 unsupported_protocol', async () => {
    for (const [path, auth] of [['host', HOST_AUTH], ['join', DEVICE_AUTH]] as const) {
      const plain = await call('GET', `/v1/rooms/BCDFGHJK/${path}?v=1`, makeEnv(), { headers: { Authorization: auth } });
      expect(plain.status).toBe(426);
      const wrongVersion = await call('GET', `/v1/rooms/BCDFGHJK/${path}?v=2`, makeEnv(), upgrade(auth));
      expect(wrongVersion.status).toBe(400);
      expect(await wrongVersion.json()).toEqual({ error: 'unsupported_protocol' });
    }
  });

  it('host forwards only the token hash; a non-101 DO reply is 404', async () => {
    const rooms = fakeRooms(() => new Response(null, { status: 404 }));
    const res = await call('GET', '/v1/rooms/bcdf-ghjk/host?v=1', makeEnv({ ROOMS: rooms.ns }), upgrade(HOST_AUTH));
    expect(res.status).toBe(404);
    expect(rooms.calls).toHaveLength(1);
    expect(rooms.calls[0]).toMatchObject({ name: 'BCDFGHJK', path: '/host' });
    expect(rooms.calls[0]?.headers.get(HDR_HOST_TOKEN_HASH)).toBe(await sha256Hex(`odh_${'b'.repeat(64)}`));
    expect(rooms.calls[0]?.headers.get('Authorization')).toBeNull();
  });

  it('host with a malformed token is 401; join with a non-device token is 401 without calling verifyDevice', async () => {
    const rooms = fakeRooms(defaultRoom);
    const account = fakeAccount();
    const env = makeEnv({ ROOMS: rooms.ns, ACCOUNT: account.binding });
    expect((await call('GET', '/v1/rooms/BCDFGHJK/host?v=1', env, upgrade(DEVICE_AUTH))).status).toBe(401);
    expect((await call('GET', '/v1/rooms/BCDFGHJK/join?v=1', env, upgrade(HOST_AUTH))).status).toBe(401);
    expect(account.calls).toEqual([]);
    expect(rooms.calls).toEqual([]);
  });

  it('join forwards the verified identity, never the bearer token', async () => {
    const rooms = fakeRooms(() => new Response(null, { status: 404 }));
    const res = await call('GET', '/v1/rooms/BCDFGHJK/join?v=1', makeEnv({ ROOMS: rooms.ns }), upgrade(DEVICE_AUTH));
    expect(res.status).toBe(404);
    // PAN-5701: the room also gets the device id, for its revocation re-check; it never reaches other participants.
    expect(JSON.parse(rooms.calls[0]?.headers.get('X-Share-Identity') ?? '')).toEqual({
      githubId: 42,
      login: 'octo',
      avatarUrl: 'https://avatars.githubusercontent.com/u/42',
      deviceId: 'd1',
    });
    expect(rooms.calls[0]?.headers.get('Authorization')).toBeNull();
  });
});

describe('GET /s/:code with web join (PAN-4481 share-invite-page-hosted)', () => {
  const webEnv = (overrides: Partial<Env> = {}) => makeEnv({ ACCOUNT_BASE_URL: 'https://account.test', WEB_SESSION_KEY: 'ab'.repeat(32), ...overrides });

  it('adds the hidden web-join section, the viewer script, the hosted CSP and Referrer-Policy: same-origin', async () => {
    const res = await call('GET', '/s/bcdf-ghjk', webEnv());
    expect(res.status).toBe(200);
    const text = await res.text();
    const nonce = /<script nonce="([^"]+)">/.exec(text)?.[1] ?? '';
    expect(nonce).not.toBe('');
    expect(text).toContain('<body data-short-code="BCDFGHJK">');
    expect(text).toContain('<section id="local-join">');
    expect(text).toContain('<section id="web-join" hidden><h2>Join in this browser</h2>');
    expect(text).toContain('<script src="/viewer/viewer.js" defer></script>');
    expect(text.indexOf(`<script nonce="${nonce}">`)).toBeLessThan(text.indexOf('<script src="/viewer/viewer.js"'));
    expect(res.headers.get('Content-Security-Policy')).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'nonce-${nonce}'; ` +
        `connect-src 'self' wss://share.test http://localhost:3011 http://127.0.0.1:3011; ` +
        `img-src https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
  });

  it('without web config the page keeps the local-only CSP, Referrer-Policy: no-referrer and one script', async () => {
    const res = await call('GET', '/s/BCDFGHJK', makeEnv());
    const text = await res.text();
    const nonce = /<script nonce="([^"]+)">/.exec(text)?.[1] ?? '';
    expect(res.headers.get('Content-Security-Policy')).toBe(invitePageCsp(nonce));
    expect(res.headers.get('Content-Security-Policy')).not.toContain('img-src');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(text).toContain('<body>');
    expect(text).not.toContain('id="web-join"');
    expect(text).not.toContain('/viewer/viewer.js');
    expect(text.match(/<script/g)).toHaveLength(1);
  });

  it('the probe script navigates only when no browser join has started, in both modes', async () => {
    for (const env of [makeEnv(), webEnv()]) {
      const text = await (await call('GET', '/s/BCDFGHJK', env)).text();
      expect(text).toContain('document.documentElement.dataset.hostedJoin === "started"');
      expect(text).toContain('Overdeck is running on this computer. You can also open it there.');
      expect(text.indexOf('dataset.hostedJoin')).toBeLessThan(text.indexOf('location.assign('));
    }
  });

  it('the ended page has no script in both modes', async () => {
    for (const env of [makeEnv({ ROOMS: fakeRooms(() => new Response(null, { status: 404 })).ns }), webEnv({ ROOMS: fakeRooms(() => new Response(null, { status: 404 })).ns })]) {
      const res = await call('GET', '/s/BCDFGHJK', env);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('<script');
      expect(res.headers.get('Content-Security-Policy')).toBe(HTML_CSP);
    }
  });
});

describe('GET /viewer/viewer.js (PAN-4481 FR-15)', () => {
  function fakeAssets(respond: (req: Request) => Response) {
    const requests: string[] = [];
    const fetcher = {
      fetch: async (input: Request) => {
        requests.push(input.url);
        return respond(input);
      },
    };
    return { fetcher: fetcher as unknown as Fetcher, requests };
  }

  it('serves the bundle from ASSETS as text/javascript with the security headers', async () => {
    const assets = fakeAssets(() => new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }));
    const res = await call('GET', '/viewer/viewer.js', makeEnv({ ASSETS: assets.fetcher }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).toBe('console.log(1)');
    expect(assets.requests).toEqual([`${TEST_BASE_URL}/viewer/viewer.js`]);
  });

  it('is 404 without an ASSETS binding and when the asset is missing', async () => {
    const none = await call('GET', '/viewer/viewer.js', makeEnv());
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ error: 'not_found' });
    const missing = await call('GET', '/viewer/viewer.js', makeEnv({ ASSETS: fakeAssets(() => new Response('nope', { status: 404 })).fetcher }));
    expect(missing.status).toBe(404);
  });
});

describe('GET /v1/rooms/:code/web-join (PAN-4481 share-web-join-route)', () => {
  const WEB_KEY = 'ab'.repeat(32);
  const webEnv = (overrides: Partial<Env> = {}) => makeEnv({ ACCOUNT_BASE_URL: 'https://account.test', WEB_SESSION_KEY: WEB_KEY, ...overrides });
  const sessionCookie = async (token = DEVICE_TOKEN) => `${SESSION_COOKIE}=${await seal(WEB_KEY, { v: 1, token, iat: NOW }, deps)}`;
  const webUpgrade = (headers: Record<string, string>) => ({ headers: { Upgrade: 'websocket', ...headers } });
  const PATH = '/v1/rooms/BCDFGHJK/web-join?v=1';

  it('answers 426 without an upgrade and 400 for a protocol other than v=1', async () => {
    const cookie = await sessionCookie();
    expect((await call('GET', PATH, webEnv(), { headers: { Origin: TEST_BASE_URL, Cookie: cookie } })).status).toBe(426);
    const v2 = await call('GET', '/v1/rooms/BCDFGHJK/web-join?v=2', webEnv(), webUpgrade({ Origin: TEST_BASE_URL, Cookie: cookie }));
    expect(v2.status).toBe(400);
  });

  it('refuses a missing or foreign Origin with 403 before reading the session', async () => {
    const account = fakeAccount();
    const env = webEnv({ ACCOUNT: account.binding });
    const cookie = await sessionCookie();
    for (const headers of [{ Cookie: cookie }, { Cookie: cookie, Origin: 'https://evil.test' }]) {
      const res = await call('GET', PATH, env, webUpgrade(headers));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden_origin' });
    }
    expect(account.calls).toEqual([]);
  });

  it('is 401 without a cookie, with a tampered cookie and with only a bearer header', async () => {
    const account = fakeAccount();
    const rooms = fakeRooms(defaultRoom);
    const env = webEnv({ ACCOUNT: account.binding, ROOMS: rooms.ns });
    const tampered = (await sessionCookie()).slice(0, -2) + 'zz';
    for (const headers of [{}, { Cookie: tampered }, { Authorization: `Bearer ${DEVICE_TOKEN}` }]) {
      const res = await call('GET', PATH, env, webUpgrade({ Origin: TEST_BASE_URL, ...headers }));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid_token' });
    }
    expect(account.calls).toEqual([]);
    expect(rooms.calls).toEqual([]);
  });

  it('a lapsed grant is 403 grant_expired and an unknown room is 404', async () => {
    const cookie = await sessionCookie();
    const expired = await call('GET', PATH, webEnv({ ACCOUNT: fakeAccount({ ok: false, error: 'grant_expired' }).binding }), webUpgrade({ Origin: TEST_BASE_URL, Cookie: cookie }));
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ error: 'grant_expired' });

    const rooms = fakeRooms(() => new Response(null, { status: 404 }));
    const unknown = await call('GET', PATH, webEnv({ ROOMS: rooms.ns }), webUpgrade({ Origin: TEST_BASE_URL, Cookie: cookie }));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not_found' });
  });

  it('a valid cookie and Origin forward /join with the verified identity, never the cookie', async () => {
    const rooms = fakeRooms(() => new Response(null, { status: 404 }));
    const account = fakeAccount();
    await call('GET', '/v1/rooms/bcdf-ghjk/web-join?v=1', webEnv({ ROOMS: rooms.ns, ACCOUNT: account.binding }), webUpgrade({ Origin: TEST_BASE_URL, Cookie: await sessionCookie() }));
    expect(account.calls).toEqual([DEVICE_TOKEN]);
    expect(rooms.calls).toHaveLength(1);
    expect(rooms.calls[0]).toMatchObject({ name: 'BCDFGHJK', path: '/join' });
    expect(JSON.parse(rooms.calls[0]?.headers.get('X-Share-Identity') ?? '')).toEqual({ githubId: 42, login: 'octo', avatarUrl: 'https://avatars.githubusercontent.com/u/42', deviceId: 'd1' });
    expect(rooms.calls[0]?.headers.get('Cookie')).toBeNull();
  });

  it('without web configuration the route answers 503 not_configured', async () => {
    const res = await call('GET', PATH, makeEnv(), webUpgrade({ Origin: TEST_BASE_URL, Cookie: await sessionCookie() }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not_configured', missing: ['ACCOUNT_BASE_URL', 'WEB_SESSION_KEY'] });
  });
});

describe('security headers', () => {
  it('every response carries Cache-Control: no-store and X-Content-Type-Options: nosniff', () => {
    expect(seen.length).toBeGreaterThanOrEqual(30);
    for (const res of seen) {
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.has('Access-Control-Allow-Origin')).toBe(false);
    }
  });
});

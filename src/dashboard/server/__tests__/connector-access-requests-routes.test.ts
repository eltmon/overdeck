/**
 * PAN-5686 M-4: the connector-facing access-request route and its request gate.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Option } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));

const { emitActivityEntry } = await import('../../../lib/activity-logger.js');
const {
  _resetAccessTokensForTests,
  _settleAccessTokenWritesForTests,
  createAccessToken,
  listActiveRecordsOfKind,
  verifyAccessToken,
} = await import('../../../lib/access-tokens.js');
const { _resetConnectorAccessRequestsForTests, CONNECTOR_ACCESS_REQUEST_TTL_MS, decideConnectorAccessRequest } = await import(
  '../connector-access-requests.js'
);
const { remoteGateRejection } = await import('../remote-request-gate.js');
const {
  handleConnectorAccessRequest,
  handleConnectorAccessRequestDecision,
  handleConnectorAccessRequestList,
} = await import('../routes/connector-access-requests.js');
type ChannelMarker = import('../channel-peer.js').ChannelMarker;

const CONNECTOR_KEY = 'c1'.repeat(32);
const OTHER_KEY = 'c2'.repeat(32);
const REQUEST_ID = 'ab'.repeat(16);
const CLIENT_ID = '33333333-3333-4333-8333-333333333333';
const originalHome = process.env.OVERDECK_HOME;
let home: string;

function marker(remoteKeyHex = CONNECTOR_KEY, requestId = REQUEST_ID): ChannelMarker {
  return { mode: 'connector-request', remoteKeyHex, pairingId: null, requestId, approvalSas: '123 456' };
}

function body(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 1, clientId: CLIENT_ID, name: 'Hermes', platform: 'hermes', scopes: ['read:conversations', 'tell'], ...overrides });
}

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: Record<string, unknown>; cacheControl: string | null }> {
  const web = HttpServerResponse.toWeb(response);
  return { status: response.status, cacheControl: web.headers.get('cache-control'), json: JSON.parse(await web.text()) as Record<string, unknown> };
}

async function post(text = body(), channel: ChannelMarker | null = marker()) {
  return read(await handleConnectorAccessRequest(text, channel));
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5686-access-requests-'));
  process.env.OVERDECK_HOME = home;
  _resetAccessTokensForTests();
  _resetConnectorAccessRequestsForTests();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetConnectorAccessRequestsForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('POST /api/connectors/access-request (PAN-5686 FR-6 to FR-9)', () => {
  it('answers 403 outside a connector-request channel', async () => {
    expect((await post(body(), null)).status).toBe(403);
    expect((await post(body(), { mode: 'link', remoteKeyHex: CONNECTOR_KEY, pairingId: null })).status).toBe(403);
    expect((await post(body(), { mode: 'approval', remoteKeyHex: CONNECTOR_KEY, pairingId: null, requestId: REQUEST_ID, approvalSas: '123 456' })).status).toBe(403);
  });

  it.each<[string, Record<string, unknown> | string]>([
    ['not JSON', 'nope'],
    ['v', { v: 2 }],
    ['clientId', { clientId: 'not-a-uuid' }],
    ['empty name', { name: '   ' }],
    ['long name', { name: 'x'.repeat(65) }],
    ['platform', { platform: 'skynet' }],
    ['scopes not an array', { scopes: 'tell' }],
    ['admin scope', { scopes: ['admin'] }],
    ['forward scope', { scopes: ['forward'] }],
  ])('answers 400 for a bad %s', async (_label, overrides) => {
    const response = await post(typeof overrides === 'string' ? overrides : body(overrides));
    expect(response.status).toBe(400);
    expect(typeof response.json.error).toBe('string');
    expect(response.cacheControl).toBe('no-store');
  });

  it('answers 201 then 202, and never 200 while the request is pending (FR-8)', async () => {
    const first = await post();
    expect(first).toMatchObject({ status: 201, cacheControl: 'no-store', json: { v: 1, status: 'pending', requestId: REQUEST_ID, created: true } });
    for (let poll = 0; poll < 5; poll += 1) {
      const again = await post();
      expect(again).toMatchObject({ status: 202, json: { v: 1, status: 'pending', requestId: REQUEST_ID } });
      expect(again.json.token).toBeUndefined();
    }
    expect(listActiveRecordsOfKind('connector')).toEqual([]);
  });

  it('mints a connector token bound to the channel key once root approves, then forgets the request', async () => {
    await post(body({ scopes: ['tell', 'tell'] }));
    expect(decideConnectorAccessRequest(REQUEST_ID, 'approve')).toBe('ok');

    const approved = await post(body({ name: 'Renamed', scopes: ['operate', 'approve'] }));
    expect(approved.status).toBe(200);
    expect(approved.cacheControl).toBe('no-store');
    expect(approved.json).toMatchObject({ v: 1, status: 'approved', scopes: ['read:state', 'tell'] });
    expect(typeof approved.json.descriptor).toBe('object');
    const verified = verifyAccessToken(approved.json.token as string);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.record).toMatchObject({
      id: approved.json.tokenId,
      kind: 'connector',
      name: 'Hermes',
      connectorKey: CONNECTOR_KEY,
      clientId: CLIENT_ID,
      scopes: ['read:state', 'tell'],
    });

    // The request was forgotten: the same id now starts a new request.
    expect((await post()).status).toBe(201);
  });

  it('revokes an earlier connector with the same clientId when it mints', async () => {
    const earlier = await createAccessToken({ name: 'old', kind: 'connector', scopes: ['read:state'], connectorKey: OTHER_KEY, clientId: CLIENT_ID });
    await post();
    decideConnectorAccessRequest(REQUEST_ID, 'approve');
    const approved = await post();
    expect(approved.status).toBe(200);
    expect(listActiveRecordsOfKind('connector').map((record) => record.id)).toEqual([approved.json.tokenId]);
    expect(listActiveRecordsOfKind('connector').some((record) => record.id === earlier.record.id)).toBe(false);
  });

  it('answers 409 link-key-in-use when an active channel token already holds the key', async () => {
    await createAccessToken({ name: 'bot', kind: 'connector', scopes: ['read:state'], connectorKey: CONNECTOR_KEY, clientId: '44444444-4444-4444-8444-444444444444' });
    await post();
    decideConnectorAccessRequest(REQUEST_ID, 'approve');
    expect(await post()).toMatchObject({ status: 409, json: { code: 'link-key-in-use' } });
  });

  it('answers 403 request-denied after a deny, then starts over', async () => {
    await post();
    decideConnectorAccessRequest(REQUEST_ID, 'deny');
    expect(await post()).toMatchObject({ status: 403, json: { code: 'request-denied' } });
    expect((await post()).status).toBe(201);
  });

  it('answers 409 key-mismatch for the same request id from another key', async () => {
    await post();
    expect(await post(body(), marker(OTHER_KEY))).toMatchObject({ status: 409, json: { code: 'key-mismatch' } });
    decideConnectorAccessRequest(REQUEST_ID, 'approve');
    expect(await post(body(), marker(OTHER_KEY))).toMatchObject({ status: 409, json: { code: 'key-mismatch' } });
    expect(listActiveRecordsOfKind('connector')).toEqual([]);
  });

  it('answers 429 too-many-requests when the store is full', async () => {
    for (let n = 0; n < 5; n += 1) {
      const clientId = `33333333-3333-4333-8333-33333333333${n}`;
      expect((await post(body({ clientId }), marker(CONNECTOR_KEY, n.toString(16).padStart(32, '0')))).status).toBe(201);
    }
    expect(await post(body(), marker(CONNECTOR_KEY, 'ff'.repeat(16)))).toMatchObject({ status: 429, json: { code: 'too-many-requests' } });
  });
});

describe('request gate for connector-request channels (PAN-5686 FR-6)', () => {
  const request = (method: string, path: string, peer?: string) => HttpServerRequest
    .fromWeb(new Request(`http://dashboard.test${path}`, { method }))
    .modify({ remoteAddress: peer ? Option.some(peer) : Option.none() });

  it('admits only the access request and the environment on a connector-request channel', () => {
    expect(remoteGateRejection(request('POST', '/api/connectors/access-request'), marker())).toBeNull();
    expect(remoteGateRejection(request('GET', '/api/environment'), marker())).toBeNull();
    expect(remoteGateRejection(request('GET', '/api/connectors'), marker())).toEqual({ status: 401 });
    expect(remoteGateRejection(request('POST', '/api/connectors/exchange'), marker())).toEqual({ status: 401 });
  });

  it('answers 401 to the access request on a plain socket and on other channel modes', () => {
    expect(remoteGateRejection(request('POST', '/api/connectors/access-request', '127.0.0.1'), null)).toEqual({ status: 401 });
    expect(remoteGateRejection(request('POST', '/api/connectors/access-request'), { mode: 'link', remoteKeyHex: CONNECTOR_KEY, pairingId: null }))
      .toEqual({ status: 401 });
    expect(remoteGateRejection(request('POST', '/api/connectors/access-request'), { mode: 'pairing', remoteKeyHex: CONNECTOR_KEY, pairingId: REQUEST_ID }))
      .toEqual({ status: 401 });
  });
});

describe('operator routes (PAN-5686 FR-10, FR-11)', () => {
  it.each(['device', 'token', 'connector', 'phone', 'machine', null, undefined] as const)('refuses credential kind %s with 403 on all three', async (kind) => {
    await post();
    expect((await read(handleConnectorAccessRequestList(kind))).status).toBe(403);
    expect((await read(handleConnectorAccessRequestDecision(kind, REQUEST_ID, 'approve'))).status).toBe(403);
    expect((await read(handleConnectorAccessRequestDecision(kind, REQUEST_ID, 'deny'))).status).toBe(403);
    // The request is untouched.
    expect((await post()).status).toBe(202);
  });

  it('lets root list a pending request with its code, approve it once, and refuse a second decision', async () => {
    await post();
    const list = await read(handleConnectorAccessRequestList('root-session'));
    expect(list).toMatchObject({ status: 200, cacheControl: 'no-store' });
    expect(list.json.requests).toEqual([
      {
        id: REQUEST_ID,
        name: 'Hermes',
        platform: 'hermes',
        scopes: ['read:state', 'read:conversations', 'tell'],
        code: '123 456',
        createdAt: expect.any(String),
        expiresAt: expect.any(String),
      },
    ]);

    expect(await read(handleConnectorAccessRequestDecision('internal-token', REQUEST_ID, 'approve'))).toMatchObject({ status: 200, json: { ok: true } });
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve'))).status).toBe(409);
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'deny'))).status).toBe(409);
    expect((await read(handleConnectorAccessRequestList('root-session'))).json.requests).toEqual([]);
  });

  it('pins the request to Needs you until the decision replaces its row (PAN-6732)', async () => {
    vi.mocked(emitActivityEntry).mockClear();
    await post();
    handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve');
    const rows = vi.mocked(emitActivityEntry).mock.calls.map(([entry]) => entry);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ audience: 'feed', needsYou: true, message: 'Bot "Hermes" asks to connect' });
    expect(rows[1]).toMatchObject({ id: rows[0]!.id, audience: 'feed', message: 'Approved bot "Hermes" to connect' });
    expect(rows[1]!.needsYou).toBeUndefined();
  });

  it('lets root deny a pending request', async () => {
    await post();
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'deny'))).status).toBe(200);
    expect(await post()).toMatchObject({ status: 403, json: { code: 'request-denied' } });
  });

  it('answers 404 for an unknown, malformed or expired id', async () => {
    expect((await read(handleConnectorAccessRequestDecision('root-session', 'ef'.repeat(16), 'approve'))).status).toBe(404);
    expect((await read(handleConnectorAccessRequestDecision('root-session', 'not-hex', 'deny'))).status).toBe(404);
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID.toUpperCase(), 'deny'))).status).toBe(404);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await post();
      vi.setSystemTime(Date.now() + CONNECTOR_ACCESS_REQUEST_TTL_MS);
      expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve'))).status).toBe(404);
      expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'deny'))).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('approve with scopes (PAN-6218 FR-12)', () => {
  it('mints the scopes root chose, normalized with read:state first', async () => {
    await post();
    const approved = await read(
      handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve', JSON.stringify({ scopes: ['read:conversations', 'tell', 'operate'] })),
    );
    expect(approved).toMatchObject({ status: 200, json: { ok: true } });

    const minted = await post();
    expect(minted).toMatchObject({ status: 200, json: { v: 1, status: 'approved', scopes: ['read:state', 'read:conversations', 'tell', 'operate'] } });
    expect(listActiveRecordsOfKind('connector').map((record) => record.scopes)).toEqual([['read:state', 'read:conversations', 'tell', 'operate']]);
  });

  it('deduplicates and orders the chosen scopes', async () => {
    await post();
    const text = JSON.stringify({ scopes: ['operate', 'tell', 'tell', 'read:state'] });
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve', text))).status).toBe(200);
    expect((await post()).json.scopes).toEqual(['read:state', 'tell', 'operate']);
  });

  it.each(['', '{}'])('mints the requested scopes for an approval body of %j', async (text) => {
    await post();
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve', text))).status).toBe(200);
    expect((await post()).json.scopes).toEqual(['read:state', 'read:conversations', 'tell']);
  });

  it.each<[string, string]>([
    ['admin scope', JSON.stringify({ scopes: ['admin'] })],
    ['forward scope', JSON.stringify({ scopes: ['tell', 'forward'] })],
    ['scopes not an array', JSON.stringify({ scopes: 'tell' })],
    ['body not an object', JSON.stringify(['tell'])],
    ['not JSON', 'nope'],
  ])('answers 400 for a bad %s and leaves the request pending', async (_label, text) => {
    await post();
    const refused = await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'approve', text));
    expect(refused.status).toBe(400);
    expect(typeof refused.json.error).toBe('string');
    expect(refused.cacheControl).toBe('no-store');
    expect((await post()).status).toBe(202);
    expect((await read(handleConnectorAccessRequestList('root-session'))).json.requests).toHaveLength(1);
  });

  it.each(['device', 'token', 'connector', null, undefined] as const)('refuses credential kind %s with 403 before reading the body', async (kind) => {
    await post();
    const text = JSON.stringify({ scopes: ['read:conversations', 'tell', 'operate'] });
    expect((await read(handleConnectorAccessRequestDecision(kind, REQUEST_ID, 'approve', text))).status).toBe(403);
    expect((await read(handleConnectorAccessRequestDecision(kind, REQUEST_ID, 'approve', 'nope'))).status).toBe(403);
    expect((await post()).status).toBe(202);
  });

  it('ignores the body on deny', async () => {
    await post();
    expect((await read(handleConnectorAccessRequestDecision('root-session', REQUEST_ID, 'deny', 'nope'))).status).toBe(200);
    expect(await post()).toMatchObject({ status: 403, json: { code: 'request-denied' } });
  });
});

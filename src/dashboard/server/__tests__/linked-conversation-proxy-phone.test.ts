/**
 * PAN-4887 (PAN-4651 D-4651-17): a paired phone forwards a linked-conversation
 * request as the operator, with its scopes (minus `admin`) as the ceiling, the
 * same way an `odk_` token does; a phone with no usable scopes is refused.
 * The middleware describe below runs the real gate and proxy layers: a
 * machine or connector token in its own channel is still refused as a
 * chained hop.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PHONE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import type { LinkForwardInit } from '../../../lib/anywhere/link-client.js';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import { forwardLinkedConversationRequest, parseLinkedConversationPath } from '../linked-conversation-proxy.js';

const DESK = { id: 'link-desk', environmentId: 'env-desk', label: 'desk', revokedAt: null } as MachineLink;

describe('linked conversation proxy for a paired phone (PAN-4887)', () => {
  it('forwards GET …/messages as operator with the phone scopes as the ceiling', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    await forwardLinkedConversationRequest(
      { method: 'GET', target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/messages')!, query: '', credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: [...PHONE_TOKEN_SCOPES] } },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(forward.mock.calls[0]![1]).toMatchObject({ actor: 'operator', ceiling: [...PHONE_TOKEN_SCOPES] });
  });

  it('forwards a POST …/message with sender agent-pan-1 still as operator, same ceiling, same body bytes', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    const body = Buffer.from('{"message":"hi"}');
    await forwardLinkedConversationRequest(
      {
        method: 'POST',
        target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/message')!,
        query: '',
        contentType: 'application/json',
        body,
        sender: 'agent-pan-1',
        credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: [...PHONE_TOKEN_SCOPES] },
      },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(forward.mock.calls[0]![1]).toMatchObject({ actor: 'operator', ceiling: [...PHONE_TOKEN_SCOPES] });
    expect(forward.mock.calls[0]![1].body).toEqual(body);
  });

  it('forwards a narrower phone with ceiling limited to its own scopes', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    await forwardLinkedConversationRequest(
      { method: 'GET', target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/messages')!, query: '', credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: ['read:conversations'] } },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(forward.mock.calls[0]![1]).toMatchObject({ actor: 'operator', ceiling: ['read:conversations'] });
  });

  it('answers 403 insufficient_scope for a phone with no usable scopes, and never calls forward', async () => {
    const forward = vi.fn(async (_env: string, _init: LinkForwardInit) => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    const response = await forwardLinkedConversationRequest(
      { method: 'GET', target: parseLinkedConversationPath('/api/conversations/@desk/conv-a/messages')!, query: '', credential: { kind: 'phone', tokenId: 'p1', clientId: 'c1', phoneKey: 'aa'.repeat(32), scopes: [] } },
      { getLink: async () => DESK, forward, dropLinkedRow: vi.fn() },
    );
    expect(response.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  });
});

vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));

const mocks = vi.hoisted(() => ({
  channelOfRequest: vi.fn(),
  getLink: vi.fn(async (idOrEnvOrLabel: string) => (idOrEnvOrLabel === 'desk' || idOrEnvOrLabel === 'env-desk' ? DESK : null)),
  linkForward: vi.fn(async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') })),
}));
vi.mock('../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../channel-peer.js')>()),
  channelOfRequest: mocks.channelOfRequest,
}));
vi.mock('../../../lib/anywhere/link-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/anywhere/link-store.js')>()),
  getLink: mocks.getLink,
}));
vi.mock('../../../lib/anywhere/link-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/anywhere/link-client.js')>()),
  linkForward: mocks.linkForward,
}));

const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { linkedConversationProxyLayer: mockedProxyLayer } = await import('../linked-conversation-proxy.js');
const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../lib/internal-token.js');

describe('linked conversation proxy middleware admits a phone channel caller (PAN-4887)', () => {
  const PHONE_KEY = 'a1'.repeat(32);
  const NARROW_PHONE_KEY = 'b1'.repeat(32);
  const MACHINE_KEY = 'd2'.repeat(32);
  const CONNECTOR_KEY = 'e3'.repeat(32);
  const originalHome = process.env.OVERDECK_HOME;
  const originalInternalToken = process.env.OVERDECK_INTERNAL_TOKEN;
  let home: string;

  const fallthrough = HttpRouter.add('POST', '/api/conversations/:name/message', Effect.succeed(HttpServerResponse.text('local route', { status: 299 })));
  const layer = Layer.mergeAll(remoteRequestGateLayer, mockedProxyLayer, fallthrough) as Layer.Layer<never, never, never>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-4887-proxy-phone-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'proxy-phone-internal';
    _resetInternalTokenCacheForTests();
    _resetAccessTokensForTests();
    mocks.channelOfRequest.mockReset();
    mocks.linkForward.mockClear();
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    _resetInternalTokenCacheForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    if (originalInternalToken === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN;
    else process.env.OVERDECK_INTERNAL_TOKEN = originalInternalToken;
    await rm(home, { recursive: true, force: true });
  });

  async function send(token: string, remoteKeyHex: string, path: string, method: string, body?: string) {
    mocks.channelOfRequest.mockReturnValue({ mode: 'link', remoteKeyHex, pairingId: null });
    const request = HttpServerRequest.fromWeb(new Request(`http://link.invalid${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body } : {}),
    }));
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(layer),
      (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    )));
    const raw = response as { status: number; body: { body?: Uint8Array } };
    const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return { status: raw.status, json };
  }

  it('ac1: a phone token GETs a linked conversation and linkForward receives the owner path, operator and the phone ceiling', async () => {
    const { token } = await createAccessToken({ name: 'phone:pixel', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES], phoneKey: PHONE_KEY, clientId: '44444444-4444-4444-8444-444444444444' });
    const result = await send(token, PHONE_KEY, '/api/conversations/@desk/conv-a/messages?limit=75', 'GET');
    expect(result.status).toBe(200);
    expect(mocks.linkForward).toHaveBeenCalledWith('env-desk', expect.objectContaining({ path: '/api/conversations/conv-a/messages?limit=75', actor: 'operator', ceiling: [...PHONE_TOKEN_SCOPES] }));
  });

  it('ac2: the same phone POSTs a message with no Origin and linkForward receives that body and the phone ceiling', async () => {
    const { token } = await createAccessToken({ name: 'phone:pixel', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES], phoneKey: PHONE_KEY, clientId: '44444444-4444-4444-8444-444444444444' });
    const result = await send(token, PHONE_KEY, '/api/conversations/@desk/conv-a/message', 'POST', '{"message":"hi"}');
    expect(result.status).toBe(200);
    expect(mocks.linkForward).toHaveBeenCalledWith('env-desk', expect.objectContaining({ method: 'POST', actor: 'operator', ceiling: [...PHONE_TOKEN_SCOPES] }));
    expect(mocks.linkForward.mock.calls[0]![1].body.toString()).toBe('{"message":"hi"}');
  });

  it('ac3: a phone holding only read:conversations is rejected by the gate with 403, and linkForward is never called', async () => {
    const { token } = await createAccessToken({ name: 'phone:narrow', kind: 'phone', scopes: ['read:conversations'], phoneKey: NARROW_PHONE_KEY, clientId: '66666666-6666-4666-8666-666666666666' });
    const result = await send(token, NARROW_PHONE_KEY, '/api/conversations/@desk/conv-a/message', 'POST', '{"message":"hi"}');
    expect(result.status).toBe(403);
    expect(mocks.linkForward).not.toHaveBeenCalled();
  });

  it('ac4: a machine token in its channel is refused 403 no-chained-hops, and linkForward is never called', async () => {
    const { token } = await createAccessToken({ name: 'machine:desk', kind: 'machine', scopes: ['read:conversations'], machineKey: MACHINE_KEY, environmentId: 'env-desk', access: 'operator' });
    const result = await send(token, MACHINE_KEY, '/api/conversations/@desk/conv-a/messages', 'GET');
    expect(result).toEqual({ status: 403, json: { code: 'no-chained-hops', error: 'a linked machine cannot reach a third machine through this one' } });
    expect(mocks.linkForward).not.toHaveBeenCalled();
  });

  it('ac4: a connector token in its channel is refused 403 no-chained-hops, and linkForward is never called', async () => {
    const { token } = await createAccessToken({ name: 'connector:bot', kind: 'connector', scopes: ['read:conversations'], connectorKey: CONNECTOR_KEY, clientId: '55555555-5555-4555-8555-555555555555' });
    const result = await send(token, CONNECTOR_KEY, '/api/conversations/@desk/conv-a/messages', 'GET');
    expect(result).toEqual({ status: 403, json: { code: 'no-chained-hops', error: 'a linked machine cannot reach a third machine through this one' } });
    expect(mocks.linkForward).not.toHaveBeenCalled();
  });
});

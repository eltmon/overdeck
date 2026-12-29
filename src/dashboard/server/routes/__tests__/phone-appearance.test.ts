/** PAN-7975 WI-2: GET /api/phones/self/appearance gives a paired phone the theme id and nothing else. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({ theme: 'kiln', load: vi.fn() }));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  loadConfigNoMigration: config.load,
}));

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, PHONE_TOKEN_SCOPES, revokeAccessToken } from '../../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import type { ChannelMarker } from '../../channel-peer.js';
import { remoteGateRejection } from '../../remote-request-gate.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { phonesRouteLayer } from '../phones.js';

const PATH = '/api/phones/self/appearance';
const KEY = 'a1'.repeat(32);
const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: KEY, pairingId: null };
const saved = { home: process.env.OVERDECK_HOME, token: process.env.OVERDECK_INTERNAL_TOKEN };
let home: string;
let phone: Awaited<ReturnType<typeof createAccessToken>>;

/** A request as the channel listener hands it over: the marker is on its socket. */
function request(headers: Record<string, string>, { method = 'GET', path = PATH, channel = LINK as ChannelMarker | null } = {}) {
  const source = new Request(`http://dashboard.test${path}`, { method, headers });
  if (channel) Object.assign(source, { socket: { [Symbol.for('overdeck.anywhere.channelSocket')]: true, channel } });
  return HttpServerRequest.fromWeb(source).modify({ remoteAddress: Option.none() });
}

async function answer(req: HttpServerRequest.HttpServerRequest): Promise<Response> {
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(phonesRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req)),
  ) as Effect.Effect<HttpServerResponse.HttpServerResponse>);
  return HttpServerResponse.toWeb(response);
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-7975-appearance-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'appearance-internal-token';
  _resetInternalTokenCacheForTests();
  _resetAccessTokensForTests();
  config.load.mockReset().mockImplementation(async () => ({
    config: { ui: { theme: config.theme, openInEditorCommand: 'secret-editor', colorTheme: { light: 'x', dark: 'y' } }, apiKeys: { openai: 'sk-secret' } },
  }));
  phone = await createAccessToken({ name: 'iris', scopes: [...PHONE_TOKEN_SCOPES], kind: 'phone', phoneKey: KEY, clientId: '11111111-1111-4111-8111-111111111111', pushKey: 'c3'.repeat(32) });
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  for (const [name, value] of [['OVERDECK_HOME', saved.home], ['OVERDECK_INTERNAL_TOKEN', saved.token]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetInternalTokenCacheForTests();
  await rm(home, { recursive: true, force: true });
});

describe('GET /api/phones/self/appearance', () => {
  it('ac1: a paired phone passes the gate and gets one field, the resolved theme, not to be stored', async () => {
    const req = request(bearer(phone.token));
    expect(remoteGateRejection(req)).toBeNull();
    const response = await answer(req);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ theme: 'kiln' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('ac1: a revoked, unknown or missing token, and a phone token outside of its own channel, get no theme', async () => {
    const other: ChannelMarker = { ...LINK, remoteKeyHex: 'b2'.repeat(32) };
    const refused = [
      request(bearer('odk_unknown')),
      request({}),
      request(bearer(phone.token), { channel: other }),
      request(bearer(phone.token), { channel: null }),
    ];
    await revokeAccessToken(phone.record.id);
    refused.push(request(bearer(phone.token)));
    for (const req of refused) {
      expect(remoteGateRejection(req)?.status).toBe(401);
      const response = await answer(req);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('kiln');
    }
    expect(config.load).not.toHaveBeenCalled();
  });

  it('ac1: a caller that is not a phone gets no theme, not even with the internal token', async () => {
    const machine = await createAccessToken({ name: 'machine:laptop', kind: 'machine', scopes: ['read:state'], machineKey: KEY, environmentId: 'env-laptop', access: 'operator' });
    for (const req of [request(bearer(machine.token)), request({ [INTERNAL_TOKEN_HEADER]: 'appearance-internal-token' }, { channel: null })]) {
      const response = await answer(req);
      expect(response.status).toBe(403);
      expect(Object.keys(await response.json() as object)).toEqual(['error']);
    }
    expect(config.load).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('ac2: %s is refused by the gate and has no route', async (method) => {
    const req = request(bearer(phone.token), { method });
    expect(remoteGateRejection(req)).toEqual({ status: 403, missingScope: 'admin' });
    await expect(answer(req)).rejects.toThrow();
  });

  it('ac2: needs read:state only, and the phone still cannot read or write the settings', () => {
    expect(requiredScopeFor('GET', PATH)).toBe('read:state');
    for (const [method, path] of [['GET', '/api/settings'], ['PUT', '/api/settings'], ['PUT', '/api/settings/design-language']]) {
      expect(remoteGateRejection(request(bearer(phone.token), { method, path }))).toEqual({ status: 403, missingScope: 'admin' });
    }
  });
});

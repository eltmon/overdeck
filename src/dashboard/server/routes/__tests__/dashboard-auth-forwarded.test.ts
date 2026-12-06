/**
 * The managed Traefik (how a browser on overdeck.localhost reaches the
 * dashboard) is the only Docker peer trusted without a credential (PAN-5697),
 * and only when its rightmost X-Forwarded-For entry is local (PAN-4299).
 * Covers the session mint gate and the remote request gate. The Traefik
 * identity Docker would report is pinned per test.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../../lib/remote-access/config.js';
import { _setManagedTraefikIdentityForTests, type ManagedTraefikIdentity } from '../../managed-traefik-identity.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader, isLoopbackPeer, rejectUnauthorizedDashboardSessionMintRequest } from '../dashboard-auth.js';
import { _setAgentIsolationEnabledForTests } from '../../../../lib/agent-isolation/config.js';
import { remoteRequestGateLayer } from '../../remote-request-gate.js';

/** overdeck-traefik's address on the bridge it reaches the host from. */
const BRIDGE_PEER = '172.18.0.2';
/** Another container on that same bridge — a workspace dev stack. */
const OTHER_CONTAINER = '172.18.0.9';
const TRAEFIK: ManagedTraefikIdentity = { addresses: new Set([BRIDGE_PEER]), gateways: new Set(['172.18.0.1']) };
const originalHome = process.env.OVERDECK_HOME;
let home: string;

function makeRequest(method: string, path: string, opts: { peer?: string; headers?: Record<string, string> } = {}) {
  return HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, { method, headers: opts.headers }))
    .modify({ remoteAddress: opts.peer ? Option.some(opts.peer) : Option.none() });
}

const app = Layer.mergeAll(remoteRequestGateLayer, HttpRouter.add('*', '*', Effect.succeed(HttpServerResponse.text('reached'))));

async function gateStatus(path: string, opts: { peer?: string; headers?: Record<string, string> }) {
  const request = makeRequest('GET', path, opts);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  return (response as { status: number }).status;
}

function mint(peer: string, headers: Record<string, string> = {}) {
  return rejectUnauthorizedDashboardSessionMintRequest(makeRequest('POST', '/api/dashboard/session', { peer, headers }));
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-4299-forwarded-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'forwarded-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  invalidateRemoteAccessConfig();
  _setManagedTraefikIdentityForTests(TRAEFIK);
  // These cases cover Traefik trust as it stands with agent isolation off; PAN-5754 below covers it on.
  _setAgentIsolationEnabledForTests(false);
});

afterEach(async () => {
  _setManagedTraefikIdentityForTests(undefined);
  _setAgentIsolationEnabledForTests(null);
  invalidateRemoteAccessConfig();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('session mint from a Docker-bridge peer — PAN-4299', () => {
  it('401s when the forwarded client is a LAN address', () => {
    const rejected = mint(BRIDGE_PEER, { 'x-forwarded-for': '192.168.1.50' });
    expect(rejected).not.toBeNull();
    expect((rejected as unknown as { status: number }).status).toBe(401);
  });

  it('401s a spoofed loopback prefix in front of a LAN client', () => {
    expect(mint(BRIDGE_PEER, { 'x-forwarded-for': '127.0.0.1, 192.168.1.50' })).not.toBeNull();
  });

  it('mints when the forwarded client is the bridge gateway', () => {
    expect(mint(BRIDGE_PEER, { 'x-forwarded-for': '172.18.0.1' })).toBeNull();
  });

  it('401s Traefik with no X-Forwarded-For, which Traefik always sets', () => {
    expect((mint(BRIDGE_PEER) as unknown as { status: number }).status).toBe(401);
  });

  it('judges a literal 127.0.0.1 peer by the client it forwards for, not by the Traefik rule (PAN-6231)', async () => {
    await writeFile(join(home, 'config.yaml'), 'dashboard:\n  require_token_mint: false\n', 'utf8');
    invalidateRemoteAccessConfig();
    expect((mint('127.0.0.1', { 'x-forwarded-for': '192.168.1.50' }) as unknown as { status: number }).status).toBe(401);
    expect(mint('127.0.0.1', { 'x-forwarded-for': '172.18.0.1' })).not.toBeNull();
    expect(mint('127.0.0.1')).toBeNull();
  });
});

describe('a loopback peer that forwards for a client — PAN-6231', () => {
  const LOOPBACK_PEERS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
  const status = (rejected: unknown) => (rejected as { status: number } | null)?.status ?? null;

  beforeEach(async () => {
    await writeFile(join(home, 'config.yaml'), 'dashboard:\n  require_token_mint: false\n', 'utf8');
    invalidateRemoteAccessConfig();
  });

  it('401s a forwarded client that is not on this machine, with require_token_mint off', async () => {
    for (const peer of LOOPBACK_PEERS) {
      expect(status(mint(peer, { 'x-forwarded-for': '192.0.2.10' })), peer).toBe(401);
      expect(await gateStatus('/api/issues', { peer, headers: { 'x-forwarded-for': '192.0.2.10' } }), peer).toBe(401);
    }
    expect(status(mint('127.0.0.1', { 'x-forwarded-for': '2001:db8::7' }))).toBe(401);
  });

  it('mints when the forwarded client is a loopback address', async () => {
    for (const client of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) {
      expect(mint('127.0.0.1', { 'x-forwarded-for': client }), client).toBeNull();
      expect(await gateStatus('/api/issues', { peer: '127.0.0.1', headers: { 'x-forwarded-for': client } }), client).toBe(200);
    }
  });

  it('reads only the last entry, the client the nearest proxy accepted', async () => {
    expect(mint('127.0.0.1', { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' })).toBeNull();
    expect(status(mint('127.0.0.1', { 'x-forwarded-for': '127.0.0.1, 192.0.2.10' }))).toBe(401);
    expect(await gateStatus('/api/issues', { peer: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' } })).toBe(200);
    expect(await gateStatus('/api/issues', { peer: '127.0.0.1', headers: { 'x-forwarded-for': '127.0.0.1, 192.0.2.10' } })).toBe(401);
  });

  it('401s a last entry that is not an IP address', () => {
    for (const value of ['127.0.0.1,', 'localhost', '127.0.0.1:5173', '127.0.0.1.example', 'unknown']) {
      expect(status(mint('127.0.0.1', { 'x-forwarded-for': value })), value).toBe(401);
    }
  });

  it('still mints with no forwarding header, or with one that names no client', async () => {
    for (const peer of LOOPBACK_PEERS) expect(mint(peer), peer).toBeNull();
    expect(mint('127.0.0.1', { 'x-forwarded-host': 'box.example' })).toBeNull();
    expect(mint('127.0.0.1', { forwarded: 'for=192.0.2.10' })).toBeNull();
    expect(await gateStatus('/api/issues', { peer: '127.0.0.1' })).toBe(200);
  });

  it('still passes a forwarded client that holds a credential', async () => {
    const headers = { 'x-forwarded-for': '192.0.2.10', 'x-overdeck-internal-token': 'forwarded-internal-token' };
    expect(await gateStatus('/api/issues', { peer: '127.0.0.1', headers })).toBe(200);
    expect(mint('127.0.0.1', headers)).toBeNull();
  });

  it('still counts the peer itself as loopback', () => {
    expect(isLoopbackPeer(makeRequest('GET', '/', { peer: '127.0.0.1', headers: { 'x-forwarded-for': '192.0.2.10' } }))).toBe(true);
  });

  it('401s the same client with require_token_mint on', async () => {
    await writeFile(join(home, 'config.yaml'), 'dashboard:\n  require_token_mint: true\n', 'utf8');
    invalidateRemoteAccessConfig();
    expect(status(mint('127.0.0.1', { 'x-forwarded-for': '192.0.2.10' }))).toBe(401);
    expect(status(mint('127.0.0.1', { 'x-forwarded-for': '203.0.113.5, 127.0.0.1' }))).toBe(401);
  });
});

describe('a Docker container other than the managed Traefik — PAN-5697', () => {
  it('401s an uncredentialed request with no forwarding header', async () => {
    expect(await gateStatus('/api/issues', { peer: OTHER_CONTAINER })).toBe(401);
    expect((mint(OTHER_CONTAINER) as unknown as { status: number }).status).toBe(401);
  });

  it('401s an uncredentialed request that forges a local X-Forwarded-For', async () => {
    for (const client of ['172.18.0.1', '127.0.0.1']) {
      expect(await gateStatus('/api/issues', { peer: OTHER_CONTAINER, headers: { 'x-forwarded-for': client } })).toBe(401);
      expect((mint(OTHER_CONTAINER, { 'x-forwarded-for': client }) as unknown as { status: number }).status).toBe(401);
    }
  });

  it('401s a container that goes through Traefik (forwarded client is its own bridge IP)', async () => {
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': OTHER_CONTAINER } })).toBe(401);
    expect((mint(BRIDGE_PEER, { 'x-forwarded-for': OTHER_CONTAINER }) as unknown as { status: number }).status).toBe(401);
  });

  it('still passes it with a credential', async () => {
    expect(await gateStatus('/api/issues', { peer: OTHER_CONTAINER, headers: { 'x-overdeck-internal-token': 'forwarded-internal-token' } })).toBe(200);
  });

  it('401s even the Traefik address when Docker cannot be read', async () => {
    _setManagedTraefikIdentityForTests(null);
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': '172.18.0.1' } })).toBe(401);
  });

  it('the gate refreshes a cold identity before judging, so overdeck.localhost still bootstraps', async () => {
    _setManagedTraefikIdentityForTests(undefined, { fetch: () => Promise.resolve(TRAEFIK) });
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': '172.18.0.1' } })).toBe(200);
    expect(mint(BRIDGE_PEER, { 'x-forwarded-for': '172.18.0.1' })).toBeNull();
  });
});

describe('remote request gate from a Docker-bridge peer — PAN-4299', () => {
  it('401s an uncredentialed request whose forwarded client is a LAN address', async () => {
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': '192.168.1.50' } })).toBe(401);
  });

  it('passes an uncredentialed request whose forwarded client is the bridge gateway', async () => {
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': '172.18.0.1' } })).toBe(200);
  });
});

describe('require_token_mint never locks out a local browser — PAN-5344', () => {
  beforeEach(async () => {
    await writeFile(join(home, 'config.yaml'), 'dashboard:\n  require_token_mint: true\n', 'utf8');
    invalidateRemoteAccessConfig();
  });

  it('mints for a browser on localhost (loopback peer, no forwarding header)', () => {
    expect(mint('127.0.0.1')).toBeNull();
    expect(mint('::1')).toBeNull();
  });

  it('mints for a browser on overdeck.localhost (bridge peer, local forwarded client)', () => {
    expect(mint(BRIDGE_PEER, { 'x-forwarded-for': '172.18.0.1' })).toBeNull();
    expect(mint(BRIDGE_PEER, { 'x-forwarded-for': '127.0.0.1' })).toBeNull();
  });

  it('401s a host-local proxy: loopback peer carrying a forwarding header', () => {
    expect((mint('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }) as unknown as { status: number }).status).toBe(401);
    expect((mint('127.0.0.1', { 'x-forwarded-for': '127.0.0.1' }) as unknown as { status: number }).status).toBe(401);
    expect((mint('127.0.0.1', { 'x-forwarded-host': 'box.tailnet.ts.net' }) as unknown as { status: number }).status).toBe(401);
  });

  it('401s a bridge peer whose forwarded client is a LAN address or a spoofed prefix', () => {
    expect((mint(BRIDGE_PEER, { 'x-forwarded-for': '192.168.1.50' }) as unknown as { status: number }).status).toBe(401);
    expect((mint(BRIDGE_PEER, { 'x-forwarded-for': '127.0.0.1, 192.168.1.50' }) as unknown as { status: number }).status).toBe(401);
  });

  it('401s a Tailscale Funnel request from a loopback peer', () => {
    expect((mint('127.0.0.1', { 'tailscale-funnel-request': '?1' }) as unknown as { status: number }).status).toBe(401);
  });

  it('the gate agrees with the mint for every shape', async () => {
    expect(await gateStatus('/api/issues', { peer: '127.0.0.1' })).toBe(200);
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': '172.18.0.1' } })).toBe(200);
    expect(await gateStatus('/api/issues', { peer: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.9' } })).toBe(401);
    expect(await gateStatus('/api/issues', { peer: BRIDGE_PEER, headers: { 'x-forwarded-for': '192.168.1.50' } })).toBe(401);
  });
});

describe('agent isolation withholds uncredentialed Traefik trust — PAN-5754 D-11', () => {
  const local = { 'x-forwarded-for': '172.18.0.1' };

  it('401s an uncredentialed Traefik-forwarded mint with code isolation-sign-in while isolation is on', async () => {
    _setAgentIsolationEnabledForTests(true);
    const rejected = mint(BRIDGE_PEER, local) as unknown as { status: number; body: { body?: Uint8Array } } | null;
    expect(rejected?.status).toBe(401);
    const body = JSON.parse(new TextDecoder().decode(rejected!.body.body)) as { code?: string; error?: string };
    expect(body.code).toBe('isolation-sign-in');
    expect(body.error).toContain('#overdeck_token=');
    expect(await gateStatus('/api/agents', { peer: BRIDGE_PEER, headers: local })).toBe(401);
  });

  it('mints as before with isolation off', () => {
    _setAgentIsolationEnabledForTests(false);
    expect(mint(BRIDGE_PEER, local)).toBeNull();
  });

  it('still authorizes a browser that holds the overdeck_session cookie through Traefik', async () => {
    _setAgentIsolationEnabledForTests(true);
    const cookie = dashboardSessionCookieHeader().split(';')[0]!;
    expect(await gateStatus('/api/agents', { peer: BRIDGE_PEER, headers: { ...local, cookie } })).toBe(200);
  });

  it('leaves a literal loopback browser unaffected', async () => {
    _setAgentIsolationEnabledForTests(true);
    expect(mint('127.0.0.1')).toBeNull();
  });
});

describe('a request carrying an agent token is judged by that token — PAN-5754', () => {
  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
  });

  it('is never a trusted local caller, even from loopback', async () => {
    _resetAccessTokensForTests();
    const { token } = await createAccessToken({ name: 'agent:work:agent-pan-1', scopes: ['tell'], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
    expect(isLoopbackPeer(makeRequest('GET', '/api/agents', { peer: '127.0.0.1' }))).toBe(true);
    expect(isLoopbackPeer(makeRequest('GET', '/api/agents', { peer: '127.0.0.1', headers: { authorization: `Bearer ${token}` } }))).toBe(false);
  });
});

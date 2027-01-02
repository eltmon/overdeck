/**
 * PAN-3762 W10.1: the remote request gate. A non-loopback peer without a
 * credential gets 401 on every gated surface except the allowlist; a device
 * credential or a loopback peer passes; `dashboard.require_token_mint` turns a
 * forwarded loopback peer (a local reverse proxy) into a remote one, for the
 * gate and for the session mint. PAN-2351 W3: a registry credential passes only
 * when its scopes satisfy the route-scope table, from any peer, else 403.
 *
 * The gate is composed with a catch-all route the same way makeRoutesLayer
 * merges it beside the real route layers. The route inventory is the no-loss
 * matrix, never a grep of source files.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NO_LOSS_MATRIX } from '../../../../tests/unit/lib/overdeck/no-loss-matrix.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, MACHINE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { forgetPeerOwner, sayPeerOwner } from '../../../lib/overdeck/peer-owner-records.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import type { ChannelMarker } from '../channel-peer.js';
import { _resetTeamAuditForTests, readTeamAudit } from '../../../lib/teams/team-audit.js';
import { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader, rejectUnauthorizedDashboardSessionMintRequest } from '../routes/dashboard-auth.js';
import { setHeldRequestHandler, type HeldRequestHandler } from '../foreign-peer-fence.js';
import { publicLinkOnly, REMOTE_GATE_ALLOWLIST, remoteGateRejection, remoteRequestGateLayer } from '../remote-request-gate.js';

const LAN_PEER = '192.0.2.44';
const originalHome = process.env.OVERDECK_HOME;
const originalEventsToken = process.env.OVERDECK_EVENTS_TOKEN;
const originalPublicLinkOnly = process.env.OVERDECK_PUBLIC_LINK_ONLY;
let home: string;

const reachedRoute = HttpRouter.add('*', '*', Effect.succeed(HttpServerResponse.text('reached')));
const app = Layer.mergeAll(remoteRequestGateLayer, reachedRoute);

function makeRequest(method: string, path: string, opts: { peer?: string; headers?: Record<string, string> } = {}) {
  return HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, { method, headers: opts.headers }))
    .modify({ remoteAddress: opts.peer ? Option.some(opts.peer) : Option.none() });
}

async function sendFull(method: string, path: string, opts: { peer?: string; headers?: Record<string, string> } = {}) {
  const request = makeRequest(method, path, opts);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as { status: number; body: { body?: Uint8Array } };
  return { status: raw.status, text: raw.body?.body ? new TextDecoder().decode(raw.body.body) : '' };
}

async function send(method: string, path: string, opts: { peer?: string; headers?: Record<string, string> } = {}) {
  return (await sendFull(method, path, opts)).status;
}

async function setRequireTokenMint(value: boolean): Promise<void> {
  await writeFile(join(home, 'config.yaml'), `dashboard:\n  require_token_mint: ${value}\n`, 'utf8');
  invalidateRemoteAccessConfig();
}

/** `GET /api/devices/:id` → `/api/devices/x`, so the path is concrete. */
function concretePath(path: string): string {
  return path.replace(/:[A-Za-z0-9_]+/g, 'x').replace(/\*/g, 'x');
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-3762-gate-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'gate-internal-token';
  delete process.env.OVERDECK_EVENTS_TOKEN;
  delete process.env.OVERDECK_PUBLIC_LINK_ONLY;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  invalidateRemoteAccessConfig();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalEventsToken === undefined) delete process.env.OVERDECK_EVENTS_TOKEN;
  else process.env.OVERDECK_EVENTS_TOKEN = originalEventsToken;
  if (originalPublicLinkOnly === undefined) delete process.env.OVERDECK_PUBLIC_LINK_ONLY;
  else process.env.OVERDECK_PUBLIC_LINK_ONLY = originalPublicLinkOnly;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('remote request gate (PAN-3762)', () => {
  it('rejects an uncredentialed non-loopback peer on /api/conversations, /api/lanes and /events/stream', async () => {
    expect(await send('GET', '/api/conversations', { peer: LAN_PEER })).toBe(401);
    expect(await send('GET', '/api/lanes', { peer: LAN_PEER })).toBe(401);
    expect(await send('GET', '/events/stream', { peer: LAN_PEER })).toBe(401);
    expect(await send('GET', '/api/conversations')).toBe(401);
  });

  it('does not let a doubled or dotted path reach a route past the gate', async () => {
    // An unauthenticated route: 200 here would mean the gate was bypassed.
    const probeApp = Layer.mergeAll(
      remoteRequestGateLayer,
      HttpRouter.add('GET', '/api/probe', Effect.succeed(HttpServerResponse.text('reached'))),
    );
    for (const path of ['//api/probe', '///api/probe', '/./api/probe', '/x/../api/probe', '/%61pi/probe', '/API/probe', '/api//probe', 'http://evil.example/api/probe', '/%E0%A4%A']) {
      const request = makeRequest('GET', '/', { peer: LAN_PEER }).modify({ url: path });
      const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
        HttpRouter.toHttpEffect(probeApp),
        (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
      )));
      expect((response as { status: number }).status, path).not.toBe(200);
    }
  });

  describe('encoded separators and dot segments in a path parameter (PAN-5687)', () => {
    // A route with a parameter; the router matches the raw path and hands the handler the decoded id.
    const paramApp = Layer.mergeAll(
      remoteRequestGateLayer,
      HttpRouter.add('*', '/api/probe/:id', Effect.succeed(HttpServerResponse.text('reached'))),
    );
    async function sendRaw(method: string, url: string, opts: { peer?: string; headers?: Record<string, string> } = {}): Promise<number> {
      const request = makeRequest(method, '/', opts).modify({ url });
      const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
        HttpRouter.toHttpEffect(paramApp),
        (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
      )));
      return (response as { status: number }).status;
    }

    it('still gates the plain route', async () => {
      expect(await sendRaw('GET', '/api/probe/x', { peer: LAN_PEER })).toBe(401);
    });

    it('refuses an encoded traversal that would leave /api', async () => {
      expect(await sendRaw('GET', '/api/probe/..%2F..%2F..%2Fassets', { peer: LAN_PEER })).toBe(400);
      expect(await sendRaw('GET', '/api/probe/..%2f..%2f..%2fassets', { peer: LAN_PEER })).toBe(400);
      expect(await sendRaw('GET', '/api/probe/..%5C..%5C..%5Cassets', { peer: LAN_PEER })).toBe(400);
      expect(await sendRaw('GET', '/api/probe/%2E%2E%252F%2E%2E%252Fassets', { peer: LAN_PEER })).toBe(400);
      expect(await sendRaw('GET', '/api/probe/%252e%252e', { peer: LAN_PEER })).toBe(400);
    });

    it('refuses an encoded traversal that would land under /hooks/ through Funnel', async () => {
      const funnel = { 'tailscale-funnel-request': '?1' };
      expect(await sendRaw('POST', '/api/probe/..%2F..%2F..%2Fhooks%2Fx', { peer: '127.0.0.1', headers: funnel })).toBe(400);
    });

    it('refuses an absolute-form target, which a URL parser would resolve but the router does not (B1)', async () => {
      expect(await sendRaw('GET', 'http://h/api/probe/../../x', { peer: LAN_PEER })).toBe(400);
      expect(await sendRaw('GET', 'http://h/api/probe/%2e/x', { peer: LAN_PEER })).toBe(400);
      expect(await sendRaw('GET', 'https://h/api/probe/x', { peer: LAN_PEER })).toBe(400);
    });

    it("judges a ';' target as the router does: the path ends at ';' (B2)", async () => {
      const issuesApp = Layer.mergeAll(
        remoteRequestGateLayer,
        HttpRouter.add('GET', '/api/issues/resource-allocated', Effect.succeed(HttpServerResponse.text('admin route'))),
        HttpRouter.add('GET', '/api/issues/:id', Effect.succeed(HttpServerResponse.text('issue'))),
        HttpRouter.add('GET', '/api/issues/:id/costs', Effect.succeed(HttpServerResponse.text('costs'))),
      );
      const sendIssues = async (url: string, headers: Record<string, string>) => {
        const request = makeRequest('GET', '/', { peer: LAN_PEER, headers }).modify({ url });
        const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
          HttpRouter.toHttpEffect(issuesApp),
          (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
        )));
        return (response as { status: number }).status;
      };
      const costs = (await createAccessToken({ name: 'costs', scopes: ['read:costs'], kind: 'device' })).token;
      const state = (await createAccessToken({ name: 'state', scopes: ['read:state'], kind: 'device' })).token;
      expect(await sendIssues('/api/issues/resource-allocated;/costs', { authorization: `Bearer ${costs}` })).toBe(403);
      expect(await sendIssues('/api/issues/resource-allocated;x', { authorization: `Bearer ${state}` })).toBe(403);
      // The router matches case-insensitively: the gate must judge the route it runs.
      expect(await sendIssues('/api/issues/RESOURCE-ALLOCATED', { authorization: `Bearer ${state}` })).toBe(403);
      // Repeated slashes collapse in both, so a caller whose dashboard URL ends in '/' still works.
      expect(await sendIssues('//api/issues//PAN-1', { authorization: `Bearer ${state}` })).toBe(200);
      expect(await sendIssues('/api/issues/PAN-1', { authorization: `Bearer ${state}` })).toBe(200);
    });

    it('refuses an encoded traversal that would be judged by a lower-scope row', async () => {
      const { token } = await createAccessToken({ name: 'phone', scopes: ['read:state'], kind: 'device' });
      const auth = { authorization: `Bearer ${token}` };
      expect(await sendRaw('GET', '/api/probe/x', { peer: LAN_PEER, headers: auth })).toBe(403);
      expect(await sendRaw('GET', '/api/probe/..%2F..%2Fissues', { peer: LAN_PEER, headers: auth })).toBe(400);
    });
  });

  it('passes a shared /conv/ link to a linked conversation (B3)', async () => {
    expect(await send('GET', '/conv/%40env%2Fname', { peer: LAN_PEER })).toBe(200);
  });

  it('passes static SPA paths without a credential', async () => {
    expect(await send('GET', '/', { peer: LAN_PEER })).toBe(200);
    expect(await send('GET', '/assets/index.js', { peer: LAN_PEER })).toBe(200);
  });

  it('401s every gated matrix surface off the allowlist and passes every allowlisted one', async () => {
    const surfaces = NO_LOSS_MATRIX
      .filter((entry) => entry.kind === 'http')
      .map((entry) => entry.surface)
      .filter((surface) => /^[A-Z]+ \/(api|events)\//.test(surface));
    expect(surfaces.length).toBeGreaterThan(100);

    const wrong: string[] = [];
    for (const surface of surfaces) {
      const [method, path] = surface.split(' ') as [string, string];
      const expected = REMOTE_GATE_ALLOWLIST.has(surface) ? 200 : 401;
      const status = await send(method, concretePath(path), { peer: LAN_PEER });
      if (status !== expected) wrong.push(`${surface} → ${status} (expected ${expected})`);
    }
    expect(wrong).toEqual([]);
    // Some allowlisted routes (GET /api/health) live in server.ts, outside the matrix.
    for (const allowed of REMOTE_GATE_ALLOWLIST) {
      const [method, path] = allowed.split(' ') as [string, string];
      expect(await send(method, path, { peer: LAN_PEER }), allowed).toBe(200);
    }
  });

  it('passes a loopback peer without a credential (local behavior unchanged)', async () => {
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1' })).toBe(200);
    expect(await send('GET', '/api/conversations', { peer: '::ffff:127.0.0.1' })).toBe(200);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1', headers: { 'x-forwarded-for': '127.0.0.1' } })).toBe(200);
  });

  it('401s a loopback peer that forwards for a client off this machine, whatever require_token_mint says (PAN-6231)', async () => {
    const forwarded = { 'x-forwarded-for': '203.0.113.9' };
    await setRequireTokenMint(false);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1', headers: forwarded })).toBe(401);
    expect(rejectUnauthorizedDashboardSessionMintRequest(makeRequest('POST', '/api/dashboard/session', { peer: '127.0.0.1', headers: forwarded }))?.status).toBe(401);
    await setRequireTokenMint(true);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1', headers: forwarded })).toBe(401);
  });

  it('passes a non-loopback peer with a valid device cookie', async () => {
    const { token } = await createAccessToken({ name: 'phone', scopes: ['admin'], kind: 'device' });
    expect(await send('GET', '/api/conversations', { peer: LAN_PEER, headers: { cookie: `overdeck_device=${token}` } })).toBe(200);
    expect(await send('GET', '/api/conversations', { peer: LAN_PEER, headers: { cookie: 'overdeck_device=odk_forged' } })).toBe(401);
  });

  it('accepts the OVERDECK_EVENTS_TOKEN bearer on /events/stream only', async () => {
    process.env.OVERDECK_EVENTS_TOKEN = 'events-secret';
    const bearer = { authorization: 'Bearer events-secret' };
    expect(await send('GET', '/events/stream', { peer: LAN_PEER, headers: bearer })).toBe(200);
    expect(await send('GET', '/api/conversations', { peer: LAN_PEER, headers: bearer })).toBe(401);
    expect(await send('GET', '/events/stream', { peer: LAN_PEER, headers: { authorization: 'Bearer wrong' } })).toBe(401);
  });

  it('with require_token_mint, treats a forwarded loopback peer as remote for the gate and the mint', async () => {
    await setRequireTokenMint(true);
    const forwarded = { 'x-forwarded-for': '203.0.113.9' };

    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1', headers: forwarded })).toBe(401);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1', headers: { forwarded: 'for=203.0.113.9' } })).toBe(401);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1' })).toBe(200);

    const mintRejection = rejectUnauthorizedDashboardSessionMintRequest(makeRequest('POST', '/api/dashboard/session', { peer: '127.0.0.1', headers: forwarded }));
    expect(mintRejection?.status).toBe(401);
  });

  it('keeps the loopback session mint when require_token_mint is off', async () => {
    await setRequireTokenMint(false);
    expect(rejectUnauthorizedDashboardSessionMintRequest(makeRequest('POST', '/api/dashboard/session', { peer: '127.0.0.1' }))).toBeNull();
  });

  it('applies require_token_mint after invalidation without a restart', async () => {
    // A loopback mint forwarded for a loopback client is the shape the toggle changes; a plain
    // local one always mints (PAN-5344) and one forwarded for another machine never does (PAN-6231).
    const loopbackMint = () => rejectUnauthorizedDashboardSessionMintRequest(
      makeRequest('POST', '/api/dashboard/session', { peer: '127.0.0.1', headers: { 'x-forwarded-for': '127.0.0.1' } }),
    );

    await setRequireTokenMint(false);
    expect(loopbackMint()).toBeNull();

    await setRequireTokenMint(true);
    expect(loopbackMint()?.status).toBe(401);

    await setRequireTokenMint(false);
    expect(loopbackMint()).toBeNull();
  });
});

describe('remote request gate scopes (PAN-2351)', () => {
  async function bearer(scopes: Parameters<typeof createAccessToken>[0]['scopes']) {
    const { token } = await createAccessToken({ name: scopes.join('+'), scopes, kind: 'token' });
    return { authorization: `Bearer ${token}` };
  }

  it('lets a read:events token reach its routes and 403s it elsewhere with the missing scope', async () => {
    const headers = await bearer(['read:events']);
    expect(await send('GET', '/events/stream', { peer: LAN_PEER, headers })).toBe(200);

    const tell = await sendFull('POST', '/api/agents/x/tell', { peer: LAN_PEER, headers });
    expect(tell.status).toBe(403);
    expect(JSON.parse(tell.text)).toEqual({ error: 'insufficient_scope', missingScope: 'tell' });

    const settings = await sendFull('GET', '/api/settings', { peer: LAN_PEER, headers });
    expect(settings.status).toBe(403);
    expect(JSON.parse(settings.text)).toEqual({ error: 'insufficient_scope', missingScope: 'admin' });
  });

  it('lets a tell token reach tell routes and an operate token reach them too', async () => {
    expect(await send('POST', '/api/agents/x/tell', { peer: LAN_PEER, headers: await bearer(['tell']) })).toBe(200);
    expect(await send('POST', '/api/conversations/x/message', { peer: LAN_PEER, headers: await bearer(['operate']) })).toBe(200);
  });

  it('judges a narrow token by its scopes even from a loopback peer', async () => {
    const headers = await bearer(['read:events']);
    expect(await send('GET', '/api/settings', { peer: '127.0.0.1', headers })).toBe(403);
    expect(await send('GET', '/api/settings', { peer: '127.0.0.1' })).toBe(200);
  });

  it('still passes an admin device everywhere and 401s an unknown odk_ bearer', async () => {
    const { token } = await createAccessToken({ name: 'phone', scopes: ['admin'], kind: 'device' });
    expect(await send('GET', '/api/settings', { peer: LAN_PEER, headers: { authorization: `Bearer ${token}` } })).toBe(200);
    expect(await send('GET', '/api/settings', { peer: LAN_PEER, headers: { authorization: 'Bearer odk_unknown' } })).toBe(401);
  });
});

describe('remote request gate: a machine or app of somebody else (PAN-7886)', () => {
  const MESSAGE = '/api/conversations/Conv-1/message';
  let headers: Record<string, string>;
  let peer: string;

  beforeEach(async () => {
    closeOverdeckDatabase();
    const { token, record } = await createAccessToken({ name: 'app', scopes: ['admin'], kind: 'token' });
    headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    peer = `token:${record.id}`;
  });
  afterEach(() => {
    setHeldRequestHandler(null);
    closeOverdeckDatabase();
  });

  async function post(path: string, body: string) {
    const request = HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, { method: 'POST', headers, body }))
      .modify({ remoteAddress: Option.some(LAN_PEER) });
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(app),
      (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
    ))) as unknown as { status: number; body: { body: Uint8Array } };
    const text = new TextDecoder().decode(response.body.body);
    return { status: response.status, text, json: () => JSON.parse(text) as unknown };
  }

  it('ac1: passes every request of one that is mine or not known', async () => {
    for (const say of [() => forgetPeerOwner(peer), () => sayPeerOwner(peer, 'mine', 1)]) {
      say();
      for (const path of [MESSAGE, '/api/conversations/x/stop', '/api/to-approve/x/approve', '/api/lanes']) expect((await post(path, '{}')).text, path).toBe('reached');
    }
  });

  it('ac3: passes a read of a foreign one and refuses what is no read, message, answer or start', async () => {
    sayPeerOwner(peer, 'other', 1);
    expect(await send('GET', '/api/conversations', { peer: LAN_PEER, headers })).toBe(200);
    for (const path of ['/api/to-approve/x/approve', '/api/agents/x/permissions/r/respond', '/api/agents/x/plan-action', '/api/workers/x/stop',
      '/api/conversations/x/scheduled-messages', '/api/conversations/x/schedules', '/api/conversations/x/release', '/api/self/cli']) {
      const refused = await post(path, '{}');
      expect(refused.status, path).toBe(403);
      expect(refused.json(), path).toMatchObject({ code: 'foreign-peer-fenced', error: expect.stringContaining('belongs to somebody else') });
    }
  });

  it('hands a held request to the door, and never to its route', async () => {
    sayPeerOwner(peer, 'other', 1);
    const held: Parameters<HeldRequestHandler>[] = [];
    setHeldRequestHandler(async (...call) => { held.push(call); return { status: 202, body: { waiting: true } }; });
    const answer = await post(MESSAGE, JSON.stringify({ message: 'hi' }));
    expect([answer.status, answer.json()]).toEqual([202, { waiting: true }]);
    expect(held).toEqual([[expect.objectContaining({ act: 'message', peer, target: 'Conv-1' }), { message: 'hi' }]]);

    for (const body of ['', 'no json', '[]', 'null', '"x"']) expect((await post(MESSAGE, body)).status, body).toBe(400);
    expect((await post(MESSAGE, JSON.stringify({ message: 'x'.repeat(256 * 1024) }))).status).toBe(413);
    expect(held).toHaveLength(1);
  });

  it('ac5: passes nothing without a door, or when the owner cannot be read', async () => {
    sayPeerOwner(peer, 'other', 1);
    const noDoor = await post(MESSAGE, JSON.stringify({ message: 'hi' }));
    expect([noDoor.status, noDoor.json()]).toEqual([503, expect.objectContaining({ code: 'gate-not-here' })]);
    getOverdeckDatabase().exec('DROP TABLE peer_owners');
    for (const method of ['GET', 'POST']) {
      const reached = await send(method, '/api/conversations', { peer: LAN_PEER, headers }).catch(() => 'failed');
      expect(reached, method).not.toBe(200);
    }
  });
});

describe('remote request gate: Tailscale Funnel isolation (PAN-4648)', () => {
  const funnel = { 'tailscale-funnel-request': '?1' };

  it('answers 404 to a funneled loopback request on every path except POST /hooks/*', async () => {
    expect(await sendFull('GET', '/api/health', { peer: '127.0.0.1', headers: funnel })).toEqual({ status: 404, text: '{"error":"not found"}' });
    expect(await send('POST', '/api/dashboard/session', { peer: '127.0.0.1', headers: funnel })).toBe(404);
    expect(await send('GET', '/', { peer: '127.0.0.1', headers: funnel })).toBe(404);
    expect(await send('GET', '/hooks/trg_x/abc', { peer: '127.0.0.1', headers: funnel })).toBe(404);
    expect(await send('POST', '/api/webhooks/github', { peer: '127.0.0.1', headers: funnel })).toBe(404);
    expect(await send('POST', '/hooks/trg_x/abc', { peer: '127.0.0.1', headers: funnel })).toBe(200);
  });

  it('normalizes the path before allowing /hooks, so a dotted path cannot escape', async () => {
    expect(await send('POST', '/hooks/../api/dashboard/session', { peer: '127.0.0.1', headers: funnel })).toBe(404);
    expect(await send('POST', '/hooks/%2e%2e/api/dashboard/session', { peer: '127.0.0.1', headers: funnel })).toBe(404);
  });

  it('ignores a credential on a funneled request', async () => {
    const { token } = await createAccessToken({ name: 'phone', scopes: ['admin'], kind: 'device' });
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1', headers: { ...funnel, authorization: `Bearer ${token}` } })).toBe(404);
  });

  it('refuses the session mint for the same funneled request the gate 404s', () => {
    const request = makeRequest('POST', '/api/dashboard/session', { peer: '127.0.0.1', headers: funnel });
    expect(rejectUnauthorizedDashboardSessionMintRequest(request)?.status).toBe(401);
  });

  it('keeps today\'s result for a loopback request without the marker', async () => {
    expect(await send('GET', '/api/health', { peer: '127.0.0.1' })).toBe(200);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1' })).toBe(200);
  });
});

describe('remote request gate: public-link-only mode (PAN-4652)', () => {
  beforeEach(() => {
    process.env.OVERDECK_PUBLIC_LINK_ONLY = '1';
  });

  it('reads the flag only when it is exactly 1', () => {
    expect(publicLinkOnly({ OVERDECK_PUBLIC_LINK_ONLY: '1' })).toBe(true);
    expect(publicLinkOnly({ OVERDECK_PUBLIC_LINK_ONLY: 'true' })).toBe(false);
    expect(publicLinkOnly({})).toBe(false);
  });

  it('answers 404 to a non-loopback, non-channel peer on every path, the SPA included', async () => {
    expect(await sendFull('GET', '/', { peer: LAN_PEER })).toEqual({ status: 404, text: '{"error":"not found"}' });
    expect(await send('GET', '/api/environment', { peer: LAN_PEER })).toBe(404);
    expect(await send('POST', '/api/pairing/exchange', { peer: LAN_PEER })).toBe(404);
    const { token } = await createAccessToken({ name: 'phone', scopes: ['admin'], kind: 'device' });
    expect(await send('GET', '/api/conversations', { peer: LAN_PEER, headers: { authorization: `Bearer ${token}` } })).toBe(404);
  });

  it('answers 404 to a loopback peer behind a forwarding proxy', async () => {
    expect(await send('GET', '/api/health', { peer: '127.0.0.1', headers: { 'x-forwarded-for': LAN_PEER } })).toBe(404);
  });

  it('passes a loopback peer as today', async () => {
    expect(await send('GET', '/api/health', { peer: '127.0.0.1' })).toBe(200);
    expect(await send('GET', '/api/conversations', { peer: '127.0.0.1' })).toBe(200);
  });

  it('judges a link-mode channel request by its machine credential as today', async () => {
    const machineKey = 'a1'.repeat(32);
    const link: ChannelMarker = { mode: 'link', remoteKeyHex: machineKey, pairingId: null };
    const { token } = await createAccessToken({
      name: 'machine:home', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'),
      machineKey, environmentId: 'env-home', access: 'operator',
    });
    const withToken = makeRequest('GET', '/api/conversations', { peer: LAN_PEER, headers: { authorization: `Bearer ${token}` } });
    const without = makeRequest('GET', '/api/conversations', { peer: LAN_PEER });

    expect(remoteGateRejection(withToken, link)).toBeNull();
    expect(remoteGateRejection(without, link)).toEqual({ status: 401 });
    delete process.env.OVERDECK_PUBLIC_LINK_ONLY;
    expect(remoteGateRejection(withToken, link)).toBeNull();
    expect(remoteGateRejection(without, link)).toEqual({ status: 401 });
  });
});

describe('remote request gate: team member fence (PAN-630)', () => {
  const MEMBER_ROUTE_PATHS: Array<[string, string]> = [
    ['GET', '/api/team/me'],
    ['GET', '/api/team/projects/alpha/work'],
    ['GET', '/api/team/projects/alpha/events'],
    ['POST', '/api/team/projects/alpha/issues/ALP-1/start'],
    ['POST', '/api/team/projects/alpha/agents/agent-alp-1/message'],
    ['POST', '/api/team/projects/alpha/agents/agent-alp-1/stop'],
  ];
  const FENCED_PATHS: Array<[string, string]> = [
    ['GET', '/api/issues'],
    ['POST', '/api/issues/PAN-1/deep-wipe'],
    ['GET', '/api/projects/x/team'],
    ['GET', '/events/stream'],
    ['POST', '/api/pairing/credentials'],
  ];
  let memberBearer: Record<string, string>;

  beforeEach(async () => {
    _resetTeamAuditForTests();
    const { token } = await createAccessToken({
      name: 'Teammate octo', kind: 'member', scopes: [],
      memberUserId: '0f8fad5b-d9cb-469f-a165-70867728950e', memberLogin: 'octo', orgId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    });
    memberBearer = { authorization: `Bearer ${token}` };
  });

  // AC member-fence.ac1, member-fence.ac4
  it('answers 403 team-route-not-shared on every non-member route, with one denied audit line each', async () => {
    for (const [method, path] of FENCED_PATHS) {
      const res = await sendFull(method, path, { peer: LAN_PEER, headers: memberBearer });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(JSON.parse(res.text), `${method} ${path}`).toEqual({ error: "A teammate's access reaches only the shared-project routes", code: 'team-route-not-shared' });
    }
    const lines = (await readTeamAudit({ limit: 100 })).reverse();
    expect(lines.map((line) => [line.method, line.path, line.outcome, line.reason])).toEqual(
      FENCED_PATHS.map(([method, path]) => [method, path, 'denied', 'team-route-not-shared']),
    );
    expect(lines.every((line) => line.actor.kind === 'member' && line.status === 403)).toBe(true);
  });

  // AC member-fence.ac2
  it('passes a member credential on each of the six member routes, from a LAN peer', async () => {
    for (const [method, path] of MEMBER_ROUTE_PATHS) {
      expect(remoteGateRejection(makeRequest(method, path, { peer: LAN_PEER, headers: memberBearer })), `${method} ${path}`).toBeNull();
      expect(await send(method, path, { peer: LAN_PEER, headers: memberBearer }), `${method} ${path}`).toBe(200);
    }
    expect(await readTeamAudit({ limit: 10 })).toEqual([]);
  });

  // AC member-fence.ac3
  it('leaves the internal token, a root session and an admin token exactly as before on the same paths', async () => {
    const admin = await createAccessToken({ name: 'ci', scopes: ['admin'], kind: 'token' });
    const rootCookie = dashboardSessionCookieHeader({ secure: false }).split(';')[0]!;
    const credentials: Array<[string, Record<string, string>]> = [
      ['internal-token', { 'x-overdeck-internal-token': 'gate-internal-token' }],
      ['root-session', { cookie: rootCookie }],
      ['admin token', { authorization: `Bearer ${admin.token}` }],
    ];
    for (const [label, headers] of credentials) {
      for (const [method, path] of [...FENCED_PATHS, ...MEMBER_ROUTE_PATHS]) {
        expect(remoteGateRejection(makeRequest(method, path, { peer: LAN_PEER, headers })), `${label} ${method} ${path}`).toBeNull();
      }
    }
    expect(await readTeamAudit({ limit: 10 })).toEqual([]);
  });
});

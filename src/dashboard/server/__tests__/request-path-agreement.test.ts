/**
 * PAN-6231: code that acts on a request path outside a route handler reads the path the gate
 * judges and the router runs, never a URL parser's reading of it.
 *
 * A URL parser resolves `..` segments and does not end the path at `;`. The gate and the router
 * do the opposite. So a target such as `/api/health;/../conversations/@m/c/messages` is
 * `/api/health` to the gate and to the router, and must be nothing else to the linked
 * conversation proxy or to the isolated-peer rule.
 *
 * The cases send the raw target (as `curl --path-as-is` does) through the real middleware.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProcFs } from '../../../lib/agent-isolation/roots.js';

vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));

const { _resetInternalTokenCacheForTests } = await import('../../../lib/internal-token.js');
const { invalidateRemoteAccessConfig } = await import('../../../lib/remote-access/config.js');
const { _resetDashboardSessionTokenForTests, isTrustedLocalCaller, rejectUnauthorizedDashboardSessionMintRequest } = await import('../routes/dashboard-auth.js');
const { isSocketMarkedIsolated, markIsolatedPeer } = await import('../isolated-peer.js');
const { _resetTrustedOriginsForTests } = await import('../routes/origin-validation.js');
const { linkedConversationProxyLayer, linkedRequestTarget, readLinkedRequest } = await import('../linked-conversation-proxy.js');
const { remoteGateRejection, remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { gatePathname, routerRawPath } = await import('../route-scopes.js');
const { variants } = await import('./gate-target-variants.js');

const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DASHBOARD_SESSION_TOKEN', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_TRAEFIK_ENABLED', 'OVERDECK_ALLOWED_HOSTS', 'OVERDECK_PUBLIC_LINK_ONLY', 'DASHBOARD_URL', 'API_PORT', 'PORT'] as const;
let savedEnv: Record<string, string | undefined>;
let home: string;

/** A LAN peer: not this machine, so it needs a credential for everything the gate guards. */
const LAN_PEER = '192.0.2.44';

/** Stand-in routes, so a request the proxy leaves alone reaches the router as it would in the server. */
const health = HttpRouter.add('GET', '/api/health', Effect.succeed(HttpServerResponse.text('health', { status: 200 })));
const pairing = HttpRouter.add('POST', '/api/pairing/exchange', Effect.succeed(HttpServerResponse.text('pairing route', { status: 298 })));
const hook = HttpRouter.add('POST', '/hooks/:id/:secret', Effect.succeed(HttpServerResponse.text('hook route', { status: 297 })));
const localMessages = HttpRouter.add('GET', '/api/conversations/:name/messages', Effect.succeed(HttpServerResponse.text('local route', { status: 299 })));
const staticFallback = HttpRouter.add('GET', '*', Effect.succeed(HttpServerResponse.text('static', { status: 296 })));

// Composed like makeRoutesLayer: the gate and the proxy are both global middleware.
const app = Layer.mergeAll(remoteRequestGateLayer, linkedConversationProxyLayer, health, pairing, hook, localMessages, staticFallback) as Layer.Layer<never, never, never>;

/** A request whose target is exactly `target`: `new Request()` would resolve its `..` segments first. */
function rawRequest(method: string, target: string, headers: Record<string, string>, peer: string) {
  return HttpServerRequest.fromWeb(new Request('http://127.0.0.1:3011/', {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: '{"message":"hello"}' }),
  })).modify({ url: target, remoteAddress: Option.some(peer) });
}

async function send(method: string, target: string, headers: Record<string, string> = {}, peer = LAN_PEER) {
  const request = rawRequest(method, target, headers, peer);
  expect(request.url).toBe(target);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as { status: number; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  let json: Record<string, unknown> | null = null;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { status: raw.status, json, text };
}

beforeEach(async () => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  home = await mkdtemp(join(tmpdir(), 'pan-6231-path-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'pan-6231-internal-token-0123456789';
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'pan-6231-session-token-0123456789';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
  await rm(home, { recursive: true, force: true });
});

describe('the linked conversation proxy acts only on the path the gate judged (PAN-6231)', () => {
  it('control: a LAN peer with no credential is refused on a linked conversation path', async () => {
    expect(await send('GET', '/api/conversations/@desk/conv-x/messages')).toMatchObject({ status: 401 });
  });

  it('control: this machine, with no credential, reaches the link lookup on a linked conversation path', async () => {
    expect(await send('GET', '/api/conversations/@desk/conv-x/messages', { host: 'localhost:3011' }, '127.0.0.1'))
      .toMatchObject({ status: 503, json: { code: 'no-link' } });
  });

  it('a target the gate judges as an open route never reaches the link lookup', async () => {
    // The gate and the router read this as GET /api/health, which needs no credential.
    const read = await send('GET', '/api/health;/../conversations/@desk/conv-x/messages');
    expect(read.json?.code).not.toBe('no-link');
    expect(read).toMatchObject({ status: 200, text: 'health' });

    // POST /api/pairing/exchange is open too. A forged trusted Origin does not change the answer.
    const forgedOrigin = await send('POST', '/api/pairing/exchange;/../../conversations/@desk/conv-x/message', {
      origin: 'http://localhost:3011',
      'content-type': 'application/json',
    });
    expect(forgedOrigin.json?.code).not.toBe('no-link');
    expect(forgedOrigin).toMatchObject({ status: 298 });

    // Nor does a bearer that names no token.
    const junkBearer = await send('POST', '/api/pairing/exchange;/../../conversations/@desk/conv-x/message', {
      authorization: 'Bearer odk_x',
      'content-type': 'application/json',
    });
    expect(junkBearer.json?.code).not.toBe('no-link');
    expect(junkBearer).toMatchObject({ status: 298 });
  });

  it('a target outside /api and /events never reaches the link lookup', async () => {
    const page = await send('GET', '/x;/../api/conversations/@desk/conv-x/messages');
    expect(page.json?.code).not.toBe('no-link');
    expect(page).toMatchObject({ status: 296 });

    const hookPath = await send('POST', '/hooks/id/secret;/../../../api/conversations/@desk/conv-x/message', { 'content-type': 'application/json' });
    expect(hookPath.json?.code).not.toBe('no-link');
    expect(hookPath).toMatchObject({ status: 297 });
  });

  it('a Tailscale Funnel request for a trigger path never reaches the link lookup', async () => {
    const funnel = await send('POST', '/hooks/id/secret;/../../../api/conversations/@desk/conv-x/message', {
      'tailscale-funnel-request': '?1',
      'content-type': 'application/json',
    }, '127.0.0.1');
    expect(funnel.json?.code).not.toBe('no-link');
    expect(funnel).toMatchObject({ status: 297 });
  });

  it('reads a linked target only from the path the gate judges', () => {
    expect(linkedRequestTarget('/api/conversations/@desk/conv-x/messages?before=9&limit=75'))
      .toEqual({ target: { target: 'desk', ownerName: 'conv-x', rest: '/messages' }, query: '?before=9&limit=75' });
    expect(linkedRequestTarget('/api/conversations/%40desk%2Fconv-x/messages'))
      .toEqual({ target: { target: 'desk', ownerName: 'conv-x', rest: '/messages' }, query: '' });
    expect(linkedRequestTarget('/api/conversations/@desk/conv-x/attachments/shot%201.png'))
      .toEqual({ target: { target: 'desk', ownerName: 'conv-x', rest: '/attachments/shot%201.png' }, query: '' });

    for (const target of [
      '/api/health;/../conversations/@desk/conv-x/messages',
      '/api/environment;/../conversations/@desk/conv-x/messages',
      '/x;/../api/conversations/@desk/conv-x/messages',
      '/hooks/x;/../../api/conversations/@desk/conv-x/message',
      '/api/health/../conversations/@desk/conv-x/messages',
      '/api/health/%2e%2e/conversations/@desk/conv-x/messages',
      '/api/conversations/@desk/conv-x/messages;x',
      '/api/conversations/@desk/conv-x/messages#f',
      'http://h/api/conversations/@desk/conv-x/messages',
      '//h/api/conversations/@desk/conv-x/messages',
      '/api/conversations/conv-x/messages',
    ]) {
      expect(linkedRequestTarget(target), target).toBeNull();
    }
  });

  it('for every hostile variant, forwards only when the gate judged a linked conversation path', () => {
    const bases = [
      '/api/health', '/api/environment', '/api/pairing/exchange', '/api/dashboard/session', '/api/webhooks/github',
      '/api/share-probe', '/hooks/id/secret', '/mcp', '/oauth/mcp/token', '/x', '/api/conversations/@desk/conv-x/messages',
    ];
    const suffixes = ['', ';/../conversations/@desk/conv-x/messages', ';/../../api/conversations/@desk/conv-x/messages', '/../conversations/@desk/conv-x/messages', '/%2e%2e/conversations/@desk/conv-x/messages'];
    let checked = 0;
    for (const base of bases) {
      for (const variant of variants(base)) {
        for (const suffix of suffixes) {
          const target = `${variant}${suffix}`;
          const linked = linkedRequestTarget(target);
          checked++;
          if (linked === null) continue;
          // What the proxy would forward is exactly what the gate judged.
          expect(gatePathname(target)?.startsWith('/api/conversations/@'), target).toBe(true);
          expect(routerRawPath(target)?.includes(';'), target).toBe(false);
        }
      }
    }
    expect(checked).toBeGreaterThan(1_000);
  });

  // PAN-6231 follow-up: the gate judges a linked path by its lowercased, normalized reading, so a
  // case or encoding the proxy's own parse does not accept must be refused, never passed to the
  // router (which would run a local route the gate scored under the linked-conversation mapping).
  it('refuses a path the gate judges linked but the proxy cannot parse, and never falls through', async () => {
    const unparseable = [
      '/API/conversations/@desk/conv-x/messages',          // the gate lowercases; the proxy prefix is lower-case
      '/api/Conversations/@desk/conv-x/messages',
      '//api/conversations/@desk/conv-x/messages',          // the gate collapses the leading slashes
      '/api//conversations/@desk/conv-x/messages',
    ];
    for (const target of unparseable) {
      // The gate judges it linked.
      expect(gatePathname(target)?.startsWith('/api/conversations/@'), target).toBe(true);
      // The proxy neither forwards it nor leaves it to the router.
      expect(readLinkedRequest(target), target).toMatchObject({ kind: 'unparseable' });
      expect(linkedRequestTarget(target), target).toBeNull();
      // Through the real middleware, from this machine, it is a 400 — not the local route (299).
      const response = await send('GET', target, { host: 'localhost:3011' }, '127.0.0.1');
      expect(response, target).toMatchObject({ status: 400, json: { code: 'bad-linked-path' } });
    }
  });

  // PAN-6231 follow-up: the reverse direction of the forwarding test. If the gate judges a target
  // linked, the proxy must own it (forward or refuse) and never fall through, whatever the router
  // would otherwise run for it.
  it('never falls through to the router for any target the gate judges linked', () => {
    const bases = [
      '/api/conversations/@desk/conv-x/messages', '/api/conversations/@desk/conv-x', '/api/conversations',
      '/API/conversations/@desk/conv-x/messages', '/api/health', '/x', '/conv/@desk/conv-x',
    ];
    let judgedLinked = 0;
    for (const base of bases) {
      for (const variant of variants(base)) {
        for (const suffix of ['', ';/../conversations/@desk/conv-x/messages', '/%2e%2e/conversations/@desk/conv-x/messages', ';x']) {
          const target = `${variant}${suffix}`;
          if (!gatePathname(target)?.startsWith('/api/conversations/@')) continue;
          judgedLinked++;
          // Never `not-linked`: the proxy forwards it or refuses it, so no local route runs under
          // the linked-conversation scope mapping.
          expect(readLinkedRequest(target).kind, target).not.toBe('not-linked');
        }
      }
    }
    expect(judgedLinked).toBeGreaterThan(50);
  });
});

describe('id handlers take the router param, not a re-parse of the raw path (PAN-6231)', () => {
  // The planning, confirmation and health-ping handlers used to read the id from
  // `new URL(request.url).pathname`, which resolves `..` and does not end the path at `;`. The
  // router does neither. These routes match only when the id segment is literal, so no divergent
  // id was found today; reading the router's own param removes the class of bug regardless.
  const idRoutes = [
    { pattern: '/api/planning/:issueId/status', key: 'issueId', clean: '/api/planning/PAN-1/status' },
    { pattern: '/api/planning/:issueId/message', key: 'issueId', clean: '/api/planning/PAN-1/message' },
    { pattern: '/api/planning/:issueId', key: 'issueId', clean: '/api/planning/PAN-1' },
    { pattern: '/api/confirmations/:id/respond', key: 'id', clean: '/api/confirmations/CONF-1/respond' },
    { pattern: '/api/health/agents/:id/ping', key: 'id', clean: '/api/health/agents/AG-1/ping' },
  ];

  it('the router param is the clean routed id for every hostile variant that still matches the route', async () => {
    for (const { pattern, key, clean } of idRoutes) {
      const routedId = clean.split('/').find((s) => s === 'PAN-1' || s === 'CONF-1' || s === 'AG-1')!;
      const capture = HttpRouter.add('*', pattern, Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        return HttpServerResponse.text(JSON.stringify({ param: params[key] ?? '' }), { status: 200 });
      })) as unknown as Layer.Layer<never, never, never>;
      let matched = 0;
      for (const suffix of ['', ';x', ';/../evil', '/%2e%2e/evil', ';foo=bar']) {
        const target = `${clean}${suffix}`;
        const req = rawRequest('POST', target, {}, '127.0.0.1');
        const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
          HttpRouter.toHttpEffect(capture),
          (h) => Effect.provideService(h, HttpServerRequest.HttpServerRequest, req),
        ))).catch(() => ({ status: 404, body: {} })) as unknown as { status: number; body: { body?: Uint8Array } };
        if (response.status !== 200) continue; // the router did not match this variant to the route
        matched++;
        const body = JSON.parse(new TextDecoder().decode(response.body.body ?? new Uint8Array())) as { param: string };
        expect(body.param, target).toBe(routedId);
        expect(body.param, target).not.toContain('evil');
      }
      expect(matched, pattern).toBeGreaterThan(0);
    }
  });
});

describe('the isolated-peer rule exception is matched on the path the gate judged (PAN-6231)', () => {
  const PTY_HEADER = { 'x-overdeck-pty-token': 'anything' };
  /**
   * A fake /proc with one live isolation root (pid 100) that holds socket inode 777, the client
   * end of 127.0.0.1:40000 -> 127.0.0.1:3011. No real /proc and no real roots are read.
   */
  function isolatedTreeProc(): ProcFs {
    const rootsDir = '/home/isolation/roots';
    const files = new Map<string, string>([
      [`${rootsDir}/agent-pan-1.json`, JSON.stringify({ pid: 100, startTime: 5000 })],
      ['/proc/100/stat', '100 (bash) S 1 100 100 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 5000 1000 100'],
      ['/proc/100/task/100/children', ''],
      ['/proc/net/tcp', [
        '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
        '   0: 0100007F:9C40 0100007F:0BC3 01 00000000:00000000 00:00000000 00000000  1000        0 777 1 0',
      ].join('\n')],
    ]);
    const links = new Map<string, string>([['/proc/100/fd/3', 'socket:[777]']]);
    const missing = (path: string) => Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
    const children = (dir: string) => {
      const names = new Set<string>();
      for (const path of [...files.keys(), ...links.keys()]) {
        if (path.startsWith(`${dir}/`)) names.add(path.slice(dir.length + 1).split('/')[0]!);
      }
      return [...names];
    };
    return {
      procRoot: '/proc',
      rootsDir: () => rootsDir,
      readFile: async (path) => { const text = files.get(path); if (text === undefined) throw missing(path); return text; },
      readdir: async (path) => { const entries = children(path); if (entries.length === 0) throw missing(path); return entries; },
      readlink: async (path) => { const link = links.get(path); if (link === undefined) throw missing(path); return link; },
      unlink: async () => undefined,
    };
  }

  /** A loopback connection the peer rule has resolved as owned by an isolated agent's process tree. */
  async function isolatedSocket(): Promise<object> {
    const socket = { remoteAddress: '127.0.0.1', remotePort: 40_000, localAddress: '127.0.0.1', localPort: 3011 };
    expect(await markIsolatedPeer(socket, isolatedTreeProc())).toBe(true);
    expect(isSocketMarkedIsolated(socket)).toBe(true);
    return socket;
  }

  /** A request on `socket`, with the raw target a client sent. */
  function onSocket(socket: object, method: string, target: string, headers: Record<string, string>) {
    return { method, url: target, headers: { host: 'localhost:3011', ...headers }, remoteAddress: '127.0.0.1', source: { socket } } as unknown as HttpServerRequest.HttpServerRequest;
  }

  it('control: an isolated connection is not a trusted local caller', async () => {
    const socket = await isolatedSocket();
    expect(isTrustedLocalCaller(onSocket(socket, 'POST', '/api/skills/packs', PTY_HEADER))).toBe(false);
    expect(rejectUnauthorizedDashboardSessionMintRequest(onSocket(socket, 'POST', '/api/dashboard/session', PTY_HEADER), null)?.status).toBe(401);
  });

  it('control: the lifecycle route with its own secret header is the exception', async () => {
    const socket = await isolatedSocket();
    expect(isTrustedLocalCaller(onSocket(socket, 'POST', '/api/agents/agent-pan-1/lifecycle', PTY_HEADER))).toBe(true);
    expect(isTrustedLocalCaller(onSocket(socket, 'POST', '/api/agents/agent-pan-1/lifecycle', {}))).toBe(false);
  });

  it('a target the router runs as another route is not the exception', async () => {
    const socket = await isolatedSocket();
    for (const target of [
      '/api/skills/packs;/../../agents/x/lifecycle',
      '/api/dashboard/session;/../agents/x/lifecycle',
      '/api/dashboard/session;/../../agents/x/lifecycle',
      '/api/conversations/conv-x/message;/../../../agents/x/lifecycle',
      '/api/skills/packs/../../agents/x/lifecycle',
    ]) {
      expect(isTrustedLocalCaller(onSocket(socket, 'POST', target, PTY_HEADER)), target).toBe(false);
    }
    // The session mint is what such a request would have reached: it stays refused.
    const mint = onSocket(socket, 'POST', '/api/dashboard/session;/../agents/x/lifecycle', { ...PTY_HEADER, origin: 'http://localhost:3011' });
    expect(rejectUnauthorizedDashboardSessionMintRequest(mint, null)?.status).toBe(401);
  });

  it('the gate refuses such a target on an isolated connection', async () => {
    const socket = await isolatedSocket();
    const rejection = remoteGateRejection(onSocket(socket, 'POST', '/api/skills/packs;/../../agents/x/lifecycle', PTY_HEADER), null);
    expect(rejection).toMatchObject({ status: 401 });
  });
});

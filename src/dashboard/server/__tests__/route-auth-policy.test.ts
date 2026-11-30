/**
 * PAN-5687: the permanent route auth guard.
 *
 * - Every route `makeRoutesLayer` registers is enumerated by building that
 *   layer against a recording router, so routes registered while a layer is
 *   built (`/ws/rpc`) are seen too.
 * - Every route under `/api/` or `/events/` must be refused by the remote
 *   request gate to a cross-site page, a DNS-rebinding page and a LAN peer
 *   with no credential, except the gate's own declared allowlists.
 * - `makeRoutesLayer` itself is served, so unplugging the gate from it (or
 *   dropping `global: true`) fails here, not only a change to the gate's rules.
 * - Every route outside `/api` and `/events` must be declared in
 *   `UNGATED_ROUTE_POLICIES`, with no stale entries.
 * - The raw Node listeners `installRawNodeHandlers` adds must match
 *   `RAW_NODE_HANDLERS`, so a new `server.on('upgrade')` fails here.
 *
 * Services a route layer needs while it is built are stubbed generically:
 * no route handler runs except the static fallback, which answers an
 * unregistered `/api` path with 404 before it touches any service.
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { CROSS_SITE_ALLOWLIST, REMOTE_GATE_ALLOWLIST, isGatedPath, remoteGateRejection } from '../remote-request-gate.js';
import { RAW_NODE_HANDLERS, UNGATED_ROUTE_POLICIES } from '../route-auth-policy.js';
import { gatePathname, requiredScopeFor, ROUTE_SCOPES } from '../route-scopes.js';
import { scopeSatisfies } from '../../../lib/access-tokens.js';
import { make as makeFindMyWay } from 'effect/unstable/http/FindMyWay';

const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'API_PORT', 'PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_ALLOWED_HOSTS', 'OVERDECK_EVENTS_TOKEN', 'OVERDECK_PUBLIC_LINK_ONLY', 'OVERDECK_DISABLE_DEACON', 'OVERDECK_ANYWHERE_SUPERVISOR'] as const;
const EXCHANGE_SURFACES = new Set(['POST /api/machines/exchange', 'POST /api/machines/approval-exchange', 'POST /api/phones/exchange', 'POST /api/connectors/exchange']);
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let home: string;
let routes: Array<{ method: string; path: string; surface: string }> = [];
let routesLayer: Layer.Layer<never, never, never>;
let services: Context.Context<never>;

/** A service stub: any method returns a no-op Effect. Only layer construction touches it. */
const stubService = new Proxy({}, { get: () => () => Effect.void });

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), 'pan-5687-route-auth-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'route-auth-policy-token';
  process.env.API_PORT = '3011';
  // OVERDECK_DISABLE_DEACON and OVERDECK_ANYWHERE_SUPERVISOR decide whether the channel listener installs (hostsMachineLinks).
  for (const key of ['PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_ALLOWED_HOSTS', 'OVERDECK_EVENTS_TOKEN', 'OVERDECK_PUBLIC_LINK_ONLY', 'OVERDECK_DISABLE_DEACON', 'OVERDECK_ANYWHERE_SUPERVISOR'] as const) delete process.env[key];
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();

  routesLayer = (await import('../server.js')).makeRoutesLayer as unknown as Layer.Layer<never, never, never>;
  const recorded: Array<{ method: string; path: string }> = [];
  const recorder = {
    [HttpRouter.TypeId]: HttpRouter.TypeId,
    prefixed: () => recorder,
    add: (method: string, path: string) => Effect.sync(() => { recorded.push({ method, path }); }),
    addAll: (all: ReadonlyArray<{ method: string; path: string }>) => Effect.sync(() => { for (const route of all) recorded.push(route); }),
    addGlobalMiddleware: () => Effect.void,
    asHttpEffect: () => Effect.die('unused'),
  };
  const stubs = new Map<string, unknown>();
  for (let attempt = 0; ; attempt++) {
    recorded.length = 0;
    const context = Context.makeUnsafe(new Map([...stubs, [HttpRouter.HttpRouter.key, recorder]]));
    const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(routesLayer)).pipe(Effect.provide(context as Context.Context<never>)));
    if (exit._tag === 'Success') break;
    const missing = String(exit.cause).match(/Service not found: (\S+)/);
    if (!missing || attempt > 40) throw new Error(`makeRoutesLayer did not build: ${String(exit.cause)}`);
    stubs.set(missing[1], stubService);
  }
  services = Context.makeUnsafe(stubs) as Context.Context<never>;
  const unique = new Map<string, { method: string; path: string; surface: string }>();
  for (const { method, path } of recorded) unique.set(`${method} ${path}`, { method, path, surface: `${method} ${path}` });
  routes = [...unique.values()];
}, 120_000);

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
  await rm(home, { recursive: true, force: true });
});

/** `/api/issues/:id/merge` → `/api/issues/x/merge`; a wildcard method probes as POST. */
function probe(route: { method: string; path: string }): { method: string; path: string; surface: string } {
  const method = route.method === '*' ? 'POST' : route.method;
  const path = route.path.replace(/:[A-Za-z0-9_]+/g, 'x').replace(/\*/g, 'x');
  return { method, path, surface: `${method} ${path}` };
}

function request(method: string, path: string, headers: Record<string, string>, peer: string) {
  return HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: '{}' }) }))
    .modify({ remoteAddress: Option.some(peer) });
}

/** Send one request through the served `makeRoutesLayer`. */
async function serve(method: string, path: string, headers: Record<string, string>, peer = '127.0.0.1') {
  const req = request(method, path, headers, peer);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(routesLayer),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, req),
  )).pipe(Effect.provide(services)));
  const raw = response as unknown as { status: number; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  return { status: raw.status, json: text ? JSON.parse(text) as Record<string, unknown> : null };
}

const gated = () => routes.filter((route) => isGatedPath(route.path));
const ungated = () => routes.filter((route) => !isGatedPath(route.path));

describe('route auth policy (PAN-5687)', () => {
  it('enumerates every registered route, including ones registered while a layer is built', () => {
    expect(routes.length).toBeGreaterThan(750);
    expect(routes.some((route) => route.surface === 'GET /ws/rpc')).toBe(true);
  });

  it('declares a guard and a reason for every route outside /api and /events', () => {
    const declared = new Set(UNGATED_ROUTE_POLICIES.map((policy) => policy.surface));
    const undeclared = ungated().map((route) => route.surface).filter((surface) => !declared.has(surface));
    expect(undeclared, 'add these to UNGATED_ROUTE_POLICIES in route-auth-policy.ts').toEqual([]);
    for (const policy of UNGATED_ROUTE_POLICIES) expect(policy.reason.trim().length, policy.surface).toBeGreaterThan(10);
  });

  it('keeps no stale UNGATED_ROUTE_POLICIES entries', () => {
    const present = new Set(ungated().map((route) => route.surface));
    expect(UNGATED_ROUTE_POLICIES.map((policy) => policy.surface).filter((surface) => !present.has(surface))).toEqual([]);
  });

  it('refuses every gated route to a cross-site page with 403 cross-site', () => {
    const wrong = gated().map(probe).filter((route) => !CROSS_SITE_ALLOWLIST.has(route.surface)).filter((route) => {
      const rejection = remoteGateRejection(request(route.method, route.path, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }, '127.0.0.1'), null);
      return !(rejection?.status === 403 && 'code' in rejection && rejection.code === 'cross-site');
    });
    expect(wrong.map((route) => route.surface)).toEqual([]);
  });

  it('refuses every gated route to a DNS-rebinding page with 403 host-not-allowed', () => {
    const wrong = gated().map(probe).filter((route) => !REMOTE_GATE_ALLOWLIST.has(route.surface)).filter((route) => {
      const rejection = remoteGateRejection(request(route.method, route.path, { host: 'rebind.evil.example:3011', 'sec-fetch-site': 'same-origin' }, '127.0.0.1'), null);
      // The channel-only exchange routes refuse every plain socket with 401 before the Host check.
      if (EXCHANGE_SURFACES.has(route.surface)) return rejection?.status !== 401;
      return !(rejection?.status === 403 && 'code' in rejection && rejection.code === 'host-not-allowed');
    });
    expect(wrong.map((route) => route.surface)).toEqual([]);
  });

  it('refuses every gated route to a LAN peer with no credential with 401', () => {
    const wrong = gated().map(probe).filter((route) => !REMOTE_GATE_ALLOWLIST.has(route.surface)).filter((route) =>
      remoteGateRejection(request(route.method, route.path, {}, '192.0.2.44'), null)?.status !== 401);
    expect(wrong.map((route) => route.surface)).toEqual([]);
  });

  it('serves makeRoutesLayer with the gate in front of the routes', async () => {
    // Probe POSTs go to an unregistered path: if the gate ever regresses, no route handler runs on the host.
    expect(await serve('POST', '/api/pan-5687-unregistered', { origin: 'https://evil.example', 'content-type': 'text/plain' }))
      .toMatchObject({ status: 403, json: { code: 'cross-site' } });
    expect(await serve('GET', '/api/settings', { 'sec-fetch-site': 'cross-site' }))
      .toMatchObject({ status: 403, json: { code: 'cross-site' } });
    expect(await serve('GET', '/api/settings', { host: 'rebind.evil.example:3011' }))
      .toMatchObject({ status: 403, json: { code: 'host-not-allowed' } });
    expect(await serve('GET', '/api/settings', {}, '192.0.2.44')).toMatchObject({ status: 401 });
    // Positive control: a trusted local caller passes the gate and reaches the static fallback.
    expect(await serve('GET', '/api/pan-5687-unregistered', { host: 'localhost:3011' })).toMatchObject({ status: 404, json: { error: 'Not Found' } });
  });

  it('accounts for every raw Node listener installRawNodeHandlers adds', async () => {
    const { installRawNodeHandlers } = await import('../server.js');
    const server = createServer();
    const baseline = new Map(server.eventNames().map((event) => [String(event), server.listenerCount(event)]));
    let on = server.on;
    let onReplacements = 0;
    Object.defineProperty(server, 'on', { configurable: true, get: () => on, set: (next: typeof server.on) => { onReplacements += 1; on = next; } });

    installRawNodeHandlers(server);

    const added: Record<string, number> = {};
    for (const event of server.eventNames()) {
      const delta = server.listenerCount(event) - (baseline.get(String(event)) ?? 0);
      if (delta !== 0) added[String(event)] = delta;
    }
    const declared: Record<string, number> = {};
    for (const handler of RAW_NODE_HANDLERS) {
      for (const [event, count] of Object.entries(handler.listeners)) declared[event] = (declared[event] ?? 0) + count;
    }
    expect(added, 'declare the new listener in RAW_NODE_HANDLERS (route-auth-policy.ts)').toEqual(declared);
    expect(onReplacements).toBe(RAW_NODE_HANDLERS.filter((handler) => handler.wrapsOn).length);
    for (const handler of RAW_NODE_HANDLERS) expect(handler.guard.trim().length, handler.name).toBeGreaterThan(10);
    server.close();
  });
});

/**
 * PAN-5687: the gate and the router agree on the route. find-my-way (the router's own matcher)
 * holds every route makeRoutesLayer registers; for hostile variants of each, the gate's verdict
 * (no credential needed, or a scope) is never weaker than the verdict for the route the router
 * runs. Unlisted routes need admin. The gate cannot read the router's match (it is global
 * middleware, ahead of the lookup), so this keeps the two parsers equivalent.
 */
describe('gate and router agree on every registered route (PAN-5687)', () => {
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
  type Verdict = 'none' | Parameters<typeof scopeSatisfies>[1];

  /** What the gate requires of an uncredentialed-or-token caller for `method path` (path as judged). */
  function gateVerdict(method: string, path: string): Verdict {
    if (!isGatedPath(path) || REMOTE_GATE_ALLOWLIST.has(`${method} ${path}`)) return 'none';
    return requiredScopeFor(method, path);
  }

  /** What the route the router runs requires: its own row, else admin. */
  function routeVerdict(method: string, pattern: string): Verdict {
    if (!isGatedPath(pattern) || REMOTE_GATE_ALLOWLIST.has(`${method} ${pattern}`)) return 'none';
    return ROUTE_SCOPES.find((row) => row.method === method && row.path === pattern)?.scope ?? 'admin';
  }

  const weaker = (gate: Verdict, route: Verdict) => route !== 'none' && (gate === 'none' || !scopeSatisfies([gate], route));

  function variants(path: string): string[] {
    const parts = path.split('/');
    const out = [
      path, `${path}/`, `${path};x`, `${path};/costs`, `${path};/x/../y`, `${path}?a=1`, `${path}#f`,
      `http://h${path}`, `https://h${path}`, `http://h${path}/../../x`, `//h${path}`,
      path.replace('/', '//'), `${path}/.`, `${path}/..`, `${path}/%2e`, `${path}/%2E%2E`, `${path}%2F..%2Fx`,
      `${path}/x%2F..%2F..`, `${path}/..%252F`, `/x/..${path}`, `/.${path}`,
    ];
    for (let i = 1; i < parts.length; i++) {
      const at = (seg: string) => parts.map((p, j) => (j === i ? seg : p)).join('/');
      out.push(at(`${parts[i]};x`), at('%2e'), at('%2E%2E'), at(`${parts[i]}%2F..`), at('..%2F..%2F..%2Fassets'));
    }
    return out;
  }

  it('never lets the gate judge a target more leniently than the route the router runs', () => {
    const router = makeFindMyWay<string>();
    for (const route of routes) {
      for (const method of route.method === '*' ? METHODS : [route.method]) {
        try {
          router.on(method as 'GET', route.path, route.path);
        } catch {
          // A pattern already registered for this method keeps its first route.
        }
      }
    }
    const disagreements: string[] = [];
    let checked = 0;
    for (const route of routes) {
      const concrete = route.path.replace(/:[A-Za-z0-9_]+/g, 'v').replace(/\*/g, 'v');
      for (const method of route.method === '*' ? METHODS : [route.method]) {
        for (const target of variants(concrete)) {
          const judged = gatePathname(target);
          if (judged === null) continue; // refused (400)
          if (judged.startsWith('/api/conversations/@')) continue; // the linked proxy judges the inner route
          const match = router.find(method as 'GET', target);
          if (match === undefined) continue; // 404
          checked++;
          const gate = gateVerdict(method, judged);
          const ran = routeVerdict(method, match.handler);
          if (weaker(gate, ran)) disagreements.push(`${method} ${target}: gate ${gate} (as ${judged}), router runs ${match.handler} (${ran})`);
        }
      }
    }
    expect(checked).toBeGreaterThan(routes.length);
    expect(disagreements).toEqual([]);
  });
});

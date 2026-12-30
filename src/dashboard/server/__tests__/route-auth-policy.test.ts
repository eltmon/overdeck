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
 *   `RAW_NODE_HANDLERS`, so a new `onUpgrade` route or `server.on('upgrade')` fails here.
 * - For hostile variants of every registered route, the gate never judges a
 *   target by a weaker scope than the route find-my-way (the router's own
 *   matcher, loaded as HttpRouter loads it) would run (PAN-5747).
 *
 * Services a route layer needs while it is built are stubbed generically:
 * no route handler runs except the static fallback, which answers an
 * unregistered `/api` path with 404 before it touches any service.
 */
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { layer as httpPlatformLayer } from '@effect/platform-node/NodeHttpPlatform';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Context, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { invalidateRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { _resetTrustedOriginsForTests } from '../routes/origin-validation.js';
import { CHANNEL_ONLY_SURFACES, CROSS_SITE_ALLOWLIST, REMOTE_GATE_ALLOWLIST, isGatedPath, remoteGateRejection } from '../remote-request-gate.js';
import { RAW_NODE_HANDLERS, UNGATED_ROUTE_POLICIES } from '../route-auth-policy.js';
import { make as makeFindMyWay } from 'effect/http/FindMyWay';
import { scopeSatisfies, type AccessTokenScope } from '../../../lib/access-tokens.js';
import { keepFirstPageFiles } from '../static-file.js';
import { gatePathname, requiredScopeFor, ROUTE_SCOPES } from '../route-scopes.js';
import { upgradeFallbackCount, upgradeRouteNames } from '../upgrade-dispatcher.js';
import { concrete, variants } from './gate-target-variants.js';

const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'API_PORT', 'PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_ALLOWED_HOSTS', 'OVERDECK_EVENTS_TOKEN', 'OVERDECK_PUBLIC_LINK_ONLY', 'OVERDECK_DISABLE_DEACON', 'OVERDECK_ANYWHERE_SUPERVISOR'] as const;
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
    const missing = String(exit.cause).match(/Service not found: ([^\s)]+)/);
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
      // The channel-only routes refuse every plain socket with 401 before the Host check.
      if (CHANNEL_ONLY_SURFACES.has(route.surface)) return rejection?.status !== 401;
      return !(rejection?.status === 403 && 'code' in rejection && rejection.code === 'host-not-allowed');
    });
    expect(wrong.map((route) => route.surface)).toEqual([]);
  });

  it('refuses every gated route to a LAN peer with no credential with 401', () => {
    const wrong = gated().map(probe).filter((route) => !REMOTE_GATE_ALLOWLIST.has(route.surface)).filter((route) =>
      remoteGateRejection(request(route.method, route.path, {}, '192.0.2.44'), null)?.status !== 401);
    expect(wrong.map((route) => route.surface)).toEqual([]);
  });

  it('reaches every fixed path by its own route, beside parameters and wildcards (PAN-4551)', () => {
    const router = makeFindMyWay<string>();
    for (const { method, path, surface } of routes) {
      if (method === '*') router.all(path, surface);
      else router.on(method as 'GET', path, surface);
    }
    const fixed = routes.filter(({ path }) => !/[:*]/.test(path));
    expect(fixed.length).toBeGreaterThan(100);
    const wrong = fixed.filter(({ method, path, surface }) => router.find(method === '*' ? 'GET' : method as 'GET', path)?.handler !== surface);
    expect(wrong).toEqual([]);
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

  // Walks every hostile variant of every gated route (more than 10k targets), so it
  // outgrows the 5 s default on a loaded CI runner as routes are added (PAN-6160).
  it('never lets the gate judge a target by a weaker scope than the registered route the router runs (PAN-5747)', { timeout: 30_000 }, () => {
    // Loaded as HttpRouter loads routes: in registration order, and a `/*` route also without its `/*`.
    const router = makeFindMyWay<number>();
    const register = (method: string, path: string, index: number) => {
      try {
        if (method === '*') router.all(path, index);
        else router.on(method as 'GET', path, index);
      } catch {
        // A duplicate pattern keeps its first route, as the real router does.
      }
    };
    routes.forEach((route, index) => {
      register(route.method, route.path, index);
      if (route.path.endsWith('/*')) register(route.method, route.path.slice(0, -2), index);
    });
    /** The scope the gate demands for `METHOD path`; null when it lets the request through uncredentialed. */
    const gateScopes = new Map<string, AccessTokenScope | null>();
    const gateScope = (method: string, path: string) => {
      // Pure over constant tables, and only ~1.7k of ~18k judged paths are distinct (PAN-6160).
      const key = `${method} ${path}`;
      const cached = gateScopes.get(key);
      if (cached !== undefined) return cached; // a stored null (open) is a hit, never a miss
      const scope = !isGatedPath(path) || REMOTE_GATE_ALLOWLIST.has(key) ? null : requiredScopeFor(method, path);
      gateScopes.set(key, scope);
      return scope;
    };
    /** `/api/x/:issueId/y` and `/api/x/:id/y` name the same route. */
    const shape = (path: string) => path.toLowerCase().replace(/:[a-z0-9_]+/g, ':');
    /** Each ROUTE_SCOPES row by `METHOD shape`; the first row for a key wins, as `find` did. */
    const ownRowScopes = new Map<string, AccessTokenScope>();
    for (const row of ROUTE_SCOPES) {
      const key = `${row.method} ${shape(row.path)}`;
      if (!ownRowScopes.has(key)) ownRowScopes.set(key, row.scope);
    }
    /**
     * The scope a route itself was given: its own ROUTE_SCOPES row, else admin; null when the
     * policy declares it open. Never another row's pattern, so an unlisted route that a weaker
     * `:param` row happens to match is still expected at admin.
     */
    const routeScope = (method: string, path: string) => {
      if (REMOTE_GATE_ALLOWLIST.has(`${method} ${path.toLowerCase()}`)) return null;
      return ownRowScopes.get(`${method} ${shape(path)}`) ?? 'admin';
    };

    let checked = 0;
    const disagreements: string[] = [];
    for (const route of gated()) {
      const method = route.method === '*' ? 'POST' : route.method;
      for (const target of variants(concrete(route.path))) {
        const judged = gatePathname(target);
        if (judged === null) continue; // refused (400)
        if (judged.startsWith('/api/conversations/@') || judged.startsWith('/conv/@')) continue; // the linked proxy re-judges
        const match = router.find(method as 'GET', target);
        if (match === undefined) continue; // the router answers 404
        const ran = routes[match.handler]!;
        if (!isGatedPath(ran.path)) continue; // an ungated route's own guard is declared in UNGATED_ROUTE_POLICIES
        const needed = routeScope(method, ran.path);
        if (needed === null) continue; // the route is open by declaration
        checked++;
        const judgedScope = gateScope(method, judged);
        if (judgedScope === null || !scopeSatisfies([judgedScope], needed)) {
          disagreements.push(`${method} ${target}: gate ${judgedScope ?? 'open'} (as ${judged}), router runs ${ran.surface} (${needed})`);
        }
      }
    }
    expect(checked).toBeGreaterThan(10_000);
    expect(disagreements).toEqual([]);
  });

  it('answers the files of the page inside GET *, from memory when they are kept (PAN-7369)', async () => {
    const site = join(home, 'site');
    await mkdir(join(site, 'assets'), { recursive: true });
    await writeFile(join(site, 'index.html'), '<script type="module" src="/assets/index-a1.js"></script>');
    await writeFile(join(site, 'assets', 'index-a1.js'), 'first page');
    process.env.OVERDECK_FRONTEND_DIR = site;
    await keepFirstPageFiles(site);
    await rm(join(site, 'assets'), { recursive: true });
    const ask = async (path: string) => {
      const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
        HttpRouter.toHttpEffect(routesLayer),
        (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request('GET', path, {}, '127.0.0.1')),
      )).pipe(Effect.provide(Layer.mergeAll(httpPlatformLayer, nodeServicesLayer)), Effect.provide(services)));
      return HttpServerResponse.toWeb(response as HttpServerResponse.HttpServerResponse);
    };
    try {
      const kept = await ask('/assets/index-a1.js');
      expect([kept.status, await kept.text()]).toEqual([200, 'first page']);
      expect((await ask('/assets/gone-a1.js')).status).toBe(404);
      expect((await ask('/..%2fsecret.js')).status).toBe(400);
    } finally {
      delete process.env.OVERDECK_FRONTEND_DIR;
      await keepFirstPageFiles(site);
    }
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
    expect(upgradeRouteNames(server)).toEqual(RAW_NODE_HANDLERS.filter((handler) => handler.upgradeRoute).map((handler) => handler.name));
    expect(upgradeFallbackCount(server), "use onUpgrade, not server.on('upgrade')").toBe(0);
    expect(onReplacements).toBe(RAW_NODE_HANDLERS.filter((handler) => handler.wrapsOn).length);
    for (const handler of RAW_NODE_HANDLERS) expect(handler.guard.trim().length, handler.name).toBeGreaterThan(10);
    server.close();
  });
});

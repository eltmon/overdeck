/**
 * PAN-5687: the permanent route auth guard. Every route `makeRoutesLayer`
 * registers must have a declared auth policy:
 *
 * - a route under `/api/` or `/events/` is guarded by the remote request gate,
 *   and this test proves the gate refuses it to a cross-site page, to a
 *   DNS-rebinding page and to a LAN peer with no credential, except the
 *   surfaces the gate's own allowlists declare;
 * - any other route must appear in `UNGATED_ROUTE_POLICIES` with its guard and
 *   a reason, and that list may hold no stale entries.
 *
 * Routes are enumerated at runtime by recording every `HttpRouter.add` call
 * made while `server.ts` (and through it every route module) is imported.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Option } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const registered = vi.hoisted(() => [] as Array<{ method: string; path: string }>);

vi.mock('effect/unstable/http', async (importOriginal) => {
  const mod = await importOriginal<typeof import('effect/unstable/http')>();
  const add = ((method: string, path: string, ...rest: unknown[]) => {
    registered.push({ method, path });
    return (mod.HttpRouter.add as (...args: unknown[]) => unknown)(method, path, ...rest);
  }) as typeof mod.HttpRouter.add;
  return { ...mod, HttpRouter: { ...mod.HttpRouter, add } };
});

const { HttpServerRequest } = await import('effect/unstable/http');
const { _resetInternalTokenCacheForTests } = await import('../../../lib/internal-token.js');
const { invalidateRemoteAccessConfig } = await import('../../../lib/remote-access/config.js');
const { _resetTrustedOriginsForTests } = await import('../routes/origin-validation.js');
const { CROSS_SITE_ALLOWLIST, REMOTE_GATE_ALLOWLIST, isGatedPath, remoteGateRejection } = await import('../remote-request-gate.js');
const { UNGATED_ROUTE_POLICIES } = await import('../route-auth-policy.js');

const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'API_PORT', 'PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_ALLOWED_HOSTS', 'OVERDECK_EVENTS_TOKEN', 'OVERDECK_PUBLIC_LINK_ONLY'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let home: string;
let routes: Array<{ method: string; path: string; surface: string }> = [];

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = await mkdtemp(join(tmpdir(), 'pan-5687-route-auth-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'route-auth-policy-token';
  process.env.API_PORT = '3011';
  for (const key of ['PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS', 'OVERDECK_ALLOWED_HOSTS', 'OVERDECK_EVENTS_TOKEN', 'OVERDECK_PUBLIC_LINK_ONLY'] as const) delete process.env[key];
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  invalidateRemoteAccessConfig();
  await import('../server.js');
  const unique = new Map<string, { method: string; path: string; surface: string }>();
  for (const { method, path } of registered) unique.set(`${method} ${path}`, { method, path, surface: `${method} ${path}` });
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
  return HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, { method, headers }))
    .modify({ remoteAddress: Option.some(peer) });
}

const gated = () => routes.filter((route) => isGatedPath(route.path));
const ungated = () => routes.filter((route) => !isGatedPath(route.path));

describe('route auth policy (PAN-5687)', () => {
  it('enumerates the registered routes', () => {
    expect(routes.length).toBeGreaterThan(300);
    expect(gated().length).toBeGreaterThan(300);
  });

  it('declares a guard and a reason for every route outside /api and /events', () => {
    const declared = new Map(UNGATED_ROUTE_POLICIES.map((policy) => [policy.surface, policy]));
    const undeclared = ungated().map((route) => route.surface).filter((surface) => !declared.has(surface));
    expect(undeclared, 'add these to UNGATED_ROUTE_POLICIES in route-auth-policy.ts').toEqual([]);
    for (const policy of UNGATED_ROUTE_POLICIES) expect(policy.reason.trim().length, policy.surface).toBeGreaterThan(10);
  });

  it('keeps no stale UNGATED_ROUTE_POLICIES entries', () => {
    const present = new Set(ungated().map((route) => route.surface));
    const stale = UNGATED_ROUTE_POLICIES.filter((policy) => !policy.registeredAtLayerBuild)
      .map((policy) => policy.surface).filter((surface) => !present.has(surface));
    expect(stale).toEqual([]);
  });

  it('refuses every gated route to a cross-site page in the operator browser', () => {
    const passed = gated().map(probe).filter((route) => !CROSS_SITE_ALLOWLIST.has(route.surface)).filter((route) =>
      remoteGateRejection(request(route.method, route.path, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }, '127.0.0.1'), null) === null);
    expect(passed.map((route) => route.surface)).toEqual([]);
  });

  it('refuses every gated route to a DNS-rebinding page (foreign Host, no credential)', () => {
    const passed = gated().map(probe).filter((route) => !REMOTE_GATE_ALLOWLIST.has(route.surface)).filter((route) =>
      remoteGateRejection(request(route.method, route.path, { host: 'rebind.evil.example:3011', 'sec-fetch-site': 'same-origin' }, '127.0.0.1'), null) === null);
    expect(passed.map((route) => route.surface)).toEqual([]);
  });

  it('refuses every gated route to a LAN peer with no credential', () => {
    const passed = gated().map(probe).filter((route) => !REMOTE_GATE_ALLOWLIST.has(route.surface)).filter((route) =>
      remoteGateRejection(request(route.method, route.path, {}, '192.0.2.44'), null) === null);
    expect(passed.map((route) => route.surface)).toEqual([]);
  });
});

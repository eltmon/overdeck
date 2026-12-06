/**
 * PAN-5687: the request gate and the router must agree on which route a target reaches. A
 * corpus of hostile targets runs through gatePathname + requiredScopeFor and through find-my-way
 * (the router's own matcher with the router's default config, built from the scope table): for every target the gate does not
 * refuse, the gate never judges it by a weaker scope than the row the router would run.
 */
import { make as makeFindMyWay } from 'effect/unstable/http/FindMyWay';
import { describe, expect, it } from 'vitest';

import { scopeSatisfies } from '../../../lib/access-tokens.js';
import { gatePathname, requiredScopeFor, ROUTE_SCOPES } from '../route-scopes.js';
import { concrete, variants } from './gate-target-variants.js';

const router = makeFindMyWay<number>();
for (const [index, row] of ROUTE_SCOPES.entries()) {
  try {
    router.on(row.method as 'GET', row.path, index);
  } catch {
    // A duplicate pattern keeps its first row, as find() would.
  }
}

describe('gate and router agree on the route (PAN-5687)', () => {
  const targets = ROUTE_SCOPES.flatMap((row) => variants(concrete(row.path)).map((target) => ({ method: row.method, target })));

  it(`never judges a target by a weaker scope than the router's row (${targets.length} targets)`, () => {
    const disagreements: string[] = [];
    for (const { method, target } of targets) {
      const judged = gatePathname(target);
      if (judged === null) continue; // refused (400)
      if (judged.startsWith('/api/conversations/@') || judged.startsWith('/conv/@')) continue; // the linked proxy re-judges
      const match = router.find(method as 'GET', target);
      if (match === undefined) continue; // no listed route: the real router 404s or runs an unlisted (admin) route
      const routerScope = ROUTE_SCOPES[match.handler]!.scope;
      const gateScope = requiredScopeFor(method, judged);
      if (!scopeSatisfies([gateScope], routerScope)) disagreements.push(`${method} ${target}: gate ${gateScope} (as ${judged}), router ${routerScope} (${ROUTE_SCOPES[match.handler]!.path})`);
    }
    expect(disagreements).toEqual([]);
  });

  it('refuses absolute-form targets, empty segments and dot segments', () => {
    for (const target of ['http://h/api/x', 'https://h/api/x', '/api/x/%2e', '/api/x/..', '/api/%2e%2e/x']) {
      expect(gatePathname(target), target).toBeNull();
    }
    // Repeated slashes collapse and case folds, as the router does.
    expect(gatePathname('//api//issues///PAN-1')).toBe('/api/issues/pan-1');
    expect(gatePathname('/api/issues/RESOURCE-ALLOCATED')).toBe('/api/issues/resource-allocated');
    expect(gatePathname('/api/issues/resource-allocated;/costs')).toBe('/api/issues/resource-allocated');
    expect(gatePathname('/conv/%40env%2Fname')).toBe('/conv/@env/name');
  });
});

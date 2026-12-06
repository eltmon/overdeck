/** PAN-6054 (D-6): plan usage is quota state, so read:state reads it and operate refreshes it. */
import { describe, expect, it } from 'vitest';

import { ROUTE_SCOPES, requiredScopeFor } from '../route-scopes.js';

describe('plan-usage route scopes', () => {
  it('maps GET /api/plan-usage to read:state and POST /api/plan-usage/refresh to operate', () => {
    expect(requiredScopeFor('GET', '/api/plan-usage')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/plan-usage/refresh')).toBe('operate');
  });

  it('maps GET /api/plan-usage/tightest to read:state and keeps the machines readout admin-only (PAN-6058)', () => {
    expect(requiredScopeFor('GET', '/api/plan-usage/tightest')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/plan-usage/machines')).toBe('admin');
  });

  it('keeps GET /api/plan-usage/emails admin-only', () => {
    expect(requiredScopeFor('GET', '/api/plan-usage/emails')).toBe('admin');
  });

  // PAN-6058 (D-9): agent tokens hold operate and conversation tokens approve, so every
  // account or credit mutation stays admin-only: an operator click, never an agent or phone.
  it('has no scope row for any account action or the redeem route, so they stay admin-only', () => {
    const mutations = ROUTE_SCOPES.filter((row) =>
      row.path.startsWith('/api/plan-usage/accounts') || row.path.startsWith('/api/plan-usage/reset-credits'));
    expect(mutations).toEqual([]);
    for (const path of ['switch', 'restart-sessions', 'sign-in', 'native-swap']) {
      expect(requiredScopeFor('POST', `/api/plan-usage/accounts/${path}`)).toBe('admin');
    }
    expect(requiredScopeFor('POST', '/api/plan-usage/reset-credits/redeem')).toBe('admin');
  });
});

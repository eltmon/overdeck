/** PAN-6054 (D-6): plan usage is quota state, so read:state reads it and operate refreshes it. */
import { describe, expect, it } from 'vitest';

import { requiredScopeFor } from '../route-scopes.js';

describe('plan-usage route scopes', () => {
  it('maps GET /api/plan-usage to read:state and POST /api/plan-usage/refresh to operate', () => {
    expect(requiredScopeFor('GET', '/api/plan-usage')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/plan-usage/refresh')).toBe('operate');
  });

  it('keeps GET /api/plan-usage/emails admin-only', () => {
    expect(requiredScopeFor('GET', '/api/plan-usage/emails')).toBe('admin');
  });
});

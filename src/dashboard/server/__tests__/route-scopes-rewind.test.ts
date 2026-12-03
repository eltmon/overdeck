/** PAN-5852 WI-8: the Edit from here routes resolve to their documented scopes. */
import { describe, expect, it } from 'vitest';

import { ROUTE_SCOPES, requiredScopeFor } from '../route-scopes.js';

describe('rewind route scopes (PAN-5852)', () => {
  it('reads the options with read:conversations and rewinds with operate', () => {
    expect(requiredScopeFor('GET', '/api/conversations/conv-a/rewind/options')).toBe('read:conversations');
    expect(requiredScopeFor('POST', '/api/conversations/conv-a/rewind')).toBe('operate');
  });

  it('lists each path once', () => {
    const paths = ROUTE_SCOPES.map((row) => `${row.method} ${row.path}`);
    expect(paths.filter((path) => path === 'GET /api/conversations/:name/rewind/options')).toHaveLength(1);
    expect(paths.filter((path) => path === 'POST /api/conversations/:name/rewind')).toHaveLength(1);
  });
});

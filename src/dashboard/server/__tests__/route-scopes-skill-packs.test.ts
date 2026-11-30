/** PAN-5683 WI-2: route-scope rows for the four skill-pack routes used by agent MCP tools. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Option } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { AGENT_TOKEN_SCOPES } from '../../../lib/mcp/agent-token.js';
import { requiredScopeFor } from '../route-scopes.js';
import { _resetDashboardSessionTokenForTests, rejectUnsafeDashboardMutationRequest } from '../routes/dashboard-auth.js';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

function fakeRequest(headers: Record<string, string>, route: { method: string; url: string }) {
  return { ...route, headers, remoteAddress: Option.none() } as unknown as Parameters<typeof rejectUnsafeDashboardMutationRequest>[0];
}

async function bodyOf(response: ReturnType<typeof rejectUnsafeDashboardMutationRequest>) {
  const raw = response as unknown as { body: { body?: Uint8Array } };
  return JSON.parse(new TextDecoder().decode(raw.body.body));
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5683-skill-packs-scope-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = 'skill-packs-scope-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('skill-pack route scopes (PAN-5683 AC)', () => {
  it('maps the listing to read:state and the mutations to operate', () => {
    expect(requiredScopeFor('GET', '/api/skills/packs/available')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/skills/packs/preview')).toBe('operate');
    expect(requiredScopeFor('POST', '/api/skills/packs')).toBe('operate');
    expect(requiredScopeFor('PUT', '/api/skills/overrides')).toBe('operate');
  });

  it('keeps the admin default for GET /api/skills/overrides and routes with no row', () => {
    expect(requiredScopeFor('GET', '/api/skills/overrides')).toBe('admin');
    expect(requiredScopeFor('DELETE', '/api/skills/packs')).toBe('admin');
    expect(requiredScopeFor('POST', '/api/skills/packs/available')).toBe('admin');
  });
});

describe('skill-pack mutation gate (PAN-5683 AC)', () => {
  const json = { 'content-type': 'application/json' };
  const routes = [
    { method: 'POST', url: '/api/skills/packs/preview' },
    { method: 'POST', url: '/api/skills/packs' },
    { method: 'PUT', url: '/api/skills/overrides' },
  ];

  it.each(routes)('admits a work-agent token with a JSON body on $method $url', async (route) => {
    const { token } = await createAccessToken({ name: 'agent', scopes: [...AGENT_TOKEN_SCOPES.work], kind: 'token' });
    const request = fakeRequest({ ...json, authorization: `Bearer ${token}` }, route);
    expect(rejectUnsafeDashboardMutationRequest(request)).toBeNull();
  });

  it.each(routes)('403s a review-agent token with missingScope operate on $method $url', async (route) => {
    const { token } = await createAccessToken({ name: 'reviewer', scopes: [...AGENT_TOKEN_SCOPES.review], kind: 'token' });
    const request = fakeRequest({ ...json, authorization: `Bearer ${token}` }, route);
    const rejection = rejectUnsafeDashboardMutationRequest(request);
    expect(rejection?.status).toBe(403);
    expect(await bodyOf(rejection)).toEqual({ error: 'insufficient_scope', missingScope: 'operate' });
  });
});

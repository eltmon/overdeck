/**
 * PAN-4649 W-8: the `/mcp` route's own credential checks (D-4649-4), its 405
 * answers, and a stateless `tools/list` round trip, under a temporary
 * OVERDECK_HOME with the real access-token registry. The dashboard API the
 * tools would call is a stub; the end-to-end proxying is `mcp-acceptance`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LAN_PEER = '192.0.2.44';
const INTERNAL_TOKEN = 'mcp-route-internal-token-0123456789';
const originalHome = process.env.OVERDECK_HOME;
const originalPort = { API_PORT: process.env.API_PORT, PORT: process.env.PORT, DASHBOARD_URL: process.env.DASHBOARD_URL };
const home = mkdtempSync(join(tmpdir(), 'pan-4649-mcp-route-'));
process.env.OVERDECK_HOME = home;
// PAN-4945: the 401 challenge names the trusted origin matching Host, so pin the port.
process.env.API_PORT = '3011';
delete process.env.PORT;
delete process.env.DASHBOARD_URL;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, revokeAccessToken } = await import('../../../lib/access-tokens.js');
const { _setAgentIsolationEnabledForTests } = await import('../../../lib/agent-isolation/config.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../lib/internal-token.js');
const { ALL_TOOLS } = await import('../../../lib/mcp/server.js');
const { invalidatePublicMcpConfig } = await import('../../../lib/mcp/public-mcp.js');
const { _resetDashboardSessionTokenForTests } = await import('../routes/dashboard-auth.js');
const { markRelaySocket } = await import('../public-ingress.js');
const { _resetTrustedOriginsForTests } = await import('../routes/origin-validation.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { makeMcpRouteLayer } = await import('../routes/mcp.js');
const { McpUsageTelemetry } = await import('../../../lib/telemetry/mcp.js');

const app = Layer.mergeAll(
  remoteRequestGateLayer,
  makeMcpRouteLayer({ makeApi: () => ({ request: async () => ({ status: 200, json: [] }) }) }),
);

const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

interface SentResponse {
  status: number;
  headers: Record<string, string>;
  json: unknown;
}

async function send(method: string, headers: Record<string, string>, body?: string, target: Layer.Layer<never> = app): Promise<SentResponse> {
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/mcp', { method, headers, body }))
    .modify({ remoteAddress: Option.some(LAN_PEER) });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(target),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  const text = raw.body.body ? new TextDecoder().decode(raw.body.body) : '';
  return { status: raw.status, headers: raw.headers, json: text ? JSON.parse(text) : null };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

afterAll(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  for (const [name, value] of Object.entries(originalPort)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetTrustedOriginsForTests();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  _resetTrustedOriginsForTests();
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _setAgentIsolationEnabledForTests(null);
});

describe('/mcp route (PAN-4649 W-8)', () => {
  it('refuses a request with no credential (401)', async () => {
    const response = await send('POST', MCP_HEADERS, TOOLS_LIST);
    expect(response.status).toBe(401);
    expect(response.json).toEqual({ error: 'unauthorized' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('refuses the internal token: MCP is always fenced (403)', async () => {
    const response = await send('POST', { ...MCP_HEADERS, [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN }, TOOLS_LIST);
    expect(response.status).toBe(403);
    expect(response.json).toEqual({ error: expect.stringContaining('without admin scope') });
  });

  it('refuses an admin token (403)', async () => {
    const { token } = await createAccessToken({ name: 'too-strong', scopes: ['admin'], kind: 'token' });
    expect((await send('POST', { ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST)).status).toBe(403);
  });

  it('refuses a paired-device credential (403)', async () => {
    const { token } = await createAccessToken({ name: 'phone', scopes: ['read:conversations'], kind: 'device' });
    expect((await send('POST', { ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST)).status).toBe(403);
  });

  it('refuses an untrusted Origin even with a valid token (403)', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:conversations'], kind: 'token' });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token), origin: 'https://evil.example' }, TOOLS_LIST);
    expect(response.status).toBe(403);
  });

  it('answers GET and DELETE with 405 and Allow: POST', async () => {
    for (const method of ['GET', 'DELETE']) {
      const response = await send(method, {});
      expect(response.status, method).toBe(405);
      expect(response.headers['allow'], method).toBe('POST');
      expect(response.json, method).toEqual({ error: 'method_not_allowed' });
    }
  });

  it('lists its visible tools for a valid MCP token, then refuses the token after revocation', async () => {
    const { token, record } = await createAccessToken({ name: 'mcp', scopes: ['read:state', 'read:conversations', 'operate'], kind: 'token' });
    const headers = { ...MCP_HEADERS, ...bearer(token) };

    const listed = await send('POST', headers, TOOLS_LIST);
    expect(listed.status).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.headers['mcp-session-id']).toBeUndefined();
    const result = (listed.json as { result: { tools: Array<{ name: string }> } }).result;
    expect(result.tools.map((tool) => tool.name)).toEqual(ALL_TOOLS.filter((tool) => tool.scope !== 'approve' && tool.audience === 'any').map((tool) => tool.name));

    await revokeAccessToken(record.id);
    expect((await send('POST', headers, TOOLS_LIST)).status).toBe(401);
  });

  it('with isolation on, drops the fourteen fenced tools for a work-role agent token but not for a non-agent token with the same scopes (PAN-6304)', async () => {
    _setAgentIsolationEnabledForTests(true);
    const scopes = ['read:state', 'read:conversations', 'operate'];
    const { token: workToken } = await createAccessToken({ name: 'work', scopes, kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
    const { token: humanToken } = await createAccessToken({ name: 'human', scopes, kind: 'token' });

    const workListed = await send('POST', { ...MCP_HEADERS, ...bearer(workToken) }, TOOLS_LIST);
    const workNames = (workListed.json as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
    expect(workNames).not.toContain('search_conversations');
    expect(workNames).not.toContain('list_pending_input');

    const humanListed = await send('POST', { ...MCP_HEADERS, ...bearer(humanToken) }, TOOLS_LIST);
    const humanNames = (humanListed.json as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
    expect(humanNames).toContain('search_conversations');
    expect(humanNames).toContain('list_pending_input');
  });
});

describe('/mcp OAuth challenge (PAN-4945)', () => {
  const CHALLENGE = 'Bearer resource_metadata="http://localhost:3011/.well-known/oauth-protected-resource/mcp"';

  it('names the protected-resource metadata on a 401 for a trusted host', async () => {
    const response = await send('POST', { ...MCP_HEADERS, host: 'localhost:3011' }, TOOLS_LIST);
    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe(CHALLENGE);
  });

  it('sends no challenge for an unknown host', async () => {
    const response = await send('POST', { ...MCP_HEADERS, host: 'evil.example' }, TOOLS_LIST);
    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
  });

  it('serves an OAuth access token until it expires, then answers 401 with the challenge', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
    const { token } = await createAccessToken({
      name: 'Claude (OAuth)', scopes: ['read:state', 'read:conversations', 'tell'], kind: 'token',
      oauthClientId: `odc_${'1'.repeat(32)}`, oauthFamilyId: '2'.repeat(32), expiresAt,
    });
    const headers = { ...MCP_HEADERS, ...bearer(token), host: 'localhost:3011' };
    const listed = await send('POST', headers, TOOLS_LIST);
    expect(listed.status).toBe(200);
    expect((listed.json as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(0);

    vi.setSystemTime(Date.parse(expiresAt) + 1);
    const expired = await send('POST', headers, TOOLS_LIST);
    expect(expired.status).toBe(401);
    expect(expired.headers['www-authenticate']).toBe(CHALLENGE);
  });
});

describe('/mcp over Tailscale Funnel (PAN-4947 FR-3)', () => {
  const FUNNEL = { 'tailscale-funnel-request': '?1' };

  beforeEach(() => {
    // The gate opens /mcp to Funnel only while the public MCP switch is on.
    writeFileSync(join(home, 'config.yaml'), 'mcp:\n  public:\n    enabled: true\n');
    invalidatePublicMcpConfig();
  });

  afterEach(() => {
    rmSync(join(home, 'config.yaml'), { force: true });
    invalidatePublicMcpConfig();
  });

  it('refuses a plain token over Funnel and serves it without Funnel', async () => {
    const { token } = await createAccessToken({ name: 'cli', scopes: ['read:state'], kind: 'token' });
    const funneled = await send('POST', { ...MCP_HEADERS, ...FUNNEL, ...bearer(token) }, TOOLS_LIST);
    expect(funneled.status).toBe(403);
    expect(funneled.json).toEqual({ error: 'public MCP accepts only OAuth sign-ins' });
    expect((await send('POST', { ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST)).status).toBe(200);
  });

  it('serves an OAuth token over Funnel', async () => {
    const { token } = await createAccessToken({
      name: 'xAI (OAuth)', scopes: ['read:state', 'read:conversations', 'tell'], kind: 'token',
      oauthClientId: `odc_${'3'.repeat(32)}`, oauthFamilyId: '4'.repeat(32),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    const listed = await send('POST', { ...MCP_HEADERS, ...FUNNEL, ...bearer(token) }, TOOLS_LIST);
    expect(listed.status).toBe(200);
    expect((listed.json as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(0);
  });

  it('refuses an agent token over Funnel', async () => {
    const { token } = await createAccessToken({
      name: 'agent', scopes: ['read:state', 'operate'], kind: 'token',
      agentId: 'agent-pan-1', agentKind: 'agent', role: 'work',
    });
    const funneled = await send('POST', { ...MCP_HEADERS, ...FUNNEL, ...bearer(token) }, TOOLS_LIST);
    expect(funneled.status).toBe(403);
    expect(funneled.json).toEqual({ error: 'public MCP accepts only OAuth sign-ins' });
  });
});

describe('/mcp over the overdeck.ai relay (PAN-5492 FR-6)', () => {
  const HOST = 'abcdefghijk2.mcp.overdeck.ai';

  beforeEach(() => {
    writeFileSync(
      join(home, 'config.yaml'),
      `mcp:\n  public:\n    enabled: true\n    relay:\n      enabled: true\n      hostname: ${HOST}\n      shared: true\n`,
    );
    invalidatePublicMcpConfig();
  });

  afterEach(() => {
    rmSync(join(home, 'config.yaml'), { force: true });
    invalidatePublicMcpConfig();
  });

  /** POST /mcp on a relay-tagged socket (PAN-6240: `via: 'gateway'` for the shared address's gateway). */
  async function sendRelay(headers: Record<string, string>, body?: string, via?: 'gateway'): Promise<SentResponse> {
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp: '198.51.100.7', via });
    const base = HttpServerRequest.fromWeb(new Request('http://dashboard.test/mcp', { method: 'POST', headers: { host: 'evil.example', ...headers }, body }));
    Object.defineProperty(base.source, 'socket', { value: socket });
    const request = base.modify({ remoteAddress: Option.some('127.0.0.1') });
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(app),
      (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
    )));
    const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
    const text = raw.body.body ? new TextDecoder().decode(raw.body.body) : '';
    return { status: raw.status, headers: raw.headers, json: text ? JSON.parse(text) : null };
  }

  it('refuses a non-OAuth token with PUBLIC_OAUTH_ONLY', async () => {
    const { token } = await createAccessToken({ name: 'cli', scopes: ['read:state'], kind: 'token' });
    const relayed = await sendRelay({ ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST);
    expect(relayed.status).toBe(403);
    expect(relayed.json).toEqual({ error: 'public MCP accepts only OAuth sign-ins' });
  });

  it('serves an OAuth token', async () => {
    const { token } = await createAccessToken({
      name: 'xAI (OAuth)', scopes: ['read:state', 'read:conversations', 'tell'], kind: 'token',
      oauthClientId: `odc_${'5'.repeat(32)}`, oauthFamilyId: '6'.repeat(32),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    const listed = await sendRelay({ ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST);
    expect(listed.status).toBe(200);
    expect((listed.json as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(0);
  });

  it('points a request without a token at the relay hostname metadata', async () => {
    const response = await sendRelay(MCP_HEADERS, TOOLS_LIST);
    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe(`Bearer resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp"`);
  });

  describe('gateway binding (PAN-6240 D-8)', () => {
    const oauthToken = (publicIngress?: 'gateway') => createAccessToken({
      name: 'ChatGPT (OAuth)', scopes: ['read:state', 'read:conversations'], kind: 'token',
      oauthClientId: `odc_${'7'.repeat(32)}`, oauthFamilyId: '8'.repeat(32),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      ...(publicIngress ? { publicIngress } : {}),
    });

    it('serves a gateway sign-in token on gateway ingress', async () => {
      const { token } = await oauthToken('gateway');
      const listed = await sendRelay({ ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST, 'gateway');
      expect(listed.status).toBe(200);
    });

    it('refuses a gateway sign-in token on relay ingress and on the local dashboard with 401 invalid_token', async () => {
      const { token } = await oauthToken('gateway');
      const relayed = await sendRelay({ ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST);
      expect(relayed.status).toBe(401);
      expect(relayed.json).toEqual({ error: 'invalid_token' });
      expect(relayed.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
      const local = await send('POST', { ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST);
      expect(local.status).toBe(401);
      expect(local.json).toEqual({ error: 'invalid_token' });
    });

    it('refuses a passthrough sign-in token on gateway ingress with 401 invalid_token', async () => {
      const { token } = await oauthToken();
      const response = await sendRelay({ ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST, 'gateway');
      expect(response.status).toBe(401);
      expect(response.json).toEqual({ error: 'invalid_token' });
      expect(response.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
    });
  });
});

describe('/mcp refusal entry (PAN-6236 FR-8)', () => {
  const audit = vi.fn();
  const audited = Layer.mergeAll(
    remoteRequestGateLayer,
    makeMcpRouteLayer({ makeApi: () => ({ request: async () => ({ status: 200, json: [] }) }), audit }),
  );

  beforeEach(() => {
    audit.mockReset();
  });

  it('writes one entry naming the reason and the request shape when the transport answers 400', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token), 'mcp-protocol-version': '2026-06-18' }, TOOLS_LIST, audited);

    expect(response.status).toBe(400);
    expect(audit).toHaveBeenCalledTimes(1);
    const entry = audit.mock.calls[0]![0] as { level: string; message: string; details: string };
    expect(entry.level).toBe('warn');
    expect(entry.message).toBe('MCP POST /mcp 400 refused: unsupported-protocol-version');
    expect(entry.details).toContain('"protocolVersion":"2026-06-18"');
    expect(entry.details).toContain('"methods":["tools/list"]');
    expect(JSON.parse(entry.details)).toMatchObject({ reason: 'unsupported-protocol-version', ingress: 'local', clientId: null });
    expect(entry.details).not.toContain(token);
  });

  it('names an unparsable body without echoing it', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token) }, '{"jsonrpc":"2.0", nope', audited);

    expect(response.status).toBe(400);
    const entry = audit.mock.calls[0]![0] as { message: string; details: string };
    expect(entry.message).toBe('MCP POST /mcp 400 refused: invalid-json');
    expect(entry.details).not.toContain('nope');
    expect(entry.details).not.toContain(token);
  });

  it('writes nothing for a request the transport serves', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token) }, TOOLS_LIST, audited);

    expect(response.status).toBe(200);
    expect(audit).not.toHaveBeenCalled();
  });

  // PAN-6291: a 2026-07-28 client's server/discover probe is expected and logged at info.
  const PROBE_BODY = JSON.stringify({
    jsonrpc: '2.0',
    id: 0,
    method: 'server/discover',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  });

  it('logs the 2026-07-28 server/discover version probe at info and still answers 400 (PAN-6291 FR-3, FR-5)', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const response = await send('POST', {
      ...MCP_HEADERS, ...bearer(token), 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover',
    }, PROBE_BODY, audited);

    expect(response.status).toBe(400);
    expect((response.json as { error: { code: number } }).error.code).toBe(-32000);
    expect(audit).toHaveBeenCalledTimes(1);
    const entry = audit.mock.calls[0]![0] as { level: string; message: string; details: string };
    expect(entry.level).toBe('info');
    expect(entry.message).toBe('MCP POST /mcp 400 expected version probe: server/discover 2026-07-28');
    expect(JSON.parse(entry.details)).toMatchObject({
      reason: 'unsupported-protocol-version',
      expected: 'version-probe',
      methods: ['server/discover'],
      protocolVersion: '2026-07-28',
      hasSessionId: false,
      hasAccept: true,
      rpcErrorCode: -32000,
      ingress: 'local',
    });
    expect(entry.details).not.toContain(token);
  });

  it('keeps a 2026-07-28 tools/list that is not a probe at warn (PAN-6291 D-3)', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token), 'mcp-protocol-version': '2026-07-28' }, TOOLS_LIST, audited);

    expect(response.status).toBe(400);
    const entry = audit.mock.calls[0]![0] as { level: string; message: string; details: string };
    expect(entry.level).toBe('warn');
    expect(entry.message).toBe('MCP POST /mcp 400 refused: unsupported-protocol-version');
    expect(JSON.parse(entry.details)).not.toHaveProperty('expected');
  });

  it('records header presence and the JSON-RPC error code, never a header value (PAN-6291 FR-1)', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    await send('POST', { ...MCP_HEADERS, ...bearer(token), 'mcp-protocol-version': '2026-06-18' }, TOOLS_LIST, audited);
    const plain = audit.mock.calls[0]![0] as { details: string };
    expect(JSON.parse(plain.details)).toMatchObject({ hasSessionId: false, hasAccept: true, rpcErrorCode: -32000 });

    audit.mockReset();
    await send('POST', {
      ...MCP_HEADERS, ...bearer(token), 'mcp-protocol-version': '2026-06-18', 'mcp-session-id': 's-secret-1',
    }, TOOLS_LIST, audited);
    const withSession = audit.mock.calls[0]![0] as { details: string };
    expect(JSON.parse(withSession.details)).toMatchObject({ hasSessionId: true });
    expect(withSession.details).not.toContain('s-secret-1');
    expect(withSession.details).not.toContain(token);
  });
});

describe('/mcp usage telemetry (PAN-5083)', () => {
  const capture = vi.fn();
  const usage = new McpUsageTelemetry({ analytics: () => ({ capture }), enabled: () => true, ledgerFile: () => join(home, 'telemetry-mcp-seen.json') });
  const observed = Layer.mergeAll(
    remoteRequestGateLayer,
    makeMcpRouteLayer({ makeApi: () => ({ request: async () => ({ status: 200, json: [] }) }), usage }),
  );
  const initialize = (name: string, protocolVersion: string) =>
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name, version: '9.9.9' } } });

  beforeEach(() => {
    capture.mockReset();
  });

  afterEach(async () => {
    await usage.settled();
    rmSync(join(home, 'telemetry-mcp-seen.json'), { force: true });
  });

  it('records an initialize from claude-code with a plain token as dashboard_http / access_token', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token) }, initialize('claude-code', '2025-11-25'), observed);
    await usage.settled();

    expect(response.status).toBe(200);
    expect(capture.mock.calls).toContainEqual(['mcp_session_seen', {
      mcp_surface: 'dashboard_http', mcp_protocol: '2025-11-25', mcp_client: 'claude_code', mcp_auth: 'access_token',
    }]);
  });

  it('records a 2026-07-28 request that the SDK transport refuses with 400', async () => {
    const { token } = await createAccessToken({ name: 'mcp', scopes: ['read:state'], kind: 'token' });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } });
    const response = await send('POST', { ...MCP_HEADERS, ...bearer(token), 'mcp-protocol-version': '2026-07-28' }, body, observed);
    await usage.settled();

    expect(response.status).toBe(400);
    expect(capture.mock.calls).toContainEqual(['mcp_session_seen', {
      mcp_surface: 'dashboard_http', mcp_protocol: '2026-07-28', mcp_client: 'other', mcp_auth: 'access_token',
    }]);
  });

  it('records nothing for a request without a credential', async () => {
    const response = await send('POST', MCP_HEADERS, initialize('claude-code', '2025-11-25'), observed);
    await usage.settled();

    expect(response.status).toBe(401);
    expect(capture).not.toHaveBeenCalled();
  });

  it('records an OAuth initialize over Funnel as public_http / oauth', async () => {
    writeFileSync(join(home, 'config.yaml'), 'mcp:\n  public:\n    enabled: true\n');
    invalidatePublicMcpConfig();
    try {
      const { token } = await createAccessToken({
        name: 'xAI (OAuth)', scopes: ['read:state'], kind: 'token',
        oauthClientId: `odc_${'5'.repeat(32)}`, oauthFamilyId: '6'.repeat(32),
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
      const response = await send('POST', { ...MCP_HEADERS, 'tailscale-funnel-request': '?1', ...bearer(token) }, initialize('grok', '2025-06-18'), observed);
      await usage.settled();

      expect(response.status).toBe(200);
      expect(capture.mock.calls).toContainEqual(['mcp_session_seen', {
        mcp_surface: 'public_http', mcp_protocol: '2025-06-18', mcp_client: 'grok', mcp_auth: 'oauth',
      }]);
    } finally {
      rmSync(join(home, 'config.yaml'), { force: true });
      invalidatePublicMcpConfig();
    }
  });
});

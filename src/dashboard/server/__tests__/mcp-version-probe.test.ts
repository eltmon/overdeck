/**
 * PAN-6291 FR-6: the claude.ai connect observed live on 2026-12-07 — a 2026-07-28 `server/discover`
 * version probe, then the 2025 `initialize` handshake and `tools/list` — through the real remote
 * request gate, the real public MCP funnel middleware and the real `/mcp` route on relay ingress.
 * The probe draws 400 as the implemented revision requires, and the route logs it once, at info,
 * as the expected version probe; nothing is logged at warn. PAN-6731: the probe and the three
 * routine handshake calls are counted, not logged, so the funnel itself writes no `Public MCP`
 * row for any of them.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmitActivityOptions } from '../../../lib/activity-logger.js';

const INTERNAL_TOKEN = 'mcp-version-probe-internal-token-0123';
const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const originalHome = process.env.OVERDECK_HOME;
const originalEnv = { API_PORT: process.env.API_PORT, PORT: process.env.PORT, DASHBOARD_URL: process.env.DASHBOARD_URL };
const home = mkdtempSync(join(tmpdir(), 'pan-6291-mcp-probe-'));
process.env.OVERDECK_HOME = home;
process.env.API_PORT = '3011';
delete process.env.PORT;
delete process.env.DASHBOARD_URL;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../lib/internal-token.js');
const { invalidatePublicMcpConfig } = await import('../../../lib/mcp/public-mcp.js');
const { _resetDashboardSessionTokenForTests } = await import('../routes/dashboard-auth.js');
const { markRelaySocket } = await import('../public-ingress.js');
const { _resetTrustedOriginsForTests } = await import('../routes/origin-validation.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { makePublicMcpFunnelLayer } = await import('../public-mcp-funnel.js');
const { createFixedWindowLimiter } = await import('../public-mcp-rate-limit.js');
const { makeMcpRouteLayer } = await import('../routes/mcp.js');

const audit = vi.fn<(entry: EmitActivityOptions) => void>();
const app = Layer.mergeAll(
  remoteRequestGateLayer,
  makePublicMcpFunnelLayer({ limiter: createFixedWindowLimiter(), audit }),
  makeMcpRouteLayer({ makeApi: () => ({ request: async () => ({ status: 200, json: [] }) }), audit }),
) as Layer.Layer<never, never, never>;

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

/** POST /mcp on a relay-tagged socket, as the relay delivers it. Returns the status. */
async function sendRelay(headers: Record<string, string>, body: string): Promise<number> {
  const socket = new PassThrough();
  markRelaySocket(socket, { clientIp: '198.51.100.7' });
  const base = HttpServerRequest.fromWeb(new Request('http://dashboard.test/mcp', { method: 'POST', headers: { host: 'evil.example', ...headers }, body }));
  Object.defineProperty(base.source, 'socket', { value: socket });
  const request = base.modify({ remoteAddress: Option.some('127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  return (response as unknown as { status: number }).status;
}

afterAll(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  for (const [name, value] of Object.entries(originalEnv)) {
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
  writeFileSync(join(home, 'config.yaml'), `mcp:\n  public:\n    enabled: true\n    relay:\n      enabled: true\n      hostname: ${HOST}\n`);
  invalidatePublicMcpConfig();
  audit.mockReset();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
  rmSync(join(home, 'config.yaml'), { force: true });
  invalidatePublicMcpConfig();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
});

describe('claude.ai connect: version probe, then the 2025 handshake (PAN-6291 FR-6)', () => {
  it('answers 400/200/202/200 and logs the probe as expected at info, with nothing at warn', async () => {
    const { token } = await createAccessToken({
      name: 'Claude (OAuth)', scopes: ['read:state', 'read:conversations', 'tell'], kind: 'token',
      oauthClientId: `odc_${'7'.repeat(32)}`, oauthFamilyId: '8'.repeat(32),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    const common = { ...MCP_HEADERS, authorization: `Bearer ${token}` };
    const probe = JSON.stringify({
      jsonrpc: '2.0', id: 0, method: 'server/discover',
      params: { _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'claude-ai', version: '0.1.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      } },
    });
    const initialize = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-ai', version: '0.1.0' } },
    });
    const initialized = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const toolsList = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

    const statuses = [
      await sendRelay({ ...common, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }, probe),
      await sendRelay(common, initialize),
      await sendRelay({ ...common, 'mcp-protocol-version': '2025-11-25' }, initialized),
      await sendRelay({ ...common, 'mcp-protocol-version': '2025-11-25' }, toolsList),
    ];
    expect(statuses).toEqual([400, 200, 202, 200]);

    const entries = audit.mock.calls.map(([entry]) => entry);
    const refusals = entries.filter((entry) => entry.message.startsWith('MCP POST /mcp'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.level).toBe('info');
    expect(refusals[0]!.audience).toBe('diagnostic');
    expect(refusals[0]!.message).toBe('MCP POST /mcp 400 expected version probe: server/discover 2026-07-28');
    expect(JSON.parse(refusals[0]!.details ?? '{}')).toMatchObject({ ingress: 'relay', expected: 'version-probe' });

    // PAN-6731: the probe and the three routine handshake calls are counted, not logged.
    expect(entries.filter((entry) => entry.message.startsWith('Public MCP')).map((entry) => entry.message)).toEqual([]);
    expect(entries.filter((entry) => entry.level === 'warn')).toEqual([]);
    for (const entry of entries) expect(`${entry.message} ${entry.details ?? ''}`).not.toContain(token);
  });
});

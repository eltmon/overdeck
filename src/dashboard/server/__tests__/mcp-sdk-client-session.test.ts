/**
 * PAN-6236 FR-8 (WI-13, D-9): a stock MCP SDK client session through the real `/mcp` route draws
 * no 400. The app is the real remote request gate, the real `/mcp` route and stub dashboard
 * routes, as in mcp-acceptance.test.ts; the SDK `Client` reaches it through a `fetch` adapter
 * that records every status. A 400 here would be a server bug (D-9); none means the live 400s of
 * 2026-12-06 came from requests outside the stock shape, which the refusal entry now names.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EmitActivityOptions } from '../../../lib/activity-logger.js';
import type { DashboardApiResponse } from '../../../lib/mcp/dashboard-api.js';

const INTERNAL_TOKEN = 'mcp-sdk-session-internal-token-0123456789';
const originalHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-6236-mcp-sdk-session-'));
process.env.OVERDECK_HOME = home;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../lib/internal-token.js');
const { MCP_DEFAULT_SCOPES } = await import('../../../lib/mcp/server.js');
const { jsonResponse } = await import('../http-helpers.js');
const { _resetDashboardSessionTokenForTests } = await import('../routes/dashboard-auth.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { makeMcpRouteLayer } = await import('../routes/mcp.js');

const stubs = Layer.mergeAll(
  HttpRouter.add('GET', '/api/conversations', Effect.succeed(jsonResponse([{ name: 'conv-a', title: 'Alpha', status: 'active' }]))),
);

interface Sent {
  status: number;
  headers: Record<string, string>;
  text: string;
}

async function send(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Sent> {
  const request = HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, { method, headers, body }))
    .modify({ remoteAddress: Option.some('127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array; contentType?: string } };
  const text = raw.body.body ? new TextDecoder().decode(raw.body.body) : '';
  const contentType = raw.body.contentType;
  return { status: raw.status, headers: { ...raw.headers, ...(contentType ? { 'content-type': contentType } : {}) }, text };
}

const audited: EmitActivityOptions[] = [];

const app: Layer.Layer<never, never, never> = Layer.mergeAll(
  remoteRequestGateLayer,
  stubs,
  makeMcpRouteLayer({
    makeApi: (token) => ({
      async request(method, path): Promise<DashboardApiResponse> {
        const sent = await send(method, path, { authorization: `Bearer ${token}` });
        return { status: sent.status, json: sent.text ? JSON.parse(sent.text) : null };
      },
    }),
    audit: (entry) => { audited.push(entry); },
  }),
) as Layer.Layer<never, never, never>;

/** The SDK's fetch, answered by the app; records every request's method and status. */
function recordingFetch(statuses: Array<{ method: string; status: number }>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
    const sent = await send(method, url.pathname, headers, typeof init?.body === 'string' ? init.body : undefined);
    statuses.push({ method, status: sent.status });
    return new Response(sent.status === 202 || sent.text === '' ? null : sent.text, { status: sent.status, headers: sent.headers });
  }) as typeof fetch;
}

afterAll(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  audited.length = 0;
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
});

describe('a stock MCP SDK client session through /mcp (PAN-6236 WI-13)', () => {
  it('initializes, lists tools, calls a tool, pings and closes without a 400', async () => {
    const { token } = await createAccessToken({ name: 'mcp-sdk-client', scopes: [...MCP_DEFAULT_SCOPES], kind: 'token' });
    const statuses: Array<{ method: string; status: number }> = [];
    const transport = new StreamableHTTPClientTransport(new URL('http://dashboard.test/mcp'), {
      fetch: recordingFetch(statuses),
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'stock-sdk-client', version: '1.0.0' });

    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain('list_conversations');
    const result = await client.callTool({ name: 'list_conversations', arguments: { limit: 5 } });
    expect(result.isError).not.toBe(true);
    await client.ping();
    await client.close();

    expect(statuses.filter((entry) => entry.method === 'POST').length).toBeGreaterThanOrEqual(5);
    expect(statuses.filter((entry) => entry.status === 400)).toEqual([]);
    // A GET answering 405 is the route saying it offers no standalone SSE stream.
    expect(statuses.every((entry) => entry.status < 400 || (entry.method === 'GET' && entry.status === 405))).toBe(true);
    expect(audited.filter((entry) => entry.message.startsWith('MCP POST /mcp 400 refused'))).toEqual([]);
  });
});

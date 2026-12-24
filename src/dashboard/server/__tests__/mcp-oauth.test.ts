/**
 * PAN-4945: the public OAuth routes for `/mcp` — discovery metadata, client
 * registration, the authorize page and its status, and the token and
 * revocation endpoints — behind the unchanged remote request gate, with a
 * `GET *` stub standing in for the SPA so a missing route would answer HTML.
 * Real access-token registry and store under a temporary OVERDECK_HOME.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LOOPBACK = '127.0.0.1';
const REDIRECT = 'http://127.0.0.1:8123/callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const originalHome = process.env.OVERDECK_HOME;
const originalPort = { API_PORT: process.env.API_PORT, PORT: process.env.PORT, DASHBOARD_URL: process.env.DASHBOARD_URL };
const home = mkdtempSync(join(tmpdir(), 'pan-4945-oauth-routes-'));
process.env.OVERDECK_HOME = home;
process.env.API_PORT = '3011';
delete process.env.PORT;
delete process.env.DASHBOARD_URL;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests } = await import('../../../lib/access-tokens.js');
const { _resetMcpOAuthStoreForTests } = await import('../../../lib/mcp/oauth-store.js');
const { createMcpOAuthService } = await import('../../../lib/mcp/oauth-service.js');
const { _resetTrustedOriginsForTests } = await import('../routes/origin-validation.js');
const { invalidatePublicMcpConfig } = await import('../../../lib/mcp/public-mcp.js');
const { markRelaySocket } = await import('../public-ingress.js');
const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { issuerFor, makeMcpOAuthRouteLayer } = await import('../routes/mcp-oauth.js');

let service = createMcpOAuthService();
let app = buildApp();

function buildApp() {
  return Layer.mergeAll(
    remoteRequestGateLayer,
    makeMcpOAuthRouteLayer({ service, issuerFor }),
    HttpRouter.add('GET', '*', Effect.succeed(HttpServerResponse.text('<html>SPA</html>', { contentType: 'text/html' }))),
  );
}

interface SentResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
}

async function send(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<SentResponse> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost:3011${path}`, { method, headers: { host: 'localhost:3011', ...headers }, body }))
    .modify({ remoteAddress: Option.some(LOOPBACK) });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  const text = raw.body.body ? new TextDecoder().decode(raw.body.body) : '';
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: raw.status, headers: raw.headers, text, json };
}

async function registerClient(clientName = 'Claude'): Promise<string> {
  const response = await send('POST', '/oauth/mcp/register', { 'content-type': 'application/json' }, JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }));
  expect(response.status).toBe(201);
  return (response.json as { client_id: string }).client_id;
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
  _resetAccessTokensForTests();
  service = createMcpOAuthService();
  app = buildApp();
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetMcpOAuthStoreForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
  rmSync(join(home, 'mcp-oauth.json'), { force: true });
});

describe('discovery and registration (PAN-4945)', () => {
  it('answers authorization-server metadata built from the request host, never the SPA', async () => {
    const response = await send('GET', '/.well-known/oauth-authorization-server');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text).not.toContain('SPA');
    expect(response.json).toMatchObject({ issuer: 'http://localhost:3011', token_endpoint: 'http://localhost:3011/oauth/mcp/token', code_challenge_methods_supported: ['S256'] });
  });

  it('answers protected-resource metadata for /mcp and refuses an unknown host', async () => {
    const response = await send('GET', '/.well-known/oauth-protected-resource/mcp');
    expect(response.json).toMatchObject({ resource: 'http://localhost:3011/mcp', authorization_servers: ['http://localhost:3011'] });
    await expect(send('GET', '/.well-known/oauth-protected-resource')).resolves.toMatchObject({ status: 200, json: { resource: 'http://localhost:3011/mcp' } });
    await expect(send('GET', '/.well-known/oauth-protected-resource/mcp', { host: 'evil.example' })).resolves.toMatchObject({ status: 400, json: { error: 'unknown host' } });
  });

  it('registers a loopback client and refuses a text/plain or oversized body', async () => {
    expect(await registerClient()).toMatch(/^odc_[0-9a-f]{32}$/);
    const plain = await send('POST', '/oauth/mcp/register', { 'content-type': 'text/plain' }, JSON.stringify({ redirect_uris: [REDIRECT] }));
    expect(plain).toMatchObject({ status: 400, json: { error: 'invalid_client_metadata' } });
    const huge = await send('POST', '/oauth/mcp/register', { 'content-type': 'application/json' }, JSON.stringify({ redirect_uris: [REDIRECT], pad: 'x'.repeat(17 * 1024) }));
    expect(huge.status).toBe(400);
    const broken = await send('POST', '/oauth/mcp/register', { 'content-type': 'application/json; charset=utf-8' }, '{nope');
    expect(broken).toMatchObject({ status: 400, json: { error: 'invalid_client_metadata' } });
  });

  it('leaves a Funnel request to the gate, which answers 404', async () => {
    const response = await send('GET', '/.well-known/oauth-authorization-server', { 'tailscale-funnel-request': '?1' });
    expect(response.status).toBe(404);
    expect(response.text).not.toContain('issuer');
  });
});

describe('relay requests (PAN-5492)', () => {
  const HOST = 'abcdefghijk2.mcp.overdeck.ai';

  beforeEach(() => {
    writeFileSync(
      join(home, 'config.yaml'),
      `mcp:\n  public:\n    enabled: true\n    relay:\n      enabled: true\n      hostname: ${HOST}\n`,
    );
    invalidatePublicMcpConfig();
  });

  afterEach(() => {
    rmSync(join(home, 'config.yaml'), { force: true });
    invalidatePublicMcpConfig();
  });

  it('answers metadata whose issuer is the configured relay hostname, not the Host header', async () => {
    const socket = new PassThrough();
    markRelaySocket(socket, { clientIp: '198.51.100.7' });
    const base = HttpServerRequest.fromWeb(new Request('http://evil.example/.well-known/oauth-authorization-server', { headers: { host: 'evil.example' } }));
    Object.defineProperty(base.source, 'socket', { value: socket });
    const request = base.modify({ remoteAddress: Option.some(LOOPBACK) });
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(app),
      (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
    )));
    const raw = response as unknown as { status: number; body: { body?: Uint8Array } };
    expect(raw.status).toBe(200);
    const json = JSON.parse(new TextDecoder().decode(raw.body.body)) as { issuer: string; token_endpoint: string };
    expect(json.issuer).toBe(`https://${HOST}`);
    expect(json.token_endpoint).toBe(`https://${HOST}/oauth/mcp/token`);
  });
});

describe('registration refusal audit (PAN-5058 W-1)', () => {
  let entries: Array<{ source: string; level: string; message: string; details?: string }>;
  const JSON_TYPE = { 'content-type': 'application/json' };

  beforeEach(() => {
    entries = [];
    app = Layer.mergeAll(
      remoteRequestGateLayer,
      makeMcpOAuthRouteLayer({ service, issuerFor, audit: (entry) => { entries.push(entry); } }),
    );
  });

  function onlyEntryDetails(): { error: string; redirectOrigins: string[] } {
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source: 'dashboard', level: 'warn', message: 'MCP client registration refused' });
    return JSON.parse(entries[0]!.details ?? '{}') as { error: string; redirectOrigins: string[] };
  }

  it('logs only the scheme://host of a refused redirect URI', async () => {
    const response = await send('POST', '/oauth/mcp/register', JSON_TYPE, JSON.stringify({ client_name: 'Cursor', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback?x=1'] }));
    expect(response.status).toBe(400);
    expect(onlyEntryDetails().redirectOrigins).toEqual(['cursor://anysphere.cursor-mcp']);
    expect(entries[0]!.details).not.toContain('/oauth/callback');
    expect(entries[0]!.details).not.toContain('x=1');
  });

  it('logs [] for a refusal made before the body was parsed', async () => {
    const bodies: Array<[Record<string, string>, string]> = [
      [{ 'content-type': 'text/plain' }, JSON.stringify({ redirect_uris: [REDIRECT] })],
      [JSON_TYPE, JSON.stringify({ redirect_uris: [REDIRECT], pad: 'x'.repeat(17 * 1024) })],
      [JSON_TYPE, '{nope'],
    ];
    for (const [headers, body] of bodies) {
      entries = [];
      const response = await send('POST', '/oauth/mcp/register', headers, body);
      expect(response.status).toBe(400);
      expect(onlyEntryDetails()).toEqual({ error: 'invalid_client_metadata', redirectOrigins: [] });
    }
  });

  it('writes no entry for an accepted registration', async () => {
    const response = await send('POST', '/oauth/mcp/register', JSON_TYPE, JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }));
    expect(response.status).toBe(201);
    expect(entries).toEqual([]);
  });
});

function authorizePath(clientId: string, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', ...extra });
  return `/oauth/mcp/authorize?${query.toString()}`;
}

/** The approval code the authorize page shows the client (format `KQZT-MWRB`), or null (PAN-6231). */
function codeFromPage(html: string): string | null {
  return /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(html)?.[0] ?? null;
}

describe('the authorize page and its status (PAN-4945)', () => {
  it('renders the approval page with the approval code and the nonce CSP, never the SPA', async () => {
    const clientId = await registerClient();
    const response = await send('GET', authorizePath(clientId, { state: 's1' }));
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).not.toContain('SPA');
    // PAN-6231: the page shows the code (the operator types it on the card); listApprovals never carries it.
    expect(codeFromPage(response.text), 'the authorize page shows an approval code').not.toBeNull();
    const [approval] = service.listApprovals();
    expect(approval).not.toHaveProperty('approvalCode');
    const csp = response.headers['content-security-policy']!;
    expect(csp).toContain("connect-src 'self'");
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(response.text).toContain(`<script nonce="${nonce}">`);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    await expect(send('GET', `/oauth/mcp/authorize/status?request=${approval!.id}`)).resolves.toMatchObject({ status: 200, json: { status: 'pending' } });
  });

  it('approves only with the code the page showed, and never mints the code before (PAN-6231)', async () => {
    const clientId = await registerClient();
    const page = await send('GET', authorizePath(clientId));
    const code = codeFromPage(page.text)!;
    const [approval] = service.listApprovals();
    // The pending view shows where the sign-in came from, never the code.
    expect(approval).toMatchObject({ ingress: null, clientIp: expect.any(String) });
    expect(approval).not.toHaveProperty('approvalCode');
    // No code, or a wrong one, is refused and mints nothing; the status stays pending.
    expect(service.decideApproval(approval!.id, 'approve', 'read', {})).toMatchObject({ ok: false, status: 403 });
    expect(service.decideApproval(approval!.id, 'approve', 'read', { code: 'WRNG-CODE' })).toMatchObject({ ok: false, status: 403 });
    await expect(send('GET', `/oauth/mcp/authorize/status?request=${approval!.id}`)).resolves.toMatchObject({ json: { status: 'pending' } });
    // The right code (spaces and case do not matter) approves and lets the client collect its code.
    expect(service.decideApproval(approval!.id, 'approve', 'read', { code: code.toLowerCase().replace('-', ' ') })).toMatchObject({ ok: true });
    const status = await send('GET', `/oauth/mcp/authorize/status?request=${approval!.id}`);
    expect((status.json as { status: string }).status).toBe('approved');
  });

  it('answers 400 HTML with no Location for an unregistered redirect URI', async () => {
    const clientId = await registerClient();
    const response = await send('GET', authorizePath(clientId, { redirect_uri: 'https://attacker.example/cb' }));
    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers.location).toBeUndefined();
    expect(response.text).toContain('This sign-in link is not valid.');
  });

  it('redirects with error=invalid_request for code_challenge_method=plain', async () => {
    const clientId = await registerClient();
    const response = await send('GET', authorizePath(clientId, { code_challenge_method: 'plain' }));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.location!);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('error')).toBe('invalid_request');
  });

  it('escapes a hostile client name and answers expired for an unknown request id', async () => {
    const clientId = await registerClient('<script>alert(1)</script>');
    const response = await send('GET', authorizePath(clientId));
    expect(response.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(response.text).not.toContain('<script>alert(1)');
    await expect(send('GET', '/oauth/mcp/authorize/status?request=nope')).resolves.toMatchObject({ status: 200, json: { status: 'expired' } });
  });
});

describe('the token and revocation endpoints (PAN-4945)', () => {
  it('refuses a JSON body and an unsupported grant type', async () => {
    const json = await send('POST', '/oauth/mcp/token', { 'content-type': 'application/json' }, JSON.stringify({ grant_type: 'authorization_code' }));
    expect(json).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
    const password = await send('POST', '/oauth/mcp/token', FORM, 'grant_type=password&username=a&password=b');
    expect(password).toMatchObject({ status: 400, json: { error: 'unsupported_grant_type' } });
    expect(password.headers['cache-control']).toBe('no-store');
  });

  it('swaps an approved code for tokens, then rotates them with the refresh token', async () => {
    const clientId = await registerClient();
    const page = await send('GET', authorizePath(clientId));
    const [approval] = service.listApprovals();
    service.decideApproval(approval!.id, 'approve', 'message', { code: codeFromPage(page.text) });
    const status = await send('GET', `/oauth/mcp/authorize/status?request=${approval!.id}`);
    const code = new URL((status.json as { redirect: string }).redirect).searchParams.get('code')!;

    const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    const response = await send('POST', '/oauth/mcp/token', FORM, form.toString());
    expect(response).toMatchObject({ status: 200, json: { token_type: 'Bearer', expires_in: 2_592_000, scope: 'message' } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers.pragma).toBe('no-cache');

    const refreshToken = (response.json as { refresh_token: string }).refresh_token;
    const rotated = await send('POST', '/oauth/mcp/token', FORM, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }).toString());
    expect(rotated).toMatchObject({ status: 200, json: { token_type: 'Bearer' } });
    const reused = await send('POST', '/oauth/mcp/token', FORM, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }).toString());
    expect(reused).toMatchObject({ status: 400, json: { error: 'invalid_grant' } });
  });

  it('answers 200 for an unknown token at the revocation endpoint', async () => {
    await expect(send('POST', '/oauth/mcp/revoke', FORM, 'token=odk_unknown')).resolves.toMatchObject({ status: 200, json: {} });
    await expect(send('POST', '/oauth/mcp/revoke', FORM, 'token=garbage&token_type_hint=refresh_token')).resolves.toMatchObject({ status: 200, json: {} });
  });
});

describe('hosted app registration (PAN-5954)', () => {
  let entries: Array<{ source: string; level: string; message: string; details?: string }>;
  const JSON_TYPE = { 'content-type': 'application/json' };
  const RESOURCE = 'http://localhost:3011/mcp';

  beforeEach(() => {
    entries = [];
    app = Layer.mergeAll(
      remoteRequestGateLayer,
      makeMcpOAuthRouteLayer({ service, issuerFor, audit: (entry) => { entries.push(entry); } }),
    );
  });

  // The redirect URIs each vendor documents (Claude: claude.com/docs/connectors/building/authentication;
  // ChatGPT: developers.openai.com/apps-sdk/build/auth). Overdeck does not advertise RFC 9207, so
  // ChatGPT uses the per-connector /connector/oauth/{callback_id} form.
  it.each([
    ['Claude', 'https://claude.ai/api/mcp/auth_callback'],
    ['Claude', 'https://claude.com/api/mcp/auth_callback'],
    ['ChatGPT', 'https://chatgpt.com/connector_platform_oauth_redirect'],
    ['ChatGPT', 'https://chatgpt.com/connector/oauth/abc123def456'],
  ])('registers %s with %s, authorizes with a resource and exchanges the code', async (clientName, uri) => {
    const registered = await send('POST', '/oauth/mcp/register', JSON_TYPE, JSON.stringify({
      client_name: clientName,
      redirect_uris: [uri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }));
    expect(registered).toMatchObject({ status: 201, json: { token_endpoint_auth_method: 'none', redirect_uris: [uri] } });
    const clientId = (registered.json as { client_id: string }).client_id;

    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: uri, response_type: 'code', code_challenge: CHALLENGE,
      code_challenge_method: 'S256', state: 's1', resource: RESOURCE,
    });
    const page = await send('GET', `/oauth/mcp/authorize?${query.toString()}`);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');

    const [approval] = service.listApprovals();
    service.decideApproval(approval!.id, 'approve', 'read', { code: codeFromPage(page.text) });
    const status = await send('GET', `/oauth/mcp/authorize/status?request=${approval!.id}`);
    const redirect = new URL((status.json as { redirect: string }).redirect);
    expect(redirect.origin + redirect.pathname).toBe(uri);
    expect(redirect.searchParams.get('state')).toBe('s1');
    const code = redirect.searchParams.get('code')!;
    expect(code).toBeTruthy();

    const form = new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: uri, code_verifier: VERIFIER, resource: RESOURCE,
    });
    const token = await send('POST', '/oauth/mcp/token', FORM, form.toString());
    expect(token).toMatchObject({ status: 200, json: { token_type: 'Bearer', scope: 'read' } });
    expect(entries.filter((entry) => entry.message === 'MCP client registration refused')).toEqual([]);
  });

  it('registers a public client that omits token_endpoint_auth_method', async () => {
    const registered = await send('POST', '/oauth/mcp/register', JSON_TYPE, JSON.stringify({
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector/oauth/abc123def456'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }));
    expect(registered.status).toBe(201);
    expect(entries).toEqual([]);
  });
});

describe('authorize passes the request ingress to the service (PAN-6240 D-16, PAN-6283)', () => {
  /** GET /oauth/mcp/authorize through the route alone, on a relay socket tagged with `via` when given. */
  async function authorizeVia(via: 'gateway' | 'passthrough' | null, opts: { peer?: string; headers?: Record<string, string> } = {}): Promise<unknown> {
    const authorize = vi.fn(async () => ({ kind: 'error-page' as const, message: 'stub' }));
    const routes = makeMcpOAuthRouteLayer({ service: { ...service, authorize }, issuerFor });
    const base = HttpServerRequest.fromWeb(new Request('http://localhost:3011/oauth/mcp/authorize?client_id=x', { headers: { host: 'localhost:3011', ...opts.headers } }));
    if (via !== null) {
      const socket = new PassThrough();
      markRelaySocket(socket, { clientIp: '198.51.100.7', via });
      Object.defineProperty(base.source, 'socket', { value: socket });
    }
    const request = base.modify({ remoteAddress: Option.some(opts.peer ?? LOOPBACK) });
    await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(routes),
      (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
    )));
    expect(authorize).toHaveBeenCalledTimes(1);
    return (authorize.mock.calls[0] as unknown[])[1];
  }

  it('names gateway, relay or local ingress, and passes the client IP and fromThisMachine (PAN-6240, PAN-6231, PAN-6283)', async () => {
    expect(await authorizeVia('gateway')).toEqual({ ingress: 'gateway', clientIp: '198.51.100.7', fromThisMachine: false });
    expect(await authorizeVia('passthrough')).toEqual({ ingress: 'relay', clientIp: '198.51.100.7', fromThisMachine: false });
    expect(await authorizeVia(null)).toEqual({ ingress: null, clientIp: 'unknown', fromThisMachine: true });
    expect(await authorizeVia(null, { peer: '192.168.1.50' })).toEqual({ ingress: null, clientIp: '192.168.1.50', fromThisMachine: false });
  });

  it('treats a Funnel header from a non-loopback peer as a forged direct caller (PAN-6283 D-6b)', async () => {
    expect(await authorizeVia(null, { peer: '192.168.1.50', headers: { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9' } }))
      .toEqual({ ingress: null, clientIp: '192.168.1.50', fromThisMachine: false });
  });

  it('records a genuine Funnel request (loopback peer) with its forwarded client IP, validated (PAN-6283 D-6a, D-6b)', async () => {
    expect(await authorizeVia(null, { peer: LOOPBACK, headers: { 'tailscale-funnel-request': '1', 'x-forwarded-for': '<script>, 1.2.3.4' } }))
      .toEqual({ ingress: 'funnel', clientIp: 'unknown', fromThisMachine: false });
    expect(await authorizeVia(null, { peer: LOOPBACK, headers: { 'tailscale-funnel-request': '1', 'x-forwarded-for': '203.0.113.9' } }))
      .toEqual({ ingress: 'funnel', clientIp: '203.0.113.9', fromThisMachine: false });
  });
});

describe('a forged Funnel header through the real gate is a direct caller (PAN-6283 D-6b)', () => {
  beforeEach(() => {
    writeFileSync(join(home, 'config.yaml'), 'mcp:\n  public:\n    enabled: true\n');
    invalidatePublicMcpConfig();
  });

  afterEach(() => {
    rmSync(join(home, 'config.yaml'), { force: true });
    invalidatePublicMcpConfig();
  });

  it('admits the Funnel-tagged request through the gate but lists the LAN peer, not a Funnel origin', async () => {
    const clientId = await registerClient();
    const request = HttpServerRequest.fromWeb(new Request(`http://localhost:3011${authorizePath(clientId)}`, {
      headers: { host: 'localhost:3011', 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9' },
    })).modify({ remoteAddress: Option.some('192.168.1.50') });
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(app),
      (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
    )));
    expect((response as unknown as { status: number }).status).toBe(200);
    const [approval] = service.listApprovals();
    expect(approval).toMatchObject({ ingress: null, clientIp: '192.168.1.50', fromThisMachine: false });
  });
});

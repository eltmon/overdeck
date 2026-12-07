import { afterEach, describe, expect, it } from 'vitest';
import { register } from '../../../../../services/mcp-relay/src/gateway/register.ts';
import { verifyClient } from '../../../../../services/mcp-relay/src/gateway/seal.ts';
import { type HandlerServer, makeDeps, serveHandler } from './harness.ts';

let server: HandlerServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const JSON_HEADERS = { 'content-type': 'application/json' };

describe('gateway registration (PAN-6243 WI-15)', () => {
  it('registers each catalog callback with a client id that verifies', async () => {
    const deps = makeDeps();
    server = await serveHandler(deps, register);
    for (const uri of [
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector/oauth/abc123',
      'https://claude.ai/api/mcp/auth_callback',
    ]) {
      const answer = await server.request('POST', '/oauth/register', {
        headers: JSON_HEADERS,
        body: JSON.stringify({ client_name: 'Catalog app', redirect_uris: [uri], grant_types: ['authorization_code', 'refresh_token'], extra: true }),
      });
      expect(answer.status, uri).toBe(201);
      const body = JSON.parse(answer.body) as Record<string, unknown>;
      expect(body).toMatchObject({
        client_name: 'Catalog app',
        redirect_uris: [uri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      });
      expect(typeof body.client_id_issued_at).toBe('number');
      expect(verifyClient(deps.key, body.client_id as string)).toEqual({ name: 'Catalog app', redirectUris: [uri], issuedAt: body.client_id_issued_at });
    }
  });

  it('defaults the client name and accepts a loopback http callback', async () => {
    server = await serveHandler(makeDeps(), register);
    const answer = await server.request('POST', '/oauth/register', { headers: JSON_HEADERS, body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:3333/cb'] }) });
    expect(answer.status).toBe(201);
    expect(JSON.parse(answer.body).client_name).toBe('Unnamed MCP client');
  });

  it('refuses an http callback on a public host', async () => {
    server = await serveHandler(makeDeps(), register);
    const answer = await server.request('POST', '/oauth/register', { headers: JSON_HEADERS, body: JSON.stringify({ redirect_uris: ['http://example.com/cb'] }) });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body).error).toBe('invalid_redirect_uri');
  });

  it('refuses a 20 KiB body, bad metadata and a non-JSON type', async () => {
    server = await serveHandler(makeDeps(), register);
    const big = await server.request('POST', '/oauth/register', {
      headers: JSON_HEADERS,
      body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], padding: 'x'.repeat(20 * 1024) }),
    });
    expect(big.status).toBe(400);
    expect(JSON.parse(big.body)).toEqual({ error: 'invalid_client_metadata', error_description: 'the client metadata is too large' });
    const auth = await server.request('POST', '/oauth/register', {
      headers: JSON_HEADERS,
      body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_basic' }),
    });
    expect(JSON.parse(auth.body).error).toBe('invalid_client_metadata');
    const form = await server.request('POST', '/oauth/register', { headers: { 'content-type': 'text/plain' }, body: '{}' });
    expect(form.status).toBe(400);
  });

  it('refuses a registration whose sealed id would pass 2,048 characters', async () => {
    server = await serveHandler(makeDeps(), register);
    const uris = Array.from({ length: 5 }, (_, i) => `https://claude.ai/${String(i).repeat(400)}`);
    const answer = await server.request('POST', '/oauth/register', { headers: JSON_HEADERS, body: JSON.stringify({ redirect_uris: uris }) });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body).error_description).toBe('the client metadata is too large');
  });
});

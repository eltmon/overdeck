import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayDeps } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { OFFLINE_TEXT, mcpForward } from '../../../../../services/mcp-relay/src/gateway/mcp-forward.ts';
import { type TokenClaims, wrapToken } from '../../../../../services/mcp-relay/src/gateway/seal.ts';
import { FakeTunnels, HOST_LABEL, HOSTNAME, ORIGIN, type HandlerServer, fakeMachine, makeDeps, serveHandler } from './harness.ts';

let server: HandlerServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const CLAIMS: TokenClaims = { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: 'a'.repeat(22), oi: 0 };
const machineToken = () => `odk_${randomBytes(24).toString('base64url')}`;

function bearer(deps: GatewayDeps, inner = machineToken(), claims: TokenClaims = CLAIMS): string {
  return `Bearer ${wrapToken(deps.key, 'access', claims, inner)}`;
}

const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

describe('gateway /mcp forwarder (PAN-6243 WI-17)', () => {
  it('forwards only allow-listed headers with the machine token', async () => {
    const machine = fakeMachine(() => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1', 'set-cookie': 'x=1', 'x-internal': 'no' },
      body: '{"jsonrpc":"2.0","id":1,"result":{}}',
    }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, mcpForward);
    const inner = machineToken();
    const answer = await server.request('POST', '/mcp', {
      headers: {
        authorization: bearer(deps, inner),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        cookie: 'session=abc',
        'x-forwarded-for': '10.0.0.1',
      },
      body: INIT,
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe('{"jsonrpc":"2.0","id":1,"result":{}}');
    expect(answer.headers['mcp-session-id']).toBe('sess-1');
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.headers['x-internal']).toBeUndefined();
    const call = machine.calls[0]!;
    expect(call.hostname).toBe(HOSTNAME);
    expect(call.request).toMatchObject({ method: 'POST', path: '/mcp' });
    expect(call.request.headers).toEqual({
      authorization: `Bearer ${inner}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      'content-length': String(Buffer.byteLength(INIT)),
    });
    expect(call.body).toBe(INIT);
    expect(server.notes).toContainEqual({ hostname: HOSTNAME, accountId: 'user-1' });
  });

  it('answers 503 with retry-after 30 and the matching text for each unreachable cause', async () => {
    const cases: Array<[FakeTunnels, keyof typeof OFFLINE_TEXT]> = [
      [new FakeTunnels(), 'no_tunnel'],
      [new FakeTunnels().set(HOSTNAME, 'user-1', null), 'not_shared'],
      [new FakeTunnels().set(HOSTNAME, 'user-2', { label: 'Theirs' }), 'wrong_account'],
    ];
    for (const [tunnels, cause] of cases) {
      const machine = fakeMachine(() => ({ status: 200, body: '{}' }));
      const deps = makeDeps({ machine, tunnels });
      server = await serveHandler(deps, mcpForward);
      const answer = await server.request('POST', '/mcp', { headers: { authorization: bearer(deps), 'content-type': 'application/json' }, body: INIT });
      expect(answer.status, cause).toBe(503);
      expect(answer.headers['retry-after']).toBe('30');
      expect(JSON.parse(answer.body)).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32000, message: OFFLINE_TEXT[cause] } });
      expect(machine.calls).toHaveLength(0);
      await server.close();
      server = null;
    }
    const offlineDeps = makeDeps({ machine: fakeMachine(() => ({ fail: 'unreachable' })) });
    server = await serveHandler(offlineDeps, mcpForward);
    const unreachable = await server.request('POST', '/mcp', { headers: { authorization: bearer(offlineDeps) }, body: INIT });
    expect(unreachable.status).toBe(503);
    expect(unreachable.headers['retry-after']).toBe('30');
    expect(JSON.parse(unreachable.body).error.message).toBe(OFFLINE_TEXT.no_tunnel);
  });

  it('answers 401 with the resource metadata challenge for a missing, a bad, or a machine-refused token', async () => {
    const machine = fakeMachine(() => ({ status: 401, body: '{"error":"invalid_token"}' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, mcpForward);
    const metadata = `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`;
    const missing = await server.request('POST', '/mcp', { body: INIT });
    expect(missing.status).toBe(401);
    expect(missing.headers['www-authenticate']).toBe(`Bearer ${metadata}`);
    const bad = await server.request('POST', '/mcp', { headers: { authorization: 'Bearer odga_forged.mac.token' }, body: INIT });
    expect(bad.status).toBe(401);
    expect(bad.headers['www-authenticate']).toBe(`Bearer ${metadata}, error="invalid_token"`);
    expect(JSON.parse(bad.body)).toEqual({ error: 'invalid_token' });
    const refused = await server.request('POST', '/mcp', { headers: { authorization: bearer(deps) }, body: INIT });
    expect(refused.status).toBe(401);
    expect(refused.headers['www-authenticate']).toBe(`Bearer ${metadata}, error="invalid_token"`);
    expect(machine.released).toBe(1);
  });

  it('streams an SSE response before the machine ends it', async () => {
    const stream = new PassThrough();
    const machine = fakeMachine(() => ({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }, body: stream }));
    const deps = makeDeps({ machine });
    const httpServer = http.createServer((req, res) => {
      void mcpForward({ req, res, url: new URL(req.url!, ORIGIN), path: '/mcp', client: { ip: '203.0.113.9', port: 1 }, deps, note: () => {} });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = (httpServer.address() as AddressInfo).port;
      const first = await new Promise<{ status: number; type: string | undefined; chunk: string; res: http.IncomingMessage }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { authorization: bearer(deps) }, agent: false }, (res) => {
          res.once('data', (chunk: Buffer) => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], chunk: chunk.toString(), res }));
        });
        req.on('error', reject);
        req.end(INIT);
        stream.write('event: message\ndata: {"first":true}\n\n');
      });
      expect(first.status).toBe(200);
      expect(first.type).toBe('text/event-stream');
      expect(first.chunk).toContain('{"first":true}');
      expect(stream.writableEnded).toBe(false);
      const rest = new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        first.res.on('data', (c: Buffer) => chunks.push(c));
        first.res.on('end', () => resolve(Buffer.concat(chunks).toString()));
      });
      stream.end('data: {"last":true}\n\n');
      expect(await rest).toContain('{"last":true}');
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('answers 413 for a body over 1 MiB without a machine fetch when declared', async () => {
    const machine = fakeMachine(() => ({ status: 200, body: '{}' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, mcpForward);
    const declared = await server.request('POST', '/mcp', { headers: { authorization: bearer(deps), 'content-type': 'application/json' }, body: Buffer.alloc(2 * 1024 * 1024, 0x20) });
    expect(declared.status).toBe(413);
    expect(machine.calls).toHaveLength(0);
  });

  it('answers 413 for an undeclared chunked body that passes 1 MiB', async () => {
    const machine = fakeMachine(() => ({ status: 200, body: '{}' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, mcpForward);
    const chunked = await server.request('POST', '/mcp', {
      headers: { authorization: bearer(deps), 'transfer-encoding': 'chunked' },
      body: Buffer.alloc(2 * 1024 * 1024, 0x20),
    });
    expect(chunked.status).toBe(413);
  });

  it('answers 405 to GET and DELETE, and 429 to the 121st request in a minute', async () => {
    const machine = fakeMachine(() => ({ status: 200, body: '{}' }));
    const deps = makeDeps({ machine });
    server = await serveHandler(deps, mcpForward);
    for (const method of ['GET', 'DELETE']) {
      const answer = await server.request(method, '/mcp', { headers: { authorization: bearer(deps) } });
      expect(answer.status).toBe(405);
      expect(answer.headers.allow).toBe('POST');
    }
    const auth = bearer(deps);
    for (let i = 0; i < 120; i++) expect((await server.request('POST', '/mcp', { headers: { authorization: auth }, body: INIT })).status).toBe(200);
    const limited = await server.request('POST', '/mcp', { headers: { authorization: auth }, body: INIT });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(machine.calls).toHaveLength(120);
  });

  it('answers 429 with retry-after 1 when the machine has no free gateway stream', async () => {
    const deps = makeDeps({ machine: fakeMachine(() => ({ fail: 'busy' })) });
    server = await serveHandler(deps, mcpForward);
    const answer = await server.request('POST', '/mcp', { headers: { authorization: bearer(deps) }, body: INIT });
    expect(answer.status).toBe(429);
    expect(answer.headers['retry-after']).toBe('1');
  });
});

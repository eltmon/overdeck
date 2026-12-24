import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayDeps } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { authorizationServerMetadata } from '../../../../../services/mcp-relay/src/gateway/metadata.ts';
import { wrapToken } from '../../../../../services/mcp-relay/src/gateway/seal.ts';
import { type GatewayServer, createGatewayServer } from '../../../../../services/mcp-relay/src/gateway/server.ts';
import type { LogEvent, LogFields } from '../../../../../services/mcp-relay/src/log.ts';
import type { Scheduler } from '../../../../../services/mcp-relay/src/tunnels.ts';
import { type IssuedCert, makeTestCa, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import { CLIENT, HOST_LABEL, ORIGIN, makeDeps, timedScheduler } from './harness.ts';

let ca: TestCa;
let cert: IssuedCert;

beforeAll(async () => {
  ca = await makeTestCa();
  cert = await ca.issue(['mcp.overdeck.ai']);
});

/** Records timers instead of running them; `fire()` runs every pending callback. */
class ManualScheduler implements Scheduler {
  private nextId = 1;
  private readonly timers = new Map<number, () => void>();
  setTimeout(fn: () => void): unknown {
    const id = this.nextId++;
    this.timers.set(id, fn);
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  now(): number {
    return Date.now();
  }
  pending(): number {
    return this.timers.size;
  }
  fire(): void {
    for (const [id, fn] of [...this.timers]) {
      this.timers.delete(id);
      fn();
    }
  }
}

interface Running {
  port: number;
  lines: Array<{ event: LogEvent; fields?: LogFields }>;
  get(path: string, headers?: Record<string, string>): Promise<{ status: number; headers: Record<string, unknown>; body: string }>;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/**
 * The gateway behind a loopback TCP server that, like dispatch.ts, wraps each connection in a
 * server TLSSocket and hands it to handleSecureSocket before the handshake.
 */
async function run(deps: GatewayDeps): Promise<Running> {
  const lines: Running['lines'] = [];
  const gateway: GatewayServer = createGatewayServer(deps, (event, fields) => lines.push({ event, fields }));
  const secureContext = tls.createSecureContext({ key: cert.keyPem, cert: cert.certPem });
  const tlsServer = net.createServer((raw) => {
    raw.on('error', () => {});
    gateway.handleSecureSocket(new tls.TLSSocket(raw, { isServer: true, secureContext, ALPNProtocols: ['http/1.1'] }), CLIENT);
  });
  await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
  const port = (tlsServer.address() as AddressInfo).port;
  cleanup.push(async () => {
    await gateway.close();
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
  });
  return {
    port,
    lines,
    get(path, headers = {}) {
      return new Promise((resolve, reject) => {
        const req = https.request(
          { host: '127.0.0.1', port, path, method: 'GET', headers, ca: ca.caPem, servername: 'mcp.overdeck.ai', agent: false },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
          },
        );
        req.on('error', reject);
        req.end();
      });
    },
  };
}

function gatewayLines(running: Running): LogFields[] {
  return running.lines.filter((line) => line.event === 'gateway_request').map((line) => line.fields!);
}

/** The log line is written on the response's close, which can follow the client's end by a tick. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('gateway server (PAN-6243 WI-18)', () => {
  it('serves the discovery metadata; openid-configuration equals the authorization-server body', async () => {
    const running = await run(makeDeps());
    const resource = await running.get('/.well-known/oauth-protected-resource');
    expect(JSON.parse(resource.body)).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    const resourceMcp = await running.get('/.well-known/oauth-protected-resource/mcp');
    expect(resourceMcp.body).toBe(resource.body);
    const server = await running.get('/.well-known/oauth-authorization-server');
    const oidc = await running.get('/.well-known/openid-configuration');
    expect(JSON.parse(server.body)).toEqual(authorizationServerMetadata(ORIGIN));
    expect(oidc.body).toBe(server.body);
    expect((await running.get('/oauth/jwks')).body).toBe('{"keys":[{"kty":"EC","kid":"test-kid"}]}');
  });

  it('serves the OpenAI challenge as text/plain, or 404 when none is configured', async () => {
    const withChallenge = await run(makeDeps({ openaiChallenge: 'abc' }));
    const served = await withChallenge.get('/.well-known/openai-apps-challenge');
    expect(served.status).toBe(200);
    expect(served.body).toBe('abc');
    expect(String(served.headers['content-type'])).toMatch(/^text\/plain/);
    const without = await run(makeDeps());
    expect((await without.get('/.well-known/openai-apps-challenge')).status).toBe(404);
  });

  it('writes exactly one gateway_request line per request, with route not_found for unknown paths', async () => {
    const running = await run(makeDeps());
    const unknown = await running.get('/nope?secret=1');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toBe('not found');
    await running.get('/.well-known/oauth-authorization-server');
    await running.get('/mcp');
    await settle();
    const lines = gatewayLines(running);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => [l.route, l.status])).toEqual([
      ['not_found', 404],
      ['metadata', 200],
      ['mcp', 405],
    ]);
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual(['bytesIn', 'bytesOut', 'durationMs', 'outcome', 'route', 'status']);
    }
    expect(lines[0]!.outcome).toBe('error');
    expect(lines[1]!.outcome).toBe('ok');
  });

  it('answers userinfo from a sealed token and refuses a bad one', async () => {
    const deps = makeDeps();
    const running = await run(deps);
    const access = wrapToken(deps.key, 'access', { label: HOST_LABEL, uid: 'user-1', em: 'tester@example.test', lg: 'tester', mc: 'odc_m', cid: 'a'.repeat(22), oi: 1 }, 'odk_inner');
    const ok = await running.get('/oauth/userinfo', { authorization: `Bearer ${access}` });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ sub: 'user-1', email: 'tester@example.test', email_verified: true, preferred_username: 'tester' });
    const bad = await running.get('/oauth/userinfo', { authorization: 'Bearer odga_x.y.z' });
    expect(bad.status).toBe(401);
    expect(bad.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
    await settle();
    expect(gatewayLines(running)[0]).toMatchObject({ route: 'userinfo', status: 200, accountId: 'user-1' });
  });

  it('answers 429 to the 31st GET /oauth/authorize from one IP in 10 minutes', async () => {
    const running = await run(makeDeps());
    for (let i = 0; i < 30; i++) expect((await running.get('/oauth/authorize?client_id=x')).status).toBe(400);
    const limited = await running.get('/oauth/authorize?client_id=x');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body).toContain('Too many attempts. Try again later.');
    await settle();
    expect(gatewayLines(running).at(-1)).toMatchObject({ route: 'authorize', status: 429, outcome: 'rate_limited' });
  });

  it('answers 405 to GET /mcp and 500 without a stack when a handler throws', async () => {
    const deps = makeDeps({
      idToken: {
        jwks: () => {
          throw new Error('boom: internal detail');
        },
        sign: () => '',
      },
    });
    const running = await run(deps);
    const mcp = await running.get('/mcp');
    expect(mcp.status).toBe(405);
    expect(mcp.headers.allow).toBe('POST');
    const broken = await running.get('/oauth/jwks');
    expect(broken.status).toBe(500);
    expect(JSON.parse(broken.body)).toEqual({ error: 'server_error' });
  });

  it('drops a socket that stalls the TLS handshake or never sends a request when its deadline fires', async () => {
    const scheduler = new ManualScheduler();
    const running = await run(makeDeps({ scheduler }));

    const stalled = net.connect(running.port, '127.0.0.1');
    stalled.on('error', () => {});
    await new Promise<void>((resolve) => stalled.once('connect', () => resolve()));
    await vi.waitFor(() => expect(scheduler.pending()).toBe(1));
    const stalledClosed = new Promise<void>((resolve) => stalled.once('close', () => resolve()));
    scheduler.fire();
    await stalledClosed;

    const idle = tls.connect({ host: '127.0.0.1', port: running.port, servername: 'mcp.overdeck.ai', ca: ca.caPem });
    idle.on('error', () => {});
    await new Promise<void>((resolve) => idle.once('secureConnect', () => resolve()));
    const idleClosed = new Promise<void>((resolve) => idle.once('close', () => resolve()));
    scheduler.fire();
    await idleClosed;
  });

  it('keeps a socket whose request arrived in time and answers it', async () => {
    const scheduler = new ManualScheduler();
    const running = await run(makeDeps({ scheduler }));
    const answer = await running.get('/.well-known/oauth-authorization-server');
    expect(answer.status).toBe(200);
  });

  it('close() stops the flow sweep and drops sign-ins in progress (PAN-7122)', async () => {
    const scheduler = timedScheduler();
    const deps = makeDeps({ scheduler });
    const gateway = createGatewayServer(deps, () => {});
    deps.flows.create({
      clientId: 'odgc_x.y',
      clientName: 'ChatGPT',
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      clientState: null,
      codeChallenge: 'c'.repeat(43),
      levels: 'read',
      openid: true,
      nonce: null,
      accountVerifier: 'a'.repeat(64),
    });
    expect(scheduler.pending()).toBe(1);
    await gateway.close();
    expect(scheduler.pending()).toBe(0);
    expect(deps.flows.size()).toEqual({ flows: 0, codes: 0 });
  });
});

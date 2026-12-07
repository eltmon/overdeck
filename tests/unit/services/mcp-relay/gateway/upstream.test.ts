import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { type Duplex, duplexPair, type Readable } from 'node:stream';
import tls from 'node:tls';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MachineFetch, MachineResult } from '../../../../../services/mcp-relay/src/gateway/context.ts';
import { createMachineFetch } from '../../../../../services/mcp-relay/src/gateway/upstream.ts';
import { splice } from '../../../../../services/mcp-relay/src/splice.ts';
import {
  DEFAULT_LIMITS,
  type RelayLimits,
  type Scheduler,
  systemScheduler,
  type TunnelPeer,
  TunnelRegistry,
} from '../../../../../services/mcp-relay/src/tunnels.ts';
import { type IssuedCert, makeTestCa, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const CLIENT = { ip: '198.51.100.23', port: 51_234 };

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
  fire(): void {
    for (const [id, fn] of [...this.timers]) {
      this.timers.delete(id);
      fn();
    }
  }
}

let ca: TestCa;
let machineCert: IssuedCert;
let otherCert: IssuedCert;
const cleanups: Array<() => void> = [];

beforeAll(async () => {
  ca = await makeTestCa();
  machineCert = await ca.issue([HOST]);
  otherCert = await ca.issue(['zbcdefghijk2.mcp.overdeck.ai']);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Machine {
  registry: TunnelRegistry;
  openFrames: Array<Record<string, unknown>>;
  requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;
  ended: string[];
}

/**
 * A real registry with one tunnel whose fake peer plays the machine as control-server.ts
 * acceptStream does: claim the stream, splice it with a stand-in data socket, and serve
 * TLS + HTTP on the far end of that socket.
 */
function machine(opts: {
  limits?: Partial<RelayLimits>;
  cert?: IssuedCert;
  dial?: boolean;
  handler?: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
}): Machine {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const registry = new TunnelRegistry({
    limits,
    scheduler: systemScheduler,
    log: () => {},
    randomId: () => randomBytes(16).toString('hex'),
  });
  const out: Machine = { registry, openFrames: [], requests: [], ended: [] };
  const cert = opts.cert ?? machineCert;
  const secureContext = tls.createSecureContext({ key: cert.keyPem, cert: cert.certPem });
  const handler =
    opts.handler ??
    ((_req, res, body) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`machine saw ${body.length} bytes`);
    });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      out.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      handler(req, res, body);
    });
  });
  cleanups.push(() => server.close());
  const sockets: Duplex[] = [];
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
  });
  const peer: TunnelPeer = {
    send(text) {
      const frame = JSON.parse(text) as Record<string, unknown>;
      if (frame.type !== 'open') return;
      out.openFrames.push(frame);
      if (opts.dial === false) return;
      const streamId = frame.streamId as string;
      setImmediate(() => {
        const claimed = registry.claimStream(streamId);
        if (claimed === null) return;
        const [relayEnd, machineEnd] = duplexPair();
        sockets.push(relayEnd, machineEnd);
        splice(claimed.socket, relayEnd, claimed.initial, {
          idleMs: limits.streamIdleMs,
          scheduler: systemScheduler,
          onEnd: () => {
            out.ended.push(streamId);
            registry.endStream(streamId);
          },
        });
        const tlsServerSide = new tls.TLSSocket(machineEnd, { isServer: true, secureContext, ALPNProtocols: ['http/1.1'] });
        tlsServerSide.on('error', () => {});
        server.emit('connection', tlsServerSide);
      });
    },
    close() {},
  };
  registry.openTunnel(HOST, Date.now() + 600_000, peer, { userId: 'user-1', shared: { label: 'Desk' } });
  cleanups.push(() => registry.closeAll());
  return out;
}

async function readAll(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

async function expectOk(result: Promise<MachineResult>): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  const settled = await result;
  if (!settled.ok) throw new Error(`fetch failed: ${settled.reason}`);
  const body = await readAll(settled.body);
  settled.release();
  return { status: settled.status, body, headers: settled.headers };
}

describe('machine fetch over a gateway stream (PAN-6243 WI-9)', () => {
  it("returns the machine's response, tagging the open frame with via gateway and the client address", async () => {
    const m = machine({
      handler: (req, res, body) => {
        res.writeHead(201, { 'content-type': 'application/json', 'x-machine': '1' });
        res.end(JSON.stringify({ path: req.url, body, auth: req.headers.authorization, host: req.headers.host }));
      },
    });
    const fetchMachine = createMachineFetch({ registry: m.registry, scheduler: systemScheduler, ca: ca.caPem });
    const result = await expectOk(
      fetchMachine(HOST, CLIENT, {
        method: 'POST',
        path: '/oauth/mcp/register?x=1',
        headers: { 'content-type': 'application/json', authorization: 'Bearer machine-token' },
        body: Buffer.from('{"a":1}'),
      }),
    );
    expect(result.status).toBe(201);
    expect(result.headers['x-machine']).toBe('1');
    expect(JSON.parse(result.body)).toEqual({ path: '/oauth/mcp/register?x=1', body: '{"a":1}', auth: 'Bearer machine-token', host: HOST });
    expect(m.requests[0]!.headers.connection).toBe('close');
    expect(m.openFrames).toHaveLength(1);
    expect(m.openFrames[0]).toMatchObject({ type: 'open', clientIp: CLIENT.ip, clientPort: CLIENT.port, via: 'gateway' });
  });

  it('frees the registry stream after release, so a one-stream registry serves the next fetch', async () => {
    const m = machine({ limits: { maxStreamsPerHostname: 1 } });
    const fetchMachine = createMachineFetch({ registry: m.registry, scheduler: systemScheduler, ca: ca.caPem });
    expect((await expectOk(fetchMachine(HOST, CLIENT, { method: 'GET', path: '/one', headers: {} }))).body).toBe('machine saw 0 bytes');
    await new Promise((resolve) => setImmediate(resolve));
    expect(m.ended).toHaveLength(1);
    const second = await expectOk(fetchMachine(HOST, CLIENT, { method: 'POST', path: '/two', headers: {}, body: Buffer.from('xyz') }));
    expect(second.body).toBe('machine saw 3 bytes');
    expect(m.requests.map((r) => r.url)).toEqual(['/one', '/two']);
  });

  it('answers unreachable for a machine certificate with another name', async () => {
    const m = machine({ cert: otherCert });
    const fetchMachine = createMachineFetch({ registry: m.registry, scheduler: systemScheduler, ca: ca.caPem });
    await expect(fetchMachine(HOST, CLIENT, { method: 'GET', path: '/', headers: {} })).resolves.toEqual({ ok: false, reason: 'unreachable' });
    expect(m.requests).toHaveLength(0);
  });

  it('answers unreachable when the machine never dials, and busy for the 17th concurrent fetch', async () => {
    const m = machine({ dial: false });
    const scheduler = new ManualScheduler();
    const fetchMachine: MachineFetch = createMachineFetch({ registry: m.registry, scheduler, ca: ca.caPem, connectTimeoutMs: 50 });
    const pending = Array.from({ length: 16 }, () => fetchMachine(HOST, CLIENT, { method: 'GET', path: '/', headers: {} }));
    await expect(fetchMachine(HOST, CLIENT, { method: 'GET', path: '/', headers: {} })).resolves.toEqual({ ok: false, reason: 'busy' });
    scheduler.fire();
    for (const result of await Promise.all(pending)) expect(result).toEqual({ ok: false, reason: 'unreachable' });
    expect(m.openFrames).toHaveLength(16);
  });

  it('answers no_tunnel for a hostname without a tunnel', async () => {
    const m = machine({});
    const fetchMachine = createMachineFetch({ registry: m.registry, scheduler: systemScheduler, ca: ca.caPem });
    await expect(fetchMachine('zbcdefghijk2.mcp.overdeck.ai', CLIENT, { method: 'GET', path: '/', headers: {} })).resolves.toEqual({
      ok: false,
      reason: 'no_tunnel',
    });
  });

  it('streams a response before the machine ends it', async () => {
    let finish: () => void = () => {};
    const m = machine({
      handler: (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        finish = () => res.end('data: last\n\n');
      },
    });
    const fetchMachine = createMachineFetch({ registry: m.registry, scheduler: systemScheduler, ca: ca.caPem });
    const result = await fetchMachine(HOST, CLIENT, { method: 'POST', path: '/mcp', headers: {} });
    if (!result.ok) throw new Error(result.reason);
    const first = await new Promise<string>((resolve) => result.body.once('data', (chunk: Buffer) => resolve(chunk.toString())));
    expect(first).toContain('data: first');
    finish();
    await readAll(result.body);
    result.release();
  });
});

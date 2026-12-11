import { randomBytes } from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { type RelayTicketPayload, signRelayTicket } from '../../../../packages/contracts/src/mcp-relay.ts';
import { type ControlServer, createControlServer } from '../../../../services/mcp-relay/src/control-server.ts';
import { DEFAULT_LIMITS, type RelayLimits, type Scheduler, TunnelRegistry } from '../../../../services/mcp-relay/src/tunnels.ts';
import { makeTestCa } from '../../../../services/mcp-relay/test-support/test-ca.ts';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const HOST_A = 'abcdefghijk2.mcp.overdeck.ai';
const HOST_B = 'bbcdefghijk2.mcp.overdeck.ai';

/** Records timers instead of running them; `fireDue(ms)` runs every callback whose delay is at most `ms`. */
class ManualScheduler implements Scheduler {
  nowMs = Date.UTC(2026, 11, 3, 12, 0, 0);
  private nextId = 1;
  private readonly timers = new Map<number, { fn: () => void; ms: number }>();

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { fn, ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  now(): number {
    return this.nowMs;
  }

  fireDue(ms: number): void {
    for (const [id, timer] of [...this.timers]) {
      if (timer.ms > ms || !this.timers.has(id)) continue;
      this.timers.delete(id);
      timer.fn();
    }
  }
}

interface Harness {
  scheduler: ManualScheduler;
  registry: TunnelRegistry;
  control: ControlServer;
  port: number;
  caPem: string;
  ticketKey: Uint8Array;
  handedOver: Promise<void>[];
  ticket(hostname: string, overrides?: Partial<RelayTicketPayload>, key?: Uint8Array): Promise<string>;
}

let harness: Harness;
let server: tls.Server;
const clients: WebSocket[] = [];

async function setup(limits: RelayLimits = DEFAULT_LIMITS, extra: { gateway?: boolean } = {}): Promise<void> {
  const ca = await makeTestCa();
  const cert = await ca.issue([CONTROL_HOST]);
  const scheduler = new ManualScheduler();
  const ticketKey = new Uint8Array(randomBytes(32));
  const registry = new TunnelRegistry({
    limits,
    scheduler,
    log: () => {},
    randomId: () => randomBytes(16).toString('hex'),
  });
  const control = createControlServer({ registry, ticketKey, limits, scheduler, log: () => {}, ...extra });
  const handedOver: Promise<void>[] = [];
  let signal: () => void = () => {};
  handedOver.push(new Promise<void>((resolve) => (signal = resolve)));
  server = tls.createServer({ key: cert.keyPem, cert: cert.certPem }, (socket) => {
    control.handleSecureSocket(socket);
    signal();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  harness = {
    scheduler,
    registry,
    control,
    port: (server.address() as AddressInfo).port,
    caPem: ca.caPem,
    ticketKey,
    handedOver,
    ticket: (hostname, overrides = {}, key = ticketKey) =>
      signRelayTicket(key, {
        v: 1,
        hostname,
        userId: 'user-1',
        deviceId: 'device-1',
        iat: scheduler.now() - 1_000,
        exp: scheduler.now() + 600_000,
        ...overrides,
      }),
  };
}

async function teardown(): Promise<void> {
  for (const ws of clients.splice(0)) ws.terminate();
  harness.registry.closeAll();
  await harness.control.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

beforeEach(() => setup());
afterEach(() => teardown());

interface TunnelClient {
  ws: WebSocket;
  frames: string[];
  nextFrame(): Promise<unknown>;
  closed: Promise<{ code: number; reason: string }>;
  opened: Promise<void>;
}

function connect(path: string): TunnelClient {
  const ws = new WebSocket(`wss://127.0.0.1:${harness.port}${path}`, {
    ca: harness.caPem,
    servername: CONTROL_HOST,
  });
  clients.push(ws);
  const frames: string[] = [];
  const waiting: Array<(frame: unknown) => void> = [];
  ws.on('message', (data) => {
    const text = data.toString();
    frames.push(text);
    waiting.shift()?.(JSON.parse(text));
  });
  ws.on('error', () => {});
  return {
    ws,
    frames,
    nextFrame: () => new Promise((resolve) => waiting.push(resolve)),
    closed: new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))),
    opened: new Promise((resolve) => ws.once('open', () => resolve())),
  };
}

async function helloTunnel(hostname: string): Promise<TunnelClient> {
  const client = connect('/v1/tunnel');
  await client.opened;
  const ready = client.nextFrame();
  client.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(hostname) }));
  expect(await ready).toEqual({ type: 'ready', hostname });
  return client;
}

function httpsGet(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { host: '127.0.0.1', port: harness.port, path, ca: harness.caPem, servername: CONTROL_HOST, agent: false },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
  });
}

function upgradeStatus(path: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${harness.port}${path}`, { ca: harness.caPem, servername: CONTROL_HOST });
    clients.push(ws);
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on('error', () => {});
  });
}

describe('control server (PAN-5491 W-9)', () => {
  it('answers ready for a valid hello and counts the tunnel in /healthz', async () => {
    await helloTunnel(HOST_A);
    expect(await httpsGet('/healthz')).toEqual({ status: 200, body: '{"ok":true,"tunnels":1}' });
  });

  it('refuses a ticket signed with another key and an expired ticket', async () => {
    const forged = connect('/v1/tunnel');
    await forged.opened;
    forged.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(HOST_A, {}, new Uint8Array(randomBytes(32))) }));
    expect(await forged.closed).toEqual({ code: 1008, reason: 'bad_ticket' });
    expect(forged.frames).toEqual(['{"type":"error","code":"bad_ticket"}']);

    const expired = connect('/v1/tunnel');
    await expired.opened;
    const now = harness.scheduler.now();
    expired.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(HOST_A, { iat: now - 700_000, exp: now - 1 }) }));
    expect(await expired.closed).toEqual({ code: 1008, reason: 'expired' });
    expect(expired.frames).toEqual(['{"type":"error","code":"expired"}']);
    expect(harness.registry.tunnelCount()).toBe(0);
  });

  it('answers bad_frame for invalid JSON, a binary first message and refresh before hello', async () => {
    const sends: Array<(ws: WebSocket) => Promise<void> | void> = [
      (ws) => ws.send('{not json'),
      (ws) => ws.send(Buffer.from([1, 2, 3]), { binary: true }),
      async (ws) => ws.send(JSON.stringify({ type: 'refresh', ticket: await harness.ticket(HOST_A) })),
    ];
    for (const send of sends) {
      const client = connect('/v1/tunnel');
      await client.opened;
      await send(client.ws);
      expect(await client.closed).toEqual({ code: 1008, reason: 'bad_frame' });
      expect(client.frames).toEqual(['{"type":"error","code":"bad_frame"}']);
    }
  });

  it('refuses a refresh ticket for another hostname and accepts one for the same hostname', async () => {
    const client = await helloTunnel(HOST_A);
    client.ws.send(JSON.stringify({ type: 'refresh', ticket: await harness.ticket(HOST_A) }));
    client.ws.send(JSON.stringify({ type: 'refresh', ticket: await harness.ticket(HOST_B) }));
    expect(await client.closed).toEqual({ code: 1008, reason: 'bad_ticket' });
    expect(client.frames.at(-1)).toBe('{"type":"error","code":"bad_ticket"}');
    expect(harness.registry.tunnelCount()).toBe(0);
  });

  it('answers bad_frame for a second hello on a tunnel', async () => {
    const client = await helloTunnel(HOST_A);
    client.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(HOST_A) }));
    expect(await client.closed).toEqual({ code: 1008, reason: 'bad_frame' });
    expect(client.frames.at(-1)).toBe('{"type":"error","code":"bad_frame"}');
    expect(harness.registry.tunnelCount()).toBe(0);
  });

  it('refuses a tunnel for a new hostname with busy and 1013 when the registry is full', async () => {
    await teardown();
    await setup({ ...DEFAULT_LIMITS, maxTunnels: 1 });
    await helloTunnel(HOST_A);
    const refused = connect('/v1/tunnel');
    await refused.opened;
    refused.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(HOST_B) }));
    expect(await refused.closed).toEqual({ code: 1013, reason: 'busy' });
    expect(refused.frames).toEqual(['{"type":"error","code":"busy"}']);
    expect(harness.registry.tunnelCount()).toBe(1);
  });

  it('closes an older tunnel for the same hostname with 4011', async () => {
    const first = await helloTunnel(HOST_A);
    await helloTunnel(HOST_A);
    expect(await first.closed).toEqual({ code: 4011, reason: 'replaced' });
    expect(first.frames.at(-1)).toBe('{"type":"error","code":"replaced"}');
    expect(harness.registry.tunnelCount()).toBe(1);
  });

  it('answers 404 for an unissued stream id, a malformed one, an unknown upgrade path and GET /nope', async () => {
    expect(await upgradeStatus(`/v1/stream/${'a'.repeat(32)}`)).toBe(404);
    expect(await upgradeStatus('/v1/stream/not-an-id')).toBe(404);
    expect(await upgradeStatus('/v1/other')).toBe(404);
    expect((await httpsGet('/nope')).status).toBe(404);
  });

  it('closes a silent tunnel with hello_timeout and leaves a tunnel that said hello', async () => {
    const talker = await helloTunnel(HOST_A);
    const silent = connect('/v1/tunnel');
    await silent.opened;
    harness.scheduler.fireDue(10_000);
    expect(await silent.closed).toEqual({ code: 1008, reason: 'hello_timeout' });
    expect(silent.frames).toEqual([]);
    expect(talker.ws.readyState).toBe(WebSocket.OPEN);
    expect(harness.registry.tunnelCount()).toBe(1);
  });

  it('destroys a TLS socket that never sends a request when the upgrade deadline fires', async () => {
    const socket = tls.connect({ host: '127.0.0.1', port: harness.port, ca: harness.caPem, servername: CONTROL_HOST });
    socket.on('error', () => {});
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
    await harness.handedOver[0];
    expect(socket.destroyed).toBe(false);
    harness.scheduler.fireDue(10_000);
    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe('control server account, shared declaration and gateway flag (PAN-6243 WI-1)', () => {
  it('sends ready without a gateway key when the gateway is off', async () => {
    const client = await helloTunnel(HOST_A);
    expect(client.frames[0]).toBe(`{"type":"ready","hostname":"${HOST_A}"}`);
  });

  it('sends gateway:true in every ready frame when the gateway runs', async () => {
    await teardown();
    await setup(DEFAULT_LIMITS, { gateway: true });
    const client = connect('/v1/tunnel');
    await client.opened;
    const ready = client.nextFrame();
    client.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(HOST_A) }));
    expect(await ready).toEqual({ type: 'ready', hostname: HOST_A, gateway: true });
    expect(client.frames[0]).toBe(`{"type":"ready","hostname":"${HOST_A}","gateway":true}`);
  });

  it('keeps the ticket account and the hello shared declaration on the tunnel', async () => {
    const shared = connect('/v1/tunnel');
    await shared.opened;
    const ready = shared.nextFrame();
    shared.ws.send(JSON.stringify({ type: 'hello', v: 1, ticket: await harness.ticket(HOST_A), shared: { label: 'Studio Mac' } }));
    expect(await ready).toEqual({ type: 'ready', hostname: HOST_A });
    await helloTunnel(HOST_B);
    expect(harness.registry.sharedTunnelsFor('user-1')).toEqual([{ hostname: HOST_A, label: 'Studio Mac' }]);
    expect(harness.registry.tunnelFor(HOST_B)).toEqual({ userId: 'user-1', shared: null });
    expect(harness.registry.sharedTunnelsFor('user-2')).toEqual([]);
  });

  it('refuses a refresh ticket for another account with bad_ticket and 1008', async () => {
    const client = await helloTunnel(HOST_A);
    client.ws.send(JSON.stringify({ type: 'refresh', ticket: await harness.ticket(HOST_A, { userId: 'user-2' }) }));
    expect(await client.closed).toEqual({ code: 1008, reason: 'bad_ticket' });
    expect(client.frames.at(-1)).toBe('{"type":"error","code":"bad_ticket"}');
    expect(harness.registry.tunnelCount()).toBe(0);
  });
});

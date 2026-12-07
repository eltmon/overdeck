import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { duplexPair } from 'node:stream';
import tls from 'node:tls';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createWebSocketStream, WebSocket } from 'ws';
import { signRelayTicket } from '../../../../packages/contracts/src/mcp-relay.ts';
import { parseClientHello } from '../../../../services/mcp-relay/src/client-hello.ts';
import { type ControlCertSource, fixedControlCert } from '../../../../services/mcp-relay/src/control-tls.ts';
import type { LogEvent, LogFields } from '../../../../services/mcp-relay/src/log.ts';
import { type RunningRelay, type StartRelayOptions, startRelay } from '../../../../services/mcp-relay/src/relay.ts';
import { makeTestCa, type TestCa } from '../../../../services/mcp-relay/test-support/test-ca.ts';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const HOST_A = 'abcdefghijk2.mcp.overdeck.ai';
const PLAINTEXT = 'PING-PLAINTEXT-7f3a';

let ca: TestCa;
let controlCert: { keyPem: string; certPem: string };
beforeAll(async () => {
  ca = await makeTestCa();
  controlCert = await ca.issue([CONTROL_HOST]);
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface TestRelay {
  relay: RunningRelay;
  ticketKey: Uint8Array;
  logs: Array<{ event: LogEvent } & LogFields>;
  /** Resolves once a line with this event has been logged (at once if one already was). */
  logged(event: LogEvent): Promise<void>;
}

async function relayWith(
  proxyProtocol: 'v2' | 'off',
  certs: ControlCertSource = fixedControlCert(controlCert.keyPem, controlCert.certPem),
  gateway?: StartRelayOptions['gateway'],
): Promise<TestRelay> {
  const ticketKey = new Uint8Array(randomBytes(32));
  const logs: TestRelay['logs'] = [];
  const waiters: Array<{ event: LogEvent; resolve: () => void }> = [];
  const relay = await startRelay({
    host: '127.0.0.1',
    port: 0,
    proxyProtocol,
    ticketKey,
    certs,
    ...(gateway !== undefined ? { gateway } : {}),
    log: (event, fields) => {
      logs.push({ event, ...fields });
      for (const waiter of waiters.splice(0)) {
        if (waiter.event === event) waiter.resolve();
        else waiters.push(waiter);
      }
    },
  });
  cleanups.push(() => relay.close());
  const logged = (event: LogEvent) =>
    logs.some((line) => line.event === event)
      ? Promise.resolve()
      : new Promise<void>((resolve) => waiters.push({ event, resolve }));
  return { relay, ticketKey, logs, logged };
}

interface OpenFrame {
  type: 'open';
  streamId: string;
  clientIp: string;
  clientPort: number;
}

interface Machine {
  tunnel: WebSocket;
  opens: OpenFrame[];
  /** Every raw byte each data socket delivered, before TLS; one promise per stream, settled when it closes. */
  raw: Array<Promise<Buffer>>;
  tunnelClosed: Promise<number>;
  /** The relay's ready frame, as received. */
  readyFrame: Record<string, unknown> | null;
}

/** A test "machine": holds the tunnel, dials each stream and terminates TLS with a key only it has. */
function echo(socket: tls.TLSSocket): void {
  socket.on('data', (d: Buffer) => socket.write(`PONG:${d}`));
}

async function startMachine(
  t: TestRelay,
  onSecure: (socket: tls.TLSSocket) => void = echo,
  port = t.relay.port,
): Promise<Machine> {
  const leaf = await ca.issue([HOST_A]);
  const secureContext = tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
  const url = (path: string) => `wss://127.0.0.1:${port}${path}`;
  const wsOptions = { ca: ca.caPem, servername: CONTROL_HOST };
  const tunnel = new WebSocket(url('/v1/tunnel'), wsOptions);
  cleanups.push(() => tunnel.terminate());
  tunnel.on('error', () => {});
  const machine: Machine = {
    tunnel,
    opens: [],
    raw: [],
    tunnelClosed: new Promise((resolve) => tunnel.on('close', (code) => resolve(code))),
    readyFrame: null,
  };
  const ready = new Promise<void>((resolve) => {
    tunnel.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as { type: string };
      if (frame.type === 'ready') {
        machine.readyFrame = frame as Record<string, unknown>;
        return resolve();
      }
      if (frame.type !== 'open') return;
      const open = frame as OpenFrame;
      machine.opens.push(open);
      const dataWs = new WebSocket(url(`/v1/stream/${open.streamId}`), wsOptions);
      cleanups.push(() => dataWs.terminate());
      dataWs.on('error', () => {});
      const raw: Buffer[] = [];
      dataWs.on('message', (bytes: Buffer) => raw.push(bytes));
      machine.raw.push(new Promise((resolve) => dataWs.once('close', () => resolve(Buffer.concat(raw)))));
      const secure = new tls.TLSSocket(createWebSocketStream(dataWs), { isServer: true, secureContext });
      secure.on('error', () => {});
      secure.once('secure', () => onSecure(secure));
    });
  });
  await new Promise<void>((resolve) => tunnel.once('open', () => resolve()));
  const now = Date.now();
  const ticket = await signRelayTicket(t.ticketKey, {
    v: 1,
    hostname: HOST_A,
    userId: 'user-1',
    deviceId: 'device-1',
    iat: now - 1_000,
    exp: now + 600_000,
  });
  tunnel.send(JSON.stringify({ type: 'hello', v: 1, ticket }));
  await ready;
  return machine;
}

/** A public TLS client whose raw TCP bytes are counted on the way in. */
function publicClient(port: number, tlsOptions: tls.ConnectionOptions, proxyHeader?: Buffer) {
  const tcp = net.connect(port, '127.0.0.1');
  const [mine, theirs] = duplexPair();
  let received = 0;
  tcp.on('data', (chunk: Buffer) => {
    received += chunk.length;
    theirs.write(chunk);
  });
  tcp.on('end', () => theirs.end());
  tcp.on('close', () => theirs.destroy());
  tcp.on('error', () => {});
  if (proxyHeader !== undefined) tcp.write(proxyHeader);
  theirs.on('data', (chunk: Buffer) => tcp.write(chunk));
  theirs.on('end', () => tcp.end());
  const socket = tls.connect({ socket: mine, ca: ca.caPem, ...tlsOptions });
  socket.on('error', () => {});
  cleanups.push(() => {
    socket.destroy();
    tcp.destroy();
  });
  return {
    socket,
    /** The client goes away: its TLS socket and its TCP connection. */
    destroy: () => {
      socket.destroy();
      tcp.destroy();
    },
    receivedBytes: () => received,
    tcpClosed: new Promise<void>((resolve) => tcp.once('close', () => resolve())),
  };
}

function readUntil(socket: tls.TLSSocket, text: string): Promise<string> {
  return new Promise((resolve) => {
    let got = '';
    socket.on('data', (chunk: Buffer) => {
      got += chunk.toString();
      if (got.includes(text)) resolve(got);
    });
  });
}

function proxyV2Header(ip: number[], port: number): Buffer {
  const signature = [0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a];
  return Buffer.from([...signature, 0x21, 0x11, 0, 12, ...ip, 127, 0, 0, 1, port >> 8, port & 0xff, 0x01, 0xbb]);
}

/** Stands in for Fly's edge: forwards each connection to the relay with a PROXY v2 header in front. */
async function proxyEdge(relayPort: number, header: Buffer): Promise<number> {
  const edge = net.createServer((inbound) => {
    const outbound = net.connect(relayPort, '127.0.0.1');
    outbound.write(header);
    inbound.pipe(outbound).pipe(inbound);
    inbound.on('error', () => outbound.destroy());
    outbound.on('error', () => inbound.destroy());
    inbound.on('close', () => outbound.destroy());
    outbound.on('close', () => inbound.destroy());
  });
  await new Promise<void>((resolve) => edge.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => edge.close(() => resolve())));
  return (edge.address() as net.AddressInfo).port;
}

function healthz(port: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port, path: '/healthz', ca: ca.caPem, servername: CONTROL_HOST, agent: false }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => resolve(JSON.parse(body)));
      })
      .on('error', reject);
  });
}

describe('relay passthrough (PAN-5491 W-10)', () => {
  it('carries TLS end to end without ever seeing the plaintext', async () => {
    const t = await relayWith('off');
    const machine = await startMachine(t);
    const client = publicClient(t.relay.port, { servername: HOST_A });
    await new Promise<void>((resolve) => client.socket.once('secureConnect', () => resolve()));
    client.socket.write(PLAINTEXT);
    expect(await readUntil(client.socket, `PONG:${PLAINTEXT}`)).toBe(`PONG:${PLAINTEXT}`);
    client.destroy();
    const raw = await machine.raw[0]!;
    expect(raw[0]).toBe(0x16);
    expect(parseClientHello(raw)).toMatchObject({ status: 'ok', serverName: HOST_A });
    expect(raw.includes(Buffer.from(PLAINTEXT))).toBe(false);
    expect(machine.opens[0]!.clientIp).toBe('127.0.0.1');
  });

  it('delivers every byte a client sends before its FIN', async () => {
    const t = await relayWith('off');
    const payload = randomBytes(1_048_576);
    const received: Buffer[] = [];
    let machineEnded!: () => void;
    const ended = new Promise<void>((resolve) => (machineEnded = resolve));
    await startMachine(t, (socket) => {
      socket.on('data', (chunk: Buffer) => received.push(chunk));
      socket.on('end', () => machineEnded());
    });
    const client = publicClient(t.relay.port, { servername: HOST_A });
    await new Promise<void>((resolve) => client.socket.once('secureConnect', () => resolve()));
    client.socket.end(payload);
    await ended;
    expect(Buffer.concat(received).equals(payload)).toBe(true);
    await t.logged('stream_end');
    expect(t.logs.find((l) => l.event === 'stream_end')).toMatchObject({ hostname: HOST_A, outcome: 'closed' });
  });

  it('reads the client address from a PROXY v2 header and refuses a client without one', async () => {
    const t = await relayWith('v2');
    const edgePort = await proxyEdge(t.relay.port, proxyV2Header([198, 51, 100, 9], 50_000));
    const machine = await startMachine(t, echo, edgePort);
    const client = publicClient(t.relay.port, { servername: HOST_A }, proxyV2Header([203, 0, 113, 7], 40_000));
    await new Promise<void>((resolve) => client.socket.once('secureConnect', () => resolve()));
    client.socket.write(PLAINTEXT);
    await readUntil(client.socket, `PONG:${PLAINTEXT}`);
    expect(machine.opens[0]).toMatchObject({ clientIp: '203.0.113.7', clientPort: 40_000 });

    const bare = publicClient(t.relay.port, { servername: HOST_A });
    await bare.tcpClosed;
    expect(bare.receivedBytes()).toBe(0);
    expect(machine.opens).toHaveLength(1);
    expect(t.logs.some((l) => l.event === 'conn_refused' && l.outcome === 'bad_proxy')).toBe(true);
  });

  it('closes a connection with no tunnel, no SNI or a foreign name without sending a byte', async () => {
    const t = await relayWith('off');
    for (const [servername, outcome] of [
      [HOST_A, 'no_tunnel'],
      ['', 'no_sni'],
      ['example.com', 'unknown_host'],
    ] as const) {
      const client = publicClient(t.relay.port, { servername });
      await client.tcpClosed;
      expect(client.receivedBytes()).toBe(0);
      expect(t.logs.at(-1)).toMatchObject({ event: 'conn_refused', outcome });
    }
  });

  it('serves /healthz on the control host through the relay port', async () => {
    const t = await relayWith('off');
    expect(await healthz(t.relay.port)).toEqual({ ok: true, tunnels: 0 });
    await startMachine(t);
    expect(await healthz(t.relay.port)).toEqual({ ok: true, tunnels: 1 });
  });

  it('closes a spliced stream when a newer tunnel replaces its tunnel', async () => {
    const t = await relayWith('off');
    const first = await startMachine(t);
    const client = publicClient(t.relay.port, { servername: HOST_A });
    await new Promise<void>((resolve) => client.socket.once('secureConnect', () => resolve()));
    client.socket.write(PLAINTEXT);
    await readUntil(client.socket, `PONG:${PLAINTEXT}`);
    await startMachine(t);
    expect(await first.tunnelClosed).toBe(4011);
    await client.tcpClosed;
    expect(t.relay.tunnelCount()).toBe(1);
  });

  it('answers an acme-tls/1 handshake with the pending challenge certificate, and refuses one without', async () => {
    const challengeCert = await ca.issue([CONTROL_HOST]);
    let pending: tls.SecureContext | null = tls.createSecureContext({
      key: challengeCert.keyPem,
      cert: challengeCert.certPem,
    });
    const serving = fixedControlCert(controlCert.keyPem, controlCert.certPem);
    const certs: ControlCertSource = { ...serving, challenge: () => pending };
    const t = await relayWith('off', certs);

    const validator = publicClient(t.relay.port, { servername: CONTROL_HOST, ALPNProtocols: ['acme-tls/1'] });
    await new Promise<void>((resolve) => validator.socket.once('secureConnect', () => resolve()));
    expect(validator.socket.alpnProtocol).toBe('acme-tls/1');
    expect(validator.socket.getPeerX509Certificate()?.fingerprint256).toBe(
      new X509Certificate(challengeCert.certPem).fingerprint256,
    );
    await validator.tcpClosed;

    pending = null;
    const late = publicClient(t.relay.port, { servername: CONTROL_HOST, ALPNProtocols: ['acme-tls/1'] });
    await late.tcpClosed;
    expect(late.receivedBytes()).toBe(0);
    expect(t.logs.at(-1)).toMatchObject({ event: 'conn_refused', hostname: CONTROL_HOST, outcome: 'no_challenge' });
  });

  it('close() closes tunnels with 1001 and resolves', async () => {
    const t = await relayWith('off');
    const machine = await startMachine(t);
    await t.relay.close();
    expect(await machine.tunnelClosed).toBe(1001);
  });
});

describe('gateway host (PAN-6243)', () => {
  const GATEWAY_HOST = 'mcp.overdeck.ai';

  async function gatewayOptions(): Promise<{ options: NonNullable<StartRelayOptions['gateway']>; certPem: string }> {
    const cert = await ca.issue([GATEWAY_HOST]);
    const dir = await mkdtemp(join(tmpdir(), 'mcp-relay-gateway-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return {
      certPem: cert.certPem,
      options: {
        hostname: GATEWAY_HOST,
        certs: fixedControlCert(cert.keyPem, cert.certPem),
        key: new Uint8Array(randomBytes(32)),
        secret: randomBytes(32).toString('base64'),
        accountUrl: 'https://account.example.test',
        openaiChallenge: null,
        reviewLogin: null,
        idTokenKeyPath: join(dir, 'gateway', 'id-token-key.pem'),
      },
    };
  }

  function gatewayGet(port: number, path: string): Promise<{ status: number; body: string; fingerprint: string | undefined }> {
    return new Promise((resolve, reject) => {
      https
        .get({ host: '127.0.0.1', port, path, ca: ca.caPem, servername: GATEWAY_HOST, agent: false }, (res) => {
          const fingerprint = (res.socket as tls.TLSSocket).getPeerX509Certificate()?.fingerprint256;
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body, fingerprint }));
        })
        .on('error', reject);
    });
  }

  it('terminates TLS for the gateway host with its own certificate and serves the gateway', async () => {
    const { options, certPem } = await gatewayOptions();
    const t = await relayWith('off', undefined, options);
    const answer = await gatewayGet(t.relay.port, '/.well-known/oauth-authorization-server');
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).issuer).toBe('https://mcp.overdeck.ai');
    expect(answer.fingerprint).toBe(new X509Certificate(certPem).fingerprint256);
    await t.logged('gateway_request');
    expect(t.logs.find((l) => l.event === 'gateway_request')).toMatchObject({ route: 'metadata', status: 200 });
    // The control host is unchanged.
    expect(await healthz(t.relay.port)).toEqual({ ok: true, tunnels: 0 });
  });

  it('closes a gateway-host connection without a byte when the gateway is off', async () => {
    const t = await relayWith('off');
    const client = publicClient(t.relay.port, { servername: GATEWAY_HOST });
    await client.tcpClosed;
    expect(client.receivedBytes()).toBe(0);
    expect(t.logs.at(-1)).toMatchObject({ event: 'conn_refused', outcome: 'unknown_host' });
  });

  it('sends ready with gateway:true only while the gateway runs', async () => {
    const { options } = await gatewayOptions();
    const withGateway = await relayWith('off', undefined, options);
    const shared = await startMachine(withGateway);
    expect(shared.readyFrame).toEqual({ type: 'ready', hostname: HOST_A, gateway: true });
    const plain = await relayWith('off');
    const machine = await startMachine(plain, echo, plain.relay.port);
    expect(machine.readyFrame).toEqual({ type: 'ready', hostname: HOST_A });
  });
});

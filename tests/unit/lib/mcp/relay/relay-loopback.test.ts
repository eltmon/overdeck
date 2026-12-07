/**
 * PAN-5492 W-13: the machine side against the real relay (S-B) on loopback, with a test
 * CA. It proves wire compatibility without deploying anything (NFR-9; the fallback for the
 * operator's CP-4). Real timers; every wait ends on an event, never on a timeout.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { signRelayTicket } from '../../../../../packages/contracts/src/mcp-relay.ts';
import { fixedControlCert } from '../../../../../services/mcp-relay/src/control-tls.ts';
import { type RunningRelay, startRelay } from '../../../../../services/mcp-relay/src/relay.ts';
import { makeTestCa, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import { acceptRelayStream, createRelayCertificateSlot } from '../../../../../src/lib/mcp/relay/tls-ingress.js';
import {
  defaultRelaySocketFactories,
  RelayTunnelClient,
  type RelayTunnelStatus,
} from '../../../../../src/lib/mcp/relay/tunnel-client.js';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const HOST = 'abcdefghijk2.mcp.overdeck.ai';

let ca: TestCa;
let controlCert: { keyPem: string; certPem: string };
let servingCert: { keyPem: string; certPem: string };

beforeAll(async () => {
  ca = await makeTestCa();
  controlCert = await ca.issue([CONTROL_HOST]);
  servingCert = await ca.issue([HOST]);
});

let relay: RunningRelay | null = null;
let client: RelayTunnelClient | null = null;
let local: http.Server | null = null;

afterEach(async () => {
  client?.stop();
  client = null;
  if (relay) {
    const running = relay;
    relay = null;
    await vi.waitFor(() => expect(running.tunnelCount()).toBe(0));
    await running.close();
  }
  local?.close();
  local = null;
});

function get(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port, path: '/through-the-relay', servername: HOST, ca: ca.caPem, headers: { host: HOST }, agent: false },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('relay loopback wire (PAN-5492)', () => {
  it('serves an HTTPS request through the real relay, the tunnel client and the TLS ingress', async () => {
    const ticketKey = new Uint8Array(randomBytes(32));
    relay = await startRelay({
      host: '127.0.0.1',
      port: 0,
      proxyProtocol: 'off',
      ticketKey,
      certs: fixedControlCert(controlCert.keyPem, controlCert.certPem),
      log: () => undefined,
    });

    const seen: string[] = [];
    local = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.host}`);
      res.end(`served ${req.url}`);
    });
    const server = local;
    const certs = createRelayCertificateSlot();
    certs.setServing(tls.createSecureContext({ key: servingCert.keyPem, cert: servingCert.certPem }));

    let markOnline!: () => void;
    const online = new Promise<void>((resolve) => { markOnline = resolve; });
    const statuses: RelayTunnelStatus['state'][] = [];
    client = new RelayTunnelClient({
      controlUrl: `wss://127.0.0.1:${relay.port}`,
      hostname: HOST,
      fetchTicket: async () => {
        const now = Date.now();
        const ticket = await signRelayTicket(ticketKey, { v: 1, hostname: HOST, userId: 'user-1', deviceId: 'device-1', iat: now - 1_000, exp: now + 600_000 });
        return { ok: true, ticket, hostname: HOST, expiresAt: now + 600_000 };
      },
      ...defaultRelaySocketFactories({ ca: ca.caPem, servername: CONTROL_HOST }),
      shared: async () => null,
      onStream: (stream, open) => acceptRelayStream(stream, open, {
        hostname: HOST,
        certs,
        deliver: (socket) => server.emit('connection', socket),
      }),
      onStatus: (status) => {
        statuses.push(status.state);
        if (status.state === 'online') markOnline();
      },
    });
    client.start();
    await online;
    expect(client.status()).toEqual({ state: 'online', error: null, hostname: HOST, gatewayAvailable: false });
    expect(relay.tunnelCount()).toBe(1);

    const response = await get(relay.port);
    expect(response).toEqual({ status: 200, body: 'served /through-the-relay' });
    expect(seen).toEqual([`GET /through-the-relay ${HOST}`]);
    expect(statuses).not.toContain('error');
  });
});

describe('relay socket opening handshake (CodeRabbit 4784468003)', () => {
  it('ends a control or data socket whose server accepts TCP and never answers', async () => {
    const stalled = net.createServer(() => undefined);
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve));
    const port = (stalled.address() as net.AddressInfo).port;
    try {
      const factories = defaultRelaySocketFactories({ handshakeTimeoutMs: 50 });
      const control = factories.connect(`ws://127.0.0.1:${port}/v1/tunnel`);
      control.on('error', () => undefined);
      const code = await new Promise<number>((resolve) => control.on('close', (closeCode) => resolve(closeCode)));
      expect(code).toBe(1006);
      await expect(factories.openStream(`ws://127.0.0.1:${port}/v1/stream/${'0'.repeat(32)}`)).rejects.toThrow('relay stream did not open');
    } finally {
      stalled.close();
    }
  });
});

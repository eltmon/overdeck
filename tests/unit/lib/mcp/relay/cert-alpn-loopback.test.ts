/**
 * PAN-5493 W-8: the CP-D fallback. A real certificate manager fills a real slot, and a
 * validator stand-in reaches it through S-C's real TLS ingress over an in-memory duplex
 * pair: during the order an `acme-tls/1` handshake presents the challenge certificate,
 * and after it the challenge is gone and the serving certificate answers `http/1.1`.
 * No CA, no network; real timers, since no delay is under test (every wait is a socket
 * event).
 */
import { X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import tls from 'node:tls';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestCa, type IssuedCert, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import type { CertificateAuthority } from '../../../../../src/lib/mcp/relay/acme.js';
import { _resetRelayCertificateOrdersForTests, RelayCertificateManager } from '../../../../../src/lib/mcp/relay/cert-manager.js';
import { acceptRelayStream, createRelayCertificateSlot, type RelayCertificateSlot } from '../../../../../src/lib/mcp/relay/tls-ingress.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';

let testCa: TestCa;
let root: string;
let manager: RelayCertificateManager | null;

beforeAll(async () => {
  testCa = await makeTestCa();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-cert-alpn-'));
  manager = null;
});

afterEach(async () => {
  manager?.stop();
  _resetRelayCertificateOrdersForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

interface Handshake {
  secure: boolean;
  fingerprint: string | null;
}

/** One client connection through acceptRelayStream; resolves when the client side closes. */
function connect(
  certs: RelayCertificateSlot,
  deliver: (socket: tls.TLSSocket) => void,
  client: Pick<tls.ConnectionOptions, 'ALPNProtocols' | 'ca' | 'rejectUnauthorized'>,
): Promise<Handshake> {
  const [relaySide, clientSide] = duplexPair();
  // duplexPair does not carry a destroy across; the relay's WebSocket stream does.
  relaySide.once('close', () => clientSide.destroy());
  acceptRelayStream(relaySide, { clientIp: '192.0.2.1' }, { hostname: HOST, certs, deliver });
  return new Promise((resolve) => {
    const outcome: Handshake = { secure: false, fingerprint: null };
    const socket = tls.connect({ socket: clientSide, servername: HOST, ...client });
    socket.on('secureConnect', () => {
      outcome.secure = true;
      outcome.fingerprint = socket.getPeerCertificate().fingerprint256;
    });
    socket.on('error', () => undefined);
    const done = () => resolve(outcome);
    socket.once('end', done);
    socket.once('close', done);
  });
}

describe('TLS-ALPN-01 through the relay ingress during an order', () => {
  it('presents the challenge certificate only while the order runs, then serves the issued one', async () => {
    const slot = createRelayCertificateSlot();
    const deliver = vi.fn((socket: tls.TLSSocket) => socket.end());
    const seen: { challenge?: IssuedCert; serving?: IssuedCert; duringOrder?: Handshake } = {};

    const authority: CertificateAuthority = {
      id: 'test-ca',
      async issue(hostname, challenges) {
        seen.challenge = await testCa.issue([hostname]);
        challenges.set(seen.challenge.keyPem, seen.challenge.certPem);
        // The validator dials in while the challenge is up.
        seen.duringOrder = await connect(slot, deliver, { ALPNProtocols: ['acme-tls/1'], rejectUnauthorized: false });
        seen.serving = await testCa.issue([hostname]);
        return seen.serving;
      },
    };
    manager = new RelayCertificateManager({
      hostname: HOST,
      dir: join(root, 'mcp-relay'),
      slot,
      authorityId: 'test-ca',
      loadAuthority: async () => authority,
      isTunnelOnline: () => true,
      log: () => {},
    });

    await manager.start();

    expect(seen.duringOrder).toEqual({ secure: true, fingerprint: new X509Certificate(seen.challenge!.certPem).fingerprint256 });
    expect(deliver).not.toHaveBeenCalled();

    const afterOrder = await connect(slot, deliver, { ALPNProtocols: ['acme-tls/1'], rejectUnauthorized: false });
    expect(afterOrder.secure).toBe(false);
    expect(deliver).not.toHaveBeenCalled();

    const served = await connect(slot, deliver, { ALPNProtocols: ['http/1.1'], ca: testCa.caPem });
    expect(served).toEqual({ secure: true, fingerprint: new X509Certificate(seen.serving!.certPem).fingerprint256 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

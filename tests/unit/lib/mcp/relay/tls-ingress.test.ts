/**
 * PAN-5492 W-11: TLS termination of one relayed stream. Real TLS over an in-memory
 * duplex pair with real timers (nothing waits for a timeout), and fake timers only for
 * the ClientHello deadline on an in-memory stream.
 */
import { X509Certificate } from 'node:crypto';
import { duplexPair, PassThrough } from 'node:stream';
import tls from 'node:tls';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { makeTestCa, type IssuedCert, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import {
  acceptRelayStream,
  CLIENT_HELLO_TIMEOUT_MS,
  createRelayCertificateSlot,
  type RelayCertificateSlot,
} from '../../../../../src/lib/mcp/relay/tls-ingress.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
let ca: TestCa;
let servingCert: IssuedCert;
let challengeCert: IssuedCert;

beforeAll(async () => {
  ca = await makeTestCa();
  // Both certificates name the same host, so only the fingerprint tells them apart.
  servingCert = await ca.issue([HOST]);
  challengeCert = await ca.issue([HOST]);
});

afterEach(() => {
  vi.useRealTimers();
});

function context(cert: IssuedCert): tls.SecureContext {
  return tls.createSecureContext({ key: cert.keyPem, cert: cert.certPem });
}

function slot(opts: { serving?: boolean; challenge?: boolean }): RelayCertificateSlot {
  const certs = createRelayCertificateSlot();
  if (opts.serving) certs.setServing(context(servingCert));
  if (opts.challenge) certs.setChallenge(context(challengeCert));
  return certs;
}

interface Outcome {
  secure: boolean;
  alpn: string | false | null;
  fingerprint: string | null;
  body: string;
}

/** Connect a TLS client through acceptRelayStream; resolves when the client side closes. */
function connectThrough(
  certs: RelayCertificateSlot,
  client: Pick<tls.ConnectionOptions, 'servername' | 'ALPNProtocols' | 'maxVersion'>,
  deliver = vi.fn((socket: tls.TLSSocket) => socket.end('served')),
): Promise<Outcome & { deliver: typeof deliver }> {
  const [clientSide, relaySide] = duplexPair();
  // duplexPair does not carry a destroy across; the relay's WebSocket stream does.
  relaySide.once('close', () => clientSide.destroy());
  acceptRelayStream(relaySide, { clientIp: '198.51.100.7' }, { hostname: HOST, certs, deliver });
  return new Promise((resolve) => {
    const outcome: Outcome = { secure: false, alpn: null, fingerprint: null, body: '' };
    const socket = tls.connect({ socket: clientSide, ca: ca.caPem, ...client });
    socket.on('secureConnect', () => {
      outcome.secure = true;
      outcome.alpn = socket.alpnProtocol;
      outcome.fingerprint = socket.getPeerCertificate().fingerprint256;
    });
    socket.on('data', (chunk: Buffer) => { outcome.body += chunk.toString(); });
    socket.on('error', () => undefined);
    // A TLS client over duplexPair sees the server's end but does not end its own side
    // back, so the test finishes on whichever of end or close comes first.
    const done = () => resolve({ ...outcome, deliver });
    socket.once('end', done);
    socket.once('close', done);
  });
}

const fingerprintOf = (cert: IssuedCert) => new X509Certificate(cert.certPem).fingerprint256;

describe('acceptRelayStream', () => {
  it.each([undefined, 'TLSv1.2' as const])('serves http/1.1 and delivers once for the right SNI (maxVersion %s)', async (maxVersion) => {
    const result = await connectThrough(slot({ serving: true, challenge: true }), { servername: HOST, ALPNProtocols: ['h2', 'http/1.1'], maxVersion });
    expect(result.secure).toBe(true);
    expect(result.alpn).toBe('http/1.1');
    expect(result.fingerprint).toBe(fingerprintOf(servingCert));
    expect(result.body).toBe('served');
    expect(result.deliver).toHaveBeenCalledTimes(1);
    const [socket, clientIp] = result.deliver.mock.calls[0]!;
    expect(socket.servername).toBe(HOST);
    expect(clientIp).toBe('198.51.100.7');
  });

  it('accepts an upper-case SNI for the hostname', async () => {
    const result = await connectThrough(slot({ serving: true }), { servername: HOST.toUpperCase(), ALPNProtocols: ['http/1.1'] });
    expect(result.secure).toBe(true);
    expect(result.deliver).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a wrong SNI', { servername: 'bcdefghijkl2.mcp.overdeck.ai' }],
    ['no SNI', {}],
  ])('closes the stream for %s without delivering', async (_label, client) => {
    const result = await connectThrough(slot({ serving: true, challenge: true }), { ALPNProtocols: ['http/1.1'], ...client });
    expect(result.secure).toBe(false);
    expect(result.deliver).not.toHaveBeenCalled();
  });

  it('closes the stream when the serving slot is empty', async () => {
    const result = await connectThrough(slot({ challenge: true }), { servername: HOST, ALPNProtocols: ['http/1.1'] });
    expect(result.secure).toBe(false);
    expect(result.deliver).not.toHaveBeenCalled();
  });

  it.each([undefined, 'TLSv1.2' as const])('answers acme-tls/1 with the challenge certificate and never delivers (maxVersion %s)', async (maxVersion) => {
    const result = await connectThrough(slot({ serving: true, challenge: true }), { servername: HOST, ALPNProtocols: ['acme-tls/1'], maxVersion });
    expect(result.secure).toBe(true);
    expect(result.alpn).toBe('acme-tls/1');
    expect(result.fingerprint).toBe(fingerprintOf(challengeCert));
    expect(result.fingerprint).not.toBe(fingerprintOf(servingCert));
    expect(result.body).toBe('');
    expect(result.deliver).not.toHaveBeenCalled();
  });

  it('closes an acme-tls/1 stream when there is no challenge context', async () => {
    const result = await connectThrough(slot({ serving: true }), { servername: HOST, ALPNProtocols: ['acme-tls/1'] });
    expect(result.secure).toBe(false);
    expect(result.deliver).not.toHaveBeenCalled();
  });

  it('destroys a delivered TLS 1.2 socket whose client keeps renegotiating', async () => {
    const [clientSide, relaySide] = duplexPair();
    relaySide.once('close', () => clientSide.destroy());
    let delivered!: (socket: tls.TLSSocket) => void;
    const deliveredSocket = new Promise<tls.TLSSocket>((resolve) => { delivered = resolve; });
    acceptRelayStream(relaySide, { clientIp: '198.51.100.7' }, { hostname: HOST, certs: slot({ serving: true }), deliver: (socket) => delivered(socket) });
    const client = tls.connect({ socket: clientSide, servername: HOST, ca: ca.caPem, ALPNProtocols: ['http/1.1'], maxVersion: 'TLSv1.2' });
    client.on('error', () => undefined);
    client.once('secureConnect', () => {
      // Node's server limit is 3 renegotiations in 10 minutes; past it only '_tlsError' fires.
      const again = (): void => { client.renegotiate({}, (err) => { if (!err) again(); }); };
      again();
    });
    const server = await deliveredSocket;
    await new Promise<void>((resolve) => (server.destroyed ? resolve() : server.once('close', () => resolve())));
    expect(server.destroyed).toBe(true);
  });

  it('closes a stream that is not TLS', async () => {
    const [clientSide, relaySide] = duplexPair();
    const deliver = vi.fn();
    acceptRelayStream(relaySide, { clientIp: '198.51.100.7' }, { hostname: HOST, certs: slot({ serving: true }), deliver });
    const closed = new Promise<void>((resolve) => relaySide.once('close', () => resolve()));
    clientSide.on('error', () => undefined);
    clientSide.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    await closed;
    expect(deliver).not.toHaveBeenCalled();
  });

  it('destroys a stream whose ClientHello stalls past the deadline', async () => {
    vi.useFakeTimers();
    const raw = new PassThrough();
    const deliver = vi.fn();
    acceptRelayStream(raw, { clientIp: '198.51.100.7' }, { hostname: HOST, certs: slot({ serving: true }), deliver });
    raw.write(Buffer.from([22, 3, 1, 0, 200]));
    await vi.advanceTimersByTimeAsync(CLIENT_HELLO_TIMEOUT_MS - 1);
    expect(raw.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(raw.destroyed).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
  });
});

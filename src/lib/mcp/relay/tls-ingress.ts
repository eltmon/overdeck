/**
 * PAN-5492 W-11 (D-7, D-8): terminate TLS for one stream the overdeck.ai relay forwarded.
 *
 * The relay copies a public client's TCP bytes unchanged, starting with its ClientHello,
 * so this machine is the TLS server. For each stream:
 *   1. Buffer the first bytes until `readClientHello` answers (at most 16 KiB, 10 s).
 *   2. Refuse an SNI other than the relay hostname, a missing SNI, or a malformed hello.
 *   3. An ACME TLS-ALPN-01 validator (ALPN `acme-tls/1`) gets the challenge context and
 *      never reaches HTTP: the socket is ended and destroyed once the handshake completes.
 *   4. Anything else gets the serving context with ALPN `http/1.1`. Once the handshake
 *      completes with the right server name, `deliver` hands the decrypted socket on.
 * Without a matching context the stream is destroyed. The certificate is chosen from the
 * ClientHello, not from `SNICallback` or `ALPNCallback`, whose order depends on the TLS
 * version (Fact 5).
 *
 * The certificate slot holds the two contexts; the certificate manager (`cert-manager.ts`,
 * PAN-5493) fills it. Nothing here
 * logs or throws with certificate or key material.
 */
import type { Duplex } from 'node:stream';
import tls from 'node:tls';

import { readClientHello } from './client-hello.js';

export const CLIENT_HELLO_TIMEOUT_MS = 10_000;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const ACME_TLS_ALPN = 'acme-tls/1';

export interface RelayCertificateSlot {
  serving(): tls.SecureContext | null;
  challenge(): tls.SecureContext | null;
  setServing(ctx: tls.SecureContext | null): void;
  setChallenge(ctx: tls.SecureContext | null): void;
}

export function createRelayCertificateSlot(): RelayCertificateSlot {
  let serving: tls.SecureContext | null = null;
  let challenge: tls.SecureContext | null = null;
  return {
    serving: () => serving,
    challenge: () => challenge,
    setServing: (ctx) => { serving = ctx; },
    setChallenge: (ctx) => { challenge = ctx; },
  };
}

export interface RelayStreamDeps {
  /** This machine's relay hostname, lowercase. */
  hostname: string;
  certs: RelayCertificateSlot;
  /** Receives the decrypted socket; the caller tags it and hands it to HTTP. */
  deliver: (socket: tls.TLSSocket, clientIp: string) => void;
}

export function acceptRelayStream(raw: Duplex, open: { clientIp: string }, deps: RelayStreamDeps): void {
  const hostname = deps.hostname.toLowerCase();
  const chunks: Buffer[] = [];
  let bytes = 0;

  // A public client can trigger stream errors at will; never let one escape.
  raw.on('error', () => raw.destroy());

  const stopReading = (): void => {
    clearTimeout(helloTimer);
    raw.off('data', onData);
    raw.off('end', onGone);
    raw.off('close', onGone);
  };
  const refuse = (): void => {
    stopReading();
    raw.destroy();
  };
  const onGone = (): void => refuse();
  const helloTimer = setTimeout(refuse, CLIENT_HELLO_TIMEOUT_MS);

  const onData = (chunk: Buffer): void => {
    chunks.push(chunk);
    bytes += chunk.length;
    const buffered = Buffer.concat(chunks, bytes);
    const hello = readClientHello(buffered);
    if (hello.status === 'incomplete') return;
    stopReading();
    if (hello.status === 'invalid' || hello.serverName !== hostname) {
      raw.destroy();
      return;
    }
    const acme = hello.alpn.includes(ACME_TLS_ALPN);
    const context = acme ? deps.certs.challenge() : deps.certs.serving();
    if (context === null) {
      raw.destroy();
      return;
    }
    // Put the ClientHello back in front of the stream for the TLS server to read.
    raw.pause();
    raw.unshift(buffered);
    terminate(raw, { acme, context, hostname, clientIp: open.clientIp, deliver: deps.deliver });
  };

  raw.on('data', onData);
  raw.once('end', onGone);
  raw.once('close', onGone);
}

function terminate(
  raw: Duplex,
  opts: { acme: boolean; context: tls.SecureContext; hostname: string; clientIp: string; deliver: RelayStreamDeps['deliver'] },
): void {
  const socket = new tls.TLSSocket(raw, {
    isServer: true,
    secureContext: opts.context,
    ALPNProtocols: [opts.acme ? ACME_TLS_ALPN : 'http/1.1'],
  });
  const handshakeTimer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
  socket.on('error', () => socket.destroy());
  // A TLSSocket built directly (not by tls.Server) never releases control, so Node reports
  // some TLS-layer failures only as '_tlsError', never 'error'. The TLS 1.2 renegotiation
  // limit is one: a client that keeps renegotiating would otherwise keep the socket alive.
  // tls.Server listens to the same event for its 'tlsClientError'.
  socket.on('_tlsError', () => socket.destroy());
  socket.once('close', () => {
    clearTimeout(handshakeTimer);
    raw.destroy();
  });
  socket.once('secure', () => {
    clearTimeout(handshakeTimer);
    // An ACME validation never reaches HTTP (FR-9). Under TLS 1.2 the server's Finished
    // is the last handshake flight, and `destroy()` here would drop it before the
    // validator reads it, so end first (flushing it), then destroy.
    if (opts.acme) {
      socket.end(() => socket.destroy());
      return;
    }
    const servername = typeof socket.servername === 'string' ? socket.servername.toLowerCase() : null;
    if (servername !== opts.hostname || socket.alpnProtocol === ACME_TLS_ALPN) {
      socket.destroy();
      return;
    }
    opts.deliver(socket, opts.clientIp);
  });
}

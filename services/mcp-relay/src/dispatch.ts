// PAN-5491 (PAN-5058 S-B, FR-1, FR-2, D-7, D-11): route one accepted TCP
// connection. Reads the PROXY v2 header (mode v2) and the ClientHello, then:
// control host → terminate TLS here (D-7); the gateway host, when the gateway
// runs (PAN-6243) → terminate TLS with its own certificate and hand the socket
// to the gateway with the client address; a relay hostname with a live tunnel
// → hand the still-encrypted bytes to a stream; anything else → close without
// sending a byte. Nothing past the ClientHello is ever parsed.

import type net from 'node:net';
import tls from 'node:tls';
import { relayLabelOf } from '../../../packages/contracts/src/mcp-relay.ts';
import { MAX_CLIENT_HELLO_BYTES, parseClientHello } from './client-hello.ts';
import type { ControlServer } from './control-server.ts';
import { type ControlCertSource, prefixedDuplex } from './control-tls.ts';
import type { GatewayServer } from './gateway/server.ts';
import type { RelayLog } from './log.ts';
import { parseProxyV2 } from './proxy-v2.ts';
import type { RelayLimits, Scheduler, TunnelRegistry } from './tunnels.ts';

/** Slack over the hello limit for record headers when a ClientHello spans several TLS records. */
const MAX_BUFFERED_HELLO_BYTES = MAX_CLIENT_HELLO_BYTES + 2_048;
const ACME_TLS_ALPN = 'acme-tls/1';

export interface DispatchContext {
  readonly proxyProtocol: 'v2' | 'off';
  readonly controlHost: string;
  readonly registry: TunnelRegistry;
  readonly control: ControlServer;
  readonly certs: ControlCertSource;
  /** PAN-6243: the shared-address gateway, or null when MCP_GATEWAY_HOSTNAME is unset. */
  readonly gateway: { readonly hostname: string; readonly certs: ControlCertSource; readonly server: GatewayServer } | null;
  readonly limits: RelayLimits;
  readonly scheduler: Scheduler;
  readonly log: RelayLog;
}

interface ClientAddress {
  ip: string;
  port: number;
}

function socketAddress(socket: net.Socket): ClientAddress | null {
  const { remoteAddress, remotePort } = socket;
  if (remoteAddress === undefined || remotePort === undefined) return null;
  // An IPv4 client on a dual-stack listener shows up as ::ffff:a.b.c.d.
  return { ip: remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress, port: remotePort };
}

export function handleConnection(socket: net.Socket, ctx: DispatchContext): void {
  const { log, scheduler } = ctx;
  // Permanent: an ECONNRESET at any stage must never become an unhandled 'error'.
  socket.on('error', () => socket.destroy());

  let buffered: Buffer = Buffer.alloc(0);
  let received = 0;
  let client: ClientAddress | null = null;
  let settled = false;

  if (ctx.proxyProtocol === 'off') {
    client = socketAddress(socket);
    if (client === null) {
      socket.destroy();
      return;
    }
  }

  const timer = scheduler.setTimeout(() => {
    if (settled) return;
    refuse('hello_timeout');
  }, ctx.limits.clientHelloTimeoutMs);

  function settle(): void {
    settled = true;
    scheduler.clearTimeout(timer);
    socket.off('data', onData);
    socket.off('end', onEarlyEnd);
    socket.off('close', onEarlyEnd);
    socket.pause();
  }

  function refuse(outcome: string, hostname?: string): void {
    settle();
    socket.destroy();
    log('conn_refused', hostname === undefined ? { outcome } : { hostname, outcome });
  }

  function onEarlyEnd(): void {
    if (settled) return;
    if (received === 0) {
      // Fly's TCP health check opens and closes a connection every 15 s (D-11).
      settle();
      socket.destroy();
      return;
    }
    refuse('closed_early');
  }

  function onData(chunk: Buffer): void {
    received += chunk.length;
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

    if (client === null) {
      const header = parseProxyV2(buffered);
      if (header.status === 'incomplete') return;
      if (header.status === 'invalid') return refuse('bad_proxy');
      client = header.command === 'proxy' ? { ip: header.clientIp, port: header.clientPort } : socketAddress(socket);
      if (client === null) return refuse('bad_proxy');
      buffered = buffered.subarray(header.consumed);
    }

    if (buffered.length > MAX_BUFFERED_HELLO_BYTES) return refuse('bad_hello');
    const hello = parseClientHello(buffered);
    if (hello.status === 'incomplete') return;
    if (hello.status === 'invalid') return refuse('bad_hello');

    // Routing is decided in this tick: stop reading so no byte after the hello is lost.
    settle();
    const initial = buffered;
    const serverName = hello.serverName;
    if (serverName === null) return refuse('no_sni');
    const from = client;
    if (serverName === ctx.controlHost) {
      return serveTerminated(initial, hello.alpn, ctx.controlHost, ctx.certs, (tlsSocket) => ctx.control.handleSecureSocket(tlsSocket));
    }
    const gateway = ctx.gateway;
    if (gateway !== null && serverName === gateway.hostname) {
      return serveTerminated(initial, hello.alpn, gateway.hostname, gateway.certs, (tlsSocket) => gateway.server.handleSecureSocket(tlsSocket, from));
    }
    if (relayLabelOf(serverName) === null) return refuse('unknown_host');

    const requested = ctx.registry.requestStream(serverName, from, { socket, initial, hostname: serverName });
    if (!requested.ok) {
      socket.destroy();
      log('conn_refused', { hostname: serverName, outcome: requested.reason });
    }
  }

  /**
   * D-7: TLS for a hostname the relay terminates (the control host, or the gateway host), or the
   * TLS-ALPN-01 challenge answer while that hostname's order holds one.
   */
  function serveTerminated(
    initial: Buffer,
    alpn: readonly string[],
    host: string,
    certs: ControlCertSource,
    onSecure: (tlsSocket: tls.TLSSocket) => void,
  ): void {
    if (alpn.includes(ACME_TLS_ALPN)) {
      const challenge = certs.challenge();
      if (challenge === null) return refuse('no_challenge', host);
      const tlsSocket = new tls.TLSSocket(prefixedDuplex(initial, socket), {
        isServer: true,
        secureContext: challenge,
        ALPNProtocols: [ACME_TLS_ALPN],
      });
      tlsSocket.on('error', () => tlsSocket.destroy());
      const deadline = scheduler.setTimeout(() => tlsSocket.destroy(), ctx.limits.controlUpgradeTimeoutMs);
      tlsSocket.once('close', () => scheduler.clearTimeout(deadline));
      // The validator only needs the handshake.
      tlsSocket.once('secure', () => tlsSocket.destroy());
      return;
    }
    const serving = certs.serving();
    if (serving === null) return refuse('no_cert', host);
    const tlsSocket = new tls.TLSSocket(prefixedDuplex(initial, socket), {
      isServer: true,
      secureContext: serving,
      ALPNProtocols: ['http/1.1'],
    });
    // Handed over before the handshake so the server's deadlines also cover a stalled handshake.
    onSecure(tlsSocket);
  }

  socket.on('data', onData);
  socket.once('end', onEarlyEnd);
  socket.once('close', onEarlyEnd);
}

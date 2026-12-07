// PAN-6243 WI-9 (FR-1, FR-3, G-8, G-10, NFR-11): one HTTP request from the
// gateway to a machine. Each call asks the machine's tunnel for one gateway
// stream (`open.via: "gateway"`), runs a TLS client over it against the
// machine's own certificate (Node's default CA store, so the hostname is
// checked), sends one HTTP/1.1 request with `Connection: close`, and closes
// everything when the response ends (parent D-5: no pooling).
//
// The stream is a duplexPair: the registry holds one end as the pending
// stream and splices it with the machine's data socket; the TLS client runs on
// the other. On Node 22 destroying one end of a pair does not destroy the
// other, so the two ends are linked both ways: a finished fetch frees the
// registry's stream slot at once instead of after the idle timeout.

import http from 'node:http';
import { type Duplex, duplexPair } from 'node:stream';
import tls from 'node:tls';
import type { Scheduler, TunnelRegistry } from '../tunnels.ts';
import type { MachineFetch, MachineResult } from './context.ts';
import { createConcurrency } from './limits.ts';

export const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
export const MAX_GATEWAY_STREAMS_PER_HOSTNAME = 16;

function noop(): void {}

export function createMachineFetch(deps: {
  registry: Pick<TunnelRegistry, 'requestStream'>;
  scheduler: Scheduler;
  /** Tests only; production uses Node's default CA store. */
  ca?: string;
  connectTimeoutMs?: number;
  maxPerHostname?: number;
}): MachineFetch {
  const { registry, scheduler, ca } = deps;
  const connectTimeoutMs = deps.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS;
  const concurrency = createConcurrency(deps.maxPerHostname ?? MAX_GATEWAY_STREAMS_PER_HOSTNAME);

  return (hostname, client, request) =>
    new Promise<MachineResult>((resolve) => {
      if (!concurrency.acquire(hostname)) {
        resolve({ ok: false, reason: 'busy' });
        return;
      }
      const [relaySide, gatewaySide] = duplexPair();
      relaySide.once('close', () => gatewaySide.destroy());
      gatewaySide.once('close', () => relaySide.destroy());
      relaySide.on('error', noop);
      gatewaySide.on('error', noop);

      let tlsSocket: tls.TLSSocket | null = null;
      let deadline: unknown;
      let released = false;
      let settled = false;

      function release(): void {
        if (released) return;
        released = true;
        scheduler.clearTimeout(deadline);
        tlsSocket?.destroy();
        relaySide.destroy();
        gatewaySide.destroy();
        concurrency.release(hostname);
      }

      function fail(reason: 'no_tunnel' | 'busy' | 'unreachable'): void {
        if (settled) return;
        settled = true;
        release();
        resolve({ ok: false, reason });
      }

      const requested = registry.requestStream(
        hostname,
        client,
        { socket: relaySide, initial: Buffer.alloc(0), hostname },
        { via: 'gateway' },
      );
      if (!requested.ok) {
        fail(requested.reason);
        return;
      }

      // One deadline covers the machine dialing in and the TLS handshake.
      deadline = scheduler.setTimeout(() => fail('unreachable'), connectTimeoutMs);
      const socket = tls.connect({
        socket: gatewaySide as Duplex,
        servername: hostname,
        ALPNProtocols: ['http/1.1'],
        ...(ca !== undefined ? { ca } : {}),
      });
      tlsSocket = socket;
      socket.on('error', () => fail('unreachable'));
      socket.once('close', () => {
        if (settled) release();
        else fail('unreachable');
      });
      socket.once('secureConnect', () => {
        scheduler.clearTimeout(deadline);
        if (settled) return;
        const req = http.request({
          createConnection: () => socket,
          method: request.method,
          path: request.path,
          headers: { ...request.headers, host: hostname, connection: 'close' },
        });
        req.on('error', () => fail('unreachable'));
        req.once('response', (res) => {
          if (settled) {
            res.destroy();
            return;
          }
          settled = true;
          res.once('end', release);
          res.once('close', release);
          res.once('error', release);
          resolve({ ok: true, status: res.statusCode ?? 502, headers: res.headers, body: res, release });
        });
        const body = request.body;
        if (body === undefined) {
          req.end();
        } else if (Buffer.isBuffer(body)) {
          req.setHeader('content-length', String(body.length));
          req.end(body);
        } else {
          body.once('error', () => req.destroy());
          body.pipe(req);
        }
      });
    });
}

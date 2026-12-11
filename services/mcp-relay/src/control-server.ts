// PAN-5491 (PAN-5058 S-B, FR-3 to FR-6, FR-8, D-2, D-3): the control host's
// HTTP and WebSocket handlers. This is the authenticated half of the relay:
// /v1/tunnel accepts a tunnel only after a hello whose ticket verifies, and
// /v1/stream/<id> accepts a data socket only for a stream id the relay sent
// on a tunnel. The http.Server never listens: the dispatcher terminates TLS
// for the control host and hands each TLSSocket in here.

import http from 'node:http';
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';
import { createWebSocketStream, type RawData, WebSocket, WebSocketServer } from 'ws';
import {
  MAX_CONTROL_FRAME_BYTES,
  RELAY_STREAM_PATH_PREFIX,
  RELAY_TUNNEL_PATH,
  STREAM_ID_RE,
  decodeControlFrame,
  verifyRelayTicket,
  type RelayErrorCode,
} from '../../../packages/contracts/src/mcp-relay.ts';
import type { RelayLog } from './log.ts';
import { splice } from './splice.ts';
import {
  CLOSE_BUSY,
  CLOSE_POLICY,
  encodeFrame,
  errorFrame,
  type RelayLimits,
  type Scheduler,
  type Tunnel,
  type TunnelRegistry,
} from './tunnels.ts';

export const MAX_DATA_MESSAGE_BYTES = 1_048_576;
/** How long a WebSocket waits for the peer's close frame before it drops the socket. */
export const WS_CLOSE_TIMEOUT_MS = 2_000;

export interface ControlServerOptions {
  registry: TunnelRegistry;
  ticketKey: Uint8Array;
  limits: RelayLimits;
  scheduler: Scheduler;
  log: RelayLog;
  /** The gateway runs: every ready frame carries gateway: true (PAN-6243 FR-10). */
  gateway?: boolean;
}

export interface ControlServer {
  handleSecureSocket(socket: tls.TLSSocket): void;
  /** Destroys every control socket that has not closed yet. Call after the registry closed its tunnels. */
  close(): Promise<void>;
}

const NOT_FOUND_RESPONSE = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

function pathOf(req: http.IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'https://relay.invalid').pathname;
  } catch {
    return '';
  }
}

function refuseUpgrade(socket: Duplex): void {
  socket.end(NOT_FOUND_RESPONSE);
  socket.destroy();
}

export function createControlServer(opts: ControlServerOptions): ControlServer {
  const { registry, ticketKey, limits, scheduler, log } = opts;
  const sockets = new Set<Duplex>();
  const deadlines = new Map<Duplex, unknown>();
  const tunnelSockets = new Set<WebSocket>();
  // ws 8.21 honours `closeTimeout` on a server; @types/ws 8.18 does not list it yet.
  const closeTimeout: object = { closeTimeout: WS_CLOSE_TIMEOUT_MS };

  const tunnelWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CONTROL_FRAME_BYTES,
    perMessageDeflate: false,
    clientTracking: false,
    ...closeTimeout,
  });
  const dataWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_DATA_MESSAGE_BYTES,
    perMessageDeflate: false,
    clientTracking: false,
    ...closeTimeout,
  });

  function clearDeadline(socket: Duplex): void {
    const handle = deadlines.get(socket);
    if (handle === undefined) return;
    scheduler.clearTimeout(handle);
    deadlines.delete(socket);
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && pathOf(req) === '/healthz') {
      const body = JSON.stringify({ ok: true, tunnels: registry.tunnelCount() });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    res.end('not found');
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = pathOf(req);
    if (path === RELAY_TUNNEL_PATH) {
      tunnelWss.handleUpgrade(req, socket, head, (ws) => {
        clearDeadline(socket);
        acceptTunnel(ws);
      });
      return;
    }
    if (path.startsWith(RELAY_STREAM_PATH_PREFIX)) {
      acceptStream(path.slice(RELAY_STREAM_PATH_PREFIX.length), req, socket, head);
      return;
    }
    refuseUpgrade(socket);
  });

  function acceptStream(streamId: string, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!STREAM_ID_RE.test(streamId)) return refuseUpgrade(socket);
    const stream = registry.claimStream(streamId);
    if (stream === null) return refuseUpgrade(socket);
    let spliced = false;
    // A handshake that ws aborts never calls back; the claimed public socket must not leak.
    socket.once('close', () => {
      if (spliced) return;
      stream.socket.destroy();
      registry.endStream(streamId);
    });
    dataWss.handleUpgrade(req, socket, head, (ws) => {
      spliced = true;
      clearDeadline(socket);
      ws.on('error', () => {});
      // The tunnel may have ended (and destroyed the public socket) since the claim.
      if (stream.socket.destroyed) {
        registry.endStream(streamId);
        ws.terminate();
        return;
      }
      const startedAt = scheduler.now();
      splice(stream.socket, createWebSocketStream(ws), stream.initial, {
        idleMs: limits.streamIdleMs,
        scheduler,
        onEnd: (result) => {
          registry.endStream(streamId);
          log('stream_end', {
            hostname: stream.hostname,
            streamId,
            bytesIn: result.bytesIn,
            bytesOut: result.bytesOut,
            durationMs: scheduler.now() - startedAt,
            outcome: result.outcome,
          });
        },
      });
    });
  }

  function acceptTunnel(ws: WebSocket): void {
    tunnelSockets.add(ws);
    let tunnel: Tunnel | null = null;
    let closed = false;
    let queue: Promise<void> = Promise.resolve();

    function shut(code: number, reason: string, errorCode: RelayErrorCode | null): void {
      if (closed) return;
      closed = true;
      scheduler.clearTimeout(helloTimer);
      // Leave the registry first so no new stream lands on a tunnel that is going away (D-4).
      if (tunnel !== null) registry.closeTunnel(tunnel, reason);
      if (errorCode !== null && ws.readyState === WebSocket.OPEN) ws.send(errorFrame(errorCode));
      ws.close(code, reason);
    }

    const helloTimer = scheduler.setTimeout(() => {
      if (tunnel === null) shut(CLOSE_POLICY, 'hello_timeout', null);
    }, limits.helloTimeoutMs);

    const peer = {
      send(text: string) {
        if (ws.readyState === WebSocket.OPEN) ws.send(text);
      },
      close(code: number, reason: string) {
        closed = true;
        scheduler.clearTimeout(helloTimer);
        ws.close(code, reason);
      },
    };

    async function verify(ticket: string): Promise<{ hostname: string; userId: string; exp: number } | null> {
      const verdict = await verifyRelayTicket(ticketKey, ticket, scheduler.now());
      if (closed) return null;
      if (verdict.ok) return { hostname: verdict.payload.hostname, userId: verdict.payload.userId, exp: verdict.payload.exp };
      if (verdict.reason === 'expired') shut(CLOSE_POLICY, 'expired', 'expired');
      else shut(CLOSE_POLICY, 'bad_ticket', 'bad_ticket');
      return null;
    }

    async function handle(data: RawData, isBinary: boolean): Promise<void> {
      if (closed) return;
      const frame = isBinary ? null : decodeControlFrame(data.toString(), 'relay');
      if (frame === null) return shut(CLOSE_POLICY, 'bad_frame', 'bad_frame');
      if (frame.type === 'hello') {
        if (tunnel !== null) return shut(CLOSE_POLICY, 'bad_frame', 'bad_frame');
        const ticket = await verify(frame.ticket);
        if (ticket === null) return;
        const opened = registry.openTunnel(ticket.hostname, ticket.exp, peer, {
          userId: ticket.userId,
          shared: frame.shared ?? null,
        });
        if (!opened.ok) return shut(CLOSE_BUSY, 'busy', 'busy');
        tunnel = opened.tunnel;
        scheduler.clearTimeout(helloTimer);
        peer.send(encodeFrame({ type: 'ready', hostname: ticket.hostname, ...(opts.gateway === true ? { gateway: true as const } : {}) }));
        return;
      }
      if (tunnel === null) return shut(CLOSE_POLICY, 'bad_frame', 'bad_frame');
      const ticket = await verify(frame.ticket);
      if (ticket === null) return;
      const refreshed = registry.refresh(tunnel, ticket.hostname, ticket.userId, ticket.exp);
      if (refreshed === 'wrong_hostname' || refreshed === 'wrong_account') shut(CLOSE_POLICY, 'bad_ticket', 'bad_ticket');
    }

    ws.on('message', (data, isBinary) => {
      // verifyRelayTicket awaits, so frames are handled one at a time in arrival order.
      queue = queue.then(() => handle(data, isBinary)).catch(() => shut(CLOSE_POLICY, 'bad_frame', 'bad_frame'));
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      closed = true;
      tunnelSockets.delete(ws);
      scheduler.clearTimeout(helloTimer);
      if (tunnel !== null) registry.closeTunnel(tunnel, 'socket_closed');
    });
  }

  return {
    handleSecureSocket(socket: tls.TLSSocket): void {
      sockets.add(socket);
      socket.on('error', () => {});
      deadlines.set(
        socket,
        scheduler.setTimeout(() => {
          deadlines.delete(socket);
          socket.destroy();
        }, limits.controlUpgradeTimeoutMs),
      );
      socket.once('close', () => {
        sockets.delete(socket);
        clearDeadline(socket);
      });
      server.emit('connection', socket);
    },

    async close(): Promise<void> {
      await Promise.all(
        [...tunnelSockets].map(
          (ws) =>
            new Promise<void>((resolve) => {
              if (ws.readyState === WebSocket.CLOSED) return resolve();
              ws.once('close', () => resolve());
              if (ws.readyState === WebSocket.OPEN) ws.close(1001, 'shutdown');
            }),
        ),
      );
      for (const socket of [...sockets]) socket.destroy();
      for (const handle of deadlines.values()) scheduler.clearTimeout(handle);
      deadlines.clear();
      tunnelWss.close();
      dataWss.close();
    },
  };
}

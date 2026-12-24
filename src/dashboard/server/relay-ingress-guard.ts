/**
 * PAN-5492 W-3 (D-6): the raw-handler chokepoint for the overdeck.ai relay.
 *
 * Tailscale Funnel forwards only the three Public MCP mounts, so raw Node handlers
 * never saw a Funnel visitor. The relay forwards a whole TLS connection, so every raw
 * handler would see relay visitors: the wake host, the knowledge viewer proxy,
 * `/ws/link`, `/ws/terminal` and the other WebSocket endpoints. A relay connection may
 * reach Public MCP only, and Public MCP has no WebSocket, so every upgrade on a relay
 * socket is refused.
 *
 * EventEmitter listeners cannot stop each other, so a listener that destroys the socket
 * would not keep later `upgrade` listeners from running. Instead this replaces
 * `server.on` (the pattern of `setupWorkspaceWakeHost`): every `upgrade` listener
 * registered after it is wrapped and skipped for a relay socket. Its own `upgrade`
 * listener, added through the original `on`, answers the relay socket with 403.
 *
 * It must be the first call in `installRawNodeHandlers` that adds a listener (`guardConnections`
 * runs before it and adds none). A listener added before it, or
 * with `prependListener`, would bypass it. Plain `request` events are not filtered here,
 * because the Effect app must still receive relay requests; its remote request gate
 * admits them only to Public MCP, and the two raw `request` interceptors (the wake host
 * and the knowledge viewer) refuse them by the relay tag.
 */
import type http from 'node:http';
import type { Duplex } from 'node:stream';

import { isRelaySocket } from './public-ingress.js';

const FORBIDDEN = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

export function setupRelayIngressGuard(server: http.Server): void {
  const originalOn = server.on.bind(server);

  server.on = function (event: string, listener: (...args: unknown[]) => void) {
    if (event === 'upgrade') {
      const wrapped = (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        if (isRelaySocket(request.socket)) return;
        (listener as (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void)(request, socket, head);
      };
      return originalOn(event, wrapped as never);
    }
    return originalOn(event, listener as never);
  } as typeof server.on;

  originalOn('upgrade', (request: http.IncomingMessage, socket: Duplex) => {
    if (!isRelaySocket(request.socket)) return;
    socket.on('error', () => socket.destroy());
    socket.end(FORBIDDEN, () => socket.destroy());
  });
}

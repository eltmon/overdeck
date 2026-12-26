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
 * It must be the first `onUpgrade` call in `installRawNodeHandlers`: the dispatcher
 * (`upgrade-dispatcher.ts`) gives a socket to the first route that takes it, so no later route and no
 * Effect handler ever sees a relay socket. A listener added with `prependListener` would bypass it.
 * Plain `request` events are not filtered here, because the Effect app must still receive relay
 * requests; its remote request gate admits them only to Public MCP, and the two raw `request`
 * interceptors (the wake host and the knowledge viewer) refuse them by the relay tag.
 */
import type http from 'node:http';

import { isRelaySocket } from './public-ingress.js';
import { onUpgrade } from './upgrade-dispatcher.js';

const FORBIDDEN = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

export function setupRelayIngressGuard(server: http.Server): void {
  onUpgrade(server, {
    name: 'setupRelayIngressGuard',
    takes: (request) => isRelaySocket(request.socket),
    handle: (_request, socket) => {
      socket.on('error', () => socket.destroy());
      socket.end(FORBIDDEN, () => socket.destroy());
    },
  });
}

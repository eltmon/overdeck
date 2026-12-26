/**
 * A dropped connection must never end the process (PAN-7249).
 *
 * An `error` event that no listener handles is an uncaught exception, so a socket is safe only while
 * something listens to it. Node's HTTP server and the `ws` library add and remove their own listeners
 * as a connection moves between them, and each hand-over can leave the socket without one.
 * `guardConnections` gives every connection of a server one listener that stays for the socket's whole
 * life. Call it on every HTTP server of ours, before anything else is attached to that server.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

import { noteRoute } from './dropped-connection.js';

/** Node destroys a socket after an error, so there is nothing left to do here. */
const ignoreError = (): void => undefined;

/**
 * Keep an `error` listener on this socket or WebSocket for as long as it lives. A server that hands a
 * socket to HTTP without the `connection` event calls this itself (channel-listener.ts). A WebSocket
 * needs it too: `ws` reports a malformed frame as an `error` event on the WebSocket.
 */
export function guardSocket(socket: { on(event: 'error', listener: () => void): unknown; off(event: 'error', listener: () => void): unknown }): void {
  socket.off('error', ignoreError);
  socket.on('error', ignoreError);
}

/**
 * Guard every connection of `server`, and answer an upgrade whose handler throws with 500 instead of
 * letting one request end the process. It wraps `emit`, not `on`: a listener could be removed
 * (`installChannelListener` takes the `connection` listeners away) or run after the one that throws.
 */
export function guardConnections(server: Server): void {
  const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
  server.emit = ((event: string | symbol, ...args: unknown[]): boolean => {
    if (event === 'connection') guardSocket(args[0] as Duplex);
    if (event !== 'upgrade') return emit(event, ...args);
    const [request, socket] = args as [IncomingMessage, Duplex & { bytesWritten?: number }];
    noteRoute('UPGRADE', request.url);
    try {
      return emit(event, ...args);
    } catch (error) {
      console.error('[connection-guard] an upgrade handler threw; closing that connection:', error);
      if (!socket.destroyed && !socket.bytesWritten) {
        socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
      } else {
        socket.destroy();
      }
      return true;
    }
  }) as typeof server.emit;
}

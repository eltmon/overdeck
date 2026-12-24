/**
 * One `upgrade` listener for the dashboard's HTTP server (PAN-7249).
 *
 * Each raw WebSocket handler registers a route with `onUpgrade`. For every upgrade the dispatcher asks
 * the routes in the order they were registered, and the first that takes the request is the only code
 * that sees the socket. What no route takes goes to the listeners added with `server.on('upgrade')`
 * afterwards: Effect's own handler, which serves `/ws/rpc` and the other Effect routes. When there is
 * none yet (the server listens before Effect attaches it), the answer is 503.
 *
 * `route-auth-policy.ts` declares every route with its guard, and its test compares the two.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';

export interface UpgradeRoute {
  /** The setup function that registers it, as declared in `RAW_NODE_HANDLERS`. */
  readonly name: string;
  readonly takes: (request: IncomingMessage) => boolean;
  readonly handle: (request: IncomingMessage, socket: Socket, head: Buffer) => void;
}

type UpgradeListener = (request: IncomingMessage, socket: Socket, head: Buffer) => void;

const STARTING = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 5\r\nContent-Length: 0\r\n\r\n';

interface Dispatcher {
  readonly routes: UpgradeRoute[];
  readonly fallbacks: UpgradeListener[];
}
const dispatchers = new WeakMap<Server, Dispatcher>();

function install(server: Server): Dispatcher {
  const routes: UpgradeRoute[] = [];
  const fallbacks: UpgradeListener[] = [];
  const originalOn = server.on.bind(server);
  originalOn('upgrade', ((request, socket, head) => {
    const route = routes.find((candidate) => candidate.takes(request));
    if (route) route.handle(request, socket, head);
    else if (fallbacks.length > 0) for (const listener of fallbacks) listener(request, socket, head);
    else socket.end(STARTING, () => socket.destroy());
  }) as UpgradeListener as never);
  server.on = function (event: string, listener: (...args: unknown[]) => void) {
    if (event !== 'upgrade') return originalOn(event, listener as never);
    fallbacks.push(listener as unknown as UpgradeListener);
    return server;
  } as typeof server.on;
  const dispatcher = { routes, fallbacks };
  dispatchers.set(server, dispatcher);
  return dispatcher;
}

/** Register a route; earlier routes win. */
export function onUpgrade(server: Server, route: UpgradeRoute): void {
  (dispatchers.get(server) ?? install(server)).routes.push(route);
}

/** The registered route names, in order. */
export function upgradeRouteNames(server: Server): string[] {
  return (dispatchers.get(server)?.routes ?? []).map((route) => route.name);
}

/** How many listeners were added with `server.on('upgrade')`: none before Effect attaches its own (the route auth guard checks it). */
export function upgradeFallbackCount(server: Server): number {
  return dispatchers.get(server)?.fallbacks.length ?? 0;
}

/** The path of a request, or '' when its target is not a valid URL. Never reads the Host header. */
export function requestPathname(request: IncomingMessage): string {
  return URL.parse(request.url ?? '', 'http://localhost')?.pathname ?? '';
}

/** A `takes` for one exact path. */
export const atPath = (path: string) => (request: IncomingMessage): boolean => requestPathname(request) === path;

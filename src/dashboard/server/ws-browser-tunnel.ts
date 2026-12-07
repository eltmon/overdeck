/**
 * The owner's half of a browser tunnel (PAN-6047 WI-10, §5.3, §5.4, D-8, D-9, D-23).
 *
 * `/ws/browser-tunnel` carries one TCP connection of home's browser host through this machine's
 * network. The upgrade checks are `/ws/forward`'s: a secure channel, a `machine` credential with
 * the `forward` scope, and an operator actor (an agent actor is refused `agent-fenced`).
 *
 * Home then sends one text frame within 60 s (else close 4408):
 * `{"v":1,"host","port","privateNetwork"}`. This machine resolves the host itself, runs the
 * destination policy (tunnel-destination-policy.ts), dials the first allowed address with a 10 s
 * timeout and answers one text frame, `{"ok":true}` or `{"ok":false,"code","message"}` (then close
 * 1000). After `ok`, binary frames carry the bytes both ways; either end closing closes both.
 * The upstream proxy (ORCA-30) is WI-11; this door dials directly.
 */
import type { IncomingMessage, Server } from 'node:http';
import { connect, type Socket } from 'node:net';

import { createWebSocketStream, type RawData, type WebSocket, WebSocketServer } from 'ws';

import { activeLinkedSocksPorts } from '../../lib/browser/network/linked-socks.js';
import { resolveTunnelDestination, type TunnelDestinationResult } from '../../lib/browser/network/tunnel-destination-policy.js';
import {
  BROWSER_TUNNEL_PATH,
  parseTunnelDestination,
  TUNNEL_CONNECT_TIMEOUT_MS,
  TUNNEL_DESTINATION_TIMEOUT_MS,
  TUNNEL_NO_DESTINATION_CLOSE_CODE,
  type TunnelAnswer,
  type TunnelDestination,
  type TunnelFailureCode,
} from '../../lib/browser/network/tunnel-protocol.js';
import { CLIPROXY_PORT } from '../../lib/cliproxy-endpoint.js';
import { OPENAI_COMPATIBLE_PROXY_PORT } from '../../lib/openai-compatible-proxy.js';
import type { ChannelMarker } from './channel-peer.js';
import { refusedForwardPorts } from './forward-ports.js';
import { AGENT_FENCED, AGENT_FENCED_MESSAGE, linkActorFence } from './link-fence.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, trackDeviceSocket, type UpgradeAuthResult } from './ws-auth.js';
import { rejectUpgradeJson } from './ws-forward.js';

export interface BrowserTunnelDeps {
  channelOf: (request: IncomingMessage) => ChannelMarker | null;
  authorize: (request: IncomingMessage, channel: ChannelMarker) => UpgradeAuthResult;
  /** Checks and resolves the destination on this machine. */
  resolve: (destination: TunnelDestination) => Promise<TunnelDestinationResult>;
  /** Dials the resolved address directly. */
  dial: (address: string, port: number, family: 4 | 6) => Socket;
}

/**
 * D-9: Overdeck's own listeners, CLIProxy and the OpenAI-compatible proxy; also this machine's own
 * linked SOCKS servers (WI-12), so no tunnel chains through them to a third machine.
 */
export async function tunnelRefusedPorts(): Promise<ReadonlySet<number>> {
  return new Set([...(await refusedForwardPorts()), CLIPROXY_PORT, OPENAI_COMPATIBLE_PROXY_PORT, ...activeLinkedSocksPorts()]);
}

const defaultDeps: BrowserTunnelDeps = {
  channelOf: channelOfIncoming,
  authorize: (request, channel) => authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', 'forward', channel),
  resolve: (destination) => resolveTunnelDestination(destination, { refusedPorts: tunnelRefusedPorts }),
  dial: (address, port, family) => connect({ host: address, port, family }),
};

const answer = (ws: WebSocket, frame: TunnelAnswer) => ws.send(JSON.stringify(frame));

const fail = (ws: WebSocket, code: TunnelFailureCode, message: string) => {
  answer(ws, { ok: false, code, message });
  ws.close(1000);
};

function pipe(ws: WebSocket, tcp: Socket): void {
  const stream = createWebSocketStream(ws);
  const closeBoth = () => {
    stream.destroy();
    tcp.destroy();
  };
  stream.on('error', closeBoth);
  tcp.on('error', closeBoth);
  stream.on('close', closeBoth);
  tcp.on('close', closeBoth);
  stream.pipe(tcp);
  tcp.pipe(stream);
}

/** Dials `address:port` with a 10 s timeout; answers `ok` and pipes, or answers the failure. */
function dialAndPipe(ws: WebSocket, destination: TunnelDestination, address: string, family: 4 | 6, deps: BrowserTunnelDeps): void {
  const tcp = deps.dial(address, destination.port, family);
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    tcp.destroy();
    fail(ws, 'connect_failed', `${destination.host}:${destination.port} did not answer within ${TUNNEL_CONNECT_TIMEOUT_MS / 1000} s.`);
  }, TUNNEL_CONNECT_TIMEOUT_MS);
  tcp.once('connect', () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (ws.readyState !== ws.OPEN) {
      tcp.destroy();
      return;
    }
    answer(ws, { ok: true });
    pipe(ws, tcp);
  });
  tcp.once('error', (error: NodeJS.ErrnoException) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error.code === 'ECONNREFUSED') {
      fail(ws, 'connect_refused', `Nothing is listening on ${destination.host}:${destination.port}.`);
    } else {
      fail(ws, 'connect_failed', `Connecting to ${destination.host}:${destination.port} failed: ${error.message}`);
    }
  });
  ws.once('close', () => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      tcp.destroy();
    }
  });
}

/** Waits for the destination frame, then resolves, dials and pipes. */
export function serveTunnel(ws: WebSocket, deps: BrowserTunnelDeps): void {
  const timer = setTimeout(() => ws.close(TUNNEL_NO_DESTINATION_CLOSE_CODE, 'No destination'), TUNNEL_DESTINATION_TIMEOUT_MS);
  ws.once('close', () => clearTimeout(timer));
  ws.once('message', (data: RawData, isBinary: boolean) => {
    clearTimeout(timer);
    const destination = isBinary ? null : parseTunnelDestination(String(data));
    if (destination === null) {
      fail(ws, 'bad_request', 'The first tunnel frame must be {"v":1,"host","port","privateNetwork"}.');
      return;
    }
    deps.resolve(destination).then(
      (resolved) => {
        if (ws.readyState !== ws.OPEN) return;
        if (!resolved.ok) fail(ws, resolved.code, resolved.message);
        else dialAndPipe(ws, destination, resolved.address, resolved.family, deps);
      },
      (error: unknown) => fail(ws, 'connect_failed', `The tunnel could not check ${destination.host}: ${String(error)}`),
    );
  });
}

async function handleTunnelUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, wss: WebSocketServer, deps: BrowserTunnelDeps): Promise<void> {
  const channel = deps.channelOf(request);
  if (!channel) return rejectUpgrade(socket, 403, 'Forbidden: browser tunnels are for linked machines only');
  const auth = deps.authorize(request, channel);
  if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.message);
  if (linkActorFence(auth.credential, 'GET', BROWSER_TUNNEL_PATH)) {
    return rejectUpgradeJson(socket, 403, { error: AGENT_FENCED_MESSAGE, code: AGENT_FENCED });
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    trackDeviceSocket(auth.credential, ws);
    serveTunnel(ws, deps);
  });
}

/** Handle `/ws/browser-tunnel` upgrades on `server`; every other upgrade listener skips them. */
export function setupBrowserTunnelWebSocket(server: Server, overrides: Partial<BrowserTunnelDeps> = {}): void {
  const deps = { ...defaultDeps, ...overrides };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const isTunnel = (request: IncomingMessage) => new URL(request.url ?? '', 'http://localhost').pathname === BROWSER_TUNNEL_PATH;
  const originalOn = server.on.bind(server);
  server.on = function (event: string, listener: (...args: unknown[]) => void) {
    if (event === 'upgrade') {
      const wrapped = (request: IncomingMessage, socket: Socket, head: Buffer) => {
        if (isTunnel(request)) return;
        (listener as (req: IncomingMessage, socket: Socket, head: Buffer) => void)(request, socket, head);
      };
      return originalOn(event, wrapped as never);
    }
    return originalOn(event, listener as never);
  } as typeof server.on;

  originalOn('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!isTunnel(request)) return;
    handleTunnelUpgrade(request, socket, head, wss, deps).catch((error: unknown) => {
      if (!socket.destroyed) rejectUpgrade(socket, 500, `Internal Server Error: ${(error as Error).message}`);
    });
  });
}

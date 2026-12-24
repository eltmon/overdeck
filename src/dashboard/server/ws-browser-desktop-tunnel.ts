/**
 * The preview tunnel door (PAN-6050, browser epic PAN-6035 pillar P14 D-13, T3-38/T3-39).
 *
 * `/ws/browser-desktop-tunnel` lets a desktop app in remote mode open this machine's `localhost`
 * natively: its loopback SOCKS listener sends each CONNECT here. Adapted from t3code's
 * PreviewTunnel.ts and P11's `/ws/browser-tunnel` (ws-browser-tunnel.ts), whose frames and dialing
 * it reuses. Different from P11's door:
 *
 *   - a plain socket only: one on a linked machine's secure channel is refused (`channel_refused`,
 *     that is `/ws/browser-tunnel`'s job);
 *   - a person's credential only (`root-session`, `device`, `phone`) with the `forward` scope
 *     (admin satisfies it); agent tokens, the internal token and connectors are refused
 *     (`person_only`);
 *   - only while the preview tunnel is on (`decidePreviewTunnel`: config
 *     `browser.desktop.preview_tunnel`, managed policy `browser.previewTunnel`), refused
 *     `tunnel_disabled` otherwise and re-checked every 30 s on open connections (close 4403);
 *   - only to loopback (`127.0.0.1`, `::1`, `localhost`; the desktop rewrites `0.0.0.0`, `[::]` and
 *     `*.localhost` to `localhost`) with `privateNetwork: "loopback"`, never to Overdeck's own ports
 *     (`tunnelRefusedPorts`, answered `destination_blocked`).
 *
 * A connection ends when its device credential is revoked (close 4401).
 */
import type { IncomingMessage, Server } from 'node:http';
import { connect, type Socket } from 'node:net';

import { BROWSER_DESKTOP_TUNNEL_DISABLED_CLOSE_CODE, BROWSER_DESKTOP_TUNNEL_PATH } from '@overdeck/contracts';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';

import { readPreviewTunnelPolicy, type PreviewTunnelDecision } from '../../lib/browser/desktop/tunnel-policy.js';
import { resolveTunnelDestination, type TunnelDestinationResult } from '../../lib/browser/network/tunnel-destination-policy.js';
import {
  parseTunnelDestination,
  TUNNEL_DESTINATION_TIMEOUT_MS,
  TUNNEL_NO_DESTINATION_CLOSE_CODE,
  type TunnelDestination,
} from '../../lib/browser/network/tunnel-protocol.js';
import type { ChannelMarker } from './channel-peer.js';
import { isPersonCredential } from './person-credential.js';
import { guardSocket } from '../../lib/connection-guard.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, trackDeviceSocket, type UpgradeAuthResult } from './ws-auth.js';
import { dialAndPipe, fail, tunnelRefusedPorts } from './ws-browser-tunnel.js';
import { rejectUpgradeJson } from './ws-forward.js';

/** How often an open connection re-reads the preview-tunnel decision. */
export const PREVIEW_TUNNEL_RECHECK_MS = 30_000;

/** The loopback names a destination may use; the desktop rewrites the rest. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export interface DesktopTunnelDeps {
  readonly channelOf: (request: IncomingMessage) => ChannelMarker | null;
  readonly authorize: (request: IncomingMessage) => UpgradeAuthResult;
  readonly decision: () => Promise<PreviewTunnelDecision>;
  readonly resolve: (destination: TunnelDestination) => Promise<TunnelDestinationResult>;
  readonly dial: (address: string, port: number, family: 4 | 6) => Socket;
}

const defaultDeps: DesktopTunnelDeps = {
  channelOf: channelOfIncoming,
  authorize: (request) => authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', 'forward', null),
  decision: () => readPreviewTunnelPolicy(),
  resolve: (destination) => resolveTunnelDestination(destination, { refusedPorts: tunnelRefusedPorts }),
  dial: (address, port, family) => connect({ host: address, port, family }),
};

/** Waits for the destination frame, checks it is this machine's loopback, then dials and pipes. */
export function serveDesktopTunnel(ws: WebSocket, deps: DesktopTunnelDeps): void {
  const timer = setTimeout(() => ws.close(TUNNEL_NO_DESTINATION_CLOSE_CODE, 'No destination'), TUNNEL_DESTINATION_TIMEOUT_MS);
  ws.once('close', () => clearTimeout(timer));
  ws.once('message', (data: RawData, isBinary: boolean) => {
    clearTimeout(timer);
    const destination = isBinary ? null : parseTunnelDestination(String(data));
    if (destination === null || destination.privateNetwork !== 'loopback') {
      fail(ws, 'bad_request', 'The first frame must be {"v":1,"host","port","privateNetwork":"loopback"}.');
      return;
    }
    if (!LOOPBACK_HOSTS.has(destination.host.toLowerCase())) {
      fail(ws, 'destination_blocked', "The preview tunnel opens only this machine's localhost.");
      return;
    }
    deps.resolve(destination).then(
      (resolved) => {
        if (ws.readyState !== ws.OPEN) return;
        if (!resolved.ok) fail(ws, resolved.code, resolved.message);
        else dialAndPipe(ws, destination, resolved.address, resolved.family, deps, resolved.fallbacks);
      },
      (error: unknown) => fail(ws, 'connect_failed', `The tunnel could not check ${destination.host}: ${String(error)}`),
    );
  });
}

async function handleUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, wss: WebSocketServer, deps: DesktopTunnelDeps): Promise<void> {
  if (deps.channelOf(request)) {
    return rejectUpgradeJson(socket, 403, { error: 'The preview tunnel is for the desktop app; linked machines use /ws/browser-tunnel.', code: 'channel_refused' });
  }
  const auth = deps.authorize(request);
  if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.message);
  if (!isPersonCredential(auth.credential)) {
    return rejectUpgradeJson(socket, 403, { error: "Only a person's dashboard session or paired device can open the preview tunnel.", code: 'person_only' });
  }
  const decision = await deps.decision();
  if (!decision.allowed) {
    return rejectUpgradeJson(socket, 403, { error: decision.reason ?? 'The preview tunnel is off.', code: 'tunnel_disabled' });
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    trackDeviceSocket(auth.credential, ws);
    guardSocket(ws); // PAN-7249
    // The decision can change while a connection is open (config, managed policy).
    const recheck = setInterval(() => {
      void deps.decision().then(
        (next) => {
          if (!next.allowed) ws.close(BROWSER_DESKTOP_TUNNEL_DISABLED_CLOSE_CODE, 'preview tunnel turned off');
        },
        () => ws.close(BROWSER_DESKTOP_TUNNEL_DISABLED_CLOSE_CODE, 'preview tunnel turned off'),
      );
    }, PREVIEW_TUNNEL_RECHECK_MS);
    recheck.unref?.();
    ws.once('close', () => clearInterval(recheck));
    serveDesktopTunnel(ws, deps);
  });
}

/** Handles `/ws/browser-desktop-tunnel` upgrades on `server`; every other upgrade listener skips them. */
export function setupBrowserDesktopTunnelWebSocket(server: Server, overrides: Partial<DesktopTunnelDeps> = {}): void {
  const deps = { ...defaultDeps, ...overrides };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const isDoor = (request: IncomingMessage) => new URL(request.url ?? '', 'http://localhost').pathname === BROWSER_DESKTOP_TUNNEL_PATH;
  const originalOn = server.on.bind(server);
  server.on = function (event: string, listener: (...args: unknown[]) => void) {
    if (event === 'upgrade') {
      const wrapped = (request: IncomingMessage, socket: Socket, head: Buffer) => {
        if (isDoor(request)) return;
        (listener as (req: IncomingMessage, socket: Socket, head: Buffer) => void)(request, socket, head);
      };
      return originalOn(event, wrapped as never);
    }
    return originalOn(event, listener as never);
  } as typeof server.on;
  originalOn('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!isDoor(request)) return;
    handleUpgrade(request, socket, head, wss, deps).catch((error: unknown) => {
      if (!socket.destroyed) rejectUpgrade(socket, 500, `Internal Server Error: ${(error as Error).message}`);
    });
  });
}

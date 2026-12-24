/**
 * The linked machine's half of the browser bridge (PAN-6047 WI-19, §5.9, ORCA-24, D-18).
 *
 * Home opens `/ws/browser-bridge` with the checks of `/ws/browser-tunnel` (a secure channel, a
 * `machine` credential with the `forward` scope, an operator actor; agent actors are refused
 * `agent-fenced`). The socket registers under the credential's environment (home); a second
 * bridge from the same home replaces the first (close 4409). This machine's agent browser routes
 * then send matching calls down it (routes/browser-agent.ts).
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';

import { WebSocketServer } from 'ws';

import { BRIDGE_MAX_FRAME_BYTES, BROWSER_BRIDGE_PATH } from '../../lib/browser/bridge/bridge-protocol.js';
import { sharedBridgeRegistry, type BridgeRegistry } from '../../lib/browser/bridge/bridge-registry.js';
import type { ChannelMarker } from './channel-peer.js';
import { AGENT_FENCED, AGENT_FENCED_MESSAGE, linkActorFence } from './link-fence.js';
import { guardSocket } from '../../lib/connection-guard.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, trackDeviceSocket, type UpgradeAuthResult } from './ws-auth.js';
import { rejectUpgradeJson } from './ws-forward.js';

export interface BrowserBridgeDeps {
  channelOf: (request: IncomingMessage) => ChannelMarker | null;
  authorize: (request: IncomingMessage, channel: ChannelMarker) => UpgradeAuthResult;
  registry: () => Pick<BridgeRegistry, 'register'>;
}

const defaultDeps: BrowserBridgeDeps = {
  channelOf: channelOfIncoming,
  authorize: (request, channel) => authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', 'forward', channel),
  registry: sharedBridgeRegistry,
};

function handleBridgeUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, wss: WebSocketServer, deps: BrowserBridgeDeps): void {
  const channel = deps.channelOf(request);
  if (!channel) return rejectUpgrade(socket, 403, 'Forbidden: browser bridges are for linked machines only');
  const auth = deps.authorize(request, channel);
  if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.message);
  if (linkActorFence(auth.credential, 'GET', BROWSER_BRIDGE_PATH)) {
    return rejectUpgradeJson(socket, 403, { error: AGENT_FENCED_MESSAGE, code: AGENT_FENCED });
  }
  if (auth.credential.kind !== 'machine') return rejectUpgradeJson(socket, 403, { error: 'Browser bridges are for linked machines only', code: 'machine-only' });
  const environmentId = auth.credential.environmentId;
  wss.handleUpgrade(request, socket, head, (ws) => {
    trackDeviceSocket(auth.credential, ws);
    guardSocket(ws); // PAN-7249
    deps.registry().register(environmentId, ws);
  });
}

/** Handle `/ws/browser-bridge` upgrades on `server`; every other upgrade listener skips them. */
export function setupBrowserBridgeWebSocket(server: Server, overrides: Partial<BrowserBridgeDeps> = {}): void {
  const deps = { ...defaultDeps, ...overrides };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: BRIDGE_MAX_FRAME_BYTES });
  const isBridge = (request: IncomingMessage) => new URL(request.url ?? '', 'http://localhost').pathname === BROWSER_BRIDGE_PATH;
  const originalOn = server.on.bind(server);
  server.on = function (event: string, listener: (...args: unknown[]) => void) {
    if (event === 'upgrade') {
      const wrapped = (request: IncomingMessage, socket: Socket, head: Buffer) => {
        if (isBridge(request)) return;
        (listener as (req: IncomingMessage, socket: Socket, head: Buffer) => void)(request, socket, head);
      };
      return originalOn(event, wrapped as never);
    }
    return originalOn(event, listener as never);
  } as typeof server.on;

  originalOn('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!isBridge(request)) return;
    try {
      handleBridgeUpgrade(request, socket, head, wss, deps);
    } catch (error) {
      if (!socket.destroyed) rejectUpgrade(socket, 500, `Internal Server Error: ${(error as Error).message}`);
    }
  });
}

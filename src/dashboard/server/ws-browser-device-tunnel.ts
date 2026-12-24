/**
 * A paired phone's tunnel to this machine's loopback (PAN-6051 D-11, FR-10, NFR-2).
 *
 * "Open on this device" loads a dev server that listens on this machine's `localhost` in a native
 * WebView on the phone. The phone app's SOCKS listener hands each connection to JavaScript, which
 * opens `/ws/browser-device-tunnel` through the secure channel and speaks the browser tunnel's
 * frames (`ws-browser-tunnel.ts`, `serveTunnel`): one destination frame, one answer, then bytes.
 *
 * Three things differ from `/ws/browser-tunnel`, whose checks stay as they are:
 * 1. Admission: a secure channel and a `phone` credential with `operate`; every other credential
 *    kind is refused 403 `phone_only`.
 * 2. Destination: the frame's `privateNetwork` is ignored; `resolveDeviceTunnelDestination` runs
 *    the tunnel policy with `all` and keeps only loopback addresses, and the dial is always
 *    direct (no upstream proxy).
 * 3. Switch: with `browser.network.phone_tunnel: false` the upgrade is refused 403
 *    `phone_tunnel_off`.
 * Revoking the phone closes its sockets (`trackDeviceSocket`). No activity entry is written per
 * connection: a dev page opens dozens.
 */
import type { IncomingMessage, Server } from 'node:http';
import { connect, type Socket } from 'node:net';

import { WebSocketServer } from 'ws';

import { readBrowserConfig } from '../../lib/browser/config.js';
import { resolveDeviceTunnelDestination } from '../../lib/browser/network/device-tunnel-policy.js';
import type { TunnelDestinationResult } from '../../lib/browser/network/tunnel-destination-policy.js';
import { BROWSER_DEVICE_TUNNEL_PATH, type TunnelDestination } from '../../lib/browser/network/tunnel-protocol.js';
import { ensureEnvironmentIdentity } from '../../lib/environment-identity.js';
import type { ChannelMarker } from './channel-peer.js';
import { serveTunnel, tunnelRefusedPorts, type BrowserTunnelDeps } from './ws-browser-tunnel.js';
import { guardSocket } from '../../lib/connection-guard.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, trackDeviceSocket, type UpgradeAuthResult } from './ws-auth.js';
import { rejectUpgradeJson } from './ws-forward.js';

export const PHONE_ONLY = 'phone_only';
export const PHONE_TUNNEL_OFF = 'phone_tunnel_off';

export interface BrowserDeviceTunnelDeps {
  channelOf: (request: IncomingMessage) => ChannelMarker | null;
  authorize: (request: IncomingMessage, channel: ChannelMarker) => UpgradeAuthResult;
  /** `browser.network.phone_tunnel`. */
  enabled: () => boolean;
  machineLabel: () => Promise<string>;
  /** Checks and resolves the destination on this machine (loopback only). */
  resolve: (destination: TunnelDestination) => Promise<TunnelDestinationResult>;
  dial: (address: string, port: number, family: 4 | 6) => Socket;
}

const machineLabel = async () => (await ensureEnvironmentIdentity()).label;

const defaultDeps: BrowserDeviceTunnelDeps = {
  channelOf: channelOfIncoming,
  authorize: (request, channel) => authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', 'operate', channel),
  enabled: () => readBrowserConfig().network.phoneTunnel,
  machineLabel,
  resolve: (destination) => resolveDeviceTunnelDestination(destination, { refusedPorts: tunnelRefusedPorts, machineLabel }),
  dial: (address, port, family) => connect({ host: address, port, family }),
};

/** The browser tunnel's steps for a phone: loopback resolve, direct dial, never a proxy. */
function tunnelDeps(deps: BrowserDeviceTunnelDeps): BrowserTunnelDeps {
  const unreachable = () => Promise.reject(new Error('the device tunnel never uses an upstream proxy'));
  return {
    channelOf: deps.channelOf,
    authorize: deps.authorize,
    resolve: deps.resolve,
    dial: deps.dial,
    selectProxy: () => ({ kind: 'direct' }),
    checkTarget: unreachable,
    connectProxy: unreachable,
  };
}

async function handleDeviceTunnelUpgrade(request: IncomingMessage, socket: Socket, head: Buffer, wss: WebSocketServer, deps: BrowserDeviceTunnelDeps): Promise<void> {
  const channel = deps.channelOf(request);
  if (!channel) return rejectUpgrade(socket, 403, "Forbidden: Open on this device needs the Overdeck app's secure link");
  const auth = deps.authorize(request, channel);
  if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.message);
  if (auth.credential.kind !== 'phone') {
    return rejectUpgradeJson(socket, 403, { error: 'Open on this device is for the Overdeck phone app.', code: PHONE_ONLY });
  }
  if (!deps.enabled()) {
    const label = await deps.machineLabel();
    return rejectUpgradeJson(socket, 403, { error: `Open on this device is turned off in Settings → Browser → Network on ${label}.`, code: PHONE_TUNNEL_OFF });
  }
  const steps = tunnelDeps(deps);
  wss.handleUpgrade(request, socket, head, (ws) => {
    trackDeviceSocket(auth.credential, ws);
    guardSocket(ws); // PAN-7249
    serveTunnel(ws, steps);
  });
}

/** Handle `/ws/browser-device-tunnel` upgrades on `server`; every other upgrade listener skips them. */
export function setupBrowserDeviceTunnelWebSocket(server: Server, overrides: Partial<BrowserDeviceTunnelDeps> = {}): void {
  const deps = { ...defaultDeps, ...overrides };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const isDeviceTunnel = (request: IncomingMessage) => new URL(request.url ?? '', 'http://localhost').pathname === BROWSER_DEVICE_TUNNEL_PATH;
  const originalOn = server.on.bind(server);
  server.on = function (event: string, listener: (...args: unknown[]) => void) {
    if (event === 'upgrade') {
      const wrapped = (request: IncomingMessage, socket: Socket, head: Buffer) => {
        if (isDeviceTunnel(request)) return;
        (listener as (req: IncomingMessage, socket: Socket, head: Buffer) => void)(request, socket, head);
      };
      return originalOn(event, wrapped as never);
    }
    return originalOn(event, listener as never);
  } as typeof server.on;

  originalOn('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!isDeviceTunnel(request)) return;
    handleDeviceTunnelUpgrade(request, socket, head, wss, deps).catch((error: unknown) => {
      if (!socket.destroyed) rejectUpgrade(socket, 500, `Internal Server Error: ${(error as Error).message}`);
    });
  });
}

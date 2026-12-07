import { createServer as createHttpServer, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { decidePreviewTunnel } from '../../../lib/browser/desktop/tunnel-policy.js';
import { resolveTunnelDestination } from '../../../lib/browser/network/tunnel-destination-policy.js';
import type { ChannelMarker } from '../channel-peer.js';
import { closeDeviceConnections, revocableCredentialId } from '../device-connections.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { setupBrowserDesktopTunnelWebSocket, type DesktopTunnelDeps } from '../ws-browser-desktop-tunnel.js';

// PAN-6050 WI-17 (D-13): the desktop preview tunnel door.

const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null };
const DASHBOARD = 3011;
const DEVICE: DashboardCredential = { kind: 'device', deviceId: 'desk-1', scopes: ['admin'] } as unknown as DashboardCredential;
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['admin'] } as unknown as DashboardCredential;
const ON = async () => decidePreviewTunnel({ previewTunnel: true, previewTunnelSet: false }, null);

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()!();
});

function listen<T extends Server | TcpServer>(server: T): Promise<number> {
  closers.push(() => new Promise((resolve) => { (server as Server).closeAllConnections?.(); server.close(() => resolve()); }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

async function door(deps: Partial<DesktopTunnelDeps> = {}): Promise<number> {
  const server = createHttpServer();
  setupBrowserDesktopTunnelWebSocket(server, {
    channelOf: () => null,
    authorize: () => ({ ok: true, credential: DEVICE }),
    decision: ON,
    resolve: (destination) => resolveTunnelDestination(destination, { refusedPorts: async () => new Set([DASHBOARD]) }),
    dial: (address, port, family) => connect({ host: address, port, family }),
    ...deps,
  });
  return listen(server);
}

function open(port: number): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser-desktop-tunnel`);
  ws.on('error', () => undefined);
  closers.push(() => ws.terminate());
  return ws;
}
const opened = (ws: WebSocket) => new Promise<void>((resolve) => ws.once('open', () => resolve()));
const nextMessage = (ws: WebSocket) => new Promise<{ data: Buffer; binary: boolean }>((resolve) => ws.once('message', (data, binary) => resolve({ data: data as Buffer, binary })));
function refusal(ws: WebSocket): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve) =>
    ws.on('unexpected-response', (_request, response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => (body += chunk.toString()));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: body ? (JSON.parse(body) as Record<string, unknown>) : {} }));
    }),
  );
}
async function ask(port: number, host: string, targetPort: number, privateNetwork = 'loopback') {
  const ws = open(port);
  await opened(ws);
  const reply = nextMessage(ws);
  ws.send(JSON.stringify({ v: 1, host, port: targetPort, privateNetwork }));
  return { ws, reply: JSON.parse(String((await reply).data)) as Record<string, unknown> };
}

describe('/ws/browser-desktop-tunnel upgrade', () => {
  it('refuses a socket on a linked-machine secure channel (ac1)', async () => {
    const port = await door({ channelOf: () => LINK });
    expect(await refusal(open(port))).toMatchObject({ status: 403, body: { code: 'channel_refused' } });
  });

  it('refuses an agent token (ac2)', async () => {
    const port = await door({ authorize: () => ({ ok: true, credential: AGENT }) });
    expect(await refusal(open(port))).toMatchObject({ status: 403, body: { code: 'person_only' } });
  });

  it('refuses a device while managed policy locks the tunnel off (ac3)', async () => {
    const locked = async () =>
      decidePreviewTunnel(
        { previewTunnel: true, previewTunnelSet: true },
        { path: '/etc/overdeck/policy.json', organization: 'Acme IT', supportUrl: null, settings: { 'browser.previewTunnel': { value: false, locked: true } } },
      );
    const port = await door({ decision: locked });
    expect(await refusal(open(port))).toMatchObject({
      status: 403,
      body: { code: 'tunnel_disabled', error: 'Acme IT turned off the preview tunnel on this machine.' },
    });
  });
});

describe('/ws/browser-desktop-tunnel destinations', () => {
  it('blocks a private address and Overdeck\'s own port (ac4)', async () => {
    const port = await door();
    expect((await ask(port, '10.0.0.5', 80)).reply).toMatchObject({ ok: false, code: 'destination_blocked' });
    expect((await ask(port, '127.0.0.1', DASHBOARD)).reply).toMatchObject({ ok: false, code: 'destination_blocked' });
    expect((await ask(port, 'localhost', 5173, 'all')).reply).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('pipes bytes both ways to a loopback server and closes with 4401 when the device is revoked (ac5)', async () => {
    const echo = createTcpServer((socket) => socket.pipe(socket));
    const echoPort = await listen(echo);
    const port = await door();
    const { ws, reply } = await ask(port, '127.0.0.1', echoPort);
    expect(reply).toEqual({ ok: true });
    const echoed = nextMessage(ws);
    ws.send(Buffer.from('ping'));
    expect(String((await echoed).data)).toBe('ping');

    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    expect(closeDeviceConnections(revocableCredentialId(DEVICE)!)).toBe(1);
    expect(await closed).toBe(4401);
  });
});

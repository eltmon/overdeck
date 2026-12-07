import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { MACHINE_TOKEN_SCOPES, PHONE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import { resolveDeviceTunnelDestination } from '../../../lib/browser/network/device-tunnel-policy.js';
import type { ChannelMarker } from '../channel-peer.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { setupBrowserDeviceTunnelWebSocket, type BrowserDeviceTunnelDeps } from '../ws-browser-device-tunnel.js';

// PAN-6051 WI-16 (D-11): a paired phone's /ws/browser-device-tunnel, loopback only.

const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null };
const DASHBOARD = 3011;
const LABEL = 'workstation';

const PHONE: DashboardCredential = { kind: 'phone', tokenId: 't', clientId: 'c', phoneKey: 'ab'.repeat(32), scopes: [...PHONE_TOKEN_SCOPES] };
const MACHINE: DashboardCredential = {
  kind: 'machine', tokenId: 't', environmentId: 'env-home', scopes: MACHINE_TOKEN_SCOPES('operator'), actor: 'operator', access: 'operator',
};

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

function listen<T extends Server | TcpServer>(server: T): Promise<number> {
  closers.push(() => new Promise((resolve) => { (server as Server).closeAllConnections?.(); server.close(() => resolve()); }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

const PUBLIC_NAMES: Record<string, ReadonlyArray<{ address: string; family: number }>> = {
  'example.com': [{ address: '93.184.215.14', family: 4 }],
  localhost: [{ address: '127.0.0.1', family: 4 }],
};

async function machine(deps: Partial<BrowserDeviceTunnelDeps> = {}): Promise<number> {
  const server = createHttpServer();
  setupBrowserDeviceTunnelWebSocket(server, {
    channelOf: () => LINK,
    authorize: () => ({ ok: true, credential: PHONE }),
    enabled: () => true,
    machineLabel: async () => LABEL,
    resolve: (destination) =>
      resolveDeviceTunnelDestination(destination, {
        refusedPorts: async () => new Set([DASHBOARD]),
        lookup: async (host) => {
          const found = PUBLIC_NAMES[host];
          if (!found) throw new Error('ENOTFOUND');
          return found;
        },
        machineLabel: async () => LABEL,
      }),
    ...deps,
  });
  return listen(server);
}

function open(port: number): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser-device-tunnel`);
  ws.on('error', () => undefined);
  closers.push(() => ws.terminate());
  return ws;
}

const opened = (ws: WebSocket) => new Promise<void>((resolve) => ws.once('open', () => resolve()));
const nextText = (ws: WebSocket) => new Promise<Record<string, unknown>>((resolve) => ws.once('message', (data) => resolve(JSON.parse(String(data)) as Record<string, unknown>)));

function refusal(ws: WebSocket): Promise<{ status: number; body: string }> {
  return new Promise((resolve) =>
    ws.on('unexpected-response', (_request, response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => (body += chunk.toString()));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    }),
  );
}

async function ask(port: number, host: string, targetPort: number, privateNetwork = 'loopback') {
  const ws = open(port);
  await opened(ws);
  const reply = nextText(ws);
  ws.send(JSON.stringify({ v: 1, host, port: targetPort, privateNetwork }));
  return { ws, reply: await reply };
}

describe('/ws/browser-device-tunnel admission', () => {
  it('refuses an upgrade without a secure channel with 403', async () => {
    const port = await machine({ channelOf: () => null });
    expect((await refusal(open(port))).status).toBe(403);
  });

  it('refuses a machine credential, even one with forward, with 403 phone_only', async () => {
    const port = await machine({ authorize: () => ({ ok: true, credential: MACHINE }) });
    const answer = await refusal(open(port));
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toEqual({ error: 'Open on this device is for the Overdeck phone app.', code: 'phone_only' });
  });

  it('refuses a phone with 403 phone_tunnel_off while the switch is off', async () => {
    const port = await machine({ enabled: () => false });
    const answer = await refusal(open(port));
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toEqual({
      error: `Open on this device is turned off in Settings → Browser → Network on ${LABEL}.`,
      code: 'phone_tunnel_off',
    });
  });

  it('passes on the authorizer refusal', async () => {
    const port = await machine({ authorize: () => ({ ok: false, status: 401, message: 'Unauthorized' }) });
    expect((await refusal(open(port))).status).toBe(401);
  });
});

describe('/ws/browser-device-tunnel destinations', () => {
  it('pipes bytes both ways to a server on 127.0.0.1 asked for as localhost', async () => {
    const received: Buffer[] = [];
    const target = createTcpServer((socket) => {
      socket.on('data', (chunk) => {
        received.push(chunk);
        socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
      });
    });
    const targetPort = await listen(target);
    const port = await machine();
    const { ws, reply } = await ask(port, 'localhost', targetPort);
    expect(reply).toEqual({ ok: true });
    const back = new Promise<Buffer>((resolve) => ws.once('message', (data) => resolve(data as Buffer)));
    ws.send(Buffer.from('GET / HTTP/1.1\r\n\r\n'));
    expect((await back).toString()).toBe('echo:GET / HTTP/1.1\r\n\r\n');
    expect(Buffer.concat(received).toString()).toBe('GET / HTTP/1.1\r\n\r\n');
  });

  it.each([
    ['10.0.0.5', 80],
    ['example.com', 443],
    ['169.254.169.254', 80],
  ])('blocks %s, also when the frame says privateNetwork all', async (host, targetPort) => {
    const port = await machine();
    for (const privateNetwork of ['loopback', 'all']) {
      expect((await ask(port, host, targetPort, privateNetwork)).reply).toMatchObject({ ok: false, code: 'destination_blocked' });
    }
  });

  it("blocks the dashboard's own port on localhost", async () => {
    const port = await machine();
    expect((await ask(port, 'localhost', DASHBOARD)).reply).toMatchObject({ ok: false, code: 'destination_blocked' });
  });

  it('answers connect_refused when nothing listens on the port', async () => {
    const idle = createTcpServer();
    const idlePort = await listen(idle);
    await new Promise<void>((resolve) => idle.close(() => resolve()));
    const port = await machine();
    expect((await ask(port, '127.0.0.1', idlePort)).reply).toMatchObject({ ok: false, code: 'connect_refused' });
  });
});

import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { MACHINE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import { resolveTunnelDestination } from '../../../lib/browser/network/tunnel-destination-policy.js';
import { TUNNEL_DESTINATION_TIMEOUT_MS, TUNNEL_NO_DESTINATION_CLOSE_CODE } from '../../../lib/browser/network/tunnel-protocol.js';
import type { ChannelMarker } from '../channel-peer.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { serveTunnel, setupBrowserTunnelWebSocket, type BrowserTunnelDeps } from '../ws-browser-tunnel.js';

// PAN-6047 WI-10 (§5.3): the owner's /ws/browser-tunnel door.

const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null };
const DASHBOARD = 3011;

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()!();
});

function machine(actor: 'operator' | { agentId: string } = 'operator'): DashboardCredential {
  return { kind: 'machine', tokenId: 't', environmentId: 'env-home', scopes: MACHINE_TOKEN_SCOPES('operator'), actor, access: 'operator' };
}

function listen<T extends Server | TcpServer>(server: T): Promise<number> {
  closers.push(() => new Promise((resolve) => { (server as Server).closeAllConnections?.(); server.close(() => resolve()); }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

const PROXY_DEPS = {
  selectProxy: () => ({ kind: 'direct' }) as const,
  checkTarget: async () => ({ ok: true }) as const,
  connectProxy: async () => {
    throw new Error('no proxy in this test');
  },
};

const policy = (destination: Parameters<BrowserTunnelDeps['resolve']>[0]) =>
  resolveTunnelDestination(destination, { refusedPorts: async () => new Set([DASHBOARD]) });

async function owner(deps: Partial<BrowserTunnelDeps> = {}): Promise<number> {
  const server = createHttpServer();
  setupBrowserTunnelWebSocket(server, {
    channelOf: () => LINK,
    authorize: () => ({ ok: true, credential: machine() }),
    resolve: policy,
    selectProxy: () => ({ kind: 'direct' }),
    ...deps,
  });
  return listen(server);
}

function open(port: number): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser-tunnel`);
  ws.on('error', () => undefined);
  closers.push(() => ws.terminate());
  return ws;
}

const opened = (ws: WebSocket) => new Promise<void>((resolve) => ws.once('open', () => resolve()));
const nextText = (ws: WebSocket) => new Promise<unknown>((resolve) => ws.once('message', (data) => resolve(JSON.parse(String(data)))));

function refusal(ws: WebSocket): Promise<{ status: number; body: string }> {
  return new Promise((resolve) =>
    ws.on('unexpected-response', (_request, response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => (body += chunk.toString()));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    }),
  );
}

async function ask(port: number, host: string, targetPort: number, privateNetwork = 'all') {
  const ws = open(port);
  await opened(ws);
  const reply = nextText(ws);
  ws.send(JSON.stringify({ v: 1, host, port: targetPort, privateNetwork }));
  return { ws, reply: (await reply) as Record<string, unknown> };
}

describe('/ws/browser-tunnel upgrade', () => {
  it('refuses an upgrade without a secure channel with 403', async () => {
    const port = await owner({ channelOf: () => null });
    expect((await refusal(open(port))).status).toBe(403);
  });

  it('refuses an agent actor with 403 agent-fenced', async () => {
    const port = await owner({ authorize: () => ({ ok: true, credential: machine({ agentId: 'agent-pan-1' }) }) });
    const answer = await refusal(open(port));
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'agent-fenced' });
  });
});

describe('/ws/browser-tunnel destinations', () => {
  it.each(['169.254.169.254', 'metadata.google.internal', '2852039166', '[fd00:ec2::254]'])('blocks %s', async (host) => {
    const port = await owner();
    expect((await ask(port, host, 80)).reply).toMatchObject({ ok: false, code: 'destination_blocked' });
  });

  it("blocks the dashboard port on localhost and on this machine's own interface address", async () => {
    const port = await owner({
      resolve: (destination) =>
        resolveTunnelDestination(destination, {
          refusedPorts: async () => new Set([DASHBOARD]),
          interfaces: () => ({ eth0: [{ address: '192.168.7.20', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }] }),
        }),
    });
    for (const host of ['localhost', '192.168.7.20']) {
      expect((await ask(port, host, DASHBOARD)).reply).toEqual({
        ok: false,
        code: 'destination_blocked',
        message: "Port 3011 is one of Overdeck's own ports on this machine.",
      });
    }
  });

  it('with privateNetwork loopback refuses 10.0.0.5 and accepts localhost on a free port', async () => {
    const target = createTcpServer((socket) => socket.end());
    const targetPort = await listen(target);
    const port = await owner();
    expect((await ask(port, '10.0.0.5', 3000, 'loopback')).reply).toMatchObject({ ok: false, code: 'destination_blocked' });
    expect((await ask(port, 'localhost', targetPort, 'loopback')).reply).toEqual({ ok: true });
  });

  it('falls back to the next allowed address when the first fails (localhost resolving to ::1 first)', async () => {
    const target = createTcpServer((socket) => socket.end());
    const targetPort = await listen(target);
    const port = await owner({
      resolve: (destination) =>
        resolveTunnelDestination(destination, {
          refusedPorts: async () => new Set([DASHBOARD]),
          lookup: async () => [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }],
        }),
    });
    expect((await ask(port, 'localhost', targetPort, 'loopback')).reply).toEqual({ ok: true });
  });

  it('answers connect_refused when nothing listens', async () => {
    const free = createTcpServer();
    const freePort = await listen(free);
    await new Promise<void>((resolve) => free.close(() => resolve()));
    const port = await owner();
    expect((await ask(port, '127.0.0.1', freePort)).reply).toMatchObject({ ok: false, code: 'connect_refused' });
  });

  it('carries bytes both ways after ok', async () => {
    const target = createTcpServer((socket) => {
      socket.write('hello from the dev server');
      socket.on('data', (data) => socket.write(`echo:${String(data)}`));
    });
    const targetPort = await listen(target);
    const port = await owner();
    const ws = open(port);
    await opened(ws);
    // The answer and the first bytes can arrive in one chunk, so collect from the start.
    const frames: string[] = [];
    ws.on('message', (data) => frames.push(String(data)));
    ws.send(JSON.stringify({ v: 1, host: 'localhost', port: targetPort, privateNetwork: 'all' }));
    await vi.waitFor(() => expect(frames[0]).toBe('{"ok":true}'));
    const received = frames;
    await vi.waitFor(() => expect(received.slice(1).join('')).toBe('hello from the dev server'));
    ws.send(Buffer.from('ping'));
    await vi.waitFor(() => expect(received.slice(1).join('')).toBe('hello from the dev serverecho:ping'));
  });
});

describe('serveTunnel', () => {
  it('closes a tunnel with 4408 when no destination arrives within 60 s', () => {
    vi.useFakeTimers();
    const ws = Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn(), readyState: 1, OPEN: 1 });
    serveTunnel(ws as never, { channelOf: () => LINK, authorize: () => ({ ok: true, credential: machine() }), resolve: policy, dial: (address, port) => connect({ host: address, port }), ...PROXY_DEPS });
    vi.advanceTimersByTime(TUNNEL_DESTINATION_TIMEOUT_MS - 1);
    expect(ws.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.close).toHaveBeenCalledWith(TUNNEL_NO_DESTINATION_CLOSE_CODE, 'No destination');
  });

  it('answers bad_request for a destination frame that is not one', () => {
    const ws = Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn(), readyState: 1, OPEN: 1 });
    serveTunnel(ws as never, { channelOf: () => LINK, authorize: () => ({ ok: true, credential: machine() }), resolve: policy, dial: (address, port) => connect({ host: address, port }), ...PROXY_DEPS });
    ws.emit('message', Buffer.from('{"v":1}'), false);
    expect(JSON.parse(String(ws.send.mock.calls[0]?.[0]))).toMatchObject({ ok: false, code: 'bad_request' });
    expect(ws.close).toHaveBeenCalledWith(1000);
  });
});

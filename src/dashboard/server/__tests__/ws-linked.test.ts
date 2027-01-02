/**
 * PAN-4650 WI-7: /ws/linked/<env>/rpc relays a WebSocket to the owner's /ws/rpc
 * through the link: the owner sees the link token, the operator stamp and no
 * Origin; frames cross both ways; closing the owner closes the browser; channel
 * callers get 403 and an offline link 503. Two in-process HTTP servers stand in
 * for the machines, joined by a plain TCP socket in place of the channel.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { PHONE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import { acceptChannel } from '../../../lib/anywhere/channel/accept.js';
import { openChannel } from '../../../lib/anywhere/channel/open.js';
import { LinkUnavailableError } from '../../../lib/anywhere/link-client.js';
import type { MachineKeyPair } from '../../../lib/anywhere/machine-key.js';
import type { MachineLink } from '../../../lib/anywhere/link-store.js';
import type { ChannelMarker } from '../channel-peer.js';
import { rejectUpgrade } from '../ws-auth.js';
import { setupLinkedWebSocket, type LinkedWebSocketDeps } from '../ws-linked.js';

const ENV = 'env-desk';
const TOKEN = `odk_${'7'.repeat(64)}`;

const link: MachineLink = {
  id: 'link-desk', environmentId: ENV, label: 'desk', machineKey: 'ab'.repeat(32), token: TOKEN, access: 'operator',
  reverseTokenId: null, routes: [], createdAt: '2026-11-01T00:00:00.000Z', revokedAt: null,
};

const servers: Server[] = [];
const sockets: WebSocket[] = [];

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** The owner: echoes RPC frames and records each upgrade request. */
async function owner(): Promise<{ port: number; upgrades: IncomingMessage[]; clients: WebSocket[] }> {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const upgrades: IncomingMessage[] = [];
  const clients: WebSocket[] = [];
  server.on('upgrade', (request, socket, head) => {
    upgrades.push(request);
    if (request.url !== '/ws/rpc') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      clients.push(ws);
      ws.on('message', (data) => ws.send(`owner:${data.toString()}`));
    });
  });
  return { port: await listen(server), upgrades, clients };
}

async function viewer(deps: Partial<LinkedWebSocketDeps>): Promise<number> {
  const server = createServer();
  setupLinkedWebSocket(server, {
    getLink: async (key) => (key === ENV ? link : null),
    authorize: () => ({ ok: true, credential: { kind: 'root-session' } }),
    channelOf: () => null,
    timeoutMs: 5_000,
    ...deps,
  });
  return listen(server);
}

function open(port: number, path: string): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  // Refused handshakes and cleanup emit errors the assertions do not need.
  ws.on('error', () => undefined);
  sockets.push(ws);
  return ws;
}

function refusal(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)));
}

const dh = createRequire(import.meta.url)('noise-handshake/dh') as { generateKeyPair(): MachineKeyPair };

/** An owner behind a real secure channel that refuses every upgrade as `ws-auth.ts` does. */
async function refusingChannelOwner(status: number, message: string): Promise<LinkedWebSocketDeps['openLinkSocket']> {
  const ownerKey = dh.generateKeyPair();
  const viewerKey = dh.generateKeyPair();
  const http = createServer();
  http.on('upgrade', (_request, socket) => rejectUpgrade(socket as Socket, status, message));
  const net = createNetServer((raw) => {
    void acceptChannel(raw, {
      localKey: ownerKey,
      isPinnedPeer: () => true,
      takePairing: () => 'unknown',
      onPairingFailure: () => undefined,
    }).then((channel) => http.emit('connection', channel));
  });
  servers.push(net as unknown as Server);
  await new Promise<void>((resolve) => net.listen(0, '127.0.0.1', resolve));
  const url = `tcp://127.0.0.1:${(net.address() as AddressInfo).port}` as const;
  return () => openChannel(url, { mode: 'link', localKey: viewerKey, remoteKeyHex: ownerKey.publicKey.toString('hex') });
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  })));
});

describe('linked WebSocket pipes (PAN-4650 WI-7)', () => {
  it('relays RPC frames both ways with the link token, operator stamp and no Origin', async () => {
    const desk = await owner();
    const port = await viewer({ openLinkSocket: async () => connect(desk.port, '127.0.0.1') });
    const ws = open(port, `/ws/linked/${ENV}/rpc`);
    await new Promise((resolve) => ws.once('open', resolve));

    const reply = new Promise<string>((resolve) => ws.once('message', (data) => resolve(data.toString())));
    ws.send('{"_tag":"Request","id":"1"}');
    expect(await reply).toBe('owner:{"_tag":"Request","id":"1"}');

    const seen = desk.upgrades[0]!;
    expect(seen.url).toBe('/ws/rpc');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen.headers['x-overdeck-link-actor']).toBe('operator');
    expect(seen.headers.origin).toBeUndefined();
    // ac4 (PAN-4887): a browser's admin credential carries no ceiling.
    expect(seen.headers['x-overdeck-link-ceiling']).toBeUndefined();

    const closed = new Promise((resolve) => ws.once('close', resolve));
    desk.clients[0]!.terminate();
    await closed;
  });

  it("passes the owner's refusal status through", async () => {
    const desk = await owner();
    const port = await viewer({ openLinkSocket: async () => connect(desk.port, '127.0.0.1') });
    expect(await refusal(open(port, `/ws/linked/${ENV}/terminal?session=conv-x`))).toBe(404);
    expect(desk.upgrades[0]!.url).toBe('/ws/terminal?session=conv-x');
  });

  it("closes the browser's terminal with 4403 and the owner's reason for a 403 over a real channel (PAN-8546)", async () => {
    const reason = 'Forbidden: this machine or app belongs to somebody else';
    const port = await viewer({ openLinkSocket: await refusingChannelOwner(403, reason) });
    expect(await closed(open(port, `/ws/linked/${ENV}/terminal?session=conv-x`))).toEqual({ code: 4403, reason });
  });

  it('keeps the HTTP status for a refusal of /rpc and for another refusal of /terminal (PAN-8546)', async () => {
    const port = await viewer({ openLinkSocket: await refusingChannelOwner(403, 'Forbidden: no') });
    expect(await refusal(open(port, `/ws/linked/${ENV}/rpc`))).toBe(403);
    const unauthorized = await viewer({ openLinkSocket: await refusingChannelOwner(401, 'Unauthorized') });
    expect(await refusal(open(unauthorized, `/ws/linked/${ENV}/terminal?session=conv-x`))).toBe(401);
  });

  it('answers 403 to a caller that arrived over a channel', async () => {
    const marker: ChannelMarker = { mode: 'link', remoteKeyHex: 'cd'.repeat(32), pairingId: null };
    const port = await viewer({ channelOf: () => marker, openLinkSocket: async () => { throw new Error('must not open'); } });
    expect(await refusal(open(port, `/ws/linked/${ENV}/rpc`))).toBe(403);
  });

  it('answers 503 for an offline link and an unknown machine', async () => {
    const port = await viewer({ openLinkSocket: async () => { throw new LinkUnavailableError('machine-offline', 'desk is offline'); } });
    expect(await refusal(open(port, `/ws/linked/${ENV}/rpc`))).toBe(503);
    expect(await refusal(open(port, '/ws/linked/env-unknown/rpc'))).toBe(503);
  });

  it('answers the local auth status', async () => {
    const port = await viewer({ authorize: () => ({ ok: false, status: 401, message: 'Unauthorized' }) });
    expect(await refusal(open(port, `/ws/linked/${ENV}/rpc`))).toBe(401);
  });
});

describe('linked WebSocket pipes admit a paired phone over its own channel (PAN-4887)', () => {
  const marker: ChannelMarker = { mode: 'link', remoteKeyHex: 'cd'.repeat(32), pairingId: null };
  const phoneCredential = { kind: 'phone' as const, tokenId: 'p1', clientId: 'c1', phoneKey: 'cd'.repeat(32), scopes: [...PHONE_TOKEN_SCOPES] };

  it('ac1: opens /rpc, echoes a frame, and the owner upgrade carries the phone ceiling and operator actor', async () => {
    const desk = await owner();
    const port = await viewer({
      channelOf: () => marker,
      authorize: () => ({ ok: true, credential: phoneCredential }),
      openLinkSocket: async () => connect(desk.port, '127.0.0.1'),
    });
    const ws = open(port, `/ws/linked/${ENV}/rpc`);
    await new Promise((resolve) => ws.once('open', resolve));

    const reply = new Promise<string>((resolve) => ws.once('message', (data) => resolve(data.toString())));
    ws.send('{"_tag":"Request","id":"1"}');
    expect(await reply).toBe('owner:{"_tag":"Request","id":"1"}');

    const seen = desk.upgrades[0]!;
    expect(seen.headers['x-overdeck-link-actor']).toBe('operator');
    expect(seen.headers['x-overdeck-link-ceiling']).toBe(PHONE_TOKEN_SCOPES.join(','));

    const closed = new Promise((resolve) => ws.once('close', resolve));
    desk.clients[0]!.terminate();
    await closed;
  });

  it('ac2: refuses /terminal over the phone channel with 403, and openLinkSocket is never called', async () => {
    const port = await viewer({
      channelOf: () => marker,
      authorize: () => ({ ok: true, credential: phoneCredential }),
      openLinkSocket: async () => { throw new Error('must not open'); },
    });
    expect(await refusal(open(port, `/ws/linked/${ENV}/terminal?session=conv-x`))).toBe(403);
  });

  it('ac3: refuses a machine credential over its channel with 403, and openLinkSocket is never called', async () => {
    const machineCredential = { kind: 'machine' as const, tokenId: 'm1', environmentId: ENV, scopes: ['read:conversations' as const], actor: 'operator' as const, access: 'operator' as const };
    const port = await viewer({
      channelOf: () => marker,
      authorize: () => ({ ok: true, credential: machineCredential }),
      openLinkSocket: async () => { throw new Error('must not open'); },
    });
    expect(await refusal(open(port, `/ws/linked/${ENV}/rpc`))).toBe(403);
  });
});

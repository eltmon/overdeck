/**
 * PAN-4645 WI-3: the first-byte dispatcher on the dashboard port leaves HTTP,
 * keep-alive and WebSocket traffic untouched, routes `0x00` sockets through
 * `acceptChannel`, tags channel requests with a `link:` remote address, and
 * refuses the 33rd pending handshake with code 04.
 */
import { createRequire } from 'node:module';
import http from 'node:http';
import { connect, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Duplex, duplexPair } from 'node:stream';

import { encodePreamble, FrameReader } from '@overdeck/anywhere-channel';
import { createWebSocketStream, WebSocket as WsClient, WebSocketServer } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Option } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import {
  _resetAccessTokensForTests,
  _settleAccessTokenWritesForTests,
  createAccessToken,
  findActiveChannelTokenByKey,
  PHONE_TOKEN_SCOPES,
  revokeAccessToken,
} from '../../../lib/access-tokens.js';
import type { MachineKeyPair } from '../../../lib/anywhere/machine-key.js';
import type { ChannelSocket } from '../../../lib/anywhere/channel/channel-socket.js';
import { openChannel, openChannelOverTransport } from '../../../lib/anywhere/channel/open.js';
import { channelRequest } from '../services/machine-link-service.js';
import {
  _resetChannelListenerForTests,
  acceptRawChannel,
  type ChannelListenerDeps,
  closeChannelsForPeer,
  deliverHttpSocket,
  installChannelListener,
  liveChannelCount,
} from '../channel-listener.js';
import { channelOfIncoming } from '../channel-peer.js';
import { _resetConnectorAccessRequestsForTests, canAdmitConnectorRequest } from '../connector-access-requests.js';
import { remoteGateRejection } from '../remote-request-gate.js';
import { handleConnectorAccessRequest } from '../routes/connector-access-requests.js';

const _require = createRequire(import.meta.url);
const dh = _require('noise-handshake/dh') as { generateKeyPair(): MachineKeyPair };
const hex = (key: MachineKeyPair): string => key.publicKey.toString('hex');

const serverKey = dh.generateKeyPair();
const peerKey = dh.generateKeyPair();

interface Seen {
  method: string;
  url: string;
  remoteAddress: string | undefined;
  channel: ReturnType<typeof channelOfIncoming>;
  socket: object;
}

let server: http.Server;
let seen: Seen[];
let port: number;
const cleanups: Array<() => Promise<void> | void> = [];

function deps(overrides: Partial<ChannelListenerDeps> = {}): ChannelListenerDeps {
  return {
    primary: true,
    localKey: async () => serverKey,
    isPinnedPeer: (key) => key === hex(peerKey),
    takePairing: () => 'unknown',
    onPairingFailure: () => undefined,
    serverVersion: async () => '0.0.0-test',
    log: () => undefined,
    debug: () => undefined,
    ...overrides,
  };
}

async function start(listenerDeps: ChannelListenerDeps): Promise<void> {
  seen = [];
  server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', remoteAddress: req.socket.remoteAddress, channel: channelOfIncoming(req), socket: req.socket });
    let bytes = 0;
    req.on('data', (chunk: Buffer) => { bytes += chunk.length; });
    req.on('end', () => res.end(req.method === 'POST' ? `ok ${req.url} ${bytes}` : `ok ${req.url}`));
  });
  installChannelListener(server, listenerDeps);
  // Effect registers its upgrade handler after the factory ran; mirror that order.
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '', 'http://x').pathname !== '/ws/echo') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket as Socket, head, (ws) => ws.on('message', (data) => ws.send(`echo ${String(data)}`)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => { wss.close(); server.close(() => resolve()); }));
}

function get(path: string, agent?: http.Agent): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, agent }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    }).on('error', reject);
  });
}

function post(path: string, body: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-length': String(body.length) } }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      res.on('end', () => resolve(text));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function requestOverChannel(channel: ChannelSocket, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    http.get({ host: 'link.invalid', path, createConnection: () => channel as unknown as Socket }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      res.on('end', () => resolve(text));
    }).on('error', reject);
  });
}

beforeEach(() => {
  _resetChannelListenerForTests();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  _resetChannelListenerForTests();
});

describe('channel listener (PAN-4645 WI-3)', () => {
  it('leaves a plain HTTP GET, a keep-alive pair, a 200 KB POST and a WebSocket upgrade untouched', async () => {
    await start(deps());

    const single = await get('/plain');
    expect(single).toEqual({ status: 200, text: 'ok /plain' });
    expect(await post('/upload', Buffer.alloc(200 * 1024, 0x78))).toBe(`ok /upload ${200 * 1024}`);
    seen.length = 0;

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => agent.destroy());
    const first = await get('/keep-1', agent);
    const second = await get('/keep-2', agent);
    expect(first.text).toBe('ok /keep-1');
    expect(second.text).toBe('ok /keep-2');
    expect(seen).toHaveLength(2);
    expect(seen[0]!.socket).toBe(seen[1]!.socket);
    for (const entry of seen) {
      expect(entry.remoteAddress).toBe('127.0.0.1');
      expect(entry.channel).toBeNull();
    }

    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/echo`);
    cleanups.push(() => ws.terminate());
    const echoed = await new Promise<string>((resolve, reject) => {
      ws.once('open', () => ws.send('ping'));
      ws.once('message', (data) => resolve(String(data)));
      ws.once('error', reject);
    });
    expect(echoed).toBe('echo ping');
    expect(liveChannelCount()).toBe(0);
  });

  it('routes a 0x00 socket through acceptChannel and tags its requests with a link: address', async () => {
    await start(deps());

    const channel = await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey) });
    cleanups.push(() => channel.destroy());
    expect(liveChannelCount()).toBe(1);

    expect(await requestOverChannel(channel, '/api/over-channel')).toBe('ok /api/over-channel');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.remoteAddress).toBe(`link:${hex(peerKey).slice(0, 16)}`);
    expect(seen[0]!.channel).toEqual({ mode: 'link', remoteKeyHex: hex(peerKey), pairingId: null });

    // Plain HTTP still works beside the channel, and is not marked.
    expect((await get('/beside')).text).toBe('ok /beside');
    expect(seen[1]!.channel).toBeNull();
  });

  it('closeChannelsForPeer ends that peer\'s channels and the client sees the close', async () => {
    await start(deps());
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => agent.destroy());

    const channel = await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey) });
    (agent as unknown as { createConnection: () => Socket }).createConnection = () => channel as unknown as Socket;
    expect((await get('/first', agent)).text).toBe('ok /first');
    expect(liveChannelCount()).toBe(1);

    const closed = new Promise<void>((resolve) => channel.once('close', resolve));
    expect(closeChannelsForPeer(hex(peerKey))).toBe(1);
    await closed;
    expect(liveChannelCount()).toBe(0);
    expect(closeChannelsForPeer(hex(peerKey))).toBe(0);
  });

  it('accepts a channel over a /ws/link upgrade', async () => {
    await start(deps());
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/link`);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    const channel = await openChannelOverTransport(createWebSocketStream(ws), { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey) });
    cleanups.push(() => channel.destroy());

    expect(await requestOverChannel(channel, '/via-ws-link')).toBe('ok /via-ws-link');
    expect(seen[0]!.remoteAddress).toBe(`link:${hex(peerKey).slice(0, 16)}`);
    expect(liveChannelCount()).toBe(1);
  });

  it('refuses the 33rd pending handshake with code 04 (busy)', async () => {
    await start(deps({ maxPending: 32 }));
    const stalled: Socket[] = [];
    cleanups.push(() => { for (const socket of stalled) socket.destroy(); });
    for (let i = 0; i < 32; i += 1) {
      const socket = connect({ host: '127.0.0.1', port });
      stalled.push(socket);
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      socket.write(Buffer.from([0x00, 0x4f])); // preamble start, never finished
    }

    const probe = connect({ host: '127.0.0.1', port });
    cleanups.push(() => probe.destroy());
    await new Promise<void>((resolve) => probe.once('connect', resolve));
    const reader = new FrameReader(probe);
    probe.write(Buffer.from([0x00]));
    expect(await reader.readFrame()).toEqual({ kind: 'refusal', refusal: { code: 4 } });
    reader.detach();

    await expect(openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey), timeoutMs: 2_000 }))
      .rejects.toMatchObject({ code: 'busy' });
  });

  it('installs nothing on a peer dashboard: a 0x00 socket is just bad HTTP', async () => {
    await start(deps({ primary: false }));
    await expect(openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey), timeoutMs: 2_000 }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^(protocol|identity-refused|timeout)$/) });
    expect(liveChannelCount()).toBe(0);
    expect((await get('/still-http')).text).toBe('ok /still-http');
  });
});

describe('refusal logging (PAN-5018 FR-5)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('logs a timeout refusal through debug with its mode', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const debug = vi.fn();
    installChannelListener(http.createServer(), deps({ log, debug }));
    const [initiatorSide, responderSide] = duplexPair();
    cleanups.push(() => initiatorSide.destroy());
    const accepted = acceptRawChannel(responderSide as Duplex);
    initiatorSide.write(encodePreamble({ linkProtocol: 1, mode: 'link', pairingId: null }));
    await vi.advanceTimersByTimeAsync(10_000);
    await accepted;
    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/^channel refused \(timeout, link\): /));
    expect(log).not.toHaveBeenCalled();
  });

  it('a closed link handshake on an RTC raw channel is logged at the always-on level with its session (PAN-6156 FR-5)', async () => {
    const log = vi.fn();
    const debug = vi.fn();
    installChannelListener(http.createServer(), deps({ log, debug }));
    const [initiatorSide, responderSide] = duplexPair();
    cleanups.push(() => initiatorSide.destroy());
    // Stands in for an RtcDuplex (PAN-6156 FR-5: the duck-typed `session` and `remoteAddress`).
    Object.assign(responderSide, { session: 'abcdef0123456789abcdef0123456789', remoteAddress: 'rtc:deadbeefcafebabe' });
    const accepted = acceptRawChannel(responderSide as Duplex);
    initiatorSide.write(encodePreamble({ linkProtocol: 1, mode: 'link', pairingId: null }));
    await new Promise((resolve) => setImmediate(resolve));
    initiatorSide.end();
    await accepted;
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^channel refused \(closed, link\): .*\(rtc rtc:deadbeefcafebabe, session abcdef01\)$/));
    expect(debug).not.toHaveBeenCalled();
  });

  it('a closed handshake on a plain duplex stays at debug (PAN-6156 FR-5)', async () => {
    const log = vi.fn();
    const debug = vi.fn();
    installChannelListener(http.createServer(), deps({ log, debug }));
    const [initiatorSide, responderSide] = duplexPair();
    cleanups.push(() => initiatorSide.destroy());
    const accepted = acceptRawChannel(responderSide as Duplex);
    initiatorSide.write(encodePreamble({ linkProtocol: 1, mode: 'link', pairingId: null }));
    await new Promise((resolve) => setImmediate(resolve));
    initiatorSide.end();
    await accepted;
    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/^channel refused \(closed, link\): /));
    expect(log).not.toHaveBeenCalled();
  });

  it('logs an internal refusal through log', async () => {
    const log = vi.fn();
    const debug = vi.fn();
    await start(deps({
      log,
      debug,
      isPinnedPeer: () => {
        throw new Error('boom');
      },
    }));
    await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey), timeoutMs: 2_000 }).catch(() => undefined);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('channel refused (internal, link): boom'));
    expect(debug).not.toHaveBeenCalled();
  });
});

describe('isPinnedPeer via findActiveChannelTokenByKey (PAN-4835 WI-3)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  const phoneKeyPair = dh.generateKeyPair();

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-4835-channel-listener-'));
    process.env.OVERDECK_HOME = home;
    _resetAccessTokensForTests();
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it('accepts a link-mode handshake from a key an active phone record pins', async () => {
    await createAccessToken({
      name: 'phone:iris', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES],
      phoneKey: hex(phoneKeyPair), clientId: '11111111-1111-4111-8111-111111111111',
    });
    await start(deps({ isPinnedPeer: (key) => findActiveChannelTokenByKey(key) !== null }));

    const channel = await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: phoneKeyPair, remoteKeyHex: hex(serverKey) });
    cleanups.push(() => channel.destroy());
    expect(liveChannelCount()).toBe(1);
    expect(await requestOverChannel(channel, '/api/environment')).toBe('ok /api/environment');
  });

  it('refuses the handshake with unknown-peer once the phone record is revoked', async () => {
    const { record } = await createAccessToken({
      name: 'phone:iris', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES],
      phoneKey: hex(phoneKeyPair), clientId: '11111111-1111-4111-8111-111111111111',
    });
    await revokeAccessToken(record.id);
    await start(deps({ isPinnedPeer: (key) => findActiveChannelTokenByKey(key) !== null }));

    await expect(openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: phoneKeyPair, remoteKeyHex: hex(serverKey), timeoutMs: 2_000 }))
      .rejects.toMatchObject({ code: 'unknown-peer' });
    expect(liveChannelCount()).toBe(0);
  });
});

// PAN-4645 WI-21 regression: a plain http.request with only createConnection has no
// agent and sends `Connection: close`, so the peer ended the channel after the first
// answer and the pairing exchange's second request hung. channelRequest now rides a
// per-channel keep-alive agent.
describe('channelRequest keeps the channel alive across requests', () => {
  it('serves two consecutive requests over one channel and leaves it open', async () => {
    await start(deps());
    const channel = await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey) });
    cleanups.push(() => channel.destroy());

    const first = await channelRequest(channel, 'GET', '/api/environment');
    const second = await channelRequest(channel, 'POST', '/api/machines/exchange', { v: 1 });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((second.json as { text: string }).text).toBe('ok /api/machines/exchange 7');
    expect(seen.map((entry) => entry.url)).toEqual(['/api/environment', '/api/machines/exchange']);
    expect(seen[0]!.socket).toBe(seen[1]!.socket); // the same channel carried both
    expect(channel.destroyed).toBe(false);
  });

  it('rejects at once when the channel is already closed', async () => {
    await start(deps());
    const channel = await openChannel(`tcp://127.0.0.1:${port}`, { mode: 'link', localKey: peerKey, remoteKeyHex: hex(serverKey) });
    await channelRequest(channel, 'GET', '/api/environment');
    channel.destroy();
    await new Promise((resolve) => channel.once('close', resolve));
    await expect(channelRequest(channel, 'GET', '/api/environment')).rejects.toThrow(/closed|destroyed|hang up/);
  });
});

describe('connector-request mode only via the directory (PAN-5686 FR-4)', () => {
  const REQUEST_ID = 'ef'.repeat(16);
  const connectorKey = dh.generateKeyPair();
  const openOver = (raw: Duplex): Promise<ChannelSocket> =>
    openChannelOverTransport(raw, { mode: 'connector-request', localKey: connectorKey, requestId: REQUEST_ID, timeoutMs: 2_000 });

  it('accepts a mode-04 channel from acceptRawChannel(raw, { viaDirectory: true })', async () => {
    const taken: string[] = [];
    await start(deps({ takeConnectorRequest: (id) => { taken.push(id); return true; } }));
    const [initiatorSide, responderSide] = duplexPair();
    cleanups.push(() => initiatorSide.destroy());
    void acceptRawChannel(responderSide as Duplex, { viaDirectory: true });

    const channel = await openOver(initiatorSide as Duplex);
    cleanups.push(() => channel.destroy());
    expect(channel.channel).toMatchObject({ mode: 'connector-request', remoteKeyHex: hex(serverKey), requestId: REQUEST_ID });
    expect(await requestOverChannel(channel, '/api/environment')).toBe('ok /api/environment');
    expect(seen[0]!.channel).toMatchObject({ mode: 'connector-request', remoteKeyHex: hex(connectorKey), requestId: REQUEST_ID });
    expect(seen[0]!.channel?.approvalSas).toBe(channel.channel.approvalSas);
    expect(taken).toEqual([REQUEST_ID]);
  });

  it('refuses the same initiator through acceptRawChannel(raw) without the directory flag', async () => {
    const takeConnectorRequest = vi.fn(() => true);
    await start(deps({ takeConnectorRequest }));
    const [initiatorSide, responderSide] = duplexPair();
    cleanups.push(() => initiatorSide.destroy());
    void acceptRawChannel(responderSide as Duplex);

    await expect(openOver(initiatorSide as Duplex)).rejects.toMatchObject({ code: 'pairing-refused' });
    expect(takeConnectorRequest).not.toHaveBeenCalled();
    expect(liveChannelCount()).toBe(0);
  });

  it('refuses the same initiator on a raw TCP socket and on /ws/link', async () => {
    const takeConnectorRequest = vi.fn(() => true);
    await start(deps({ takeConnectorRequest }));

    await expect(
      openChannel(`tcp://127.0.0.1:${port}`, { mode: 'connector-request', localKey: connectorKey, requestId: REQUEST_ID, timeoutMs: 2_000 }),
    ).rejects.toMatchObject({ code: 'pairing-refused' });

    const ws = new WsClient(`ws://127.0.0.1:${port}/ws/link`);
    cleanups.push(() => ws.terminate());
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    await expect(openOver(createWebSocketStream(ws))).rejects.toMatchObject({ code: 'pairing-refused' });

    expect(takeConnectorRequest).not.toHaveBeenCalled();
    expect(liveChannelCount()).toBe(0);
  });
});

describe('connector access request end to end (PAN-5686 M-4)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  const connectorKey = dh.generateKeyPair();
  const REQUEST_ID = '5a'.repeat(16);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-5686-channel-listener-'));
    process.env.OVERDECK_HOME = home;
    _resetAccessTokensForTests();
    _resetConnectorAccessRequestsForTests();
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    _resetConnectorAccessRequestsForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it('a directory mode-04 channel gets 201 on the access request and 401 on GET /api/connectors', async () => {
    const gated = http.createServer((req, res) => {
      let text = '';
      req.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      req.on('end', () => {
        void (async () => {
          const channel = channelOfIncoming(req);
          const request = HttpServerRequest
            .fromWeb(new Request(`http://dashboard.test${req.url ?? '/'}`, { method: req.method ?? 'GET' }))
            .modify({ remoteAddress: Option.none() });
          const rejection = remoteGateRejection(request, channel);
          if (rejection) {
            res.writeHead(rejection.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'rejected' }));
            return;
          }
          const web = HttpServerResponse.toWeb(await handleConnectorAccessRequest(text, channel));
          res.writeHead(web.status, { 'content-type': 'application/json' }).end(await web.text());
        })();
      });
    });
    installChannelListener(gated, deps({ takeConnectorRequest: canAdmitConnectorRequest }));
    const [initiatorSide, responderSide] = duplexPair();
    cleanups.push(() => initiatorSide.destroy());
    void acceptRawChannel(responderSide as Duplex, { viaDirectory: true });

    const channel = await openChannelOverTransport(initiatorSide as Duplex, {
      mode: 'connector-request',
      localKey: connectorKey,
      requestId: REQUEST_ID,
      timeoutMs: 2_000,
    });
    cleanups.push(() => channel.destroy());

    const created = await channelRequest(channel, 'POST', '/api/connectors/access-request', {
      v: 1,
      clientId: '55555555-5555-4555-8555-555555555555',
      name: 'Hermes',
      platform: 'hermes',
      scopes: ['read:conversations', 'tell'],
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ v: 1, status: 'pending', requestId: REQUEST_ID, created: true });

    const list = await channelRequest(channel, 'GET', '/api/connectors');
    expect(list.status).toBe(401);
  });
});

describe('deliverHttpSocket (PAN-5492 W-9)', () => {
  it('returns false and calls nothing before install and on a non-primary dashboard', () => {
    const [inside] = duplexPair();
    expect(deliverHttpSocket(inside)).toBe(false);
    const peer = http.createServer();
    const listener = vi.fn();
    peer.on('connection', listener);
    installChannelListener(peer, deps({ primary: false }));
    expect(deliverHttpSocket(inside)).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    inside.destroy();
  });

  it('hands the same socket to the original HTTP connection listeners', () => {
    const fake = http.createServer();
    const listener = vi.fn();
    fake.on('connection', listener);
    installChannelListener(fake, deps());
    const [inside, outside] = duplexPair();
    expect(deliverHttpSocket(inside)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0]).toBe(inside);
    inside.destroy();
    outside.destroy();
  });

  it('serves an HTTP request over a delivered socket, and returns false after close', async () => {
    await start(deps());
    const [inside, outside] = duplexPair();
    expect(deliverHttpSocket(inside)).toBe(true);
    const response = await new Promise<string>((resolve) => {
      let text = '';
      outside.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      outside.on('end', () => resolve(text));
      outside.write('GET /delivered HTTP/1.1\r\nHost: relay.test\r\nConnection: close\r\n\r\n');
    });
    expect(response.startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
    expect(response.endsWith('ok /delivered')).toBe(true);
    expect(seen.at(-1)?.socket).toBe(inside);
    expect(seen.at(-1)?.remoteAddress).toBeUndefined();

    server.emit('close');
    expect(deliverHttpSocket(inside)).toBe(false);
  });
});

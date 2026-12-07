/**
 * PAN-5492 W-12: the relay tunnel client against a fake control socket, with fake timers
 * and `random: () => 0.5`, so every delay is exact. Nothing here touches the network.
 */
import { EventEmitter } from 'node:events';
import { PassThrough, type Duplex } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpRelayTicketResult } from '../../../../../src/lib/account/client.js';
import {
  classifyTicketFailure,
  MAX_RELAY_STREAMS,
  RelayTunnelClient,
  resolveRelayControlUrl,
  type RelayControlSocket,
} from '../../../../../src/lib/mcp/relay/tunnel-client.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const CONTROL = 'wss://mcp-relay.overdeck.ai';

class FakeSocket extends EventEmitter {
  readonly send = vi.fn<(data: string) => void>();
  readonly close = vi.fn<(code?: number, reason?: string) => void>();
  readonly terminate = vi.fn<() => void>();
  readonly ping = vi.fn<() => void>();

  frame(value: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(value)), false);
  }

  sent(): Array<Record<string, unknown>> {
    return this.send.mock.calls.map(([data]) => JSON.parse(data) as Record<string, unknown>);
  }
}

let sockets: FakeSocket[];
let tickets: McpRelayTicketResult[];
let fetchTicket: ReturnType<typeof vi.fn<() => Promise<McpRelayTicketResult>>>;
let openStream: ReturnType<typeof vi.fn<(url: string) => Promise<Duplex>>>;
let onStream: ReturnType<typeof vi.fn<(stream: Duplex, open: { clientIp: string; via?: 'gateway' }) => void>>;
let shared: ReturnType<typeof vi.fn<() => Promise<{ label: string } | null>>>;
let ticketCount: number;

function okTicket(hostname = HOST): McpRelayTicketResult {
  ticketCount += 1;
  return { ok: true, ticket: `ticket-${ticketCount}`, hostname, expiresAt: Date.now() + 600_000 };
}

function client(): RelayTunnelClient {
  return new RelayTunnelClient({
    controlUrl: CONTROL,
    hostname: HOST,
    fetchTicket,
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as RelayControlSocket;
    },
    openStream,
    onStream,
    shared,
    random: () => 0.5,
  });
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const last = () => sockets.at(-1)!;
const streamId = (n: number) => n.toString(16).padStart(32, '0');

/** Start, open the control socket and receive `ready`. */
async function online(c: RelayTunnelClient): Promise<FakeSocket> {
  c.start();
  await flush();
  last().emit('open');
  last().frame({ type: 'ready', hostname: HOST });
  return last();
}

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  tickets = [];
  ticketCount = 0;
  fetchTicket = vi.fn(async () => tickets.shift() ?? okTicket());
  openStream = vi.fn(async () => new PassThrough());
  onStream = vi.fn();
  shared = vi.fn(async () => null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RelayTunnelClient', () => {
  it('sends hello, goes online on ready, and refreshes the ticket every 5 minutes', async () => {
    const c = client();
    c.start();
    await flush();
    expect(c.status().state).toBe('connecting');
    const socket = last();
    socket.emit('open');
    expect(socket.sent()).toEqual([{ type: 'hello', v: 1, ticket: 'ticket-1' }]);
    socket.frame({ type: 'ready', hostname: HOST });
    expect(c.status()).toEqual({ state: 'online', error: null, hostname: HOST, gatewayAvailable: false });

    await vi.advanceTimersByTimeAsync(299_999);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.sent().at(-1)).toEqual({ type: 'refresh', ticket: 'ticket-2' });

    tickets.push({ ok: false, kind: 'unreachable', detail: 'down' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(socket.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.sent().at(-1)).toEqual({ type: 'refresh', ticket: 'ticket-3' });
    expect(c.status().state).toBe('online');
    c.stop();
  });

  it('dials a data socket per open frame and hands it to onStream with the client IP', async () => {
    const c = client();
    const socket = await online(c);
    socket.frame({ type: 'open', streamId: streamId(1), clientIp: '198.51.100.7', clientPort: 40000 });
    await flush();
    expect(openStream).toHaveBeenCalledWith(`${CONTROL}/v1/stream/${streamId(1)}`);
    expect(onStream).toHaveBeenCalledTimes(1);
    expect(onStream.mock.calls[0]![1]).toEqual({ clientIp: '198.51.100.7' });
    c.stop();
  });

  it('ignores the 33rd concurrent open, counting dials still in flight', async () => {
    openStream.mockImplementation(() => new Promise<Duplex>(() => undefined));
    const c = client();
    const socket = await online(c);
    for (let i = 1; i <= MAX_RELAY_STREAMS + 1; i += 1) {
      socket.frame({ type: 'open', streamId: streamId(i), clientIp: '198.51.100.7', clientPort: 40000 });
    }
    await flush();
    expect(openStream).toHaveBeenCalledTimes(MAX_RELAY_STREAMS);
    c.stop();
  });

  it('reconnects after 1, 2 then 4 seconds, and ready resets the back-off', async () => {
    const c = client();
    await online(c);
    for (const delay of [1_000, 2_000, 4_000]) {
      const before = sockets.length;
      last().emit('close', 1006);
      expect(c.status().state).toBe('connecting');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sockets).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(before + 1);
    }
    last().emit('open');
    last().frame({ type: 'ready', hostname: HOST });
    last().emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(5);
    c.stop();
  });

  it('stops with replaced on close 4011 and ignores a close from a replaced socket', async () => {
    const c = client();
    const first = await online(c);
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = last();
    second.emit('open');
    second.frame({ type: 'ready', hostname: HOST });
    first.emit('close', 4011);
    expect(c.status().state).toBe('online');

    second.emit('close', 4011);
    expect(c.status().state).toBe('error');
    expect(c.status().error?.code).toBe('replaced');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sockets).toHaveLength(2);
  });

  it.each([
    [{ ok: false, kind: 'relay_addon_required', message: 'Add the relay add-on.' } as const, 'relay_addon_required'],
    [{ ok: false, kind: 'refused', status: 404, error: 'no_hostname', message: null } as const, 'refused:no_hostname'],
    [{ ok: false, kind: 'unauthorized', error: 'grant_expired' } as const, 'unauthorized'],
  ])('stops on a fatal ticket refusal (%j)', async (failure, code) => {
    tickets.push(failure);
    const c = client();
    c.start();
    await flush();
    expect(c.status().state).toBe('error');
    expect(c.status().error?.code).toBe(code);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
  });

  it.each([
    { ok: false, kind: 'refused', status: 429, error: 'rate_limited', message: null } as const,
    { ok: false, kind: 'unreachable', detail: 'down' } as const,
  ])('retries a transient ticket refusal with back-off (%j)', async (failure) => {
    tickets.push(failure);
    const c = client();
    c.start();
    await flush();
    expect(c.status().state).toBe('connecting');
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    c.stop();
  });

  it('stops with hostname_mismatch for a ticket or a ready frame for another hostname', async () => {
    tickets.push(okTicket('bcdefghijkl2.mcp.overdeck.ai'));
    const c = client();
    c.start();
    await flush();
    expect(c.status().error?.code).toBe('hostname_mismatch');
    expect(sockets).toHaveLength(0);

    const d = client();
    d.start();
    await flush();
    last().emit('open');
    last().frame({ type: 'ready', hostname: 'bcdefghijkl2.mcp.overdeck.ai' });
    expect(d.status().error?.code).toBe('hostname_mismatch');
    expect(last().close).toHaveBeenCalledWith(1000);
  });

  it('closes with 1008 on a binary or undecodable frame, then reconnects', async () => {
    const c = client();
    const socket = await online(c);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'ready', hostname: HOST })), true);
    expect(socket.close).toHaveBeenCalledWith(1008, 'bad_frame');
    socket.frame({ type: 'nonsense' });
    expect(socket.close).toHaveBeenCalledTimes(2);
    socket.emit('close', 1008);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    c.stop();
  });

  it('terminates a socket that missed a pong, then reconnects', async () => {
    const c = client();
    const socket = await online(c);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.ping).toHaveBeenCalledTimes(1);
    socket.emit('pong');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.ping).toHaveBeenCalledTimes(2);
    expect(socket.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    socket.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    c.stop();
  });

  it('stop() clears every timer, closes the socket and destroys streams', async () => {
    const c = client();
    const socket = await online(c);
    socket.frame({ type: 'open', streamId: streamId(1), clientIp: '198.51.100.7', clientPort: 40000 });
    await flush();
    const stream = onStream.mock.calls[0]![0];
    c.stop();
    expect(c.status()).toEqual({ state: 'off', error: null, hostname: HOST, gatewayAvailable: false });
    expect(socket.close).toHaveBeenCalledWith(1000);
    expect(stream.destroyed).toBe(true);
    socket.emit('close', 1000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
  });

  it('connects nothing when stop() lands during a ticket fetch, and destroys a late stream', async () => {
    let release!: (ticket: McpRelayTicketResult) => void;
    fetchTicket.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const c = client();
    c.start();
    await flush();
    c.stop();
    release(okTicket());
    await flush();
    expect(sockets).toHaveLength(0);
    expect(c.status().state).toBe('off');

    let open!: (stream: Duplex) => void;
    openStream.mockImplementationOnce(() => new Promise((resolve) => { open = resolve; }));
    const socket = await online(c);
    socket.frame({ type: 'open', streamId: streamId(2), clientIp: '198.51.100.7', clientPort: 40000 });
    await flush();
    c.stop();
    const late = new PassThrough();
    open(late);
    await flush();
    expect(late.destroyed).toBe(true);
    expect(onStream).not.toHaveBeenCalled();
  });
});

describe('classifyTicketFailure', () => {
  it('treats 429, 5xx and unreachable as transient and the rest as fatal', () => {
    expect(classifyTicketFailure({ ok: false, kind: 'refused', status: 429, error: 'rate_limited', message: null })).toBe('transient');
    expect(classifyTicketFailure({ ok: false, kind: 'refused', status: 503, error: 'relay_not_configured', message: null })).toBe('transient');
    expect(classifyTicketFailure({ ok: false, kind: 'unreachable', detail: 'x' })).toBe('transient');
    expect(classifyTicketFailure({ ok: false, kind: 'refused', status: 403, error: 'grant_expired', message: null })).toBe('fatal');
    expect(classifyTicketFailure({ ok: false, kind: 'relay_addon_required', message: 'x' })).toBe('fatal');
  });
});

describe('resolveRelayControlUrl', () => {
  it('defaults to the relay control host', () => {
    expect(resolveRelayControlUrl({})).toEqual({ ok: true, url: 'wss://mcp-relay.overdeck.ai' });
  });

  it.each(['wss://relay.example', 'ws://127.0.0.1:9000', 'ws://localhost:9000/', 'ws://[::1]:9000'])('accepts %s', (value) => {
    expect(resolveRelayControlUrl({ OVERDECK_MCP_RELAY_URL: value }).ok).toBe(true);
  });

  it.each(['ws://relay.example', 'wss://relay.example/x?y', 'wss://relay.example/x', 'https://relay.example', 'wss://u:p@relay.example', 'not a url'])(
    'rejects %s',
    (value) => {
      expect(resolveRelayControlUrl({ OVERDECK_MCP_RELAY_URL: value })).toEqual({ ok: false });
    },
  );
});

describe('RelayTunnelClient shared address (PAN-6240)', () => {
  it('declares the shared label in the first frame when shared() returns one', async () => {
    shared.mockResolvedValue({ label: 'Ed desk' });
    const c = client();
    c.start();
    await flush();
    last().emit('open');
    expect(last().sent()).toEqual([{ type: 'hello', v: 1, ticket: 'ticket-1', shared: { label: 'Ed desk' } }]);
    expect(shared).toHaveBeenCalledTimes(1);
    c.stop();
  });

  it('sends hello without a shared key when shared() returns null or rejects', async () => {
    const c = client();
    c.start();
    await flush();
    last().emit('open');
    expect(last().sent()[0]).toEqual({ type: 'hello', v: 1, ticket: 'ticket-1' });
    expect('shared' in last().sent()[0]!).toBe(false);
    c.stop();

    shared.mockRejectedValue(new Error('no identity'));
    const d = client();
    d.start();
    await flush();
    last().emit('open');
    expect('shared' in last().sent()[0]!).toBe(false);
    d.stop();
  });

  it('asks shared() again on every reconnect', async () => {
    shared.mockResolvedValueOnce(null).mockResolvedValueOnce({ label: 'Ed desk' });
    const c = client();
    const first = await online(c);
    first.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    last().emit('open');
    expect(last().sent()[0]).toEqual({ type: 'hello', v: 1, ticket: 'ticket-2', shared: { label: 'Ed desk' } });
    c.stop();
  });

  it('hands a gateway stream to onStream with via gateway', async () => {
    const c = client();
    const socket = await online(c);
    socket.frame({ type: 'open', streamId: streamId(1), clientIp: '198.51.100.7', clientPort: 40000, via: 'gateway' });
    socket.frame({ type: 'open', streamId: streamId(2), clientIp: '198.51.100.8', clientPort: 40001 });
    await flush();
    expect(onStream.mock.calls[0]![1]).toEqual({ clientIp: '198.51.100.7', via: 'gateway' });
    expect(onStream.mock.calls[1]![1]).toEqual({ clientIp: '198.51.100.8' });
    c.stop();
  });

  it('reports gatewayAvailable from ready while online and false after a disconnect', async () => {
    const c = client();
    c.start();
    await flush();
    last().emit('open');
    last().frame({ type: 'ready', hostname: HOST, gateway: true });
    expect(c.status()).toEqual({ state: 'online', error: null, hostname: HOST, gatewayAvailable: true });

    last().emit('close', 1006);
    expect(c.status().state).toBe('connecting');
    expect(c.status().gatewayAvailable).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    last().emit('open');
    last().frame({ type: 'ready', hostname: HOST });
    expect(c.status().gatewayAvailable).toBe(false);
    c.stop();
    expect(c.status().gatewayAvailable).toBe(false);
  });
});

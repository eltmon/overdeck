import { duplexPair, type Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEvent, LogFields } from '../../../../services/mcp-relay/src/log.ts';
import {
  DEFAULT_LIMITS,
  type PendingStream,
  type RelayLimits,
  systemScheduler,
  type TunnelPeer,
  TunnelRegistry,
} from '../../../../services/mcp-relay/src/tunnels.ts';

const HOST_A = 'abcdefghijk2.mcp.overdeck.ai';
const HOST_B = 'bbcdefghijk2.mcp.overdeck.ai';
const HOST_C = 'cbcdefghijk2.mcp.overdeck.ai';
const CLIENT = { ip: '203.0.113.7', port: 40_000 };

interface FakePeer extends TunnelPeer {
  sent: string[];
  closed: { code: number; reason: string } | null;
}

function fakePeer(): FakePeer {
  const peer: FakePeer = {
    sent: [],
    closed: null,
    send: (text) => peer.sent.push(text),
    close: (code, reason) => {
      peer.closed = { code, reason };
    },
  };
  return peer;
}

const pairs: Duplex[] = [];
function pendingStream(hostname = HOST_A): PendingStream {
  const [socket, other] = duplexPair();
  pairs.push(socket, other);
  return { socket, initial: Buffer.from([0x16, 0x03, 0x01]), hostname };
}

function makeRegistry(overrides: Partial<RelayLimits> = {}) {
  const logs: Array<{ event: LogEvent; fields?: LogFields }> = [];
  let n = 0;
  const registry = new TunnelRegistry({
    limits: { ...DEFAULT_LIMITS, ...overrides },
    scheduler: systemScheduler,
    log: (event, fields) => logs.push({ event, fields }),
    randomId: () => (n++).toString(16).padStart(32, '0'),
  });
  return { registry, logs };
}

describe('TunnelRegistry (PAN-5491 W-5)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const end of pairs.splice(0)) end.destroy();
  });

  it('expires a tunnel at exp + 30_000 and not a millisecond earlier', async () => {
    const { registry, logs } = makeRegistry();
    const peer = fakePeer();
    const exp = Date.now() + 600_000;
    const opened = registry.openTunnel(HOST_A, exp, peer);
    expect(opened.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(600_000 + 29_999);
    expect(peer.closed).toBeNull();
    expect(registry.tunnelCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.sent).toEqual(['{"type":"error","code":"expired"}']);
    expect(peer.closed).toEqual({ code: 1008, reason: 'expired' });
    expect(registry.tunnelCount()).toBe(0);
    expect(logs.at(-1)).toEqual({ event: 'tunnel_close', fields: { hostname: HOST_A, outcome: 'expired', tunnels: 0 } });
  });

  it('re-arms expiry on refresh and refuses another hostname', async () => {
    const { registry } = makeRegistry();
    const peer = fakePeer();
    const exp = Date.now() + 600_000;
    const opened = registry.openTunnel(HOST_A, exp, peer);
    if (!opened.ok) throw new Error('open failed');
    await vi.advanceTimersByTimeAsync(600_000 - 1);
    const newExp = Date.now() + 600_000;
    expect(registry.refresh(opened.tunnel, HOST_A, newExp)).toBe('ok');
    expect(registry.refresh(opened.tunnel, HOST_B, newExp)).toBe('wrong_hostname');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(peer.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(newExp + 30_000 - Date.now() - 1);
    expect(peer.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.closed).toEqual({ code: 1008, reason: 'expired' });
    expect(registry.refresh(opened.tunnel, HOST_A, Date.now() + 600_000)).toBe('closed');
  });

  it('replaces an older tunnel with 4011 and destroys its pending stream', () => {
    const { registry } = makeRegistry();
    const first = fakePeer();
    const second = fakePeer();
    const exp = Date.now() + 600_000;
    const old = registry.openTunnel(HOST_A, exp, first);
    if (!old.ok) throw new Error('open failed');
    const stream = pendingStream();
    expect(registry.requestStream(HOST_A, CLIENT, stream).ok).toBe(true);
    expect(registry.openTunnel(HOST_A, exp, second).ok).toBe(true);
    expect(first.sent.at(-1)).toBe('{"type":"error","code":"replaced"}');
    expect(first.closed).toEqual({ code: 4011, reason: 'replaced' });
    expect(stream.socket.destroyed).toBe(true);
    expect(second.closed).toBeNull();
    expect(registry.tunnelCount()).toBe(1);
    // A stale handle changes nothing for the current tunnel.
    registry.closeTunnel(old.tunnel, 'socket_closed');
    expect(registry.refresh(old.tunnel, HOST_A, exp)).toBe('closed');
    expect(registry.tunnelCount()).toBe(1);
    expect(second.closed).toBeNull();
  });

  it('refuses a new hostname at maxTunnels but accepts a replacement', () => {
    const { registry } = makeRegistry({ maxTunnels: 2 });
    const exp = Date.now() + 600_000;
    expect(registry.openTunnel(HOST_A, exp, fakePeer()).ok).toBe(true);
    expect(registry.openTunnel(HOST_B, exp, fakePeer()).ok).toBe(true);
    expect(registry.openTunnel(HOST_C, exp, fakePeer())).toEqual({ ok: false, code: 'busy' });
    expect(registry.openTunnel(HOST_B, exp, fakePeer()).ok).toBe(true);
    expect(registry.tunnelCount()).toBe(2);
  });

  it('sends an open frame and refuses the 33rd stream as busy', () => {
    const { registry } = makeRegistry();
    const peer = fakePeer();
    registry.openTunnel(HOST_A, Date.now() + 600_000, peer);
    expect(registry.requestStream(HOST_B, CLIENT, pendingStream(HOST_B))).toEqual({ ok: false, reason: 'no_tunnel' });
    const first = registry.requestStream(HOST_A, CLIENT, pendingStream());
    expect(first).toEqual({ ok: true, streamId: '0'.repeat(32) });
    expect(JSON.parse(peer.sent[0]!)).toEqual({ type: 'open', streamId: '0'.repeat(32), clientIp: CLIENT.ip, clientPort: CLIENT.port });
    for (let i = 1; i < 32; i++) expect(registry.requestStream(HOST_A, CLIENT, pendingStream()).ok).toBe(true);
    // An active stream still counts.
    expect(registry.claimStream('0'.repeat(32))).not.toBeNull();
    expect(registry.requestStream(HOST_A, CLIENT, pendingStream())).toEqual({ ok: false, reason: 'busy' });
    expect(peer.sent.at(-1)).toBe('{"type":"error","code":"busy"}');
    expect(peer.closed).toBeNull();
    registry.endStream('0'.repeat(32));
    expect(registry.requestStream(HOST_A, CLIENT, pendingStream()).ok).toBe(true);
  });

  it('destroys an unclaimed stream at 10_000 ms and claims each id once', async () => {
    const { registry, logs } = makeRegistry();
    registry.openTunnel(HOST_A, Date.now() + 600_000, fakePeer());
    const unclaimed = pendingStream();
    const late = registry.requestStream(HOST_A, CLIENT, unclaimed);
    if (!late.ok) throw new Error('request failed');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(unclaimed.socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(unclaimed.socket.destroyed).toBe(true);
    expect(registry.claimStream(late.streamId)).toBeNull();
    expect(logs.at(-1)).toEqual({
      event: 'conn_refused',
      fields: { hostname: HOST_A, streamId: late.streamId, outcome: 'stream_timeout' },
    });

    const claimed = pendingStream();
    const ok = registry.requestStream(HOST_A, CLIENT, claimed);
    if (!ok.ok) throw new Error('request failed');
    expect(registry.claimStream(ok.streamId)).toBe(claimed);
    expect(registry.claimStream(ok.streamId)).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(claimed.socket.destroyed).toBe(false);
  });

  it('closeTunnel destroys pending and active streams without notifying the peer', () => {
    const { registry } = makeRegistry();
    const peer = fakePeer();
    const opened = registry.openTunnel(HOST_A, Date.now() + 600_000, peer);
    if (!opened.ok) throw new Error('open failed');
    const pending = pendingStream();
    const active = pendingStream();
    registry.requestStream(HOST_A, CLIENT, pending);
    const activeId = registry.requestStream(HOST_A, CLIENT, active);
    if (!activeId.ok) throw new Error('request failed');
    registry.claimStream(activeId.streamId);
    registry.closeTunnel(opened.tunnel, 'socket_closed');
    expect(pending.socket.destroyed).toBe(true);
    expect(active.socket.destroyed).toBe(true);
    expect(peer.closed).toBeNull();
    expect(registry.tunnelCount()).toBe(0);
  });

  it('closeAll closes every peer with 1001 shutdown', () => {
    const { registry } = makeRegistry();
    const a = fakePeer();
    const b = fakePeer();
    registry.openTunnel(HOST_A, Date.now() + 600_000, a);
    registry.openTunnel(HOST_B, Date.now() + 600_000, b);
    const stream = pendingStream();
    registry.requestStream(HOST_A, CLIENT, stream);
    registry.closeAll();
    expect(a.closed).toEqual({ code: 1001, reason: 'shutdown' });
    expect(b.closed).toEqual({ code: 1001, reason: 'shutdown' });
    expect(stream.socket.destroyed).toBe(true);
    expect(registry.tunnelCount()).toBe(0);
  });

  it('frees a pending slot when the public client closes first', () => {
    const { registry } = makeRegistry({ maxStreamsPerHostname: 1 });
    registry.openTunnel(HOST_A, Date.now() + 600_000, fakePeer());
    const first = pendingStream();
    expect(registry.requestStream(HOST_A, CLIENT, first).ok).toBe(true);
    first.socket.destroy();
    return new Promise<void>((resolve) => {
      first.socket.once('close', () => {
        expect(registry.requestStream(HOST_A, CLIENT, pendingStream()).ok).toBe(true);
        resolve();
      });
    });
  });
});

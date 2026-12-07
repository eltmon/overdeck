// PAN-5491 (PAN-5058 S-B, D-2 to D-5): the tunnel and stream registry.
// Pure protocol state with no sockets of its own: tunnels are peers that can
// send a text frame or close, streams are Duplex ends the registry destroys.
// Every timer goes through an injected Scheduler, so the expiry, replace,
// busy and stream-timeout rules are testable with Vitest fake timers.

import type { Duplex } from 'node:stream';
import {
  STREAM_OPEN_TIMEOUT_MS,
  TICKET_GRACE_MS,
  TUNNEL_REPLACED_CLOSE_CODE,
  type MachineReceivedFrame,
  type RelayErrorCode,
  type SharedDeclaration,
} from '../../../packages/contracts/src/mcp-relay.ts';
import type { RelayLog } from './log.ts';

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

/** Calls globalThis.setTimeout/clearTimeout/Date.now at call time, so vi.useFakeTimers() applies. */
export const systemScheduler: Scheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
};

export interface RelayLimits {
  maxTunnels: number;
  maxStreamsPerHostname: number;
  controlUpgradeTimeoutMs: number;
  helloTimeoutMs: number;
  clientHelloTimeoutMs: number;
  streamOpenTimeoutMs: number;
  streamIdleMs: number;
  ticketGraceMs: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  maxTunnels: 1_000,
  maxStreamsPerHostname: 32,
  controlUpgradeTimeoutMs: 10_000,
  helloTimeoutMs: 10_000,
  clientHelloTimeoutMs: 10_000,
  streamOpenTimeoutMs: STREAM_OPEN_TIMEOUT_MS,
  streamIdleMs: 300_000,
  ticketGraceMs: TICKET_GRACE_MS,
};

export const CLOSE_POLICY = 1008;
export const CLOSE_BUSY = 1013;
export const CLOSE_SHUTDOWN = 1001;

/** Serialise a relay → machine frame. Contracts has no encoder (PAN-5490 non-goal). */
export function encodeFrame(frame: MachineReceivedFrame): string {
  return JSON.stringify(frame);
}

export function errorFrame(code: RelayErrorCode): string {
  return encodeFrame({ type: 'error', code });
}

export interface TunnelPeer {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** The public TCP side of one stream. The registry destroys `socket` when the stream expires or its tunnel ends. */
export interface PendingStream {
  readonly socket: Duplex;
  readonly initial: Buffer;
  readonly hostname: string;
}

/** An opaque handle for one tunnel. */
export interface Tunnel {
  readonly hostname: string;
}

/** The ticket's account and the hello's shared declaration (PAN-6243 FR-11). */
export interface TunnelOwner {
  readonly userId: string;
  readonly shared: SharedDeclaration | null;
}

interface TunnelState extends Tunnel, TunnelOwner {
  readonly peer: TunnelPeer;
  expiry: unknown;
  closed: boolean;
  readonly streams: Set<string>;
}

interface StreamEntry {
  readonly tunnel: TunnelState;
  readonly stream: PendingStream;
  state: 'pending' | 'active';
  timer: unknown;
}

export class TunnelRegistry {
  private readonly limits: RelayLimits;
  private readonly scheduler: Scheduler;
  private readonly log: RelayLog;
  private readonly randomId: () => string;
  private readonly byHostname = new Map<string, TunnelState>();
  private readonly states = new WeakMap<Tunnel, TunnelState>();
  private readonly streams = new Map<string, StreamEntry>();

  constructor(opts: { limits: RelayLimits; scheduler: Scheduler; log: RelayLog; randomId: () => string }) {
    this.limits = opts.limits;
    this.scheduler = opts.scheduler;
    this.log = opts.log;
    this.randomId = opts.randomId;
  }

  openTunnel(
    hostname: string,
    exp: number,
    peer: TunnelPeer,
    owner: TunnelOwner,
  ): { ok: true; tunnel: Tunnel } | { ok: false; code: 'busy' } {
    const existing = this.byHostname.get(hostname);
    if (existing !== undefined) {
      this.endTunnel(existing, 'replaced', { code: 'replaced', closeCode: TUNNEL_REPLACED_CLOSE_CODE });
    } else if (this.byHostname.size >= this.limits.maxTunnels) {
      return { ok: false, code: 'busy' };
    }
    const state: TunnelState = {
      hostname,
      userId: owner.userId,
      shared: owner.shared,
      peer,
      expiry: undefined,
      closed: false,
      streams: new Set(),
    };
    const tunnel: Tunnel = { hostname };
    this.states.set(tunnel, state);
    this.byHostname.set(hostname, state);
    this.armExpiry(state, exp);
    this.log('tunnel_open', { hostname, outcome: existing === undefined ? 'new' : 'replacing', tunnels: this.byHostname.size });
    return { ok: true, tunnel };
  }

  /** A refresh may not move a tunnel to another hostname or another account (PAN-6243 G-17). */
  refresh(tunnel: Tunnel, hostname: string, userId: string, exp: number): 'ok' | 'wrong_hostname' | 'wrong_account' | 'closed' {
    const state = this.states.get(tunnel);
    if (state === undefined || state.closed) return 'closed';
    if (hostname !== state.hostname) return 'wrong_hostname';
    if (userId !== state.userId) return 'wrong_account';
    this.armExpiry(state, exp);
    return 'ok';
  }

  /** The control socket ended (or the control server is about to close it); no frame is sent. */
  closeTunnel(tunnel: Tunnel, reason: string): void {
    const state = this.states.get(tunnel);
    if (state !== undefined) this.endTunnel(state, reason, null);
  }

  requestStream(
    hostname: string,
    client: { ip: string; port: number },
    stream: PendingStream,
    opts: { via?: 'gateway' } = {},
  ): { ok: true; streamId: string } | { ok: false; reason: 'no_tunnel' | 'busy' } {
    const tunnel = this.byHostname.get(hostname);
    if (tunnel === undefined) return { ok: false, reason: 'no_tunnel' };
    if (tunnel.streams.size >= this.limits.maxStreamsPerHostname) {
      tunnel.peer.send(errorFrame('busy'));
      return { ok: false, reason: 'busy' };
    }
    let streamId = this.randomId();
    while (this.streams.has(streamId)) streamId = this.randomId();
    const entry: StreamEntry = { tunnel, stream, state: 'pending', timer: undefined };
    entry.timer = this.scheduler.setTimeout(() => {
      if (this.streams.get(streamId) !== entry || entry.state !== 'pending') return;
      this.forgetStream(streamId, entry);
      stream.socket.destroy();
      this.log('conn_refused', { hostname, streamId, outcome: 'stream_timeout' });
    }, this.limits.streamOpenTimeoutMs);
    this.streams.set(streamId, entry);
    tunnel.streams.add(streamId);
    // A public client that gives up before the machine dials in frees its slot at once.
    stream.socket.once('close', () => {
      if (this.streams.get(streamId) === entry && entry.state === 'pending') this.forgetStream(streamId, entry);
    });
    tunnel.peer.send(
      encodeFrame({
        type: 'open',
        streamId,
        clientIp: client.ip,
        clientPort: client.port,
        ...(opts.via === 'gateway' ? { via: 'gateway' as const } : {}),
      }),
    );
    return { ok: true, streamId };
  }

  /** The open tunnel's account and shared declaration, or null when no tunnel is open for the hostname. */
  tunnelFor(hostname: string): { userId: string; shared: SharedDeclaration | null } | null {
    const state = this.byHostname.get(hostname);
    return state === undefined ? null : { userId: state.userId, shared: state.shared };
  }

  /** Every open tunnel of the account that declared shared, sorted by display label then hostname. */
  sharedTunnelsFor(userId: string): Array<{ hostname: string; label: string }> {
    const out: Array<{ hostname: string; label: string }> = [];
    for (const state of this.byHostname.values()) {
      if (state.userId === userId && state.shared !== null) out.push({ hostname: state.hostname, label: state.shared.label });
    }
    return out.sort((a, b) => (a.label === b.label ? cmp(a.hostname, b.hostname) : cmp(a.label, b.label)));
  }

  /** Single use: moves a pending stream to active and returns it, or null for an unknown, expired or claimed id. */
  claimStream(streamId: string): PendingStream | null {
    const entry = this.streams.get(streamId);
    if (entry === undefined || entry.state !== 'pending') return null;
    this.scheduler.clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.state = 'active';
    return entry.stream;
  }

  /** An active stream finished; its sockets are the splice's to destroy. */
  endStream(streamId: string): void {
    const entry = this.streams.get(streamId);
    if (entry !== undefined && entry.state === 'active') this.forgetStream(streamId, entry);
  }

  tunnelCount(): number {
    return this.byHostname.size;
  }

  /** Shutdown: every peer closed 1001 'shutdown', every stream destroyed. */
  closeAll(): void {
    for (const state of [...this.byHostname.values()]) {
      this.endTunnel(state, 'shutdown', { code: null, closeCode: CLOSE_SHUTDOWN });
    }
  }

  private armExpiry(state: TunnelState, exp: number): void {
    if (state.expiry !== undefined) this.scheduler.clearTimeout(state.expiry);
    const delay = Math.max(0, exp + this.limits.ticketGraceMs - this.scheduler.now());
    state.expiry = this.scheduler.setTimeout(() => {
      state.expiry = undefined;
      this.endTunnel(state, 'expired', { code: 'expired', closeCode: CLOSE_POLICY });
    }, delay);
  }

  private forgetStream(streamId: string, entry: StreamEntry): void {
    if (entry.timer !== undefined) this.scheduler.clearTimeout(entry.timer);
    entry.timer = undefined;
    this.streams.delete(streamId);
    entry.tunnel.streams.delete(streamId);
  }

  /** Ends a tunnel once: removes it, destroys its streams (D-4), then optionally sends an error frame and closes the peer. */
  private endTunnel(
    state: TunnelState,
    outcome: string,
    notify: { code: RelayErrorCode | null; closeCode: number } | null,
  ): void {
    if (state.closed) return;
    state.closed = true;
    if (state.expiry !== undefined) this.scheduler.clearTimeout(state.expiry);
    state.expiry = undefined;
    if (this.byHostname.get(state.hostname) === state) this.byHostname.delete(state.hostname);
    for (const streamId of [...state.streams]) {
      const entry = this.streams.get(streamId);
      if (entry === undefined) continue;
      this.forgetStream(streamId, entry);
      entry.stream.socket.destroy();
    }
    if (notify !== null) {
      if (notify.code !== null) state.peer.send(errorFrame(notify.code));
      state.peer.close(notify.closeCode, outcome);
    }
    this.log('tunnel_close', { hostname: state.hostname, outcome, tunnels: this.byHostname.size });
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

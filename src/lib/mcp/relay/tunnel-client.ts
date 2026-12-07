/**
 * PAN-5492 W-12 (D-9, D-10, D-11): the machine's tunnel to the overdeck.ai relay.
 *
 * One control socket to `wss://<control host>/v1/tunnel` carries JSON frames. The machine
 * sends `hello` with a relay ticket, then `refresh` with a fresh ticket every 5 minutes;
 * the relay answers `ready`, then sends `open` for each public TCP connection. For each
 * `open` the machine dials `/v1/stream/<streamId>` and hands the resulting duplex (the
 * public client's raw bytes, ClientHello first) to `onStream`.
 *
 * PAN-6240: before each connect the client asks `shared()` whether this machine opts in to the
 * shared address mcp.overdeck.ai; if so, `hello` carries `shared: { label }`. `ready.gateway`
 * says the relay runs that address's gateway (`gatewayAvailable`, false while not online), and
 * `open.via: "gateway"` marks a stream the gateway opened; it reaches `onStream` unchanged.
 *
 * Lifecycle: `connecting` → `online` on `ready`. A dropped socket reconnects with
 * exponential back-off (1 s doubling to 60 s, ±20 % jitter). A fatal ticket refusal, a
 * hostname mismatch, or close 4011 (another dashboard for this device took the hostname)
 * stops the client in `error`. `stop()` clears every timer, closes the control socket
 * and destroys every stream.
 *
 * Every socket event and every `await` checks a generation counter, so events from a
 * replaced socket and answers that arrive after `stop()` change nothing. Every socket has
 * an `error` listener: a relay or a public client can cause errors at will.
 *
 * Ports, not globals (D-10): the caller injects `fetchTicket`, `connect`, `openStream`
 * and `onStream`. No ticket or token ever appears in a status message.
 */
import type { Duplex } from 'node:stream';

import {
  decodeControlFrame,
  MCP_RELAY_PROTOCOL,
  RELAY_CONTROL_HOST,
  RELAY_STREAM_PATH_PREFIX,
  RELAY_TUNNEL_PATH,
  STREAM_OPEN_TIMEOUT_MS,
  TICKET_REFRESH_MS,
  TUNNEL_REPLACED_CLOSE_CODE,
} from '@overdeck/contracts';
import { createWebSocketStream, WebSocket } from 'ws';

import type { McpRelayFailure, McpRelayTicketResult } from '../../account/client.js';

export const PING_INTERVAL_MS = 30_000;
export const REFRESH_RETRY_MS = 30_000;
export const MAX_RELAY_STREAMS = 32;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
/** Longest wait for a control or data socket's TLS and WebSocket opening handshake. */
export const RELAY_HANDSHAKE_TIMEOUT_MS = 10_000;

export type RelayTunnelState = 'off' | 'connecting' | 'online' | 'error';

export interface RelayTunnelStatus {
  state: RelayTunnelState;
  error: { code: string; message: string } | null;
  hostname: string;
  /** PAN-6240 D-23: the last `ready` carried `gateway: true`. False whenever not online. */
  gatewayAvailable: boolean;
}

/** The control socket surface the client uses; `ws`'s `WebSocket` satisfies it. */
export interface RelayControlSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: 'open' | 'pong', listener: () => void): unknown;
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown;
  on(event: 'close', listener: (code: number) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface RelayTunnelDeps {
  /** `wss://<control host>` with no path (`resolveRelayControlUrl`). */
  controlUrl: string;
  /** The configured relay hostname. */
  hostname: string;
  fetchTicket: () => Promise<McpRelayTicketResult>;
  connect: (url: string) => RelayControlSocket;
  /** Resolves an open data socket as a duplex, or rejects within `STREAM_OPEN_TIMEOUT_MS`. */
  openStream: (url: string) => Promise<Duplex>;
  onStream: (stream: Duplex, open: { clientIp: string; via?: 'gateway' }) => void;
  /** PAN-6240: the shared-address declaration for `hello`, or null when this machine does not opt in. Asked once per connect. */
  shared: () => Promise<{ label: string } | null>;
  onStatus?: (status: RelayTunnelStatus) => void;
  /** Jitter source; tests pass `() => 0.5` for exact delays. */
  random?: () => number;
}

/** D-9: a fatal refusal does not change until the operator acts; retrying spends the device's shared rate bucket. */
export function classifyTicketFailure(failure: McpRelayFailure): 'fatal' | 'transient' {
  if (failure.kind === 'unreachable') return 'transient';
  if (failure.kind === 'refused') return failure.status === 429 || failure.status >= 500 ? 'transient' : 'fatal';
  return 'fatal';
}

/** D-13: the status error for a fatal ticket refusal. Never carries the token or a ticket. */
function ticketFailureError(failure: McpRelayFailure): { code: string; message: string } {
  switch (failure.kind) {
    case 'relay_addon_required':
      return { code: 'relay_addon_required', message: failure.message };
    case 'unauthorized':
      return { code: 'unauthorized', message: 'The account service no longer accepts this device. Sign in to overdeck.ai again.' };
    case 'refused':
      return {
        code: `refused:${failure.error}`,
        message: failure.message ?? `The account service refused a relay ticket (HTTP ${failure.status}, ${failure.error}).`,
      };
    case 'unreachable':
      return { code: 'unreachable', message: 'The account service could not be reached.' };
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * D-11: the control URL. `OVERDECK_MCP_RELAY_URL` overrides the default `wss://` relay; it must
 * be `wss:` (or `ws:` for a loopback host) with path `/` and no credentials, query or fragment.
 */
export function resolveRelayControlUrl(env: NodeJS.ProcessEnv): { ok: true; url: string } | { ok: false } {
  const raw = env.OVERDECK_MCP_RELAY_URL?.trim() || `wss://${RELAY_CONTROL_HOST}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false };
  }
  const protocolOk = url.protocol === 'wss:' || (url.protocol === 'ws:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!protocolOk || url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    return { ok: false };
  }
  return { ok: true, url: `${url.protocol}//${url.host}` };
}

/**
 * D-10: the production `connect` and `openStream`, sharing one set of TLS options. The data
 * socket's duplex is created synchronously, so the relay's first message (the public
 * client's ClientHello) is never lost. Both bound their opening handshake; `tls` is for tests.
 */
type RelaySocketOptions = { ca?: string; servername?: string; handshakeTimeoutMs?: number };
export function defaultRelaySocketFactories(tls?: RelaySocketOptions): Pick<RelayTunnelDeps, 'connect' | 'openStream'> {
  const { handshakeTimeoutMs = RELAY_HANDSHAKE_TIMEOUT_MS, ...tlsOptions } = tls ?? {};
  // `ws` bounds the opening handshake only with handshakeTimeout; a stall then ends in 'close' and a reconnect.
  const options = { perMessageDeflate: false, handshakeTimeout: handshakeTimeoutMs, ...tlsOptions };
  return {
    connect: (url) => new WebSocket(url, options),
    openStream: (url) => new Promise<Duplex>((resolve, reject) => {
      const ws = new WebSocket(url, options);
      const stream = createWebSocketStream(ws);
      stream.on('error', () => stream.destroy());
      const fail = (): void => {
        clearTimeout(timer);
        stream.destroy();
        reject(new Error('relay stream did not open'));
      };
      const timer = setTimeout(() => {
        ws.terminate();
        fail();
      }, STREAM_OPEN_TIMEOUT_MS);
      ws.once('open', () => {
        clearTimeout(timer);
        ws.off('close', fail);
        resolve(stream);
      });
      ws.once('close', fail);
    }),
  };
}

function frameText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class RelayTunnelClient {
  private readonly hostname: string;
  private readonly random: () => number;
  private stopped = true;
  private generation = 0;
  private attempt = 0;
  private socket: RelayControlSocket | null = null;
  private relayError: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private readonly streams = new Set<Duplex>();
  /** Data sockets being dialled; they count toward the stream cap. */
  private readonly pendingStreams = new Set<object>();
  private gatewayAvailable = false;
  private current: RelayTunnelStatus;

  constructor(private readonly deps: RelayTunnelDeps) {
    this.hostname = deps.hostname.toLowerCase();
    this.random = deps.random ?? Math.random;
    this.current = { state: 'off', error: null, hostname: this.hostname, gatewayAvailable: false };
  }

  status(): RelayTunnelStatus {
    return { ...this.current, error: this.current.error ? { ...this.current.error } : null };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.teardown();
    this.setStatus('off', null);
  }

  private setStatus(state: RelayTunnelState, error: RelayTunnelStatus['error']): void {
    if (state !== 'online') this.gatewayAvailable = false;
    this.current = { state, error, hostname: this.hostname, gatewayAvailable: this.gatewayAvailable };
    this.deps.onStatus?.(this.status());
  }

  /** Stop for good: timers, the control socket and every stream. */
  private teardown(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000);
      } catch {
        socket.terminate();
      }
    }
    for (const stream of this.streams) stream.destroy();
    this.streams.clear();
    this.pendingStreams.clear();
  }

  private fail(code: string, message: string): void {
    this.teardown();
    this.setStatus('error', { code, message });
  }

  private clearTimers(): void {
    for (const timer of [this.reconnectTimer, this.refreshTimer, this.pingTimer]) if (timer) clearTimeout(timer);
    this.reconnectTimer = this.refreshTimer = this.pingTimer = null;
  }

  private scheduleReconnect(): void {
    this.attempt += 1;
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.attempt - 1));
    const delay = Math.min(BACKOFF_MAX_MS, Math.round(base * (0.8 + 0.4 * this.random())));
    this.setStatus('connecting', null);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private async fetchTicket(): Promise<McpRelayTicketResult> {
    try {
      return await this.deps.fetchTicket();
    } catch {
      return { ok: false, kind: 'unreachable', detail: 'ticket request failed' };
    }
  }

  private async sharedDeclaration(): Promise<{ label: string } | null> {
    try {
      return await this.deps.shared();
    } catch {
      return null;
    }
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.relayError = null;
    this.setStatus('connecting', null);
    const ticket = await this.fetchTicket();
    if (generation !== this.generation || this.stopped) return;
    if (!ticket.ok) {
      if (classifyTicketFailure(ticket) === 'fatal') {
        const error = ticketFailureError(ticket);
        this.fail(error.code, error.message);
      } else {
        this.scheduleReconnect();
      }
      return;
    }
    if (ticket.hostname.toLowerCase() !== this.hostname) {
      this.fail('hostname_mismatch', 'The account service issued a relay ticket for a different hostname than the one configured.');
      return;
    }
    // Resolved before connect, so no await sits between the socket's open and the hello send.
    const shared = await this.sharedDeclaration();
    if (generation !== this.generation || this.stopped) return;
    const hello = {
      type: 'hello',
      v: MCP_RELAY_PROTOCOL,
      ticket: ticket.ticket,
      ...(shared ? { shared: { label: shared.label } } : {}),
    };

    let socket: RelayControlSocket;
    try {
      socket = this.deps.connect(`${this.deps.controlUrl}${RELAY_TUNNEL_PATH}`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    const live = (): boolean => generation === this.generation && !this.stopped;
    let pongSeen = true;

    socket.on('error', () => undefined);
    socket.on('open', () => {
      if (!live()) return;
      socket.send(JSON.stringify(hello));
      this.pingTimer = setInterval(() => {
        if (!live()) return;
        if (!pongSeen) {
          socket.terminate();
          return;
        }
        pongSeen = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }, PING_INTERVAL_MS);
    });
    socket.on('pong', () => { pongSeen = true; });
    socket.on('message', (data, isBinary) => {
      if (!live()) return;
      const frame = isBinary ? null : decodeControlFrame(frameText(data), 'machine');
      if (frame === null) {
        socket.close(1008, 'bad_frame');
        return;
      }
      switch (frame.type) {
        case 'ready':
          if (frame.hostname.toLowerCase() !== this.hostname) {
            this.fail('hostname_mismatch', 'The relay accepted the tunnel for a different hostname than the one configured.');
            return;
          }
          this.attempt = 0;
          this.gatewayAvailable = frame.gateway === true;
          this.setStatus('online', null);
          this.armRefresh(generation, socket, TICKET_REFRESH_MS);
          return;
        case 'open':
          this.openStream(frame.streamId, frame.clientIp, frame.via);
          return;
        case 'error':
          this.relayError = frame.code;
          return;
      }
    });
    socket.on('close', (code) => {
      if (!live()) return;
      this.clearTimers();
      this.socket = null;
      if (code === TUNNEL_REPLACED_CLOSE_CODE || this.relayError === 'replaced') {
        this.fail('replaced', 'Another Overdeck dashboard signed in as this device took over the relay hostname.');
        return;
      }
      this.scheduleReconnect();
    });
  }

  private armRefresh(generation: number, socket: RelayControlSocket, delay: number): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh(generation, socket);
    }, delay);
  }

  private async refresh(generation: number, socket: RelayControlSocket): Promise<void> {
    const ticket = await this.fetchTicket();
    if (generation !== this.generation || this.stopped) return;
    if (!ticket.ok) {
      if (classifyTicketFailure(ticket) === 'fatal') {
        const error = ticketFailureError(ticket);
        this.fail(error.code, error.message);
      } else {
        this.armRefresh(generation, socket, REFRESH_RETRY_MS);
      }
      return;
    }
    if (ticket.hostname.toLowerCase() !== this.hostname) {
      this.fail('hostname_mismatch', 'The account service issued a relay ticket for a different hostname than the one configured.');
      return;
    }
    socket.send(JSON.stringify({ type: 'refresh', ticket: ticket.ticket }));
    this.armRefresh(generation, socket, TICKET_REFRESH_MS);
  }

  /**
   * Dial one data socket. Beyond the cap the frame is ignored; the relay drops that connection.
   * A data socket does not depend on the control socket, so a reconnect keeps it; only stop() ends it.
   */
  private openStream(streamId: string, clientIp: string, via: 'gateway' | undefined): void {
    if (this.streams.size + this.pendingStreams.size >= MAX_RELAY_STREAMS) return;
    const token = {};
    this.pendingStreams.add(token);
    this.deps.openStream(`${this.deps.controlUrl}${RELAY_STREAM_PATH_PREFIX}${streamId}`).then(
      (stream) => {
        // A stream that opens after stop() (which cleared the pending set) is not ours any more.
        if (!this.pendingStreams.delete(token) || this.stopped) {
          stream.destroy();
          return;
        }
        this.streams.add(stream);
        stream.on('error', () => stream.destroy());
        stream.once('close', () => this.streams.delete(stream));
        this.deps.onStream(stream, via === undefined ? { clientIp } : { clientIp, via });
      },
      () => {
        this.pendingStreams.delete(token);
      },
    );
  }
}

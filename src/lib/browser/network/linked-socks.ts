// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/network/tunnels/remote-browser-socks-server.ts @ e11a9dfb860
/**
 * Home's SOCKS servers for linked partitions (PAN-6047 WI-12, §5.6, D-5, D-6, D-7).
 *
 * One SOCKS5 server per (environment, policy class) listens on `127.0.0.1:0`; a linked partition
 * launches with `--proxy-server=socks5://127.0.0.1:<port>` (D-2). Each accepted CONNECT takes a
 * warm tunnel or opens one to the owner's `/ws/browser-tunnel`, sends the destination frame
 * (the agents class sends `browser.agent_access.private_network`, the default class `all`) and maps
 * the owner's answer to a SOCKS reply: ok 0x00, destination_blocked 0x02, dns_failed 0x04,
 * connect_refused 0x05, a link that is not online 0x03, anything else 0x01. Every failure is
 * recorded per `host:port` for 30 s (at most 256 entries) so the tab can say what happened.
 *
 * Warm tunnels (D-6): after the first use a server keeps up to 2 tunnels open in the background,
 * replaced as they are taken and closed after 30 s idle. A server starts on the first `portFor` of
 * its environment and class, and stops 60 s after its last partition is released, or at once when
 * the environment is unlinked.
 *
 * Adaptations from Orca: no client-owner admission (the dashboard's process tree owns Chromium);
 * the upstream is a tunnel WebSocket stream instead of an SSH channel; failures are recorded.
 */
import { createServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { createWebSocketStream, WebSocket } from 'ws';

import { LINK_ACTOR_HEADER } from '../../anywhere/link-actor.js';
import { LinkUnavailableError, openLinkSocket } from '../../anywhere/link-client.js';
import { getLink, linksSnapshot } from '../../anywhere/link-store.js';
import { guardSocket } from '../../connection-guard.js';
import { readBrowserConfig } from '../config.js';
import { linkedFailureMessage, peerUnsupportedMessage, type LinkedFailure, type LinkedFailureCode } from './linked-failures.js';
import { parseSocksRequest, SOCKS_VERSION } from './socks-request.js';
import { BROWSER_TUNNEL_PATH, parseTunnelAnswer, type TunnelPrivateNetwork } from './tunnel-protocol.js';

export type LinkedPolicyClass = 'default' | 'agents';

export const WARM_TUNNELS_MAX = 2;
export const WARM_TUNNEL_IDLE_MS = 30_000;
export const LINKED_FAILURE_TTL_MS = 30_000;
export const LINKED_FAILURES_MAX = 256;
export const SOCKS_SERVER_RELEASE_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** The owner answers within its 10 s connect timeout; this covers the round trip. */
const ANSWER_TIMEOUT_MS = 15_000;
const SOCKS_NO_AUTH = 0;
const SOCKS_CONNECT = 1;
const MAX_HANDSHAKE_BYTES = 2048;
const MAX_PENDING_UPSTREAM_BYTES = 256 * 1024;
const SUCCESS_RESPONSE = new Uint8Array([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);

/** A tunnel that could not carry the connection, with the code the failure is recorded under. */
export class TunnelOpenError extends Error {
  constructor(
    readonly code: LinkedFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'TunnelOpenError';
  }
}

const SOCKS_REPLY: Partial<Record<LinkedFailureCode, number>> = {
  destination_blocked: 0x02,
  dns_failed: 0x04,
  connect_refused: 0x05,
  'machine-offline': 0x03,
  'machine-unreachable': 0x03,
};

export const socksReplyFor = (code: LinkedFailureCode): number => SOCKS_REPLY[code] ?? 0x01;

export interface LinkedSocksDeps {
  /** Opens a tunnel WebSocket the owner accepted; rejects with `TunnelOpenError`. */
  readonly openTunnel: (environmentId: string) => Promise<WebSocket>;
  readonly privateNetwork: (policyClass: LinkedPolicyClass) => TunnelPrivateNetwork;
  readonly label: (environmentId: string) => string;
  readonly now?: () => number;
}

/** Resolves when the owner accepts the upgrade; a 404 is an older Overdeck without tunnels. */
export function awaitTunnelUpgrade(ws: WebSocket, label: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      ws.terminate();
      reject(
        response.statusCode === 404
          ? new TunnelOpenError('peer-unsupported', peerUnsupportedMessage(label))
          : new TunnelOpenError('machine-unreachable', `${label} refused the browser tunnel (HTTP ${response.statusCode ?? 0}).`),
      );
    });
    ws.once('error', (error) => reject(new TunnelOpenError('machine-unreachable', `${label} could not be reached: ${error.message}`)));
  });
}

export interface LinkTunnelOpenerDeps {
  readonly token: (environmentId: string) => Promise<string | null>;
  readonly openSocket: (environmentId: string) => Promise<Duplex>;
  readonly label: (environmentId: string) => string;
  /** The upgrade path; default `/ws/browser-tunnel` (the bridge uses `/ws/browser-bridge`). */
  readonly path?: string;
}

/** Opens a tunnel over a fresh secure channel, as the operator (D-23), like `openForwardSocket`. */
export function createLinkTunnelOpener(deps: LinkTunnelOpenerDeps): (environmentId: string) => Promise<WebSocket> {
  return async (environmentId) => {
    const label = deps.label(environmentId);
    const token = await deps.token(environmentId);
    if (token === null) throw new TunnelOpenError('machine-unreachable', `${label} is no longer linked.`);
    let channel: Duplex;
    try {
      channel = await deps.openSocket(environmentId);
    } catch (error) {
      if (error instanceof LinkUnavailableError) {
        throw new TunnelOpenError(error.code === 'machine-offline' ? 'machine-offline' : 'machine-unreachable', error.message);
      }
      throw new TunnelOpenError('machine-unreachable', `${label} could not be reached: ${String(error)}`);
    }
    const ws = new WebSocket(`ws://link.invalid${deps.path ?? BROWSER_TUNNEL_PATH}`, {
      createConnection: () => channel as unknown as Socket,
      headers: { authorization: `Bearer ${token}`, [LINK_ACTOR_HEADER]: 'operator' },
      perMessageDeflate: false,
    });
    return awaitTunnelUpgrade(ws, label);
  };
}

/** The default opener: the link store's token and `openLinkSocket`. */
export const defaultLinkTunnelOpener = (label: (environmentId: string) => string, path?: string) =>
  createLinkTunnelOpener({
    ...(path === undefined ? {} : { path }),
    token: async (environmentId) => {
      const link = await getLink(environmentId);
      return link && link.revokedAt === null ? link.token : null;
    },
    openSocket: (environmentId) => openLinkSocket(environmentId) as Promise<Duplex>,
    label,
  });

/** Sends the destination and waits for the owner's answer; `ok` gives the byte stream. */
function requestDestination(ws: WebSocket, destination: { host: string; port: number; privateNetwork: TunnelPrivateNetwork }): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new TunnelOpenError('machine-unreachable', 'The linked machine did not answer the browser tunnel.'));
    }, ANSWER_TIMEOUT_MS);
    const onClose = () => {
      clearTimeout(timer);
      reject(new TunnelOpenError('machine-unreachable', 'The browser tunnel closed before it answered.'));
    };
    ws.once('close', onClose);
    ws.once('message', (data, isBinary) => {
      clearTimeout(timer);
      ws.off('close', onClose);
      const answer = isBinary ? null : parseTunnelAnswer(String(data));
      if (answer === null) {
        ws.terminate();
        reject(new TunnelOpenError('connect_failed', 'The linked machine answered the browser tunnel with something else.'));
        return;
      }
      if (!answer.ok) {
        reject(new TunnelOpenError(answer.code, answer.message));
        return;
      }
      // Synchronously: bytes can follow the answer in the same chunk.
      const stream = createWebSocketStream(ws);
      guardSocket(stream); // PAN-7249
      resolve(stream);
    });
    ws.send(JSON.stringify({ v: 1, ...destination }));
  });
}

/** The part of a tunnel WebSocket the warm pool uses. */
export interface PoolTunnel {
  readonly readyState: number;
  close(): void;
  once(event: 'close', listener: () => void): unknown;
}

/**
 * Warm tunnels (D-6): after the first use, up to WARM_TUNNELS_MAX open tunnels wait for the next
 * CONNECT; each closes after WARM_TUNNEL_IDLE_MS unused. A tunnel that fails to open is not kept.
 */
export class WarmTunnelPool<T extends PoolTunnel> {
  private readonly ready: Array<{ readonly tunnel: T; readonly timer: ReturnType<typeof setTimeout> }> = [];
  private opening = 0;
  private used = false;
  private closed = false;

  constructor(private readonly open: () => Promise<T>) {}

  get size(): number {
    return this.ready.length;
  }

  /** A warm open tunnel, or null; marks the pool used, so it refills. */
  take(): T | null {
    this.used = true;
    while (this.ready.length > 0) {
      const entry = this.ready.shift()!;
      clearTimeout(entry.timer);
      if (entry.tunnel.readyState === 1) return entry.tunnel;
    }
    return null;
  }

  refill(): void {
    while (!this.closed && this.used && this.ready.length + this.opening < WARM_TUNNELS_MAX) {
      this.opening += 1;
      this.open().then(
        (tunnel) => {
          this.opening -= 1;
          if (this.closed || this.ready.length >= WARM_TUNNELS_MAX) {
            tunnel.close();
            return;
          }
          const entry = {
            tunnel,
            timer: setTimeout(() => this.drop(entry, true), WARM_TUNNEL_IDLE_MS),
          };
          entry.timer.unref?.();
          tunnel.once('close', () => this.drop(entry, false));
          this.ready.push(entry);
        },
        () => {
          this.opening -= 1;
        },
      );
    }
  }

  close(): void {
    this.closed = true;
    for (const entry of this.ready.splice(0)) {
      clearTimeout(entry.timer);
      entry.tunnel.close();
    }
  }

  private drop(entry: { readonly tunnel: T; readonly timer: ReturnType<typeof setTimeout> }, closeIt: boolean): void {
    const index = this.ready.indexOf(entry);
    if (index < 0) return;
    this.ready.splice(index, 1);
    clearTimeout(entry.timer);
    if (closeIt) entry.tunnel.close();
  }
}

const ACTIVE_SOCKS_PORTS = new Set<number>();

/**
 * The ports home's SOCKS servers listen on. Unauthenticated SOCKS on loopback must never be
 * reached through another machine's tunnel, so the tunnel door refuses them like Overdeck's own.
 */
export function activeLinkedSocksPorts(): ReadonlySet<number> {
  return ACTIVE_SOCKS_PORTS;
}

/** One SOCKS server: an (environment, policy class) pair. */
class LinkedSocksServer {
  private readonly server: Server;
  private readonly clients = new Set<Socket>();
  private listening: Promise<number> | null = null;
  private port: number | null = null;
  private readonly warm: WarmTunnelPool<WebSocket>;

  constructor(
    private readonly environmentId: string,
    private readonly policyClass: LinkedPolicyClass,
    private readonly deps: LinkedSocksDeps,
    private readonly record: (host: string, port: number, code: LinkedFailureCode, ownerMessage: string | undefined) => void,
  ) {
    this.server = createServer((socket) => this.accept(socket));
    this.warm = new WarmTunnelPool(() => this.deps.openTunnel(this.environmentId));
  }

  listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        const address = this.server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('The browser SOCKS server did not bind a TCP address.'));
          return;
        }
        this.port = address.port;
        ACTIVE_SOCKS_PORTS.add(address.port);
        resolve(address.port);
      });
    });
    return this.listening;
  }

  get warmCount(): number {
    return this.warm.size;
  }

  async close(): Promise<void> {
    this.warm.close();
    for (const socket of this.clients) socket.destroy();
    this.clients.clear();
    if (this.port !== null) ACTIVE_SOCKS_PORTS.delete(this.port);
    if (this.server.listening) await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Opens the connection to `target` through a tunnel; rejects with `TunnelOpenError`. */
  async open(target: { readonly host: string; readonly port: number }): Promise<Duplex> {
    const ws = this.warm.take() ?? (await this.deps.openTunnel(this.environmentId));
    this.warm.refill();
    return requestDestination(ws, { host: target.host, port: target.port, privateNetwork: this.deps.privateNetwork(this.policyClass) });
  }

  private accept(socket: Socket): void {
    this.clients.add(socket);
    const forget = () => this.clients.delete(socket);
    socket.once('error', forget);
    socket.once('close', forget);
    this.serveHandshake(socket);
  }

  private serveHandshake(socket: Socket): void {
    let phase: 'greeting' | 'request' | 'opening' | 'connected' | 'closed' = 'greeting';
    let buffered = Buffer.alloc(0);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
    const cleanup = () => {
      phase = 'closed';
      clearTimeout(timeout);
      buffered = Buffer.alloc(0);
      pending = [];
    };
    const finishFailure = (reply: Uint8Array) => {
      if (phase === 'closed') return;
      cleanup();
      socket.pause();
      socket.end(reply, () => socket.destroy());
    };
    const fail = (code: number) => {
      const reply = SUCCESS_RESPONSE.slice();
      reply[1] = code;
      finishFailure(reply);
    };
    const onData = (chunk: Buffer) => {
      if (phase === 'closed' || phase === 'connected') return;
      if (phase === 'opening') {
        if (pendingBytes + chunk.byteLength > MAX_PENDING_UPSTREAM_BYTES) fail(1);
        else {
          pending.push(chunk);
          pendingBytes += chunk.byteLength;
        }
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      if (phase === 'greeting') {
        if (buffered.byteLength > MAX_HANDSHAKE_BYTES) return fail(1);
        if (buffered.byteLength < 2) return;
        const methodCount = buffered[1]!;
        if (buffered.byteLength < 2 + methodCount) return;
        if (buffered[0] !== SOCKS_VERSION || !buffered.subarray(2, 2 + methodCount).includes(SOCKS_NO_AUTH)) {
          return finishFailure(new Uint8Array([SOCKS_VERSION, 0xff]));
        }
        buffered = buffered.subarray(2 + methodCount);
        socket.write(new Uint8Array([SOCKS_VERSION, SOCKS_NO_AUTH]));
        phase = 'request';
      }
      const parsed = parseSocksRequest(buffered);
      if (parsed === undefined) {
        if (buffered.byteLength > MAX_HANDSHAKE_BYTES) fail(1);
        return;
      }
      if (parsed === null) return fail(8);
      if (parsed.command !== SOCKS_CONNECT) return fail(7);
      const rest = buffered.subarray(parsed.consumed);
      buffered = Buffer.alloc(0);
      if (rest.byteLength > 0) {
        pending.push(rest);
        pendingBytes += rest.byteLength;
      }
      phase = 'opening';
      const target = normalizeListenerWildcard(parsed.target);
      this.open(target).then(
        (upstream) => {
          if (phase !== 'opening' || socket.destroyed) {
            upstream.destroy();
            return;
          }
          phase = 'connected';
          clearTimeout(timeout);
          socket.off('data', onData);
          socket.write(SUCCESS_RESPONSE);
          for (const chunk of pending) upstream.write(chunk);
          pending = [];
          socket.pipe(upstream);
          upstream.pipe(socket);
          upstream.once('error', () => socket.destroy());
          upstream.once('close', () => socket.destroy());
          socket.once('close', () => upstream.destroy());
        },
        (error: unknown) => {
          const code: LinkedFailureCode = error instanceof TunnelOpenError ? error.code : 'connect_failed';
          const ownerMessage = error instanceof TunnelOpenError ? error.message : undefined;
          this.record(target.host, target.port, code, ownerMessage);
          fail(socksReplyFor(code));
        },
      );
    };
    socket.on('data', onData);
    socket.once('error', cleanup);
    socket.once('close', cleanup);
  }
}

function normalizeListenerWildcard(target: { readonly host: string; readonly port: number }) {
  if (target.host === '0.0.0.0') return { ...target, host: '127.0.0.1' };
  if (target.host === '::' || target.host === '0:0:0:0:0:0:0:0') return { ...target, host: '::1' };
  return target;
}

const serverKey = (environmentId: string, policyClass: LinkedPolicyClass) => `${environmentId}\u0000${policyClass}`;

export class LinkedSocksServers {
  private readonly servers = new Map<string, LinkedSocksServer>();
  private readonly refs = new Map<string, number>();
  private readonly releaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failures = new Map<string, Map<string, LinkedFailure>>();

  constructor(private readonly deps: LinkedSocksDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The port of the environment's SOCKS server for a policy class; starts it when needed. */
  async portFor(environmentId: string, policyClass: LinkedPolicyClass): Promise<number> {
    const key = serverKey(environmentId, policyClass);
    clearTimeout(this.releaseTimers.get(key));
    this.releaseTimers.delete(key);
    this.refs.set(key, (this.refs.get(key) ?? 0) + 1);
    let server = this.servers.get(key);
    if (!server) {
      server = new LinkedSocksServer(environmentId, policyClass, this.deps, (host, port, code, ownerMessage) =>
        this.recordFailure(environmentId, host, port, code, ownerMessage),
      );
      this.servers.set(key, server);
    }
    return server.listen();
  }

  /** The last partition of the pair closed: stop its server after 60 s unless one opens again. */
  release(environmentId: string, policyClass: LinkedPolicyClass): void {
    const key = serverKey(environmentId, policyClass);
    const count = Math.max(0, (this.refs.get(key) ?? 0) - 1);
    this.refs.set(key, count);
    if (count > 0 || !this.servers.has(key)) return;
    clearTimeout(this.releaseTimers.get(key));
    const timer = setTimeout(() => {
      this.releaseTimers.delete(key);
      if ((this.refs.get(key) ?? 0) > 0) return;
      const server = this.servers.get(key);
      this.servers.delete(key);
      void server?.close();
    }, SOCKS_SERVER_RELEASE_MS);
    timer.unref?.();
    this.releaseTimers.set(key, timer);
  }

  /** The environment was unlinked: stop its servers now and forget its failures. */
  stopEnvironment(environmentId: string): void {
    for (const policyClass of ['default', 'agents'] as const) {
      const key = serverKey(environmentId, policyClass);
      clearTimeout(this.releaseTimers.get(key));
      this.releaseTimers.delete(key);
      this.refs.delete(key);
      const server = this.servers.get(key);
      this.servers.delete(key);
      void server?.close();
    }
    this.failures.delete(environmentId);
  }

  async closeAll(): Promise<void> {
    for (const timer of this.releaseTimers.values()) clearTimeout(timer);
    this.releaseTimers.clear();
    const servers = [...this.servers.values()];
    this.servers.clear();
    this.refs.clear();
    await Promise.all(servers.map((server) => server.close()));
  }

  /** The failure recorded for `host:port` through this environment within the last 30 s, or null. */
  failureFor(environmentId: string, host: string, port: number): LinkedFailure | null {
    const failure = this.failures.get(environmentId)?.get(`${host.toLowerCase()}:${port}`);
    return failure && this.now() - failure.at < LINKED_FAILURE_TTL_MS ? failure : null;
  }

  /** Test seam: the warm tunnels a server holds. */
  warmCount(environmentId: string, policyClass: LinkedPolicyClass): number {
    return this.servers.get(serverKey(environmentId, policyClass))?.warmCount ?? 0;
  }

  private recordFailure(environmentId: string, host: string, port: number, code: LinkedFailureCode, ownerMessage: string | undefined): void {
    let failures = this.failures.get(environmentId);
    if (!failures) {
      failures = new Map();
      this.failures.set(environmentId, failures);
    }
    const now = this.now();
    for (const [key, failure] of failures) if (now - failure.at >= LINKED_FAILURE_TTL_MS) failures.delete(key);
    const key = `${host.toLowerCase()}:${port}`;
    failures.delete(key);
    const label = this.deps.label(environmentId);
    const message =
      code === 'peer-unsupported' || code === 'machine-unreachable'
        ? (ownerMessage ?? linkedFailureMessage(code, { label, host, port }))
        : linkedFailureMessage(code, { label, host, port, ...(ownerMessage === undefined ? {} : { ownerMessage }) });
    failures.set(key, { code, message, at: now });
    while (failures.size > LINKED_FAILURES_MAX) failures.delete(failures.keys().next().value!);
  }
}

let shared: LinkedSocksServers | null = null;

/** The server's one set of SOCKS servers, with the link store and `browser.agent_access.private_network`. */
export function sharedLinkedSocksServers(): LinkedSocksServers {
  const label = (environmentId: string) =>
    linksSnapshot().find((link) => link.environmentId === environmentId)?.label ?? environmentId;
  shared ??= new LinkedSocksServers({
    openTunnel: defaultLinkTunnelOpener(label),
    privateNetwork: (policyClass) => (policyClass === 'agents' ? readBrowserConfig().agentAccess.privateNetwork : 'all'),
    label,
  });
  return shared;
}

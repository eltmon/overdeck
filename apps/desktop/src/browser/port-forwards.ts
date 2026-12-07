// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/LoopbackTunnel.ts @ 1773b175cbc
/**
 * PAN-6050 WI-19 (P14 D-13, T3-39): forwarded ports. In remote mode the desktop forwards a port
 * of the remote machine to the same local port (or an ephemeral one when that is taken, 8
 * attempts), so any client on this computer, a system browser included, reaches the remote
 * machine's `localhost:<port>` through the preview tunnel door. Each forward serves at most 64
 * connections at once (a page hammering the port can't queue tunnels); a connection of another
 * OS user is refused (socket-owner.ts).
 *
 * Forwarding a machine that shares this computer's loopback would loop through the tunnel, so
 * `sharesLoopback` first tunnels a nonce to a local probe: if it arrives, the forward is refused
 * with "This machine shares your computer's localhost; open the page directly."
 *
 * Adapted from t3code: plain Node servers instead of Effect sockets; the forward id is
 * `<environmentId>:<remotePort>`.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

import { dialTunnel, pipeBoth, TunnelRefusedError, type TunnelRemote } from "./loopback-tunnel.js";

export const MAX_FORWARD_CONNECTIONS = 64;
const EPHEMERAL_BIND_ATTEMPTS = 8;
const PROBE_TIMEOUT_MS = 3_000;

export const SAME_MACHINE_MESSAGE = "This machine shares your computer's localhost; open the page directly.";
export const FORWARD_UNAVAILABLE_MESSAGE = "The remote machine could not be reached through the preview tunnel.";

export interface PortForward {
  /** `<environmentId>:<remotePort>`. */
  readonly id: string;
  readonly environmentId: string;
  readonly remotePort: number;
  readonly localPort: number;
}

export class PortForwardError extends Error {
  constructor(
    readonly code: "same_machine" | "unavailable" | "bind_failed",
    message: string,
  ) {
    super(message);
    this.name = "PortForwardError";
  }
}

export interface PortForwardsDeps {
  /** The remote dashboard and its environment, or null in local mode. */
  readonly remote: () => (TunnelRemote & { readonly environmentId: string }) | null;
  readonly isOwnConnection: (socket: Socket) => Promise<boolean>;
  readonly dial?: (remote: TunnelRemote, host: string, port: number) => Promise<Duplex>;
  /** Whether the remote machine's loopback is this computer's; default: the nonce probe. */
  readonly sharesLoopback?: (remote: TunnelRemote) => Promise<boolean>;
  /** Binds a listener; default 127.0.0.1. */
  readonly bind?: (port: number, onConnection: (socket: Socket) => void) => Promise<Server>;
  /** Whether a host already answers `localhost:<port>` over IPv6 here. */
  readonly servedOverIpv6?: (port: number) => Promise<boolean>;
}

const bind127 = (port: number, onConnection: (socket: Socket) => void) =>
  new Promise<Server>((resolve, reject) => {
    const server = createServer(onConnection);
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });

/** True when nothing here listens on `host:port` (a test bind succeeds). */
export const canListenOn = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });

// `localhost` also names ::1, and a server here on ::1 does not collide with the forward's
// 127.0.0.1 bind, so it would keep answering `localhost` in place of the forward.
const defaultServedOverIpv6 = async (port: number) => !(await canListenOn(port, "::1"));

/**
 * True only when the nonce reaches this machine's probe; false when the remote machine was
 * reached and nothing listens on the probe port there. Anything else is unknown (throws).
 */
export async function probeSharesLoopback(remote: TunnelRemote, dial: (remote: TunnelRemote, host: string, port: number) => Promise<Duplex> = dialTunnel): Promise<boolean> {
  const nonce = Buffer.from(randomUUID());
  let arrived: () => void = () => undefined;
  const reached = new Promise<true>((resolve) => {
    arrived = () => resolve(true);
  });
  const probe = await bind127(0, (socket) => {
    let received = Buffer.alloc(0);
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= nonce.length) {
        if (received.subarray(0, nonce.length).equals(nonce)) arrived();
        socket.destroy();
      }
    });
  });
  const port = (probe.address() as { port: number }).port;
  try {
    let destination: Duplex;
    try {
      destination = await dial(remote, "127.0.0.1", port);
    } catch (error) {
      if (error instanceof TunnelRefusedError && error.code === "connect_refused") return false;
      throw new PortForwardError("unavailable", FORWARD_UNAVAILABLE_MESSAGE);
    }
    destination.on("error", () => undefined);
    destination.write(nonce);
    // An answer or a close means a service on another machine took the connection.
    const other = new Promise<false>((resolve) => {
      destination.once("data", () => resolve(false));
      destination.once("close", () => resolve(false));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
    });
    const answer = await Promise.race([reached, other, timeout]);
    clearTimeout(timer);
    destination.destroy();
    if (answer === null) throw new PortForwardError("unavailable", FORWARD_UNAVAILABLE_MESSAGE);
    return answer;
  } finally {
    probe.close();
  }
}

export interface PortForwards {
  readonly forward: (remotePort: number) => Promise<PortForward>;
  readonly stop: (id: string) => void;
  readonly list: () => readonly PortForward[];
  readonly subscribe: (listener: (forwards: readonly PortForward[]) => void) => () => void;
  /** Open connections per forward id (for tests and diagnostics). */
  readonly connections: (id: string) => number;
}

export function createPortForwards(deps: PortForwardsDeps): PortForwards {
  const dial = deps.dial ?? dialTunnel;
  const bind = deps.bind ?? bind127;
  const servedOverIpv6 = deps.servedOverIpv6 ?? defaultServedOverIpv6;
  const shares = deps.sharesLoopback ?? ((remote: TunnelRemote) => probeSharesLoopback(remote, dial));
  const forwards = new Map<string, { readonly forward: PortForward; readonly server: Server; readonly sockets: Set<Socket> }>();
  const listeners = new Set<(forwards: readonly PortForward[]) => void>();
  const list = () => [...forwards.values()].map((entry) => entry.forward);
  /** Stops the forwards made for another machine (the desktop switched dashboards). */
  const dropOtherMachines = () => {
    const current = deps.remote()?.environmentId ?? null;
    const stale = [...forwards.values()].filter((entry) => entry.forward.environmentId !== current);
    for (const entry of stale) {
      forwards.delete(entry.forward.id);
      entry.server.close();
      for (const socket of entry.sockets) socket.destroy();
    }
    if (stale.length > 0) announce();
  };
  const announce = () => {
    for (const listener of listeners) listener(list());
  };

  const serveConnection = (sockets: Set<Socket>, environmentId: string, remotePort: number) => (socket: Socket) => {
    socket.on("error", () => socket.destroy());
    // Closed at once, so a page hammering the port can't queue tunnels.
    if (sockets.size >= MAX_FORWARD_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.pause();
    void (async () => {
      if (!(await deps.isOwnConnection(socket))) return socket.destroy();
      const remote = deps.remote();
      // A forward belongs to the machine it was made for; after a switch it carries nothing.
      if (remote === null || remote.environmentId !== environmentId) return socket.destroy();
      const destination = await dial(remote, "localhost", remotePort);
      pipeBoth(socket, destination);
      socket.resume();
    })().catch(() => socket.destroy());
  };

  const bindForward = async (remotePort: number, onConnection: (socket: Socket) => void): Promise<Server> => {
    if (!(await servedOverIpv6(remotePort))) {
      try {
        return await bind(remotePort, onConnection);
      } catch {
        // Taken here, or privileged: any free port still reaches the remote machine's.
      }
    }
    // Rejected binds stay open until one is kept, so the kernel cannot hand them back.
    const rejected: Server[] = [];
    try {
      for (let attempt = 0; attempt < EPHEMERAL_BIND_ATTEMPTS; attempt++) {
        const server = await bind(0, onConnection);
        if (!(await servedOverIpv6((server.address() as { port: number }).port))) return server;
        rejected.push(server);
      }
    } finally {
      for (const server of rejected) server.close();
    }
    throw new PortForwardError("bind_failed", "Every local port tried is already served over IPv6 on this computer.");
  };

  return {
    forward: async (remotePort) => {
      dropOtherMachines();
      const remote = deps.remote();
      if (remote === null) throw new PortForwardError("unavailable", FORWARD_UNAVAILABLE_MESSAGE);
      const id = `${remote.environmentId}:${remotePort}`;
      const existing = forwards.get(id);
      if (existing) return existing.forward;
      if (await shares(remote)) throw new PortForwardError("same_machine", SAME_MACHINE_MESSAGE);
      const sockets = new Set<Socket>();
      const server = await bindForward(remotePort, serveConnection(sockets, remote.environmentId, remotePort));
      const forward: PortForward = { id, environmentId: remote.environmentId, remotePort, localPort: (server.address() as { port: number }).port };
      forwards.set(id, { forward, server, sockets });
      announce();
      return forward;
    },
    stop: (id) => {
      const entry = forwards.get(id);
      if (!entry) return;
      forwards.delete(id);
      // Closing the listener and its sockets ends the connections it carries.
      entry.server.close();
      for (const socket of entry.sockets) socket.destroy();
      announce();
    },
    list: () => {
      dropOtherMachines();
      return list();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connections: (id) => forwards.get(id)?.sockets.size ?? 0,
  };
}

// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/LoopbackTunnel.ts @ 1773b175cbc
/**
 * PAN-6050 WI-18 (P14 D-13, T3-38): renders the remote machine's localhost pages on this
 * computer. A desktop in remote mode routes a memory-only partition's loopback traffic to a
 * SOCKS5 listener here; each CONNECT rides one WebSocket to the remote dashboard's
 * `/ws/browser-desktop-tunnel` door (`Authorization: Bearer <device token>`, the dashboard's
 * own `Origin`). The page keeps its `localhost` origin.
 *
 * The listener answers SOCKS5 no-auth CONNECT for loopback targets only (`localhost`,
 * `*.localhost`, loopback IPs); anything else gets reply 0x02 and opens no tunnel. A client of
 * another OS user is refused before its request (socket-owner.ts). It never falls back to a
 * direct local connection. The door's first answer frame says whether the destination was
 * reached; its upgrade refusal (403 `tunnel_disabled`, ...) is kept for the preview window.
 *
 * Adapted from t3code: plain Node sockets and `ws` instead of Effect sockets; the tunnel URL
 * and credential come from desktop main's remote dashboard, not a renderer access request;
 * frames are P11's (`{ v: 1, host, port, privateNetwork: "loopback" }`, then `{ ok }`).
 */
import { isIP, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

import WebSocket, { createWebSocketStream } from "ws";

import { BROWSER_DESKTOP_TUNNEL_PATH } from "@overdeck/contracts";

const CONNECT_TIMEOUT_MS = 10_000;

const REPLY_SUCCEEDED = 0;
const REPLY_FAILURE = 1;
const REPLY_NOT_ALLOWED = 2;
const REPLY_COMMAND_NOT_SUPPORTED = 7;
const REPLY_ADDRESS_NOT_SUPPORTED = 8;

export const socksReply = (code: number) => Uint8Array.of(5, code, 0, 1, 0, 0, 0, 0, 0, 0);

const isLoopbackIp = (ip: string): boolean => {
  const kind = isIP(ip);
  if (kind === 4) return ip.startsWith("127.");
  if (kind === 6) return ip === "::1" || /^0*:0*:0*:0*:0*:0*:0*:0*1$/.test(ip) || /^::ffff:127\./i.test(ip);
  return false;
};

// Chromium names the host as typed, so IP literals also arrive as domain names, and a fully
// qualified `localhost.` keeps its trailing dot.
export const isLoopbackName = (typed: string): boolean => {
  const name = typed.replace(/\.$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name.endsWith(".localhost") || isLoopbackIp(name);
};

/** The host the door accepts for a loopback target: `127.0.0.1`, `::1` or `localhost`. */
export const doorHost = (typed: string): string => {
  const name = typed.replace(/\.$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(name) === 4) return "127.0.0.1";
  if (isIP(name) === 6) return "::1";
  return "localhost";
};

export type SocksRequest = { readonly host: string; readonly port: number } | { readonly refusal: number };

/** Undefined until the whole CONNECT request has arrived. */
export function parseConnect(data: Buffer): SocksRequest | undefined {
  if (data.length < 5) return undefined;
  const addressType = data[3];
  const hostLength = addressType === 1 ? 4 : addressType === 4 ? 16 : addressType === 3 ? 1 + data[4]! : -1;
  if (hostLength < 0) return { refusal: REPLY_ADDRESS_NOT_SUPPORTED };
  if (data.length < 4 + hostLength + 2) return undefined;
  if (data[0] !== 5 || data[1] !== 1) return { refusal: REPLY_COMMAND_NOT_SUPPORTED };
  const raw = data.subarray(4, 4 + hostLength);
  const host =
    addressType === 1
      ? [...raw].join(".")
      : addressType === 4
        ? new URL(`http://[${(raw.toString("hex").match(/.{4}/g) ?? []).join(":")}]`).hostname.replace(/^\[|\]$/g, "")
        : raw.subarray(1).toString("latin1").toLowerCase();
  const port = data.readUInt16BE(4 + hostLength);
  return isLoopbackName(host) ? { host, port } : { refusal: REPLY_NOT_ALLOWED };
}

/** Where the door is and the credential that opens it (desktop main's remote dashboard). */
export interface TunnelRemote {
  readonly baseUrl: string;
  readonly token: string;
}

/** Why the door refused: its JSON error code (`tunnel_disabled`, `person_only`, ...) or `unreachable`. */
export class TunnelRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TunnelRefusedError";
  }
}

export const doorUrl = (baseUrl: string): string => {
  const url = new URL(BROWSER_DESKTOP_TUNNEL_PATH, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

export type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocket;

const defaultWebSocket: WebSocketFactory = (url, headers) => new WebSocket(url, { headers, handshakeTimeout: CONNECT_TIMEOUT_MS });

/** Opens the door: resolves once the upgrade succeeded, or rejects with the door's refusal. */
function openDoor(remote: TunnelRemote, factory: WebSocketFactory): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const origin = new URL(remote.baseUrl).origin;
    const ws = factory(doorUrl(remote.baseUrl), { Authorization: `Bearer ${remote.token}`, Origin: origin });
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_request, response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      response.on("end", () => {
        let code = `http_${response.statusCode ?? 0}`;
        let message = `The remote machine refused the preview tunnel (${response.statusCode ?? "no status"}).`;
        try {
          // The door answers `{ error: <sentence>, code: <code> }` (ws-forward.ts rejectUpgradeJson).
          const parsed = JSON.parse(body) as { error?: unknown; code?: unknown; message?: unknown };
          if (typeof parsed.code === "string") code = parsed.code;
          if (typeof parsed.error === "string") message = parsed.error;
          else if (typeof parsed.message === "string") message = parsed.message;
        } catch {
          // Not JSON: keep the status.
        }
        ws.terminate();
        reject(new TunnelRefusedError(code, message));
      });
    });
    ws.once("error", (error) => reject(new TunnelRefusedError("unreachable", error.message)));
  });
}

/** Checks the door without naming a destination; the preview window shows its refusal. */
export async function probeDoor(remote: TunnelRemote, factory: WebSocketFactory = defaultWebSocket): Promise<void> {
  const ws = await openDoor(remote, factory);
  ws.close(1000);
}

/** One tunnelled connection to the remote machine's loopback `host:port`, as a byte stream. */
export async function dialTunnel(remote: TunnelRemote, host: string, port: number, factory: WebSocketFactory = defaultWebSocket): Promise<Duplex> {
  const ws = await openDoor(remote, factory);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new TunnelRefusedError("connect_failed", "The remote machine did not answer the tunnel in time."));
    }, CONNECT_TIMEOUT_MS);
    ws.once("message", (data, isBinary) => {
      clearTimeout(timer);
      let answer: { ok?: unknown; code?: unknown; message?: unknown } = {};
      try {
        answer = isBinary ? {} : (JSON.parse(String(data)) as typeof answer);
      } catch {
        answer = {};
      }
      if (answer.ok === true) {
        resolve(createWebSocketStream(ws));
        return;
      }
      ws.close(1000);
      reject(new TunnelRefusedError(typeof answer.code === "string" ? answer.code : "bad_answer", typeof answer.message === "string" ? answer.message : "The tunnel failed."));
    });
    ws.once("close", () => {
      clearTimeout(timer);
      reject(new TunnelRefusedError("closed", "The remote machine closed the tunnel."));
    });
    ws.send(JSON.stringify({ v: 1, host: doorHost(host), port, privateNetwork: "loopback" }));
  });
}

/** Pipes the two streams; either end closing closes both. */
export function pipeBoth(a: Duplex, b: Duplex): void {
  const closeBoth = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", closeBoth).on("close", closeBoth);
  b.on("error", closeBoth).on("close", closeBoth);
  a.pipe(b);
  b.pipe(a);
}

/** Answers the greeting and reads the CONNECT; null when the client offers no usable auth. */
function readSocksRequest(socket: Socket): Promise<{ request: SocksRequest | null; rest: Buffer }> {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    let greeted = false;
    const done = (request: SocksRequest | null) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      resolve({ request, rest: received });
    };
    const onClose = () => done(null);
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (!greeted) {
        const methods = received[1];
        if (methods === undefined || received.length < 2 + methods) return;
        if (received[0] !== 5 || !received.subarray(2, 2 + methods).includes(0)) {
          socket.end(Uint8Array.of(5, 0xff));
          done(null);
          return;
        }
        socket.write(Uint8Array.of(5, 0));
        received = received.subarray(2 + methods);
        greeted = true;
      }
      const request = parseConnect(received);
      if (request === undefined) return;
      const header = "refusal" in request ? received.length : 4 + (received[3] === 1 ? 4 : received[3] === 4 ? 16 : 1 + received[4]!) + 2;
      received = received.subarray(header);
      done(request);
    };
    socket.on("data", onData);
    socket.once("close", onClose);
  });
}

export interface LoopbackTunnelDeps {
  /** The remote dashboard, or null in local mode (every CONNECT then fails). */
  readonly remote: () => TunnelRemote | null;
  /** socket-owner.ts's check, bound to this platform and user. */
  readonly isOwnConnection: (socket: Socket) => Promise<boolean>;
  readonly dial?: (remote: TunnelRemote, host: string, port: number) => Promise<Duplex>;
  /** The door refused (403 `tunnel_disabled`, ...): the preview window shows why. */
  readonly onRefused?: (error: TunnelRefusedError) => void;
}

/** Serves one SOCKS connection; never falls back to a direct local connection. */
export async function serveSocks(socket: Socket, deps: LoopbackTunnelDeps): Promise<void> {
  socket.on("error", () => socket.destroy());
  // "No acceptable methods": the only refusal a client gets before its request.
  if (!(await deps.isOwnConnection(socket))) {
    socket.end(Uint8Array.of(5, 0xff));
    return;
  }
  const { request, rest } = await readSocksRequest(socket);
  if (request === null) return;
  if ("refusal" in request) {
    socket.end(socksReply(request.refusal));
    return;
  }
  const remote = deps.remote();
  if (remote === null) {
    socket.end(socksReply(REPLY_FAILURE));
    return;
  }
  let destination: Duplex;
  try {
    destination = await (deps.dial ?? dialTunnel)(remote, request.host, request.port);
  } catch (error) {
    if (error instanceof TunnelRefusedError) deps.onRefused?.(error);
    socket.end(socksReply(REPLY_FAILURE));
    return;
  }
  socket.write(socksReply(REPLY_SUCCEEDED));
  if (rest.length > 0) destination.write(rest);
  pipeBoth(socket, destination);
}

/** A SOCKS listener on 127.0.0.1 (ephemeral port), for the life of the app. */
export async function listenSocks(deps: LoopbackTunnelDeps): Promise<{ readonly port: number; readonly server: Server }> {
  const server = createServer((socket) => void serveSocks(socket, deps).catch(() => socket.destroy()));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { port: (server.address() as { port: number }).port, server };
}

// `*://` matches only http and https, so WebSocket schemes are listed separately.
export const UNSPECIFIED_ADDRESS_URLS = ["http", "https", "ws", "wss"].flatMap((scheme) => [`${scheme}://0.0.0.0/*`, `${scheme}://[::]/*`]);

/** The session parts routing needs. */
export interface RoutedSession {
  setProxy(config: { mode?: string; proxyRules?: string; proxyBypassRules?: string }): Promise<void>;
  readonly webRequest: {
    onBeforeRequest(filter: { urls: string[] }, listener: (details: { url: string }, callback: (response: { cancel?: boolean; redirectURL?: string }) => void) => void): void;
  };
  closeAllConnections(): Promise<void>;
}

/**
 * Routes the session's loopback traffic through the SOCKS listener. Chromium never asks a PAC
 * script about loopback hosts, so the split is done here: `*` sends everything direct, and the
 * later `<-loopback>` takes loopback back out of that bypass, along with link-local, which the
 * CIDRs return. The unspecified address (`0.0.0.0`, `[::]`) would reach this machine, so it
 * is redirected to `localhost`.
 */
export async function routeSession(session: RoutedSession, socksPort: number): Promise<void> {
  await session.setProxy({ mode: "fixed_servers", proxyRules: `socks5://127.0.0.1:${socksPort}`, proxyBypassRules: "*,<-loopback>,169.254.0.0/16,fe80::/10" });
  session.webRequest.onBeforeRequest({ urls: UNSPECIFIED_ADDRESS_URLS }, (details, callback) => {
    const url = new URL(details.url);
    // A WebSocket handshake can't be redirected.
    if (url.protocol === "ws:" || url.protocol === "wss:") return callback({ cancel: true });
    url.hostname = "localhost";
    callback({ redirectURL: url.toString() });
  });
  await session.closeAllConnections();
}

/** The memory-only partition of one remote machine's tunnelled pages. */
export const tunnelPartitionName = (environmentId: string) => `overdeck-browser-tunnel-${environmentId}`;

/** Whether a URL is one Open on this computer applies to (a loopback http(s) page). */
export function isLoopbackPageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && (isLoopbackName(parsed.hostname) || parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]");
  } catch {
    return false;
  }
}

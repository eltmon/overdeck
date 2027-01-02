/**
 * WebSocket remote control of a linked conversation (PAN-4650 WI-7, D-4650-5).
 *
 * The viewing server answers upgrades on `/ws/linked/<environmentId>/rpc` and
 * `/ws/linked/<environmentId>/terminal` itself. It authorizes the browser
 * locally (`admin`), opens a secure channel to the link, and writes the
 * owner's upgrade request for `/ws/rpc` or `/ws/terminal?<query>` with the
 * link token, the `operator` actor stamp and no `Origin`. When the owner
 * answers 101 the response head goes back to the browser and bytes are piped
 * both ways; the WebSocket handshake key passes through, so the browser
 * validates the owner's accept header end to end. Either side ending closes
 * both. A failed upgrade answers with the cause's status: 401/403 local
 * auth, 503 link unavailable, or the owner's own non-101 status.
 *
 * PAN-8546: a browser cannot read the status of a failed handshake, so when
 * the owner refuses `/terminal` with 403 the browser's handshake is completed
 * and closed with 4403 and the owner's reason; the terminal shows it and stops.
 *
 * PAN-4887: a paired phone reaches its own paired machine only through its
 * channel, so `/rpc` admits it there with `WS_LINKED_RPC_PHONE_SCOPE`, and
 * writes its scopes (minus `admin`) as the owner's `x-overdeck-link-ceiling`.
 * Every other channel caller, and `/terminal` over any channel, still gets
 * `CHAINED_HOP_REFUSAL` (no chained hops, PAN-4651 D-4651-17).
 *
 * The owner's restricted RPC group (PAN-4645 D-4645-14) and terminal scope
 * decide what the link may do; this module adds no permissions beyond the
 * phone's own ceiling.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { WebSocketServer } from 'ws';

import type { AccessTokenScope } from '../../lib/access-tokens.js';
import { LINK_ACTOR_HEADER, LINK_CEILING_HEADER } from '../../lib/anywhere/link-actor.js';
import { LinkUnavailableError, openLinkSocket } from '../../lib/anywhere/link-client.js';
import { getLink, type MachineLink } from '../../lib/anywhere/link-store.js';
import { guardSocket } from '../../lib/connection-guard.js';
import type { ChannelMarker } from './channel-peer.js';
import { WS_LINKED_RPC_PHONE_SCOPE } from './route-scopes.js';
import { credentialScopes } from './routes/dashboard-auth.js';
import { onUpgrade, requestPathname } from './upgrade-dispatcher.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, type UpgradeAuthResult } from './ws-auth.js';
import { closeTerminal, TERMINAL_REFUSED_CLOSE_CODE } from './ws-terminal-close.js';

const LINKED_PATH = /^\/ws\/linked\/([^/]+)\/(rpc|terminal)$/;
/** Longest wait for the owner's upgrade answer. */
export const LINKED_UPGRADE_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_HEAD_BYTES = 16 * 1024;
/** Browser handshake headers the owner needs to answer the same handshake. */
const PASSED_HEADERS = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions'];
/** PAN-4651 D-4651-17: a request that arrived through a secure channel never reaches a third machine. */
const CHAINED_HOP_REFUSAL = 'Forbidden: a linked machine cannot reach a third machine';

export interface LinkedWebSocketDeps {
  openLinkSocket: (environmentId: string) => Promise<Duplex>;
  getLink: (idOrEnvOrLabel: string) => Promise<MachineLink | null>;
  authorize: (request: IncomingMessage, channel: ChannelMarker | null, requiredScope: AccessTokenScope) => UpgradeAuthResult;
  channelOf: (request: IncomingMessage) => ChannelMarker | null;
  timeoutMs: number;
}

const defaultDeps: LinkedWebSocketDeps = {
  openLinkSocket: (environmentId) => openLinkSocket(environmentId),
  getLink,
  authorize: (request, channel, requiredScope) => authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', requiredScope, channel),
  channelOf: channelOfIncoming,
  timeoutMs: LINKED_UPGRADE_TIMEOUT_MS,
};

/** The owner's upgrade request: same handshake, link token, operator stamp, no Origin; a non-empty `ceiling` adds `x-overdeck-link-ceiling` (PAN-4887). */
export function ownerUpgradeRequest(request: IncomingMessage, kind: 'rpc' | 'terminal', token: string, ceiling: readonly AccessTokenScope[] | null = null): string {
  const query = new URL(request.url ?? '', 'http://localhost').search;
  const lines = [
    `GET /ws/${kind}${query} HTTP/1.1`,
    'Host: link.invalid',
    'Connection: Upgrade',
    'Upgrade: websocket',
    `Authorization: Bearer ${token}`,
    `${LINK_ACTOR_HEADER}: operator`,
    ...(ceiling && ceiling.length > 0 ? [`${LINK_CEILING_HEADER}: ${ceiling.join(',')}`] : []),
  ];
  for (const name of PASSED_HEADERS) {
    const value = request.headers[name];
    if (typeof value === 'string') lines.push(`${name}: ${value}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** Read the owner's response head; resolves with its status, the head bytes and any bytes after it. */
function readResponseHead(owner: Duplex, timeoutMs: number): Promise<{ status: number; reason: string; head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error('the owner did not answer the upgrade in time')), timeoutMs);
    timer.unref?.();
    const finish = (error: Error | null, value?: { status: number; reason: string; head: Buffer; rest: Buffer }) => {
      clearTimeout(timer);
      owner.off('data', onData);
      owner.off('error', onError);
      owner.off('close', onClose);
      if (error) reject(error);
      else resolve(value!);
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffered.length > MAX_RESPONSE_HEAD_BYTES) finish(new Error('the owner sent an oversized response head'));
        return;
      }
      const head = buffered.subarray(0, end + 4);
      const match = /^HTTP\/1\.1 (\d{3}) ?([^\r\n]*)/.exec(head.toString('latin1'));
      if (!match) return finish(new Error('the owner sent an invalid response head'));
      owner.pause();
      finish(null, { status: Number(match[1]), reason: match[2] || 'Upgrade refused', head, rest: buffered.subarray(end + 4) });
    };
    const onError = (error: Error) => finish(error);
    const onClose = () => finish(new Error('the owner closed the channel before answering'));
    owner.on('data', onData);
    owner.on('error', onError);
    owner.on('close', onClose);
  });
}

const refusedTerminals = new WebSocketServer({ noServer: true });

/** Give the browser the owner's refusal as a close it can read. The browser has passed the local check. */
function closeRefusedTerminal(request: IncomingMessage, socket: Socket, head: Buffer, reason: string): void {
  refusedTerminals.handleUpgrade(request, socket, head, (ws) => {
    guardSocket(ws);
    const session = new URL(request.url ?? '', 'http://localhost').searchParams.get('session') ?? '(no session)';
    // A close reason holds at most 123 bytes.
    let fitted = reason;
    while (Buffer.byteLength(fitted) > 123) fitted = fitted.slice(0, -1);
    closeTerminal(ws, session, TERMINAL_REFUSED_CLOSE_CODE, fitted);
  });
}

/** Pipe two sockets both ways; either ending or failing closes both. */
function joinSockets(client: Duplex, owner: Duplex): void {
  const closeBoth = () => {
    client.destroy();
    owner.destroy();
  };
  client.on('close', closeBoth);
  owner.on('close', closeBoth);
  client.on('error', closeBoth);
  owner.on('error', closeBoth);
  client.pipe(owner);
  owner.pipe(client);
  owner.resume();
}

async function relayUpgrade(
  request: IncomingMessage,
  socket: Socket,
  head: Buffer,
  match: RegExpExecArray,
  deps: LinkedWebSocketDeps,
): Promise<void> {
  const channel = deps.channelOf(request);
  const kind = match[2] as 'rpc' | 'terminal';
  let ceiling: readonly AccessTokenScope[] | null = null;
  if (channel === null) {
    const auth = deps.authorize(request, null, 'admin');
    if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.message);
  } else {
    // PAN-4887: only /rpc admits a channel caller, and only a paired phone's own channel.
    if (kind !== 'rpc') return rejectUpgrade(socket, 403, CHAINED_HOP_REFUSAL);
    const auth = deps.authorize(request, channel, WS_LINKED_RPC_PHONE_SCOPE);
    if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.message);
    if (auth.credential.kind !== 'phone') return rejectUpgrade(socket, 403, CHAINED_HOP_REFUSAL);
    ceiling = credentialScopes(auth.credential).filter((scope): scope is AccessTokenScope => scope !== 'admin') as AccessTokenScope[];
    if (ceiling.length === 0) return rejectUpgrade(socket, 403, 'Forbidden: this phone has no scopes it can use on a linked machine');
  }
  const link = await deps.getLink(decodeURIComponent(match[1]!));
  if (!link || link.revokedAt !== null) return rejectUpgrade(socket, 503, 'Service Unavailable: no such machine link');
  let owner: Duplex;
  try {
    owner = await deps.openLinkSocket(link.environmentId);
  } catch (error) {
    const reason = error instanceof LinkUnavailableError ? error.code : 'machine-unreachable';
    return rejectUpgrade(socket, 503, `Service Unavailable: ${reason}`);
  }
  if (socket.destroyed) {
    owner.destroy();
    return;
  }
  owner.write(ownerUpgradeRequest(request, kind, link.token, ceiling));
  let answer: Awaited<ReturnType<typeof readResponseHead>>;
  try {
    answer = await readResponseHead(owner, deps.timeoutMs);
  } catch (error) {
    owner.destroy();
    return rejectUpgrade(socket, 503, `Service Unavailable: ${(error as Error).message}`);
  }
  if (answer.status !== 101) {
    owner.destroy();
    if (kind === 'terminal' && answer.status === 403) return closeRefusedTerminal(request, socket, head, answer.reason);
    return rejectUpgrade(socket, answer.status, answer.reason);
  }
  socket.write(answer.head);
  if (answer.rest.length > 0) socket.write(answer.rest);
  if (head.length > 0) owner.write(head);
  joinSockets(socket, owner);
}

/** Handle `/ws/linked/<env>/(rpc|terminal)` upgrades on `server`. */
export function setupLinkedWebSocket(server: Server, overrides: Partial<LinkedWebSocketDeps> = {}): void {
  const deps = { ...defaultDeps, ...overrides };

  onUpgrade(server, {
    name: 'setupLinkedWebSocket',
    takes: (request) => LINKED_PATH.test(requestPathname(request)),
    handle: (request, socket, head) => {
      const match = LINKED_PATH.exec(requestPathname(request))!;
      relayUpgrade(request, socket, head, match, deps).catch((error: unknown) => {
        if (!socket.destroyed) rejectUpgrade(socket, 500, `Internal Server Error: ${(error as Error).message}`);
      });
    },
  });
}

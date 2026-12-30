/**
 * A share room (`RoomHost`) on a fake Durable Object context, for unit tests of what a socket gets.
 * Sockets connect through the room's own `/host` and `/join` requests, so tags and attachments are real.
 */
import type { Deps, Env, RoomInitBody } from '../../../services/share/src/env.ts';
import { HDR_HOST_TOKEN_HASH, HDR_IDENTITY } from '../../../services/share/src/env.ts';
import { RoomHost } from '../../../services/share/src/room.ts';

const NOW = 1_800_000_000_000;
const HOST_HASH = 'ab'.repeat(32);

export interface FakeSocket {
  readonly ws: WebSocket;
  /** Every frame the room sent, parsed. */
  readonly sent: unknown[];
  closed: { code: number; reason: string } | null;
  tags: string[];
}

let lastServer: FakeSocket | null = null;

function fakeSocket(): FakeSocket {
  let attachment: unknown = null;
  const socket: FakeSocket = { ws: undefined as unknown as WebSocket, sent: [], closed: null, tags: [] };
  const ws = {
    readyState: 1,
    serializeAttachment: (value: unknown) => { attachment = value; },
    deserializeAttachment: () => attachment,
    send: (text: string) => { socket.sent.push(JSON.parse(text)); },
    close(code: number, reason: string) {
      socket.closed ??= { code, reason };
      this.readyState = 2;
    },
  };
  return Object.assign(socket, { ws: ws as unknown as WebSocket });
}

/** The workerd globals RoomHost uses. Node's Response refuses status 101, so an upgrade answers 200 here. */
export function stubWorkerGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  g['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
  g['WebSocketPair'] = function WebSocketPair() {
    lastServer = fakeSocket();
    return { 0: fakeSocket().ws, 1: lastServer.ws };
  };
  const RealResponse = globalThis.Response;
  if ((RealResponse as { upgrades?: boolean }).upgrades) return;
  g['Response'] = class extends RealResponse {
    static readonly upgrades = true;
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      super(body, init?.status === 101 ? { ...init, status: 200 } : init);
    }
  };
}

export interface FakeRoomOptions {
  relay?: boolean;
  env?: Partial<Env>;
  fetch?: typeof fetch;
}

export async function fakeRoom(options: FakeRoomOptions = {}) {
  const store = new Map<string, unknown>();
  const sockets: FakeSocket[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => { store.set(key, value); },
      deleteAll: async () => { store.clear(); },
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    acceptWebSocket: (ws: WebSocket, tags: string[]) => {
      const socket = lastServer;
      if (!socket || socket.ws !== ws) throw new Error('unknown socket');
      socket.tags = tags;
      sockets.push(socket);
    },
    getWebSockets: (tag?: string) => sockets.filter((s) => s.closed === null && (tag === undefined || s.tags.includes(tag))).map((s) => s.ws),
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: (work: Promise<unknown>) => { pending.push(work); },
  } as unknown as DurableObjectState;
  const env = { ACCOUNT: { deviceStatus: async () => ({ active: true }) }, ...options.env } as unknown as Env;
  const deps: Deps = {
    now: () => NOW,
    fetch: options.fetch ?? (() => Promise.reject(new Error('unexpected outbound fetch'))),
    randomBytes: (n) => new Uint8Array(n),
  };
  const room = new RoomHost(ctx, env, deps);
  const init: RoomInitBody = {
    shortCode: 'BCDFGHJK',
    scope: { kind: 'conversation', conversationId: 'c1' },
    dataOwner: { githubId: 1, login: 'owner', avatarUrl: '' },
    hostTokenHash: HOST_HASH,
    createdAt: NOW,
    ...(options.relay === undefined ? {} : { relay: options.relay }),
  };
  const created = await room.fetch(new Request('https://room/init', { method: 'POST', body: JSON.stringify(init) }));
  if (created.status !== 201) throw new Error(`init answered ${created.status}`);

  const connect = async (path: string, headers: Record<string, string>): Promise<FakeSocket> => {
    await room.fetch(new Request(`https://room${path}`, { headers }));
    const socket = sockets.at(-1);
    if (!socket) throw new Error(`${path} accepted no socket`);
    return socket;
  };
  const viewer = (githubId: number) =>
    connect('/join', { [HDR_IDENTITY]: JSON.stringify({ githubId, login: `v${githubId}`, avatarUrl: '' }) });
  return {
    room,
    host: () => connect('/host', { [HDR_HOST_TOKEN_HASH]: HOST_HASH }),
    /** A viewer in the lobby. */
    viewer,
    async admittedViewer(host: FakeSocket, githubId: number): Promise<FakeSocket> {
      const socket = await viewer(githubId);
      await room.webSocketMessage(host.ws, JSON.stringify({ type: 'admit', githubId }));
      return socket;
    },
    /** Resolves once everything handed to `ctx.waitUntil` is done. */
    async settle(): Promise<void> {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    },
  };
}

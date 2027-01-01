/**
 * PAN-6708 WI-12: ShareManager creates, lists, resumes and refuses prompts for timelapse shares, and
 * maps a share service that refuses timelapse rooms (an older Worker) to share_service_outdated.
 * Fakes follow share-host.test.ts.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { CreateRoomResponse, RoomSnapshot, ServiceToHostFrame, ShareScope } from '@overdeck/contracts';
import type { AccountRecord } from '../../../../lib/account/store.js';
import type { ShareRecord } from '../../../../lib/sharing/share-record.js';
import type { HostHub, PeerHubContext } from '../../sharing/peer-hub.js';
import { ShareManager, type ShareManagerDeps, type ShareSocket } from '../share-host.js';

const BASE = 'https://share.overdeck.ai';
const ACCOUNT: AccountRecord = {
  v: 1,
  baseUrl: 'https://overdeck.ai',
  accessToken: `odd_${'a'.repeat(64)}`,
  deviceId: 'd-1',
  label: 'desk',
  githubLogin: 'owner',
  githubId: 1,
  signedInAt: '2026-11-01T00:00:00.000Z',
};
const TIMELAPSE: ShareScope = { kind: 'timelapse', targetId: 'project:alpha' };
const CONVERSATION: ShareScope = { kind: 'conversation', conversationId: 'conv-a' };
const OWNER = { githubId: 1, login: 'owner', avatarUrl: 'https://avatars.githubusercontent.com/u/1' };
const CODES = ['BCDFGHJK', 'LMNPQRST'];

function snapshot(code: string, scope: ShareScope): RoomSnapshot {
  return { shortCode: code, scope, dataOwner: OWNER, controllerGithubId: 1, hostConnected: true, participants: [], blocked: [] };
}

class FakeSocket extends EventEmitter implements ShareSocket {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: string[] = [];
  constructor(readonly url: string, readonly headers: Record<string, string>) {
    super();
  }
  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }
  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit('open');
  }
  deliver(frame: ServiceToHostFrame): void {
    this.emit('message', Buffer.from(JSON.stringify(frame)), false);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {}
  close(): void {
    this.readyState = WebSocket.CLOSED;
  }
  terminate(): void {
    this.readyState = WebSocket.CLOSED;
  }
}

function fakeHub(ctx: PeerHubContext, contexts: PeerHubContext[]): HostHub {
  contexts.push(ctx);
  return {
    admit: vi.fn(),
    remove: vi.fn(),
    onSnapshot: vi.fn(),
    onSignal: vi.fn(),
    onIceServers: vi.fn(),
    onIceServersUnavailable: vi.fn(),
    draftsView: () => [],
    queueView: () => ({ agentWorking: false, delivering: false, items: [] }),
    sendFromController: vi.fn(() => ({ ok: true as const, position: 1 })),
    controllerGithubId: () => 1,
    isHostAdmitted: () => false,
    appoint: vi.fn(),
    close: vi.fn(),
  };
}

function harness(store: Record<string, ShareRecord> = {}) {
  const sockets: FakeSocket[] = [];
  const contexts: PeerHubContext[] = [];
  let next = 0;
  const createRoom = vi.fn(async (_base: string, _token: string, scope: ShareScope): Promise<{ ok: true; room: CreateRoomResponse }> => {
    const code = CODES[next] as string;
    next += 1;
    return {
      ok: true,
      room: { shortCode: code, hostToken: `odh_${String(next).repeat(64)}`, joinUrl: `${BASE}/s/${code}`, snapshot: snapshot(code, scope) },
    };
  });
  const deps: ShareManagerDeps = {
    readAccount: async () => ACCOUNT,
    readShareUrl: async () => ({ url: BASE }),
    createRoom: createRoom as unknown as ShareManagerDeps['createRoom'],
    deleteRoom: vi.fn(async () => ({ ok: true as const })) as unknown as ShareManagerDeps['deleteRoom'],
    records: {
      read: async () => ({ ...store }),
      put: async (code, record) => {
        store[code] = record;
      },
      remove: async (code) => {
        const had = code in store;
        delete store[code];
        return had;
      },
    },
    openSocket: (url, headers) => {
      const socket = new FakeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    now: () => new Date('2026-11-02T00:00:00.000Z'),
    isBotConversation: () => false,
    prompts: { end: () => undefined, endExcept: () => undefined },
    createHub: (ctx) => fakeHub(ctx, contexts),
  };
  return { manager: new ShareManager(deps), store, sockets, contexts, createRoom };
}

describe('ShareManager timelapse shares (PAN-6708)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a timelapse share: the record, the view and the hub carry the timelapse scope', async () => {
    const h = harness();
    const outcome = await h.manager.create(TIMELAPSE);
    expect(outcome).toMatchObject({ kind: 'created', view: { shortCode: 'BCDFGHJK', scope: TIMELAPSE } });
    expect(h.createRoom).toHaveBeenCalledWith(BASE, ACCOUNT.accessToken, TIMELAPSE);
    expect(h.store.BCDFGHJK).toMatchObject({ scopeKind: 'timelapse', scopeId: 'project:alpha' });
    expect(h.contexts.map((ctx) => ctx.scope)).toEqual([TIMELAPSE]);
    const listed = await h.manager.list();
    expect(listed.map((share) => share.scope)).toEqual([TIMELAPSE]);
  });

  it('returns the live share for a second create of the same target', async () => {
    const h = harness();
    await h.manager.create(TIMELAPSE);
    const socket = h.sockets[0] as FakeSocket;
    socket.open();
    socket.deliver({ type: 'room', snapshot: snapshot('BCDFGHJK', TIMELAPSE) });
    const again = await h.manager.create(TIMELAPSE);
    expect(again).toMatchObject({ kind: 'existing', view: { shortCode: 'BCDFGHJK', scope: TIMELAPSE } });
    expect(h.createRoom).toHaveBeenCalledTimes(1);
  });

  it('keeps a conversation and a timelapse share with the same id text apart', async () => {
    const h = harness();
    await h.manager.create(TIMELAPSE);
    const conversation = await h.manager.create({ kind: 'conversation', conversationId: 'project:alpha' });
    expect(conversation).toMatchObject({ kind: 'created', view: { shortCode: 'LMNPQRST' } });
    expect(h.createRoom).toHaveBeenCalledTimes(2);
  });

  it('answers sendPrompt on a timelapse share with 409 not_supported_for_scope', async () => {
    const h = harness();
    await h.manager.create(TIMELAPSE);
    expect(await h.manager.sendPrompt('BCDFGHJK', { text: 'run it' })).toEqual({ status: 409, body: { error: 'not_supported_for_scope' } });
  });

  it('maps a 400 from the share service to share_service_outdated for a timelapse only', async () => {
    const h = harness();
    h.createRoom.mockResolvedValueOnce({ ok: false, status: 400, error: 'invalid_request' } as never);
    expect(await h.manager.create(TIMELAPSE)).toEqual({
      kind: 'error',
      status: 502,
      body: { error: 'share_service_outdated', message: 'The share service does not accept timelapse shares yet. Try again after it is updated.' },
    });
    h.createRoom.mockResolvedValueOnce({ ok: false, status: 400, error: 'invalid_request' } as never);
    expect(await h.manager.create(CONVERSATION)).toEqual({
      kind: 'error',
      status: 502,
      body: { error: 'share_service_error', message: 'invalid_request' },
    });
  });

  it('resumes a timelapse record with a timelapse hub', async () => {
    const record: ShareRecord = {
      scopeKind: 'timelapse',
      scopeId: 'workspace:ws-1',
      hostToken: `odh_${'7'.repeat(64)}`,
      joinUrl: `${BASE}/s/BCDFGHJK`,
      createdAt: '2026-11-01T00:00:00.000Z',
    };
    const h = harness({ BCDFGHJK: record });
    expect(await h.manager.resume()).toEqual(['BCDFGHJK']);
    expect(h.contexts.map((ctx) => ctx.scope)).toEqual([{ kind: 'timelapse', targetId: 'workspace:ws-1' }]);
  });
});

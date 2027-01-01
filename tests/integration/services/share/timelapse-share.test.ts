/**
 * A timelapse share through the real share Worker on workerd (PRD PAN-6708 WI-14).
 *
 * The Worker bundle, Miniflare construction, account stub and join socket are copied from
 * `peer-hub.test.ts`. A real ShareManager with the real HTTP client and `ws` host socket builds a
 * real PeerHub on werift with timelapse dependencies built inline (inert bridge, queue and
 * terminal, as `timelapse-share.ts` does) and a fake timelapse source that sends a literal packed
 * fixture, so no PAN-6669 build runs. The share URL is the loopback Miniflare Worker, never
 * share.overdeck.ai. The viewer joins through `mf.dispatchFetch` and answers with a werift
 * LoopbackViewer. Every wait resolves on an event or `eventually()`; nothing sleeps.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RTCPeerConnection } from 'werift';
import type { RoomSnapshot, SignalData, TimelapseSharePayload } from '@overdeck/contracts';

import type { AccountRecord } from '../../../../src/lib/account/store.js';
import {
  putShareRecord,
  readShareRecords,
  removeShareRecord,
} from '../../../../src/lib/sharing/share-record.js';
import { createRoom, deleteRoom } from '../../../../src/lib/sharing/share-service.js';
import { defaultOpenSocket, ShareManager } from '../../../../src/dashboard/server/services/share-host.js';
import { PeerHub, type HubPeerConnection } from '../../../../src/dashboard/server/sharing/peer-hub.js';
import { LoopbackViewer } from '../../../../src/dashboard/server/sharing/__tests__/loopback-viewer.js';
import { eventually } from '../../../helpers/eventually.js';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../../../..');
const SERVICE_DIR = join(ROOT, 'services/share');

// miniflare and wrangler are devDependencies of the services/share workspace, not of the root.
const serviceRequire = createRequire(join(SERVICE_DIR, 'package.json'));
type MiniflareModule = typeof import('../../../../services/share/node_modules/miniflare');
const { Miniflare } = serviceRequire('miniflare') as MiniflareModule;
type Miniflare = InstanceType<MiniflareModule['Miniflare']>;

const SLOW = 120_000;
const BASE = 'https://share.test';
const OWNER = { id: 1, login: 'owner' };
const VIEWER_A = { id: 100, login: 'alice' };
const TARGET = 'project:alpha';
const tokenFor = (githubId: number) => 'odd_' + githubId.toString(16).padStart(64, '0');

/** Device tokens the account stub accepts, mapped to the identity it returns. */
const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
const USERS = ${JSON.stringify(
  Object.fromEntries([OWNER, VIEWER_A].map((u) => [tokenFor(u.id), { githubId: u.id, githubLogin: u.login }])),
)};
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    const user = USERS[token];
    if (!user) return { ok: false, error: 'invalid_token' };
    return { ok: true, userId: 'u' + user.githubId, githubId: user.githubId, githubLogin: user.githubLogin, deviceId: 'd' + user.githubId };
  }
}
export default { fetch() { return new Response('account stub'); } };
`;

const ACCOUNT: AccountRecord = {
  v: 1,
  baseUrl: 'https://overdeck.ai',
  accessToken: tokenFor(OWNER.id),
  deviceId: 'd1',
  label: 'host',
  githubLogin: OWNER.login,
  githubId: OWNER.id,
  signedInAt: '2026-11-02T00:00:00.000Z',
};

let tmp = '';
let home = '';
let mf: Miniflare;
let localUrl = '';
const originalHome = process.env.OVERDECK_HOME;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'overdeck-share-timelapse-mf-'));
  home = await mkdtemp(join(tmpdir(), 'overdeck-share-timelapse-home-'));
  process.env.OVERDECK_HOME = home;
  const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
  await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', tmp], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(tmp, 'index.js'), 'utf8');
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'overdeck-share',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
          env: {
            ROOMS: { type: 'durable-object', worker: 'overdeck-share', exportName: 'ShareRoom' },
            ACCOUNT: { type: 'worker', worker: 'account-stub', exportName: 'AccountRpc' },
            PUBLIC_BASE_URL: { type: 'text', value: BASE },
          },
          exports: { ShareRoom: { type: 'durable-object', storage: 'sqlite' } },
        },
      },
      {
        config: {
          name: 'account-stub',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'stub.js', modules: { 'stub.js': { type: 'esm', contents: ACCOUNT_STUB } } },
        },
      },
    ],
  });
  localUrl = String(await mf.ready).replace(/\/$/, '');
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  if (tmp) await rm(tmp, { recursive: true, force: true });
  if (home) await rm(home, { recursive: true, force: true });
}, 60_000);

/** The viewer's join socket: records frames, relays `signal` frames to the loopback viewer and back. */
class JoinSocket {
  readonly frames: Array<Record<string, unknown>> = [];
  closed: { code: number } | null = null;
  private wake: Array<() => void> = [];

  constructor(
    private readonly ws: WebSocket,
    viewer: LoopbackViewer,
  ) {
    ws.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      this.frames.push(frame);
      if (frame.type === 'signal') void viewer.onSignal(frame.data as SignalData);
      this.notify();
    });
    ws.addEventListener('close', (event) => {
      this.closed = { code: event.code };
      this.notify();
    });
    ws.accept();
    viewer.onOutgoingSignal((data) => this.ws.send(JSON.stringify({ type: 'signal', data })));
  }

  private notify(): void {
    const waiting = this.wake;
    this.wake = [];
    for (const resolveWait of waiting) resolveWait();
  }

  async waitFrame(match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    for (;;) {
      const found = this.frames.find(match);
      if (found) return found;
      await new Promise<void>((resolveWait) => this.wake.push(resolveWait));
    }
  }

  async waitClose(): Promise<number> {
    while (this.closed === null) await new Promise<void>((resolveWait) => this.wake.push(resolveWait));
    return this.closed.code;
  }
}

async function joinAsViewer(shortCode: string, viewer: LoopbackViewer): Promise<JoinSocket> {
  const res = (await mf.dispatchFetch(`${BASE}/v1/rooms/${shortCode}/join?v=1`, {
    headers: { Upgrade: 'websocket', Authorization: `Bearer ${tokenFor(VIEWER_A.id)}` },
  })) as unknown as Response & { webSocket: WebSocket | null };
  expect(res.status).toBe(101);
  return new JoinSocket(res.webSocket as WebSocket, viewer);
}

async function snapshotWhere(manager: ShareManager, shortCode: string, match: (s: RoomSnapshot) => boolean): Promise<RoomSnapshot> {
  return eventually(async () => {
    const view = (await manager.list()).find((v) => v.shortCode === shortCode);
    const snapshot = view?.snapshot;
    if (view?.connection !== 'connected' || !snapshot || !match(snapshot)) throw new Error(`waiting: ${JSON.stringify(view)}`);
    return snapshot;
  });
}

/** A small packed timelapse, as a literal: the test never imports the timelapse package. */
const FIXTURE = {
  format: 'overdeck-timelapse-packed',
  schemaVersion: 1,
  paths: ['src/a.ts', 'src/b.ts'],
  authors: ['Ann'],
  commits: [
    [1_767_571_200, 0, 'c1', [0]],
    [1_767_657_600, 0, 'c2', [1]],
  ],
};

describe('timelapse share through the share service on real workerd (PAN-6708)', () => {
  it('creates a timelapse room, sends the data once on timelapse, and refuses a submit', async () => {
    let hub: PeerHub | null = null;
    const timelapseAttach = vi.fn(async (sink: { send(payload: TimelapseSharePayload): void }) => {
      sink.send({ kind: 'data', title: 'Timelapse · Alpha', headSha: 'abcdef1234567', forkT: null, data: FIXTURE });
      return () => undefined;
    });
    const manager = new ShareManager({
      readAccount: async () => ACCOUNT,
      readShareUrl: async () => ({ url: localUrl }),
      createRoom,
      deleteRoom,
      records: { read: readShareRecords, put: putShareRecord, remove: removeShareRecord },
      openSocket: defaultOpenSocket,
      now: () => new Date(),
      isBotConversation: () => false,
      prompts: { end: () => undefined, endExcept: () => undefined },
      createHub: (ctx) => {
        hub = new PeerHub(ctx, {
          createPeerConnection: (config) => new RTCPeerConnection(config) as unknown as HubPeerConnection,
          bridge: { attach: async () => () => undefined, expectAuthor: () => () => undefined, close: () => undefined },
          gate: { admit: async () => 'passed', statuses: () => [] },
          queue: {
            deliver: async () => {
              throw new Error('timelapse shares take no prompts');
            },
            activity: async () => ({ working: false, lastMessageId: null }),
            now: () => Date.now(),
          },
          terminal: {
            attach: async (sink) => {
              sink.send({ kind: 'unavailable', reason: 'terminal_not_found' });
              return () => undefined;
            },
            close: () => undefined,
          },
          timelapse: { attach: timelapseAttach, close: () => undefined },
          streamLabel: async () => 'Timelapse · Alpha',
          now: () => Date.now(),
        });
        return hub;
      },
    });
    const viewer = new LoopbackViewer();

    try {
      expect(localUrl).not.toContain('share.overdeck.ai');
      const created = await manager.create({ kind: 'timelapse', targetId: TARGET });
      expect(created.kind).toBe('created');
      if (created.kind !== 'created') return;
      const { shortCode } = created.view;
      expect(created.view.scope).toEqual({ kind: 'timelapse', targetId: TARGET });
      const snapshot = await snapshotWhere(manager, shortCode, (s) => s.hostConnected);
      expect(snapshot.scope).toEqual({ kind: 'timelapse', targetId: TARGET });

      const join = await joinAsViewer(shortCode, viewer);
      await snapshotWhere(manager, shortCode, (s) => s.participants[0]?.state === 'lobby');
      await manager.command(shortCode, { type: 'admit', githubId: VIEWER_A.id });
      await join.waitFrame((f) => f.type === 'status' && f.status === 'admitted');

      const hello = await viewer.waitFor((channel) => channel === 'control');
      expect(hello.payload).toEqual({
        kind: 'hello',
        hello: { v: 1, scopeKinds: ['conversation', 'timelapse'], scope: { kind: 'timelapse', targetId: TARGET } },
      });

      const data = await viewer.waitFor((channel) => channel === 'timelapse');
      expect(data.streamId).toBe(TARGET);
      expect(data.payload).toEqual({ kind: 'data', title: 'Timelapse · Alpha', headSha: 'abcdef1234567', forkT: null, data: FIXTURE });

      viewer.send('control', { kind: 'submit', clientId: 'c-1', text: 'run the tests' });
      const ack = await viewer.waitFor(
        (channel, envelope) => channel === 'control' && (envelope.payload as { kind?: string }).kind === 'submit-ack',
      );
      expect(ack.payload).toEqual({ kind: 'submit-ack', clientId: 'c-1', status: 'rejected', reason: 'not_contributor' });

      expect(viewer.envelopes.get('timelapse')).toHaveLength(1);
      expect(viewer.envelopes.get('conversation') ?? []).toEqual([]);
      expect(timelapseAttach).toHaveBeenCalledTimes(1);
      expect((hub as PeerHub | null)?.peerCount()).toBe(1);
    } finally {
      manager.stop();
      await viewer.close();
    }
  }, SLOW);
});

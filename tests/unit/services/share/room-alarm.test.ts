/**
 * PAN-5701: the share room's one alarm serves both the host reconnect deadline and the viewer
 * device re-check (RoomHost.rearm), and the alarm sweep closes a revoked viewer even when it sends
 * no frames. Driven against a fake Durable Object context.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Deps, Env, RoomInitBody } from '../../../../services/share/src/env.ts';
import { RoomHost } from '../../../../services/share/src/room.ts';
import { HOST_RECONNECT_WINDOW_MS } from '../../../../services/share/src/room-state.ts';

const T0 = 1_800_000_000_000;
const RECHECK = 10 * 60 * 1000;

interface FakeSocket {
  readyState: number;
  attachment: unknown;
  closed: { code: number; reason: string } | null;
  tags: string[];
  deserializeAttachment(): unknown;
  serializeAttachment(value: unknown): void;
  close(code: number, reason: string): void;
  send(): void;
}

function socket(tags: string[], attachment: unknown, readyState = 1): FakeSocket {
  return {
    readyState,
    attachment,
    closed: null,
    tags,
    deserializeAttachment() { return this.attachment; },
    serializeAttachment(value) { this.attachment = value; },
    close(code, reason) { this.closed = { code, reason }; this.readyState = 2; // CLOSING, as workerd reports right after close()
    },
    send() {},
  };
}

function setup(revoked: string[] = []) {
  let now = T0;
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const sockets: FakeSocket[] = [];
  const statusCalls: string[] = [];
  const ctx = {
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => { store.set(key, value); },
      deleteAll: async () => { store.clear(); },
      setAlarm: async (at: number) => { alarm = at; },
      deleteAlarm: async () => { alarm = null; },
      getAlarm: async () => alarm,
    },
    getWebSockets: (tag?: string) => sockets.filter((s) => tag === undefined || s.tags.includes(tag)),
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const env = {
    ACCOUNT: { deviceStatus: async (deviceId: string) => { statusCalls.push(deviceId); return { active: !revoked.includes(deviceId) }; } },
  } as unknown as Env;
  const deps = { now: () => now, fetch: globalThis.fetch, randomBytes: (n: number) => new Uint8Array(n) } as Deps;
  const host = new RoomHost(ctx, env, deps);
  return {
    host,
    sockets,
    statusCalls,
    alarm: () => alarm,
    advance: (ms: number) => { now += ms; },
    viewer: (githubId: number, extra: Record<string, unknown>, readyState = 1) => {
      const ws = socket(['viewer', `viewer:${githubId}`], { role: 'viewer', identity: { githubId, login: `v${githubId}`, avatarUrl: '' }, ...extra }, readyState);
      sockets.push(ws);
      return ws;
    },
    rearm: () => (host as unknown as { rearm(): Promise<void> }).rearm(),
    /** Marks the host connected, which stops the reconnect deadline. */
    hostConnected: () => (host as unknown as { apply(event: { kind: 'host-connected' }): Promise<void> }).apply({ kind: 'host-connected' }),
    async init() {
      const body: RoomInitBody = {
        shortCode: 'BCDFGHJK',
        scope: { kind: 'conversation', conversationId: 'c1' },
        dataOwner: { githubId: 1, login: 'owner', avatarUrl: '' },
        hostTokenHash: 'ab'.repeat(32),
        createdAt: T0,
      };
      const res = await host.fetch(new Request('https://room/init', { method: 'POST', body: JSON.stringify(body) }));
      expect(res.status).toBe(201);
    },
  };
}

beforeAll(() => {
  // The workerd global the RoomHost constructor uses for the ping auto-response.
  (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
});

describe('share room alarm (PAN-5701)', () => {
  it('arms the host reconnect deadline when no viewer is connected', async () => {
    const t = setup();
    await t.init();
    await t.rearm();
    expect(t.alarm()).toBe(T0 + HOST_RECONNECT_WINDOW_MS);
  });

  it("arms the earlier viewer re-check, and ignores a socket that is no longer open", async () => {
    const t = setup();
    await t.init();
    t.viewer(2, { deviceId: 'd2', verifiedAt: T0, nextCheckAt: T0 + 60_000 });
    t.viewer(3, { deviceId: 'd3', verifiedAt: T0, nextCheckAt: T0 + 2_000 }, 2);
    await t.rearm();
    expect(t.alarm()).toBe(T0 + 60_000);
  });

  it('never arms sooner than a second ahead', async () => {
    const t = setup();
    await t.init();
    t.viewer(2, { deviceId: 'd2', verifiedAt: T0 - RECHECK, nextCheckAt: T0 - 5 });
    await t.rearm();
    expect(t.alarm()).toBe(T0 + 1_000);
  });

  it('the alarm sweep closes a revoked viewer with 4001 and re-schedules an active one', async () => {
    const t = setup(['d3']);
    await t.init();
    await t.hostConnected();
    const active = t.viewer(2, { deviceId: 'd2', verifiedAt: T0, nextCheckAt: T0 + RECHECK });
    const revoked = t.viewer(3, { deviceId: 'd3', verifiedAt: T0, nextCheckAt: T0 + RECHECK });
    t.advance(RECHECK);
    await t.host.alarm();
    expect(revoked.closed).toEqual({ code: 4001, reason: 'device revoked' });
    expect(active.closed).toBeNull();
    expect((active.attachment as { nextCheckAt: number }).nextCheckAt).toBe(T0 + 2 * RECHECK);
    // The closed socket is skipped: the next arm is the active viewer's next check.
    expect(t.alarm()).toBe(T0 + 2 * RECHECK);
    // A second sweep does not call the account Worker for the closed socket again.
    const calls = t.statusCalls.length;
    await t.host.alarm();
    expect(t.statusCalls.filter((d) => d === 'd3')).toHaveLength(1);
    expect(t.statusCalls.length).toBe(calls);
  });
});

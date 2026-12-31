/** PAN-8155: the directory message cap, alone and inside DirectoryHost.webSocketMessage on a fake Durable Object. */
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { frameAllowed } from '../../../../services/connect/src/frame-limit.ts';

const NOW = Date.UTC(2026, 11, 30, 12);
const ENV_ID = '00000000-0000-4000-8000-000000000001';
const LIMIT = 1500;

function sqlShim(db: DatabaseSync): SqlStorage {
  return {
    exec(query: string, ...bindings: Array<string | number | null>) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
}

function setup() {
  const sql = sqlShim(new DatabaseSync(':memory:'));
  for (const statement of SCHEMA) sql.exec(statement);
  const counts = new Map<string, number>();
  const pending: Promise<unknown>[] = [];
  const ctx = {
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} },
    getWebSockets: () => [],
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: (work: Promise<unknown>) => { pending.push(work); },
  } as unknown as DurableObjectState;
  const env = {
    PUBLIC_BASE_URL: 'https://c.test',
    ACCOUNT: { deviceStatus: async () => ({ active: true }) },
    STUN_URLS: 'stun:stun.test:3478',
    FRAME_LIMIT: {
      limit: async ({ key }: { key: string }) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return { success: counts.get(key)! <= LIMIT };
      },
    },
  } as unknown as Env;
  const deps: Deps = { now: () => NOW, fetch: async () => new Response(null, { status: 500 }), randomBytes: (n) => new Uint8Array(n) };
  const host = new DirectoryHost(ctx, env, deps);
  const socket = (deviceId: string) => {
    let attachment: unknown = {
      identity: { userId: 'u', githubId: 1, deviceId, environmentId: ENV_ID, plan: 'free', maxDevices: 3 },
      environmentId: ENV_ID,
      verifiedAt: NOW,
    };
    const state = { sent: [] as Array<Record<string, unknown>>, closed: null as { code: number; reason: string } | null };
    const ws = {
      readyState: 1,
      send: (data: string) => { state.sent.push(JSON.parse(data) as Record<string, unknown>); },
      close: (code: number, reason: string) => { state.closed ??= { code, reason }; },
      deserializeAttachment: () => attachment,
      serializeAttachment: (value: unknown) => { attachment = value; },
    } as unknown as WebSocket;
    return Object.assign(state, { ask: (n: number) => host.webSocketMessage(ws, JSON.stringify({ type: 'ice-servers', requestId: `r${n}`, relay: false })) });
  };
  return {
    socket,
    counts,
    async settle() {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    },
  };
}

beforeAll(() => {
  // Workerd globals DirectoryHost uses.
  const g = globalThis as Record<string, unknown>;
  g['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
});

describe('directory message limit (PAN-8155)', () => {
  it('frameAllowed follows the binding and allows when it is unbound or fails', async () => {
    expect(await frameAllowed({ limit: async () => ({ success: false }) } as unknown as RateLimit, 'device:d')).toBe(false);
    expect(await frameAllowed(undefined, 'device:d')).toBe(true);
    expect(await frameAllowed({ limit: async () => { throw new Error('down'); } } as unknown as RateLimit, 'device:d')).toBe(true);
  });

  it('a machine that sends 1,100 messages at once stays connected and they are handled in order', async () => {
    const { socket, settle } = setup();
    const machine = socket('d-1');
    await Promise.all(Array.from({ length: 1100 }, (_, n) => machine.ask(n)));
    await settle();
    expect(machine.closed).toBeNull();
    expect(machine.sent.map((f) => f['requestId'])).toEqual(Array.from({ length: 1100 }, (_, n) => `r${n}`));
  });

  it('closes with 1008 at the message over the limit, drops the rest, and leaves another device alone', async () => {
    const { socket, settle, counts } = setup();
    const machine = socket('d-1');
    const other = socket('d-2');
    for (let n = 0; n < LIMIT; n++) await machine.ask(n);
    await settle();
    expect(machine.closed).toBeNull();
    await machine.ask(LIMIT);
    await settle();
    expect(machine.closed).toEqual({ code: 1008, reason: 'too many messages' });

    const handled = machine.sent.length;
    await machine.ask(LIMIT + 1);
    await other.ask(0);
    await settle();
    expect(machine.sent).toHaveLength(handled);
    expect(other.closed).toBeNull();
    expect(other.sent).toHaveLength(1);
    expect(Object.fromEntries(counts)).toEqual({ 'device:d-1': LIMIT + 1, 'device:d-2': 1 });
  });
});

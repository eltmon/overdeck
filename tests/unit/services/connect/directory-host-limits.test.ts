/**
 * PAN-5701: DirectoryHost against a fake Durable Object context (node:sqlite storage).
 * - The inbox checks the secret before reading the body, never throttles a valid secret by its
 *   address, and limits only wrong secrets per address.
 * - The TURN mint cap holds under a burst: each mint is reserved before the Cloudflare call.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import { HDR_INBOX_CLIENT_IP, HDR_INBOX_HEADERS, HDR_INBOX_SECRET_HASH, INTERNAL } from '../../../../services/connect/src/env.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { INBOX_FAILURES_PER_MINUTE } from '../../../../services/connect/src/inbox-failures.ts';
import { TURN_MINTS_PER_WINDOW } from '../../../../services/connect/src/turn-mints.ts';

const NOW = Date.UTC(2026, 10, 30, 12);
const ENV_ID = '00000000-0000-4000-8000-000000000001';
const SECRET_HASH = 'ab'.repeat(32);

function sqlShim(db: DatabaseSync): SqlStorage {
  return {
    exec(query: string, ...bindings: Array<string | number | null | ArrayBuffer>) {
      const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
}

interface FakeSocket {
  readyState: number;
  sent: Array<Record<string, unknown>>;
  attachment: unknown;
  tags: string[];
  send(data: string): void;
  close(): void;
  deserializeAttachment(): unknown;
  serializeAttachment(value: unknown): void;
}

function setup(fetchImpl: typeof fetch = async () => new Response(null, { status: 500 })) {
  const db = new DatabaseSync(':memory:');
  const sql = sqlShim(db);
  for (const statement of SCHEMA) sql.exec(statement);
  sql.exec(`INSERT INTO meta (key, value) VALUES ('plan', 'tester')`);
  sql.exec(
    `INSERT INTO machines (environment_id, label, public_key_hex, fingerprint, endpoints_json, server_version, device_id, registered_at, last_seen_at)
     VALUES (?, 'm1', ?, 'fp', '[]', '0.92.0', 'd-1', ?, ?)`,
    ENV_ID, '11'.repeat(32), NOW, NOW,
  );
  const sockets: FakeSocket[] = [];
  let alarm: number | null = null;
  const ctx = {
    storage: {
      sql,
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => { alarm = at; },
      deleteAlarm: async () => { alarm = null; },
    },
    getWebSockets: (tag?: string) => sockets.filter((s) => tag === undefined || s.tags.includes(tag)),
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const env = { PUBLIC_BASE_URL: 'https://c.test', TURN_KEY_ID: 'key', TURN_KEY_API_TOKEN: 'token' } as unknown as Env;
  const deps: Deps = { now: () => NOW, fetch: fetchImpl, randomBytes: (n) => new Uint8Array(n) };
  const host = new DirectoryHost(ctx, env, deps);
  sql.exec('INSERT INTO inboxes (inbox_id, secret_hash, environment_id, created_at) VALUES (?, ?, ?, ?)', 'ib-1', SECRET_HASH, ENV_ID, NOW);
  return {
    host,
    machineSocket(): FakeSocket {
      const ws: FakeSocket = {
        readyState: 1,
        sent: [],
        attachment: { identity: { userId: 'u', githubId: 1, deviceId: 'd-1', environmentId: ENV_ID, plan: 'tester', maxDevices: null }, environmentId: ENV_ID },
        tags: ['machine', `machine:${ENV_ID}`],
        send(data) { this.sent.push(JSON.parse(data) as Record<string, unknown>); },
        close() { this.readyState = 3; },
        deserializeAttachment() { return this.attachment; },
        serializeAttachment(value) { this.attachment = value; },
      };
      sockets.push(ws);
      return ws;
    },
  };
}

function inboxRequest(secretHash: string, ip: string): Request {
  return new Request('https://directory' + INTERNAL.inbox, {
    method: 'POST',
    headers: { [HDR_INBOX_SECRET_HASH]: secretHash, [HDR_INBOX_HEADERS]: '{}', [HDR_INBOX_CLIENT_IP]: ip },
    body: new Uint8Array(1024),
  });
}

beforeAll(() => {
  // The workerd global the DirectoryHost constructor uses for the ping auto-response.
  (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
});

describe('directory inbox intake (PAN-5701)', () => {
  it('answers a wrong secret with 404 without reading the body', async () => {
    const { host } = setup();
    const req = inboxRequest('cd'.repeat(32), '203.0.113.9');
    const res = await host.fetch(req);
    expect(res.status).toBe(404);
    expect(req.bodyUsed).toBe(false);
  });

  it('limits wrong secrets per address, and still accepts a valid secret from that address', async () => {
    const { host } = setup();
    for (let i = 0; i < INBOX_FAILURES_PER_MINUTE; i++) expect((await host.fetch(inboxRequest('cd'.repeat(32), '203.0.113.9'))).status).toBe(404);
    expect((await host.fetch(inboxRequest('cd'.repeat(32), '203.0.113.9'))).status).toBe(429);
    const valid = inboxRequest(SECRET_HASH, '203.0.113.9');
    expect((await host.fetch(valid)).status).toBe(202);
    expect(valid.bodyUsed).toBe(true);
    expect((await host.fetch(inboxRequest('cd'.repeat(32), '198.51.100.1'))).status).toBe(404);
  });
});

describe('directory TURN mint cap under a burst (PAN-5701)', () => {
  it('answers at most the cap when one device sends many relay requests at once', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const turnFetch = (async () => {
      await gate;
      return new Response(JSON.stringify({ iceServers: [{ urls: ['turns:turn.example:443'], username: 'u', credential: 'c' }] }), { status: 201 });
    }) as unknown as typeof fetch;
    const { host, machineSocket } = setup(turnFetch);
    const ws = machineSocket();
    const burst = Array.from({ length: TURN_MINTS_PER_WINDOW + 5 }, (_, i) =>
      host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: 'ice-servers', requestId: `r${i}`, relay: true })));
    release();
    await Promise.all(burst);
    expect(ws.sent.filter((f) => f['type'] === 'ice-servers')).toHaveLength(TURN_MINTS_PER_WINDOW);
    expect(ws.sent.filter((f) => f['type'] === 'error' && f['code'] === 'turn_unavailable')).toHaveLength(5);
  });

  it('does not count a failed mint', async () => {
    const { host, machineSocket } = setup(async () => new Response(null, { status: 500 }));
    const ws = machineSocket();
    for (let i = 0; i < TURN_MINTS_PER_WINDOW + 5; i++) {
      await host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: 'ice-servers', requestId: `f${i}`, relay: true }));
    }
    // Every request reached Cloudflare and failed there; none was refused by the cap.
    expect(ws.sent.filter((f) => f['message'] === 'relay credentials are not available')).toHaveLength(TURN_MINTS_PER_WINDOW + 5);
  });
});

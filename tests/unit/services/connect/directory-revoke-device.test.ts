/**
 * PAN-7699: `/revoke-device` deletes the client rows of a revoked device, with a socket or without.
 * PAN-8156: the re-check closes a socket whose account changed its plan.
 * DirectoryHost runs against a fake Durable Object context (node:sqlite storage).
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import { HDR_IDENTITY, INTERNAL } from '../../../../services/connect/src/env.ts';
import type { AccountDeviceStatus } from '../../../../services/connect/src/account-types.ts';
import { DEVICE_RECHECK_MS } from '../../../../services/connect/src/device-recheck.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';

const NOW = Date.UTC(2026, 11, 28, 12);
const MACHINE_ENV = '00000000-0000-4000-8000-000000000001';
const PHONE = '00000000-0000-4000-9000-000000000001';
const BOT = '00000000-0000-4000-9000-000000000002';
const OTHER = '00000000-0000-4000-9000-000000000003';
const CLIENT_TABLES = ['clients', 'client_activities', 'activity_reports', 'held_prefs'] as const;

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

function identityOf(deviceId: string, plan = 'tester') {
  return { userId: 'u', githubId: 1, deviceId, environmentId: null, plan, maxDevices: null };
}

interface FakeSocket {
  readyState: number;
  closed: { code: number; reason: string } | null;
  sent: Array<Record<string, unknown>>;
  attachment: { clientId?: string | null } & Record<string, unknown>;
  send(data: string): void;
  close(code: number, reason: string): void;
  deserializeAttachment(): unknown;
  serializeAttachment(value: unknown): void;
}

/** An account with one machine and three clients (a phone, a connector, another phone), each with a row in every client table. */
function setup(deviceStatus: () => Promise<AccountDeviceStatus> = async () => ({ active: true })) {
  const db = new DatabaseSync(':memory:');
  const sql = sqlShim(db);
  for (const statement of SCHEMA) sql.exec(statement);
  sql.exec(`INSERT INTO meta (key, value) VALUES ('plan', 'tester')`);
  sql.exec(
    `INSERT INTO machines (environment_id, label, public_key_hex, fingerprint, endpoints_json, server_version, device_id, registered_at, last_seen_at)
     VALUES (?, 'm1', ?, 'fp', '[]', '0.92.0', 'd-machine', ?, ?)`,
    MACHINE_ENV, '11'.repeat(32), NOW, NOW,
  );
  for (const [clientId, platform, deviceId] of [[PHONE, 'ios', 'd-phone'], [BOT, 'node', 'd-bot'], [OTHER, 'android', 'd-other']] as const) {
    sql.exec(
      `INSERT INTO clients (client_id, label, public_key_hex, platform, app_version, device_id, registered_at, last_seen_at, push_platform, push_token, aps_environment)
       VALUES (?, 'c', ?, ?, '1.0.0', ?, ?, ?, 'ios', 'token', 'production')`,
      clientId, '22'.repeat(32), platform, deviceId, NOW, NOW,
    );
    sql.exec(`INSERT INTO client_activities (client_id, token, aps_environment) VALUES (?, 'activity', 'production')`, clientId);
    sql.exec('INSERT INTO activity_reports (client_id, environment_id, needs_you, running, reported_at) VALUES (?, ?, 1, 2, ?)', clientId, MACHINE_ENV, NOW);
    sql.exec(`INSERT INTO held_prefs (client_id, environment_id, id, revision, box, stored_at) VALUES (?, ?, 'id', 1, 'AAAA', ?)`, clientId, MACHINE_ENV, NOW);
  }

  const sockets: FakeSocket[] = [];
  const ctx = {
    id: { toString: () => 'account-object' },
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} },
    getWebSockets: () => sockets,
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const env = {
    PUBLIC_BASE_URL: 'https://c.test',
    ACCOUNT: { deviceStatus },
  } as unknown as Env;
  const deps: Deps = { now: () => NOW, fetch: async () => new Response(null, { status: 500 }), randomBytes: (n) => new Uint8Array(n) };
  const newHost = () => new DirectoryHost(ctx, env, deps);

  return {
    newHost,
    host: newHost(),
    /** An open socket of `deviceId`; with `clientId` it has already said hello-client. */
    socket(deviceId: string, clientId: string | null, opened: { plan?: string; verifiedAt?: number } = {}): FakeSocket {
      const ws: FakeSocket = {
        readyState: 1,
        closed: null,
        sent: [],
        attachment: { identity: identityOf(deviceId, opened.plan), environmentId: null, clientId, verifiedAt: opened.verifiedAt ?? NOW },
        send(data) { this.sent.push(JSON.parse(data) as Record<string, unknown>); },
        close(code, reason) {
          if (this.readyState !== 1) return;
          this.readyState = 3;
          this.closed = { code, reason };
        },
        deserializeAttachment() { return this.attachment; },
        serializeAttachment(value) { this.attachment = value as FakeSocket['attachment']; },
      };
      sockets.push(ws);
      return ws;
    },
    /** The client ids in each client table, in table order. */
    rows(): Record<string, string[]> {
      return Object.fromEntries(CLIENT_TABLES.map((table) =>
        [table, sql.exec<{ client_id: string }>(`SELECT client_id FROM ${table} ORDER BY client_id`).toArray().map((r) => r.client_id)]));
    },
    machineCount: () => sql.exec('SELECT environment_id FROM machines').toArray().length,
  };
}

const everyTable = (...ids: string[]) => Object.fromEntries(CLIENT_TABLES.map((table) => [table, ids]));

async function revoke(host: DirectoryHost, deviceId: string | null): Promise<unknown> {
  const res = await host.fetch(new Request('https://directory/revoke-device', { method: 'POST', body: JSON.stringify({ deviceId }) }));
  expect(res.status).toBe(200);
  return res.json();
}

function upgrade(deviceId: string): Request {
  return new Request('https://directory' + INTERNAL.socket, {
    headers: { Upgrade: 'websocket', [HDR_IDENTITY]: JSON.stringify(identityOf(deviceId)) },
  });
}

const helloClient = (clientId: string) => JSON.stringify({
  type: 'hello-client', protocol: 1, clientId, label: 'again', publicKeyHex: '33'.repeat(32), appVersion: '1.0.0', platform: 'ios',
});

const helloMachine = JSON.stringify({
  type: 'hello', protocol: 1, environmentId: MACHINE_ENV, label: 'm1', publicKeyHex: '11'.repeat(32), endpoints: [], serverVersion: '0.92.0', linkProtocol: 1,
});

beforeAll(() => {
  // The workerd global the DirectoryHost constructor uses for the ping auto-response.
  (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
});

describe('directory /revoke-device deletes client records (PAN-7699)', () => {
  it.each([
    ['phone', 'd-phone', [BOT, OTHER]],
    ['connector', 'd-bot', [PHONE, OTHER]],
  ])('deletes the rows of an offline %s and keeps every other client and machine', async (_name, deviceId, kept) => {
    const { host, rows, machineCount } = setup();
    expect(await revoke(host, deviceId)).toEqual({ closed: 0, forgotten: 1 });
    expect(rows()).toEqual(everyTable(...kept));
    expect(machineCount()).toBe(1);
  });

  it('closes an online client with 4001 and its webSocketClose does not write the row back', async () => {
    const { host, newHost, socket, rows } = setup();
    const ws = socket('d-phone', PHONE);
    expect(await revoke(host, 'd-phone')).toEqual({ closed: 1, forgotten: 1 });
    expect(ws.closed).toEqual({ code: 4001, reason: 'device revoked' });
    await host.webSocketClose(ws as unknown as WebSocket);
    expect(rows()).toEqual(everyTable(BOT, OTHER));
    expect(await revoke(newHost(), 'd-phone')).toMatchObject({ forgotten: 0 });
    expect(rows()).toEqual(everyTable(BOT, OTHER));
  });

  it('deletes every client for a null device id and keeps the machines', async () => {
    const { host, rows, machineCount } = setup();
    expect(await revoke(host, null)).toEqual({ closed: 0, forgotten: 3 });
    expect(rows()).toEqual(everyTable());
    expect(machineCount()).toBe(1);
  });

  it('writes no row for a hello-client that arrives on a revoked socket', async () => {
    const { host, socket, rows } = setup();
    const ws = socket('d-phone', null);
    await revoke(host, 'd-phone');
    // The frame was already on its way when the socket was closed.
    await host.webSocketMessage(ws as unknown as WebSocket, helloClient(PHONE));
    expect(rows()).toEqual(everyTable(BOT, OTHER));
  });

  it('closes a revoked device with 4001 on a socket that opened before its upgrade finished', async () => {
    const { host, socket, rows } = setup();
    await revoke(host, 'd-phone');
    const late = socket('d-phone', null);
    await host.webSocketMessage(late as unknown as WebSocket, helloClient(PHONE));
    expect(late.closed).toEqual({ code: 4001, reason: 'device revoked' });
    expect(rows()).toEqual(everyTable(BOT, OTHER));
  });

  it.each([
    ['its own id', 'd-phone'],
    ['a null id', null],
  ])('answers 401 to a new socket of a device revoked by %s', async (_name, deviceId) => {
    const { host } = setup();
    await revoke(host, deviceId);
    expect((await host.fetch(upgrade('d-phone'))).status).toBe(401);
  });
});

describe('directory re-check closes a socket of another plan (PAN-8156)', () => {
  const DUE = NOW - DEVICE_RECHECK_MS;
  const FREE = { plan: 'free', relay: false, maxDevices: 3 };
  const ANYWHERE = { plan: 'anywhere', relay: false, maxDevices: null };
  const ANYWHERE_RELAY = { plan: 'anywhere', relay: true, maxDevices: null };

  it.each([
    ['bought', 'free', ANYWHERE, 'anywhere'],
    ['changed', 'anywhere', ANYWHERE_RELAY, 'anywhere_relay'],
    ['lost', 'anywhere_relay', FREE, 'free'],
  ])('a plan that was %s: 1012, and the welcome after the reconnect has the new tier', async (_name, before, entitlement, tier) => {
    const { host, socket } = setup(async () => ({ active: true, entitlement }));
    const ws = socket('d-machine', null, { plan: before, verifiedAt: DUE });
    ws.attachment.environmentId = MACHINE_ENV;
    await host.alarm();
    expect(ws.closed).toEqual({ code: 1012, reason: 'plan changed' });
    await host.webSocketClose(ws as unknown as WebSocket);

    const again = socket('d-machine', null, { plan: tier });
    await host.webSocketMessage(again as unknown as WebSocket, helloMachine);
    expect(again.sent.find((frame) => frame.type === 'welcome')).toMatchObject({ tier });
    await host.alarm();
    expect(again.closed).toBeNull();
  });

  it.each([
    ['the same plan', { active: true, entitlement: FREE }],
    ['no plan', { active: true }],
  ])('keeps the socket and plans the next check when the account Worker reports %s', async (_name, status) => {
    const { host, socket } = setup(async () => status);
    const ws = socket('d-phone', PHONE, { plan: 'free', verifiedAt: DUE });
    await host.alarm();
    expect(ws.closed).toBeNull();
    expect(ws.attachment.nextCheckAt).toBe(NOW + DEVICE_RECHECK_MS);
  });
});

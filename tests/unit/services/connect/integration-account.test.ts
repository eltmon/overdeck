/**
 * PAN-6140 WI-7: the account DO's integration frames and internal paths, through DirectoryHost on a
 * fake Durable Object context (node:sqlite storage) with a stub INSTALLS namespace.
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, INTERNAL } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { INTEGRATION_STATE_TTL_MS } from '../../../../services/connect/src/integrations/account-store.ts';
import type { MachineKeyPair } from '../../../../src/lib/anywhere/machine-key.ts';
import { openSealed } from '../../../../src/lib/anywhere/sealed-box.ts';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;

function keyPair(fill: number): MachineKeyPair {
  const publicKey = Buffer.alloc(32);
  const secretKey = Buffer.alloc(32);
  sodium.crypto_box_seed_keypair(publicKey, secretKey, Buffer.alloc(32, fill));
  return { publicKey, secretKey };
}

const NOW = Date.UTC(2026, 11, 5, 12);
const DO_ID = 'cd'.repeat(32);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const PHONE = '00000000-0000-4000-8000-0000000000aa';
const KEYS_1 = keyPair(1);
const KEYS_2 = keyPair(2);
const LINEAR_SECRETS = {
  LINEAR_CLIENT_ID: 'linear-client-id',
  LINEAR_CLIENT_SECRET: 'linear-client-secret',
  LINEAR_WEBHOOK_SECRET: 'linear-webhook-secret',
  INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
};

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

interface InstallCall {
  name: string;
  path: string;
  accountDo: string | null;
  body: unknown;
}

function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function view(workspaceId: string, environmentId = ENV_1): Record<string, unknown> {
  return {
    provider: 'linear',
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    environmentId,
    status: 'active',
    installedAt: NOW,
    installer: { id: 'user-1', name: 'Ada' },
    allowlist: [],
  };
}

function setup(options: { linear?: boolean } = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = sqlShim(db);
  for (const statement of SCHEMA) sql.exec(statement);
  for (const [env, keys, label] of [[ENV_1, KEYS_1, 'Studio'], [ENV_2, KEYS_2, 'Laptop']] as const) {
    sql.exec(
      `INSERT INTO machines (environment_id, label, public_key_hex, fingerprint, endpoints_json, server_version, device_id, registered_at, last_seen_at)
       VALUES (?, ?, ?, 'fp', '[]', '0.93.0', ?, ?, ?)`,
      env, label, keys.publicKey.toString('hex'), `d-${env}`, NOW, NOW,
    );
  }
  const clock = { now: NOW };
  const sockets: FakeSocket[] = [];
  const installCalls: InstallCall[] = [];
  /** The stub install DO's answer per path; `/status` answers the workspace's view by default. */
  const installAnswer: Record<string, (call: InstallCall) => Response> = {
    '/status': (call) => jsonAnswer(view(call.name.slice('linear:'.length))),
    '/allowlist': (call) => jsonAnswer(view(call.name.slice('linear:'.length))),
    '/uninstall': () => jsonAnswer({ ok: true, removed: true }),
    '/token': () => jsonAnswer({ accessToken: 'lin_access_token', expiresAt: NOW + 86_399_000, appUserId: 'app-user-1' }),
  };
  const INSTALLS = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        const call: InstallCall = {
          name: id.name,
          path: new URL(url).pathname,
          accountDo: new Headers(init?.headers).get(HDR_ACCOUNT_DO),
          body: JSON.parse(String(init?.body ?? 'null')),
        };
        installCalls.push(call);
        const answer = installAnswer[call.path];
        if (!answer) throw new Error(`unexpected install DO path ${call.path}`);
        return answer(call);
      },
    }),
  } as unknown as DurableObjectNamespace;
  const ctx = {
    id: { toString: () => DO_ID },
    storage: {
      sql,
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    getWebSockets: (tag?: string) => sockets.filter((s) => tag === undefined || s.tags.includes(tag)),
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const env = {
    PUBLIC_BASE_URL: 'https://connect.test',
    INSTALLS,
    ...(options.linear === false ? {} : LINEAR_SECRETS),
  } as unknown as Env;
  const deps: Deps = { now: () => clock.now, fetch: async () => new Response(null, { status: 500 }), randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) };
  const host = new DirectoryHost(ctx, env, deps);

  function socket(attachment: Record<string, unknown>): FakeSocket {
    const ws: FakeSocket = {
      readyState: 1,
      sent: [],
      attachment: {
        identity: { userId: 'u', githubId: 1, deviceId: 'd', environmentId: null, plan: 'free', maxDevices: 3 },
        verifiedAt: NOW,
        ...attachment,
      },
      tags: ['machine'],
      send(data) { this.sent.push(JSON.parse(data) as Record<string, unknown>); },
      close() { this.readyState = 3; },
      deserializeAttachment() { return this.attachment; },
      serializeAttachment(value) { this.attachment = value; },
    };
    sockets.push(ws);
    return ws;
  }

  return {
    db,
    clock,
    host,
    installCalls,
    installAnswer,
    machine: (environmentId: string) => socket({ environmentId }),
    phone: () => socket({ environmentId: null, clientId: PHONE }),
    /** Sends one frame and answers the last frame the socket received. */
    async request(ws: FakeSocket, frame: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
      await host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(frame));
      return ws.sent.at(-1);
    },
    async internal(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
      const res = await host.fetch(new Request(`https://directory${path}`, { method: 'POST', body: JSON.stringify(body) }));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
  };
}

type Setup = ReturnType<typeof setup>;

async function indexInstall(t: Setup, workspaceId: string, environmentId = ENV_1): Promise<void> {
  const res = await t.internal(INTERNAL.integrationInstalled, {
    provider: 'linear', workspaceId, workspaceName: `Workspace ${workspaceId}`, environmentId, installedAt: NOW,
  });
  expect(res.status).toBe(200);
}

/** The nonce of an install URL's state: `<doId>.<nonce>`. */
function nonceOf(url: string): string {
  const state = new URL(url).searchParams.get('state') ?? '';
  return state.split('.')[1] ?? '';
}

beforeAll(() => {
  (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
});

describe('integration request decoding (PAN-6140 WI-7)', () => {
  it('answers bad_frame to an unknown provider, a 51-entry add and a bad requestId', async () => {
    const t = setup();
    const ws = t.machine(ENV_1);
    const add = Array.from({ length: 51 }, (_, i) => ({ id: `u-${i}`, name: `User ${i}` }));
    for (const frame of [
      { type: 'integration-install-start', requestId: 'r1', provider: 'slack' },
      { type: 'integration-allowlist', requestId: 'r2', provider: 'linear', workspaceId: 'org-1', add, remove: [] },
      { type: 'integration-allowlist', requestId: 'r3', provider: 'linear', workspaceId: 'org-1', add: [], remove: Array.from({ length: 51 }, (_, i) => `u-${i}`) },
      { type: 'integration-allowlist', requestId: 'r4', provider: 'linear', workspaceId: 'org-1', add: [{ id: 'u', name: 'bad\u0007name' }], remove: [] },
      { type: 'integration-list', requestId: 'bad id!' },
      { type: 'integration-token', requestId: 'r5', provider: 'linear', workspaceId: 'org-1' },
    ]) {
      expect(await t.request(ws, frame), JSON.stringify(frame).slice(0, 80)).toMatchObject({ type: 'error', code: 'bad_frame' });
    }
    expect(t.installCalls).toEqual([]);
  });

  it('answers bad_frame to a phone that sends integration-list', async () => {
    const t = setup();
    const phone = t.phone();
    expect(await t.request(phone, { type: 'integration-list', requestId: 'r1' })).toMatchObject({ type: 'error', code: 'bad_frame' });
    expect(t.installCalls).toEqual([]);
  });

  it('accepts a 50-entry allowlist edit', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    const add = Array.from({ length: 50 }, (_, i) => ({ id: `u-${i}`, name: `User ${i}` }));
    expect(await t.request(t.machine(ENV_1), { type: 'integration-allowlist', requestId: 'r1', provider: 'linear', workspaceId: 'org-1', add, remove: [] }))
      .toMatchObject({ type: 'integration-installs', requestId: 'r1' });
  });
});

describe('integration install states (PAN-6140 WI-7)', () => {
  it('answers install-start with a state URL whose nonce peeks until 15 minutes pass', async () => {
    const t = setup();
    const answer = await t.request(t.machine(ENV_1), { type: 'integration-install-start', requestId: 'r1', provider: 'linear' });
    expect(answer).toMatchObject({ type: 'integration-install-url', requestId: 'r1', expiresAt: NOW + INTEGRATION_STATE_TTL_MS });
    const url = String(answer?.['url']);
    expect(url).toMatch(new RegExp(`^https://connect\\.test/i/linear/install\\?state=${DO_ID}\\.[0-9a-f]{32}$`));
    const nonceHash = await sha256Hex(nonceOf(url));

    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, stage: 'new' })).status).toBe(200);
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, stage: 'identified' })).status).toBe(404);
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS - 1;
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, stage: 'new' })).status).toBe(200);
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    expect(await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, stage: 'new' })).toEqual({ status: 404, body: { error: 'unknown_state' } });
  });

  it('stores only the nonce hash', async () => {
    const t = setup();
    const answer = await t.request(t.machine(ENV_1), { type: 'integration-install-start', requestId: 'r1', provider: 'linear' });
    const nonce = nonceOf(String(answer?.['url']));
    const rows = t.db.prepare('SELECT * FROM integration_states').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    for (const value of Object.values(rows[0] ?? {})) expect(String(value)).not.toContain(nonce);
    expect(rows[0]?.['environment_id']).toBe(ENV_1);
  });

  it('identifies a new state once and consumes it once', async () => {
    const t = setup();
    const created = await t.internal(INTERNAL.integrationState, { op: 'create', provider: 'linear', environmentId: ENV_2 });
    expect(created.status).toBe(200);
    const [doId, nonce] = String(created.body['state']).split('.');
    expect(doId).toBe(DO_ID);
    const nonceHash = await sha256Hex(nonce ?? '');
    const identify = { op: 'identify', nonceHash, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' };
    expect((await t.internal(INTERNAL.integrationState, identify)).status).toBe(200);
    expect((await t.internal(INTERNAL.integrationState, identify)).status).toBe(404);
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, stage: 'identified' })).status).toBe(200);

    expect(await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash })).toEqual({
      status: 200,
      body: { ok: true, environmentId: ENV_2, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' },
    });
    expect((await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash })).status).toBe(404);
  });

  it('answers 400 to a malformed internal body', async () => {
    const t = setup();
    for (const body of [{ op: 'peek', nonceHash: 'short', stage: 'new' }, { op: 'nope' }, { op: 'create', provider: 'slack', environmentId: ENV_1 }]) {
      expect((await t.internal(INTERNAL.integrationState, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await t.internal(INTERNAL.integrationInstalled, { provider: 'linear', workspaceId: 'org-1' })).status).toBe(400);
  });
});

describe('integration index and broadcasts (PAN-6140 WI-7)', () => {
  it('upserts the index on /integration-installed and tells every machine socket, never a phone', async () => {
    const t = setup();
    const one = t.machine(ENV_1);
    const two = t.machine(ENV_2);
    const phone = t.phone();
    await indexInstall(t, 'org-1');
    expect(one.sent).toEqual([{ type: 'integration-changed' }]);
    expect(two.sent).toEqual([{ type: 'integration-changed' }]);
    expect(phone.sent).toEqual([]);
    expect(t.db.prepare('SELECT workspace_id, environment_id FROM integration_installs').all()).toEqual([{ workspace_id: 'org-1', environment_id: ENV_1 }]);

    await indexInstall(t, 'org-1', ENV_2);
    expect(t.db.prepare('SELECT workspace_id, environment_id FROM integration_installs').all()).toEqual([{ workspace_id: 'org-1', environment_id: ENV_2 }]);

    expect((await t.internal(INTERNAL.integrationRemoved, { provider: 'linear', workspaceId: 'org-1' })).status).toBe(200);
    expect(t.db.prepare('SELECT * FROM integration_installs').all()).toEqual([]);
    expect((await t.internal(INTERNAL.integrationNotify, {})).status).toBe(200);
    expect(one.sent).toHaveLength(4);
    expect(phone.sent).toEqual([]);
  });

  it('lists every install from its install DO as this account, dropping one the install DO disowns', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    await indexInstall(t, 'org-2', ENV_2);
    t.installAnswer['/status'] = (call) =>
      call.name === 'linear:org-2' ? jsonAnswer({ error: 'unknown_install' }, 404) : jsonAnswer(view('org-1'));
    const answer = await t.request(t.machine(ENV_2), { type: 'integration-list', requestId: 'r1' });
    expect(answer).toEqual({ type: 'integration-installs', requestId: 'r1', installs: [view('org-1')] });
    expect(t.installCalls.map((c) => [c.name, c.path, c.accountDo])).toEqual([
      ['linear:org-1', '/status', DO_ID],
      ['linear:org-2', '/status', DO_ID],
    ]);
    expect(t.db.prepare('SELECT workspace_id FROM integration_installs').all()).toEqual([{ workspace_id: 'org-1' }]);
  });

  it('edits the allowlist from any machine and answers allowlist_full from the install DO', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    const ws = t.machine(ENV_2);
    const frame = { type: 'integration-allowlist', requestId: 'r1', provider: 'linear', workspaceId: 'org-1', add: [{ id: 'user-2', name: 'Bo' }], remove: ['user-3'] };
    expect(await t.request(ws, frame)).toEqual({ type: 'integration-installs', requestId: 'r1', installs: [view('org-1')] });
    expect(t.installCalls[0]).toEqual({ name: 'linear:org-1', path: '/allowlist', accountDo: DO_ID, body: { add: [{ id: 'user-2', name: 'Bo' }], remove: ['user-3'] } });

    t.installAnswer['/allowlist'] = () => jsonAnswer({ error: 'allowlist_full' }, 409);
    expect(await t.request(ws, { ...frame, requestId: 'r2' })).toMatchObject({ type: 'error', code: 'allowlist_full', requestId: 'r2' });
  });

  it('uninstalls with revoke, removes the index row and tells every machine', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    const one = t.machine(ENV_1);
    const two = t.machine(ENV_2);
    t.db.prepare(
      `INSERT INTO integration_events (event_id, provider, workspace_id, environment_id, session_id, kind, received_at, size, sealed)
       VALUES ('e1', 'linear', 'org-1', ?, 's1', 'created', ?, 1, x'00')`,
    ).run(ENV_1, NOW);
    const answer = await t.request(two, { type: 'integration-uninstall', requestId: 'r1', provider: 'linear', workspaceId: 'org-1' });
    expect(answer).toEqual({ type: 'integration-installs', requestId: 'r1', installs: [] });
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/uninstall', accountDo: DO_ID, body: { environmentId: null, revoke: true } }]);
    expect(t.db.prepare('SELECT * FROM integration_installs').all()).toEqual([]);
    expect(t.db.prepare('SELECT * FROM integration_events').all()).toEqual([]);
    expect(one.sent).toEqual([{ type: 'integration-changed' }]);
    expect(two.sent).toContainEqual({ type: 'integration-changed' });
  });

  it('answers unknown_install for a workspace this account has not installed', async () => {
    const t = setup();
    const ws = t.machine(ENV_1);
    for (const frame of [
      { type: 'integration-token', requestId: 'r1', provider: 'linear', workspaceId: 'org-9', forceRefresh: false },
      { type: 'integration-uninstall', requestId: 'r2', provider: 'linear', workspaceId: 'org-9' },
      { type: 'integration-allowlist', requestId: 'r3', provider: 'linear', workspaceId: 'org-9', add: [], remove: [] },
    ]) {
      expect(await t.request(ws, frame)).toMatchObject({ type: 'error', code: 'unknown_install', requestId: frame.requestId });
    }
    expect(t.installCalls).toEqual([]);
  });
});

describe('integration tokens (PAN-6140 WI-7, D-6140-10, D-6140-11)', () => {
  it('seals the token to the target machine so only its key opens it', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    const answer = await t.request(t.machine(ENV_1), { type: 'integration-token', requestId: 'r1', provider: 'linear', workspaceId: 'org-1', forceRefresh: true });
    expect(answer).toMatchObject({ type: 'integration-token-result', requestId: 'r1' });
    expect(JSON.stringify(answer)).not.toContain('lin_access_token');
    const sealed = Buffer.from(String(answer?.['sealed']), 'base64');
    expect(JSON.parse(openSealed(sealed, KEYS_1)?.toString('utf8') ?? 'null')).toEqual({
      accessToken: 'lin_access_token',
      expiresAt: NOW + 86_399_000,
      appUserId: 'app-user-1',
    });
    expect(openSealed(sealed, KEYS_2)).toBeNull();
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/token', accountDo: DO_ID, body: { environmentId: ENV_1, forceRefresh: true } }]);
  });

  it('answers not_target_machine to another machine of the account without calling the install DO', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    expect(await t.request(t.machine(ENV_2), { type: 'integration-token', requestId: 'r1', provider: 'linear', workspaceId: 'org-1', forceRefresh: false }))
      .toMatchObject({ type: 'error', code: 'not_target_machine', requestId: 'r1' });
    expect(t.installCalls).toEqual([]);
  });

  it('maps install DO refusals to their error codes', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    const ws = t.machine(ENV_1);
    const frame = { type: 'integration-token', provider: 'linear', workspaceId: 'org-1', forceRefresh: false };
    for (const [status, error, code] of [
      [409, 'reconnect_required', 'reconnect_required'],
      [502, 'upstream_unavailable', 'upstream_unavailable'],
      [403, 'not_target_machine', 'not_target_machine'],
      [500, 'internal_error', 'upstream_unavailable'],
    ] as const) {
      t.installAnswer['/token'] = () => jsonAnswer({ error }, status);
      expect(await t.request(ws, { ...frame, requestId: `r${status}` })).toMatchObject({ type: 'error', code, requestId: `r${status}` });
    }
  });
});

describe('integrations without Linear secrets (PAN-6140 D-6140-19)', () => {
  it('answers integration_not_configured with the requestId to every request frame', async () => {
    const t = setup({ linear: false });
    const ws = t.machine(ENV_1);
    for (const frame of [
      { type: 'integration-install-start', requestId: 'a1', provider: 'linear' },
      { type: 'integration-list', requestId: 'a2' },
      { type: 'integration-allowlist', requestId: 'a3', provider: 'linear', workspaceId: 'org-1', add: [], remove: [] },
      { type: 'integration-token', requestId: 'a4', provider: 'linear', workspaceId: 'org-1', forceRefresh: false },
      { type: 'integration-uninstall', requestId: 'a5', provider: 'linear', workspaceId: 'org-1' },
    ]) {
      expect(await t.request(ws, frame)).toMatchObject({ type: 'error', code: 'integration_not_configured', requestId: frame.requestId });
    }
    expect(t.installCalls).toEqual([]);
    expect(t.db.prepare('SELECT * FROM integration_states').all()).toEqual([]);
  });
});

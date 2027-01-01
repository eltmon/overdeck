/**
 * PAN-6140 WI-7: the account DO's integration frames and internal paths, through DirectoryHost on a
 * fake Durable Object context (node:sqlite storage) with a stub INSTALLS namespace.
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNT_PATHS, ACCOUNT_TABLES } from '../../../../services/connect/src/account-view.ts';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INTERNAL } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { INTEGRATION_REMOVAL_RETRY_MS, INTEGRATION_STATE_TTL_MS, IntegrationAccountStore } from '../../../../services/connect/src/integrations/account-store.ts';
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

const SLACK_SECRETS = {
  SLACK_CLIENT_ID: 'slack-client-id',
  SLACK_CLIENT_SECRET: 'slack-client-secret',
  SLACK_SIGNING_SECRET: 'slack-signing-secret',
  INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
};

const GOOGLE_CHAT_SECRETS = {
  GOOGLE_CHAT_PROJECT_NUMBER: '123', GOOGLE_CHAT_CLIENT_ID: 'google-client-id', GOOGLE_CHAT_CLIENT_SECRET: 'google-client-secret',
  GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'chat@test.iam.gserviceaccount.com', private_key: 'google-chat-key' }),
};

function setup(options: { linear?: boolean; slack?: boolean; googleChat?: boolean; ownerCheck?: boolean } = {}) {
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
  const alarm = { at: null as number | null };
  const sockets: FakeSocket[] = [];
  const installCalls: InstallCall[] = [];
  /** PAN-6141: the `HDR_PROVIDER` header of each install DO call, in call order. */
  const installProviders: Array<string | null> = [];
  /** The stub install DO's answer per path; `/status` answers the workspace's view by default. */
  const installAnswer: Record<string, (call: InstallCall) => Response | Promise<Response>> = {
    '/status': (call) => jsonAnswer(view(call.name.slice('linear:'.length))),
    '/allowlist': (call) => jsonAnswer(view(call.name.slice('linear:'.length))),
    '/uninstall': () => jsonAnswer({ ok: true, removed: true }),
    '/token': () => jsonAnswer({ accessToken: 'lin_access_token', expiresAt: NOW + 86_399_000, appUserId: 'app-user-1' }),
    '/expired': () => jsonAnswer({ outcome: 'posted' }),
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
        installProviders.push(new Headers(init?.headers).get(HDR_PROVIDER));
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
      getAlarm: async () => alarm.at,
      setAlarm: async (at: number) => { alarm.at = at; },
      deleteAlarm: async () => { alarm.at = null; },
    },
    getWebSockets: (tag?: string) => sockets.filter((s) => tag === undefined || s.tags.includes(tag)),
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const env = {
    PUBLIC_BASE_URL: 'https://connect.test',
    INSTALLS,
    // PAN-6231: these tests assert the held-integration-event alarm times, not device re-check
    // timing. '0' is the frame-driven re-check seam, so a connected socket adds no re-check term to
    // the alarm and the held-event times stay the thing under test. Re-check timing is covered by
    // device-recheck.test.ts and the device-recheck-alarm integration test.
    DEVICE_RECHECK_MS: '0',
    // PAN-6957: the owner check's account origin; without it no install can start.
    ...(options.ownerCheck === false ? {} : { ACCOUNT_BASE_URL: 'https://account.test' }),
    ...(options.linear === false ? {} : LINEAR_SECRETS),
    ...(options.slack === true ? SLACK_SECRETS : {}),
    ...(options.googleChat === true ? GOOGLE_CHAT_SECRETS : {}),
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
    alarm,
    host,
    installCalls,
    installProviders,
    installAnswer,
    machine: (environmentId: string) => socket({ environmentId }),
    /** A machine socket before its hello, bound to `environmentId` by the device token. */
    unbound: (environmentId: string) =>
      socket({ environmentId: null, identity: { userId: 'u', githubId: 1, deviceId: `d-${environmentId}`, environmentId, plan: 'free', maxDevices: 3 } }),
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

/** PAN-6957: the owner-cookie hashes of two browsers. */
const BROWSER = 'b1'.repeat(32);
const OTHER_BROWSER = 'c2'.repeat(32);

/** PAN-6957: binds a state to `browserHash` and passes the owner check, as /install and /owner do. */
async function own(t: Setup, nonceHash: string, provider?: string, browserHash = BROWSER): Promise<void> {
  const named = provider === undefined ? {} : { provider };
  expect((await t.internal(INTERNAL.integrationState, { op: 'owner-begin', nonceHash, browserHash, ...named })).status).toBe(200);
  expect((await t.internal(INTERNAL.integrationState, { op: 'owner-verify', nonceHash, browserHash, ...named })).status).toBe(200);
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
      { type: 'integration-install-start', requestId: 'r1', provider: 'not-a-provider' },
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

  it('answers integration_not_configured with the requestId to a slack install-start, token and uninstall', async () => {
    const t = setup();
    const ws = t.machine(ENV_1);
    for (const frame of [
      { type: 'integration-install-start', requestId: 'r1', provider: 'slack' },
      { type: 'integration-token', requestId: 'r2', provider: 'slack', workspaceId: 'T1', forceRefresh: false },
      { type: 'integration-uninstall', requestId: 'r3', provider: 'slack', workspaceId: 'T1' },
    ]) {
      expect(await t.request(ws, frame), frame.type).toEqual({
        type: 'error',
        code: 'integration_not_configured',
        message: 'Integrations are not configured on this directory',
        requestId: frame.requestId,
      });
    }
    expect(t.installCalls).toEqual([]);
    expect(t.db.prepare('SELECT * FROM integration_states').all()).toEqual([]);
  });

  it('answers bad_frame to a phone that sends a slack integration frame', async () => {
    const t = setup();
    const phone = t.phone();
    expect(await t.request(phone, { type: 'integration-install-start', requestId: 'r1', provider: 'slack' }))
      .toMatchObject({ type: 'error', code: 'bad_frame' });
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
    await own(t, nonceHash);

    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new' })).status).toBe(200);
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'identified' })).status).toBe(404);
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS - 1;
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new' })).status).toBe(200);
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    expect(await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new' })).toEqual({ status: 404, body: { error: 'unknown_state' } });
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM integration_state_owners').get()).toEqual({ n: 0 });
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
    await own(t, nonceHash);
    const identify = { op: 'identify', nonceHash, browserHash: BROWSER, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' };
    expect((await t.internal(INTERNAL.integrationState, identify)).status).toBe(200);
    expect((await t.internal(INTERNAL.integrationState, identify)).status).toBe(404);
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'identified' })).status).toBe(200);

    expect(await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER })).toEqual({
      status: 200,
      body: { ok: true, environmentId: ENV_2, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' },
    });
    expect((await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER })).status).toBe(404);
  });

  it('answers 400 to a malformed internal body', async () => {
    const t = setup();
    for (const body of [{ op: 'peek', nonceHash: 'short', stage: 'new' }, { op: 'nope' }, { op: 'create', provider: 'slack', environmentId: ENV_1 }]) {
      expect((await t.internal(INTERNAL.integrationState, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await t.internal(INTERNAL.integrationInstalled, { provider: 'linear', workspaceId: 'org-1' })).status).toBe(400);
  });
});

describe('install states deleted by the alarm (PAN-7696)', () => {
  const rows = (t: Setup) => ({
    states: t.db.prepare('SELECT * FROM integration_states').all().length,
    owners: t.db.prepare('SELECT * FROM integration_state_owners').all().length,
  });
  const create = (t: Setup) => t.internal(INTERNAL.integrationState, { op: 'create', provider: 'linear', environmentId: ENV_1 });

  it('an unfinished install is deleted 15 minutes after it started, with no further event', async () => {
    const t = setup();
    const answer = await t.request(t.machine(ENV_1), { type: 'integration-install-start', requestId: 'r1', provider: 'linear' });
    expect(t.alarm.at).toBe(answer?.['expiresAt']);
    expect(t.alarm.at).toBe(NOW + INTEGRATION_STATE_TTL_MS);
    const nonceHash = await sha256Hex(nonceOf(String(answer?.['url'])));
    await own(t, nonceHash);
    const identify = { op: 'identify', nonceHash, browserHash: BROWSER, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' };
    expect((await t.internal(INTERNAL.integrationState, identify)).status).toBe(200);

    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS - 1;
    await t.host.alarm();
    expect(rows(t)).toEqual({ states: 1, owners: 1 });

    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    await t.host.alarm();
    expect(rows(t)).toEqual({ states: 0, owners: 0 });
    expect(t.alarm.at).toBeNull();
  });

  it('the internal create op sets the alarm, and each state goes at its own time', async () => {
    const t = setup();
    await create(t);
    expect(t.alarm.at).toBe(NOW + INTEGRATION_STATE_TTL_MS);
    t.clock.now = NOW + 60_000;
    await create(t);
    expect(t.alarm.at).toBe(NOW + INTEGRATION_STATE_TTL_MS);

    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    await t.host.alarm();
    expect(rows(t).states).toBe(1);
    expect(t.alarm.at).toBe(NOW + 60_000 + INTEGRATION_STATE_TTL_MS);
  });

  it('a held event whose /expired call throws does not keep an expired state', async () => {
    const t = setup();
    await t.internal(INTERNAL.integrationEvent, eventRequest());
    t.clock.now = NOW + 86_400_000 - INTEGRATION_STATE_TTL_MS;
    const created = await create(t);
    await own(t, await sha256Hex(String(created.body['state']).split('.')[1] ?? ''));
    t.installAnswer['/expired'] = () => { throw new Error('install DO down'); };

    t.clock.now = NOW + 86_400_000;
    await t.host.alarm();
    expect(t.installCalls.map((call) => call.path)).toEqual(['/expired']);
    expect(rows(t)).toEqual({ states: 0, owners: 0 });
  });
});

describe('install state owners (PAN-6957 D-6, D-7, D-10)', () => {
  async function created(t: Setup, provider = 'slack'): Promise<string> {
    const res = await t.internal(INTERNAL.integrationState, { op: 'create', provider, environmentId: ENV_1 });
    expect(res.status).toBe(200);
    return sha256Hex(String(res.body['state']).split('.')[1] ?? '');
  }
  const op = (t: Setup, body: Record<string, unknown>) => t.internal(INTERNAL.integrationState, { provider: 'slack', ...body });
  const owners = (t: Setup) => t.db.prepare('SELECT * FROM integration_state_owners').all();

  it('begin, verify and consume with one browser return the state and remove both rows', async () => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    await own(t, nonceHash, 'slack');
    expect(owners(t)).toEqual([{ nonce_hash: nonceHash, browser_hash: BROWSER, verified: 1 }]);
    expect(await op(t, { op: 'consume', nonceHash, browserHash: BROWSER })).toEqual({
      status: 200,
      body: { ok: true, environmentId: ENV_1, installer: null, workspaceId: null, workspaceName: null },
    });
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM integration_states').get()).toEqual({ n: 0 });
    expect(owners(t)).toEqual([]);
  });

  it.each(['consume', 'peek'])('a %s from another browser answers 403 not_owner and spends the state', async (name) => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    await own(t, nonceHash, 'slack');
    expect(await op(t, { op: name, nonceHash, browserHash: OTHER_BROWSER, stage: 'new' })).toEqual({ status: 403, body: { error: 'not_owner' } });
    expect(await op(t, { op: 'consume', nonceHash, browserHash: BROWSER })).toEqual({ status: 404, body: { error: 'unknown_state' } });
    expect(owners(t)).toEqual([]);
  });

  it.each([
    ['peek', { op: 'peek', stage: 'new' }],
    ['identify', { op: 'identify', installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' }],
    ['consume', { op: 'consume' }],
  ])('a %s before owner-verify answers 403 not_owner and spends the state', async (_name, body) => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    expect((await op(t, { op: 'owner-begin', nonceHash, browserHash: BROWSER })).status).toBe(200);
    expect(await op(t, { ...body, nonceHash, browserHash: BROWSER })).toEqual({ status: 403, body: { error: 'not_owner' } });
    expect((await op(t, { op: 'owner-verify', nonceHash, browserHash: BROWSER })).status).toBe(404);
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM integration_states').get()).toEqual({ n: 0 });
  });

  it('a state with no owner row fails closed: peek answers 403 and spends it', async () => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    expect(await op(t, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new' })).toEqual({ status: 403, body: { error: 'not_owner' } });
    expect(await op(t, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new' })).toEqual({ status: 404, body: { error: 'unknown_state' } });
  });

  it.each(['owner-begin', 'owner-verify', 'peek', 'identify', 'consume'])('%s without a valid browserHash answers 400 and keeps the state', async (name) => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    const extra = { stage: 'new', installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' };
    expect((await op(t, { op: name, nonceHash, ...extra })).status).toBe(400);
    expect((await op(t, { op: name, nonceHash, browserHash: 'B1'.repeat(32), ...extra })).status).toBe(400);
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM integration_states').get()).toEqual({ n: 1 });
  });

  it('a second owner-begin replaces the browser, so the first browser then gets not_owner', async () => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    await own(t, nonceHash, 'slack');
    expect((await op(t, { op: 'owner-begin', nonceHash, browserHash: OTHER_BROWSER })).status).toBe(200);
    expect(owners(t)).toEqual([{ nonce_hash: nonceHash, browser_hash: OTHER_BROWSER, verified: 0 }]);
    expect(await op(t, { op: 'owner-verify', nonceHash, browserHash: BROWSER })).toEqual({ status: 403, body: { error: 'not_owner' } });
    expect(await op(t, { op: 'owner-verify', nonceHash, browserHash: OTHER_BROWSER })).toEqual({ status: 404, body: { error: 'unknown_state' } });
  });

  it('a re-begin after verify lets the newest browser verify and finish', async () => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    await own(t, nonceHash, 'slack');
    await own(t, nonceHash, 'slack', OTHER_BROWSER);
    expect((await op(t, { op: 'consume', nonceHash, browserHash: OTHER_BROWSER })).status).toBe(200);
  });

  it('owner-begin and owner-verify refuse a state past new; verify spends it', async () => {
    const t = setup();
    const nonceHash = await created(t, 'linear');
    await own(t, nonceHash);
    const identify = { op: 'identify', nonceHash, browserHash: BROWSER, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme' };
    expect((await t.internal(INTERNAL.integrationState, identify)).status).toBe(200);
    expect((await t.internal(INTERNAL.integrationState, { op: 'owner-begin', nonceHash, browserHash: OTHER_BROWSER })).status).toBe(404);
    expect(await t.internal(INTERNAL.integrationState, { op: 'owner-verify', nonceHash, browserHash: BROWSER })).toEqual({ status: 403, body: { error: 'not_owner' } });
    expect(t.db.prepare('SELECT COUNT(*) AS n FROM integration_states').get()).toEqual({ n: 0 });
  });

  it('spend deletes the state and its owner row once; an unknown state answers 404', async () => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    expect((await op(t, { op: 'owner-begin', nonceHash, browserHash: BROWSER })).status).toBe(200);
    expect(await op(t, { op: 'spend', nonceHash })).toEqual({ status: 200, body: { ok: true } });
    expect(owners(t)).toEqual([]);
    expect(await op(t, { op: 'spend', nonceHash })).toEqual({ status: 404, body: { error: 'unknown_state' } });
    expect((await op(t, { op: 'owner-begin', nonceHash: 'a'.repeat(64), browserHash: BROWSER })).status).toBe(404);
    expect((await op(t, { op: 'owner-verify', nonceHash: 'a'.repeat(64), browserHash: BROWSER })).status).toBe(404);
  });

  it('an owner row goes with its state at expiry', async () => {
    const t = setup({ slack: true });
    const nonceHash = await created(t);
    await own(t, nonceHash, 'slack');
    t.clock.now = NOW + INTEGRATION_STATE_TTL_MS;
    expect((await op(t, { op: 'spend', nonceHash })).status).toBe(404);
    expect(owners(t)).toEqual([]);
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

describe('integrations without the owner check (PAN-6957 D-12)', () => {
  it('answers integration_not_configured to install-start while list and token still work', async () => {
    const t = setup({ ownerCheck: false, slack: true });
    for (const provider of ['linear', 'slack']) {
      expect(await t.request(t.machine(ENV_1), { type: 'integration-install-start', requestId: 'r1', provider })).toMatchObject({
        type: 'error', code: 'integration_not_configured', requestId: 'r1',
      });
    }
    expect(t.db.prepare('SELECT * FROM integration_states').all()).toEqual([]);
    await indexInstall(t, 'org-1');
    expect(await t.request(t.machine(ENV_1), { type: 'integration-list', requestId: 'r2' })).toEqual({ type: 'integration-installs', requestId: 'r2', installs: [view('org-1')] });
    expect(await t.request(t.machine(ENV_1), { type: 'integration-token', requestId: 'r3', provider: 'linear', workspaceId: 'org-1', forceRefresh: false }))
      .toMatchObject({ type: 'integration-token-result', requestId: 'r3' });
  });
});

const EVENT_1 = '11111111-1111-4111-8111-111111111111';

function envelope(eventId: string, sessionId = 'session-1', kind: 'created' | 'prompted' = 'created'): Record<string, unknown> {
  return { v: 1, eventId, provider: 'linear', workspaceId: 'org-1', receivedAt: NOW, kind, sessionId, actorId: 'user-1', body: '{"type":"AgentSessionEvent"}' };
}

function eventRequest(eventId = EVENT_1, over: Record<string, unknown> = {}): Record<string, unknown> {
  const kind = (over['kind'] as 'created' | 'prompted' | undefined) ?? 'created';
  const sessionId = (over['sessionId'] as string | undefined) ?? 'session-1';
  return {
    provider: 'linear',
    workspaceId: 'org-1',
    environmentId: ENV_1,
    sessionId,
    kind,
    plaintextB64: Buffer.from(JSON.stringify(envelope(eventId, sessionId, kind))).toString('base64'),
    ...over,
  };
}

function heldRows(t: Setup): Array<{ event_id: string; environment_id: string; next_attempt_at: number | null }> {
  return t.db.prepare('SELECT event_id, environment_id, next_attempt_at FROM integration_events ORDER BY event_id').all() as Array<{
    event_id: string;
    environment_id: string;
    next_attempt_at: number | null;
  }>;
}

function integrationEvents(ws: FakeSocket): Array<Record<string, unknown>> {
  return ws.sent.filter((f) => f['type'] === 'integration-event');
}

async function hello(t: Setup, ws: FakeSocket, environmentId: string, keys: MachineKeyPair, label: string): Promise<void> {
  await t.host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({
    type: 'hello', protocol: 1, environmentId, label, publicKeyHex: keys.publicKey.toString('hex'), serverVersion: '0.93.0', linkProtocol: 1, endpoints: [],
  }));
}

describe('held integration events (PAN-6140 WI-8, D-6140-8)', () => {
  it('holds an event for an offline machine on a free plan and delivers it right after the welcome', async () => {
    const t = setup();
    expect(await t.internal(INTERNAL.integrationEvent, eventRequest())).toEqual({ status: 200, body: { delivered: false, label: 'Studio' } });
    expect(heldRows(t)).toEqual([{ event_id: EVENT_1, environment_id: ENV_1, next_attempt_at: null }]);
    expect(t.alarm.at).toBe(NOW + 86_400_000);
    // Nothing but the sealed copy is stored.
    const stored = t.db.prepare('SELECT * FROM integration_events').get() as Record<string, unknown>;
    expect(Buffer.from(stored['sealed'] as Uint8Array).toString('latin1')).not.toContain('AgentSessionEvent');

    const ws = t.unbound(ENV_1);
    await hello(t, ws, ENV_1, KEYS_1, 'Studio');
    const types = ws.sent.map((f) => f['type']);
    expect(types[0]).toBe('welcome');
    expect(types).toContain('integration-event');
    const frame = integrationEvents(ws)[0];
    expect(frame).toMatchObject({ type: 'integration-event', eventId: EVENT_1, provider: 'linear', workspaceId: 'org-1', receivedAt: NOW });
    const opened = openSealed(Buffer.from(String(frame?.['sealed']), 'base64'), KEYS_1);
    expect(JSON.parse(opened?.toString('utf8') ?? 'null')).toEqual(envelope(EVENT_1));
  });

  it('sends live to an online machine and deletes the row on integration-ack', async () => {
    const t = setup();
    const ws = t.machine(ENV_1);
    const other = t.machine(ENV_2);
    expect(await t.internal(INTERNAL.integrationEvent, eventRequest())).toEqual({ status: 200, body: { delivered: true, label: 'Studio' } });
    expect(integrationEvents(ws)).toHaveLength(1);
    expect(integrationEvents(other)).toHaveLength(0);

    // Another machine cannot ack it.
    await t.host.webSocketMessage(other as unknown as WebSocket, JSON.stringify({ type: 'integration-ack', eventId: EVENT_1 }));
    expect(heldRows(t)).toHaveLength(1);
    await t.host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: 'integration-ack', eventId: EVENT_1 }));
    expect(heldRows(t)).toEqual([]);
    expect(t.alarm.at).toBeNull();
  });

  it('re-sends after a 60 s nack through alarm()', async () => {
    const t = setup();
    const ws = t.machine(ENV_1);
    await t.internal(INTERNAL.integrationEvent, eventRequest());
    await t.host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: 'integration-nack', eventId: EVENT_1, retryAfterSeconds: 60 }));
    expect(heldRows(t)[0]?.next_attempt_at).toBe(NOW + 60_000);
    expect(t.alarm.at).toBe(NOW + 60_000);

    t.clock.now = NOW + 59_999;
    await t.host.alarm();
    expect(integrationEvents(ws)).toHaveLength(1);
    t.clock.now = NOW + 60_000;
    await t.host.alarm();
    expect(integrationEvents(ws)).toHaveLength(2);
    expect(heldRows(t)[0]?.next_attempt_at).toBeNull();
    expect(t.alarm.at).toBe(NOW + 86_400_000);
  });

  it('refuses a nack outside 60-3600 s and an ack without a UUID as bad_frame', async () => {
    const t = setup();
    const ws = t.machine(ENV_1);
    for (const frame of [
      { type: 'integration-nack', eventId: EVENT_1, retryAfterSeconds: 59 },
      { type: 'integration-nack', eventId: EVENT_1, retryAfterSeconds: 3601 },
      { type: 'integration-ack', eventId: 'not-a-uuid' },
    ]) {
      expect(await t.request(ws, frame)).toMatchObject({ type: 'error', code: 'bad_frame' });
    }
  });

  it('expires a held created event after 24 hours and reports it once through the install DO', async () => {
    const t = setup();
    await t.internal(INTERNAL.integrationEvent, eventRequest(EVENT_1));
    await t.internal(INTERNAL.integrationEvent, eventRequest('22222222-2222-4222-8222-222222222222', { kind: 'prompted', sessionId: 'session-2' }));
    t.clock.now = NOW + 86_400_000 - 1;
    await t.host.alarm();
    expect(heldRows(t)).toHaveLength(2);
    expect(t.installCalls).toEqual([]);

    t.clock.now = NOW + 86_400_000;
    await t.host.alarm();
    expect(heldRows(t)).toEqual([]);
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/expired', accountDo: DO_ID, body: { sessionId: 'session-1', label: 'Studio' } }]);
    await t.host.alarm();
    expect(t.installCalls).toHaveLength(1);
    expect(t.alarm.at).toBeNull();
  });

  it('answers 429 with the machine label once 500 events are held', async () => {
    const t = setup();
    const insert = t.db.prepare(
      `INSERT INTO integration_events (event_id, provider, workspace_id, environment_id, session_id, kind, received_at, size, sealed)
       VALUES (?, 'linear', 'org-1', ?, 's', 'created', ?, 1, x'00')`,
    );
    for (let i = 0; i < 500; i++) insert.run(`held-${i}`, ENV_1, NOW);
    expect(await t.internal(INTERNAL.integrationEvent, eventRequest())).toEqual({ status: 429, body: { error: 'full', label: 'Studio' } });
    expect(heldRows(t)).toHaveLength(500);
  });

  it('answers 404 unknown_machine for a machine the directory does not know', async () => {
    const t = setup();
    expect(await t.internal(INTERNAL.integrationEvent, eventRequest(EVENT_1, { environmentId: '00000000-0000-4000-8000-0000000000ff' })))
      .toEqual({ status: 404, body: { error: 'unknown_machine' } });
    expect(heldRows(t)).toEqual([]);
  });

  it('answers 400 to an envelope without a UUID event id', async () => {
    const t = setup();
    const bad = eventRequest(EVENT_1, { plaintextB64: Buffer.from(JSON.stringify({ eventId: 'nope' })).toString('base64') });
    expect((await t.internal(INTERNAL.integrationEvent, bad)).status).toBe(400);
    expect((await t.internal(INTERNAL.integrationEvent, eventRequest(EVENT_1, { kind: 'updated' }))).status).toBe(400);
  });
});

describe('integration teardown (PAN-6140 WI-8, D-6140-14, FR-12)', () => {
  async function withInstalls(): Promise<Setup> {
    const t = setup();
    await indexInstall(t, 'org-1', ENV_1);
    await indexInstall(t, 'org-2', ENV_2);
    await t.internal(INTERNAL.integrationEvent, eventRequest(EVENT_1));
    await t.internal(INTERNAL.integrationEvent, eventRequest('33333333-3333-4333-8333-333333333333', { environmentId: ENV_2, workspaceId: 'org-2' }));
    return t;
  }

  it('forget deletes the machine held events, uninstalls what targets it and drops the index row', async () => {
    const t = await withInstalls();
    const ws = t.machine(ENV_1);
    await t.host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: 'forget', environmentId: ENV_1 }));
    expect(heldRows(t).map((r) => r.environment_id)).toEqual([ENV_2]);
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/uninstall', accountDo: DO_ID, body: { environmentId: ENV_1, revoke: true } }]);
    expect(t.db.prepare('SELECT workspace_id FROM integration_installs').all()).toEqual([{ workspace_id: 'org-2' }]);
  });

  it('the account page Remove does the same', async () => {
    const t = await withInstalls();
    const res = await t.host.fetch(new Request(`https://directory${ACCOUNT_PATHS.removeMachine}`, { method: 'POST', body: JSON.stringify({ environmentId: ENV_1 }) }));
    expect(res.status).toBe(200);
    expect(heldRows(t).map((r) => r.environment_id)).toEqual([ENV_2]);
    expect(t.installCalls).toEqual([{ name: 'linear:org-1', path: '/uninstall', accountDo: DO_ID, body: { environmentId: ENV_1, revoke: true } }]);
    expect(t.db.prepare('SELECT workspace_id FROM integration_installs').all()).toEqual([{ workspace_id: 'org-2' }]);
  });

  const deleteAccount = (t: Setup): Promise<Response> => t.host.fetch(new Request(`https://directory${ACCOUNT_PATHS.deleteAccount}`, { method: 'POST' }));
  const indexed = (t: Setup): unknown[] => t.db.prepare('SELECT workspace_id FROM integration_installs ORDER BY workspace_id').all().map((r) => r['workspace_id']);
  const waiting = (t: Setup): unknown[] => t.db.prepare('SELECT workspace_id, environment_id, next_attempt_at FROM integration_removals').all().map((r) => Object.values(r));
  const uninstalls = (t: Setup): unknown[] => t.installCalls.filter((c) => c.path === '/uninstall').map((c) => [c.name, c.body]);

  it('/delete-account uninstalls every install and empties every table', async () => {
    const t = await withInstalls();
    const created = await t.internal(INTERNAL.integrationState, { op: 'create', provider: 'linear', environmentId: ENV_1 });
    const nonceHash = await sha256Hex(String(created.body['state']).split('.')[1] ?? '');
    expect((await t.internal(INTERNAL.integrationState, { op: 'owner-begin', nonceHash, browserHash: BROWSER })).status).toBe(200);
    expect((await deleteAccount(t)).status).toBe(200);
    expect(uninstalls(t)).toEqual([
      ['linear:org-1', { environmentId: null, revoke: true }],
      ['linear:org-2', { environmentId: null, revoke: true }],
    ]);
    for (const table of ACCOUNT_TABLES) expect(t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
  });

  /** Every answer that means the record can still be there (PAN-7695 D-6). */
  const FAILURES: Array<[string, () => Response]> = [
    ['answers 500', () => jsonAnswer({ error: 'internal_error' }, 500)],
    ['answers 503', () => jsonAnswer({ error: 'integration_not_configured' }, 503)],
    ['throws', () => { throw new Error('stub down'); }],
  ];

  it.each(FAILURES)('/delete-account answers 503 while an uninstall %s, keeps only that index row, and finishes on the next call (PAN-7695)', async (_name, failure) => {
    const t = await withInstalls();
    const ws = t.machine(ENV_2);
    const works = t.installAnswer['/uninstall']!;
    t.installAnswer['/uninstall'] = (call) => (call.name === 'linear:org-1' ? failure() : works(call));
    const res = await deleteAccount(t);
    expect([res.status, await res.json()]).toEqual([503, { error: 'uninstall_failed' }]);
    expect(uninstalls(t)).toHaveLength(2);
    expect(indexed(t)).toEqual(['org-1']);
    for (const table of ACCOUNT_TABLES) {
      expect(t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: table === 'integration_installs' ? 1 : 0 });
    }
    // The person's sockets do not wait for the connection.
    expect(ws.readyState).toBe(3);

    t.installAnswer['/uninstall'] = works;
    expect((await deleteAccount(t)).status).toBe(200);
    expect(uninstalls(t).at(-1)).toEqual(['linear:org-1', { environmentId: null, revoke: true }]);
    expect(uninstalls(t)).toHaveLength(3);
    expect(indexed(t)).toEqual([]);
  });

  it('/delete-account counts an install whose object answers 404 unknown_install as removed (PAN-7695)', async () => {
    const t = await withInstalls();
    t.installAnswer['/uninstall'] = () => jsonAnswer({ error: 'unknown_install' }, 404);
    expect((await deleteAccount(t)).status).toBe(200);
    expect(indexed(t)).toEqual([]);
  });

  it('/delete-account answers 503 when an install arrives while it uninstalls the others (PAN-7695)', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    const works = t.installAnswer['/uninstall']!;
    t.installAnswer['/uninstall'] = async (call) => {
      await indexInstall(t, 'org-late');
      return works(call);
    };
    expect((await deleteAccount(t)).status).toBe(503);
    expect(indexed(t)).toEqual(['org-late']);
  });

  /** Removes ENV_1 while the uninstall of org-1 fails; ENV_2 is online. */
  async function failedForget(failure: () => Response, viaPage = false): Promise<{ t: Setup; other: FakeSocket }> {
    const t = await withInstalls();
    // Without org-2's held event the alarm can only be the removal's.
    t.db.exec('DELETE FROM integration_events');
    const other = t.machine(ENV_2);
    t.installAnswer['/uninstall'] = failure;
    if (viaPage) {
      await t.host.fetch(new Request(`https://directory${ACCOUNT_PATHS.removeMachine}`, { method: 'POST', body: JSON.stringify({ environmentId: ENV_1 }) }));
    } else {
      await t.host.webSocketMessage(t.machine(ENV_1) as unknown as WebSocket, JSON.stringify({ type: 'forget', environmentId: ENV_1 }));
    }
    expect(uninstalls(t)).toEqual([['linear:org-1', { environmentId: ENV_1, revoke: true }]]);
    expect(indexed(t)).toEqual(['org-1', 'org-2']);
    expect(waiting(t)).toEqual([['org-1', ENV_1, NOW + INTEGRATION_REMOVAL_RETRY_MS]]);
    expect(t.alarm.at).toBe(NOW + INTEGRATION_REMOVAL_RETRY_MS);
    return { t, other };
  }

  it('retries a removal one hour later', () => {
    expect(INTEGRATION_REMOVAL_RETRY_MS).toBe(3_600_000);
  });

  it.each(FAILURES)('an uninstall that %s when its machine is removed is tried again by the alarm (PAN-7695)', async (_name, failure) => {
    for (const viaPage of [false, true]) {
      const { t, other } = await failedForget(failure, viaPage);
      // Not due yet: nothing is tried.
      t.clock.now = NOW + INTEGRATION_REMOVAL_RETRY_MS - 1;
      await t.host.alarm();
      expect(uninstalls(t)).toHaveLength(1);

      // Another failure waits one more hour.
      t.clock.now = NOW + INTEGRATION_REMOVAL_RETRY_MS;
      await t.host.alarm();
      expect(uninstalls(t)).toHaveLength(2);
      expect(indexed(t)).toEqual(['org-1', 'org-2']);
      expect(t.alarm.at).toBe(NOW + 2 * INTEGRATION_REMOVAL_RETRY_MS);

      t.installAnswer['/uninstall'] = () => jsonAnswer({ ok: true, removed: true, installedAt: NOW });
      t.clock.now = NOW + 2 * INTEGRATION_REMOVAL_RETRY_MS;
      other.sent.length = 0;
      await t.host.alarm();
      expect(uninstalls(t).at(-1)).toEqual(['linear:org-1', { environmentId: ENV_1, revoke: true }]);
      expect(indexed(t)).toEqual(['org-2']);
      expect(waiting(t)).toEqual([]);
      expect(t.alarm.at).toBeNull();
      expect(other.sent).toEqual([{ type: 'integration-changed' }]);
    }
  });

  it('notes the removal and sets the alarm before the first try, so a restart loses nothing (PAN-7695)', async () => {
    const t = await withInstalls();
    let during: unknown[] = [];
    t.installAnswer['/uninstall'] = () => {
      during = [waiting(t).length, t.alarm.at];
      return jsonAnswer({ ok: true, removed: true });
    };
    t.db.exec('DELETE FROM integration_events');
    await t.host.webSocketMessage(t.machine(ENV_1) as unknown as WebSocket, JSON.stringify({ type: 'forget', environmentId: ENV_1 }));
    expect(during).toEqual([1, NOW + INTEGRATION_REMOVAL_RETRY_MS]);
    expect(waiting(t)).toEqual([]);
  });

  it('settles a removal whose record belongs to another machine now, and keeps its index row (PAN-7695)', async () => {
    const { t } = await failedForget(() => jsonAnswer({ error: 'boom' }, 500));
    t.installAnswer['/uninstall'] = () => jsonAnswer({ ok: true, removed: false });
    t.clock.now = NOW + INTEGRATION_REMOVAL_RETRY_MS;
    await t.host.alarm();
    expect(indexed(t)).toEqual(['org-1', 'org-2']);
    expect(waiting(t)).toEqual([]);
  });

  it('a new install of the workspace clears its waiting removal, but a new sign-in of the machine does not (PAN-7695)', async () => {
    const { t } = await failedForget(() => jsonAnswer({ error: 'boom' }, 500));
    await hello(t, t.unbound(ENV_1), ENV_1, KEYS_1, 'Studio');
    expect(waiting(t)).toHaveLength(1);

    await indexInstall(t, 'org-1', ENV_2);
    expect(waiting(t)).toEqual([]);
    t.clock.now = NOW + INTEGRATION_REMOVAL_RETRY_MS;
    await t.host.alarm();
    expect(uninstalls(t)).toHaveLength(1);
    expect(indexed(t)).toEqual(['org-1', 'org-2']);
  });

  it('an install made while the alarm removes another one is not uninstalled (PAN-7695)', async () => {
    const t = setup();
    await indexInstall(t, 'org-1');
    await indexInstall(t, 'org-3');
    t.installAnswer['/uninstall'] = () => jsonAnswer({ error: 'boom' }, 500);
    await t.host.webSocketMessage(t.machine(ENV_1) as unknown as WebSocket, JSON.stringify({ type: 'forget', environmentId: ENV_1 }));
    expect(uninstalls(t)).toHaveLength(2);
    t.installAnswer['/uninstall'] = async () => {
      await indexInstall(t, 'org-3', ENV_2);
      return jsonAnswer({ ok: true, removed: true });
    };
    t.clock.now = NOW + INTEGRATION_REMOVAL_RETRY_MS;
    await t.host.alarm();
    expect(uninstalls(t).slice(2)).toEqual([['linear:org-1', { environmentId: ENV_1, revoke: true }]]);
    expect(indexed(t)).toEqual(['org-3']);
  });

  it('integration-list leaves out a connection that waits for its removal and whose object fails (PAN-7695)', async () => {
    const { t, other } = await failedForget(() => jsonAnswer({ error: 'boom' }, 500));
    t.installAnswer['/status'] = (call) => (call.name === 'linear:org-1' ? jsonAnswer({ error: 'boom' }, 500) : jsonAnswer(view('org-2', ENV_2)));
    expect(await t.request(other, { type: 'integration-list', requestId: 'r1' })).toEqual({ type: 'integration-installs', requestId: 'r1', installs: [view('org-2', ENV_2)] });
    expect(indexed(t)).toEqual(['org-1', 'org-2']);
    // Without the waiting removal, a failing object still fails the list.
    t.db.exec('DELETE FROM integration_removals');
    expect(await t.request(other, { type: 'integration-list', requestId: 'r2' })).toMatchObject({ type: 'error', code: 'upstream_unavailable' });
  });
});

describe('integration provider persistence (PAN-6506)', () => {
  const SLACK_EVENT = '33333333-3333-4333-8333-333333333333';
  const LEGACY_EVENT = '44444444-4444-4444-8444-444444444444';
  const HOLD = 86_400_000;

  function store(db: DatabaseSync, now = NOW): IntegrationAccountStore {
    return new IntegrationAccountStore(sqlShim(db), { now: () => now, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) });
  }

  function hold(target: IntegrationAccountStore, eventId: string, provider: 'linear' | 'slack', workspaceId: string): void {
    const result = target.intake({
      eventId,
      provider,
      workspaceId,
      environmentId: ENV_1,
      sessionId: 'session-1',
      kind: 'created',
      plaintext: new TextEncoder().encode(JSON.stringify({ eventId })),
      publicKeyHex: KEYS_1.publicKey.toString('hex'),
    });
    expect(result.ok).toBe(true);
  }

  it('reads held events and installs back with their stored provider after a restart', () => {
    const db = new DatabaseSync(':memory:');
    const before = store(db);
    hold(before, EVENT_1, 'linear', 'org-1');
    hold(before, SLACK_EVENT, 'slack', 'T1');
    before.upsertInstall({ provider: 'slack', workspaceId: 'T1', workspaceName: 'Acme', environmentId: ENV_1, installedAt: NOW });

    const after = store(db);
    const providers = Object.fromEntries(after.pendingFor(ENV_1).map((event) => [event.eventId, event.provider]));
    expect(providers).toEqual({ [EVENT_1]: 'linear', [SLACK_EVENT]: 'slack' });
    expect(after.installs()).toEqual([{ provider: 'slack', workspaceId: 'T1', workspaceName: 'Acme', environmentId: ENV_1, installedAt: NOW }]);
  });

  it('reads a row with an unknown stored provider as a legacy Linear row', () => {
    const db = new DatabaseSync(':memory:');
    const target = store(db);
    db.prepare(
      `INSERT INTO integration_events (event_id, provider, workspace_id, environment_id, session_id, kind, received_at, size, next_attempt_at, sealed)
       VALUES (?, 'legacy-x', 'org-1', ?, 'session-1', 'created', ?, 1, NULL, ?)`,
    ).run(LEGACY_EVENT, ENV_1, NOW, new Uint8Array([1]));
    db.prepare(
      `INSERT INTO integration_installs (provider, workspace_id, workspace_name, environment_id, installed_at) VALUES ('legacy-x', 'org-1', 'Acme', ?, ?)`,
    ).run(ENV_1, NOW);
    expect(target.pendingFor(ENV_1).map((event) => event.provider)).toEqual(['linear']);
    expect(target.installs().map((row) => row.provider)).toEqual(['linear']);
  });

  it('expires a held Slack created event with its provider', () => {
    const db = new DatabaseSync(':memory:');
    hold(store(db), SLACK_EVENT, 'slack', 'T1');
    expect(store(db).expire(NOW + HOLD)).toEqual([{ provider: 'slack', workspaceId: 'T1', environmentId: ENV_1, sessionId: 'session-1' }]);
  });

  it('reports an expired held event through the install DO named by its provider', async () => {
    const t = setup();
    await t.internal(INTERNAL.integrationEvent, eventRequest(EVENT_1));
    // A held Slack row (PAN-6141 will write these) is reported through the Slack install DO.
    t.db.prepare(
      `INSERT INTO integration_events (event_id, provider, workspace_id, environment_id, session_id, kind, received_at, size, next_attempt_at, sealed)
       VALUES (?, 'slack', 'T1', ?, 'session-9', 'created', ?, 1, NULL, ?)`,
    ).run(SLACK_EVENT, ENV_1, NOW, new Uint8Array([1]));
    t.clock.now = NOW + HOLD;
    await t.host.alarm();
    expect(t.installCalls.map((call) => [call.name, call.path])).toEqual([
      ['linear:org-1', '/expired'],
      ['slack:T1', '/expired'],
    ]);
  });
});

describe('Slack beside Linear (PAN-6141 WI-7)', () => {
  function slackView(workspaceId: string): Record<string, unknown> {
    return { ...view(workspaceId), provider: 'slack' };
  }

  async function indexSlack(t: Setup, workspaceId: string, environmentId = ENV_1): Promise<void> {
    const res = await t.internal(INTERNAL.integrationInstalled, {
      provider: 'slack', workspaceId, workspaceName: `Workspace ${workspaceId}`, environmentId, installedAt: NOW + 1,
    });
    expect(res.status).toBe(200);
  }

  it('answers a slack install-start with a /i/slack/install URL when the Slack secrets are set', async () => {
    const t = setup({ slack: true });
    const answer = await t.request(t.machine(ENV_1), { type: 'integration-install-start', requestId: 'r1', provider: 'slack' });
    expect(answer).toMatchObject({ type: 'integration-install-url', requestId: 'r1', expiresAt: NOW + INTEGRATION_STATE_TTL_MS });
    expect(String(answer?.['url'])).toMatch(new RegExp(`^https://connect\\.test/i/slack/install\\?state=${DO_ID}\\.[0-9a-f]{32}$`));
    const rows = t.db.prepare('SELECT provider FROM integration_states').all();
    expect(rows).toEqual([{ provider: 'slack' }]);
  });

  it('gates each frame on its own provider: Slack alone serves Slack and refuses Linear', async () => {
    const t = setup({ linear: false, slack: true });
    const ws = t.machine(ENV_1);
    expect(await t.request(ws, { type: 'integration-install-start', requestId: 'r1', provider: 'linear' }))
      .toMatchObject({ type: 'error', code: 'integration_not_configured', requestId: 'r1' });
    expect(await t.request(ws, { type: 'integration-install-start', requestId: 'r2', provider: 'slack' }))
      .toMatchObject({ type: 'integration-install-url', requestId: 'r2' });
    expect(await t.request(ws, { type: 'integration-list', requestId: 'r3' })).toEqual({ type: 'integration-installs', requestId: 'r3', installs: [] });
  });

  it('lists the Linear install and keeps the Slack index row when the Slack install DO answers 503', async () => {
    const t = setup({ slack: true });
    await indexInstall(t, 'org-1');
    await indexSlack(t, 'T1');
    t.installAnswer['/status'] = (call) =>
      call.name === 'slack:T1' ? jsonAnswer({ error: 'integration_not_configured' }, 503) : jsonAnswer(view('org-1'));
    const answer = await t.request(t.machine(ENV_1), { type: 'integration-list', requestId: 'r1' });
    expect(answer).toEqual({ type: 'integration-installs', requestId: 'r1', installs: [view('org-1')] });
    expect(t.db.prepare('SELECT provider, workspace_id FROM integration_installs ORDER BY provider').all()).toEqual([
      { provider: 'linear', workspace_id: 'org-1' },
      { provider: 'slack', workspace_id: 'T1' },
    ]);

    t.installAnswer['/status'] = (call) => jsonAnswer(call.name === 'slack:T1' ? slackView('T1') : view('org-1'));
    const both = await t.request(t.machine(ENV_1), { type: 'integration-list', requestId: 'r2' });
    expect(both).toEqual({ type: 'integration-installs', requestId: 'r2', installs: [view('org-1'), slackView('T1')] });
  });

  it('sends X-Connect-Provider with the row provider on every install DO request', async () => {
    const t = setup({ slack: true });
    await indexInstall(t, 'org-1');
    await indexSlack(t, 'T1');
    t.installAnswer['/status'] = (call) => jsonAnswer(call.name === 'slack:T1' ? slackView('T1') : view('org-1'));
    t.installAnswer['/allowlist'] = (call) => jsonAnswer(call.name === 'slack:T1' ? slackView('T1') : view('org-1'));
    const ws = t.machine(ENV_1);
    await hello(t, ws, ENV_1, KEYS_1, 'Studio');
    await t.request(ws, { type: 'integration-list', requestId: 'r1' });
    await t.request(ws, { type: 'integration-allowlist', requestId: 'r2', provider: 'slack', workspaceId: 'T1', add: [], remove: [] });
    expect(await t.request(ws, { type: 'integration-token', requestId: 'r3', provider: 'slack', workspaceId: 'T1', forceRefresh: false }))
      .toMatchObject({ type: 'integration-token-result', requestId: 'r3' });
    await t.request(ws, { type: 'integration-uninstall', requestId: 'r4', provider: 'linear', workspaceId: 'org-1' });
    expect(t.installCalls.length).toBeGreaterThan(4);
    expect(t.installCalls.map((c, i) => [c.name, t.installProviders[i]])).toEqual(
      t.installCalls.map((c) => [c.name, c.name.slice(0, c.name.indexOf(':'))]),
    );
    expect(t.installProviders).toContain('slack');
    expect(t.installProviders).toContain('linear');
  });

  it('binds install states to their provider: a Linear op cannot peek, identify or consume a Slack state', async () => {
    const t = setup({ slack: true });
    const created = await t.internal(INTERNAL.integrationState, { op: 'create', provider: 'slack', environmentId: ENV_1 });
    expect(created.status).toBe(200);
    const nonceHash = await sha256Hex(String(created.body['state']).split('.')[1] ?? '');
    await own(t, nonceHash, 'slack');

    // A state op without a provider means Linear: it must not see the Slack state, and the state must survive.
    expect(await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new' })).toEqual({ status: 404, body: { error: 'unknown_state' } });
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new', provider: 'linear' })).status).toBe(404);
    expect((await t.internal(INTERNAL.integrationState, {
      op: 'identify', nonceHash, browserHash: BROWSER, installer: { id: 'user-1', name: 'Ada' }, workspaceId: 'org-1', workspaceName: 'Acme',
    })).status).toBe(404);
    expect(await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER })).toEqual({ status: 404, body: { error: 'unknown_state' } });
    expect((await t.internal(INTERNAL.integrationState, { op: 'spend', nonceHash, provider: 'linear' })).status).toBe(404);
    expect(t.db.prepare('SELECT stage FROM integration_states').all()).toEqual([{ stage: 'new' }]);

    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash, browserHash: BROWSER, stage: 'new', provider: 'slack' })).status).toBe(200);
    expect(await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER, provider: 'slack' })).toEqual({
      status: 200,
      body: { ok: true, environmentId: ENV_1, installer: null, workspaceId: null, workspaceName: null },
    });
    expect((await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER, provider: 'slack' })).status).toBe(404);
  });

  it('a Slack op cannot complete a Linear state', async () => {
    const t = setup({ slack: true });
    const created = await t.internal(INTERNAL.integrationState, { op: 'create', provider: 'linear', environmentId: ENV_1 });
    const nonceHash = await sha256Hex(String(created.body['state']).split('.')[1] ?? '');
    await own(t, nonceHash);
    expect((await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER, provider: 'slack' })).status).toBe(404);
    expect((await t.internal(INTERNAL.integrationState, { op: 'consume', nonceHash, browserHash: BROWSER })).status).toBe(200);
  });

  it('accepts slack on the internal install and removal paths and refuses an unknown provider', async () => {
    const t = setup({ slack: true });
    await indexSlack(t, 'T1');
    expect(t.db.prepare('SELECT provider, workspace_id FROM integration_installs').all()).toEqual([{ provider: 'slack', workspace_id: 'T1' }]);
    expect((await t.internal(INTERNAL.integrationRemoved, { provider: 'slack', workspaceId: 'T1' })).status).toBe(200);
    expect(t.db.prepare('SELECT * FROM integration_installs').all()).toEqual([]);
    for (const provider of ['teams', 'github']) {
      expect((await t.internal(INTERNAL.integrationRemoved, { provider, workspaceId: 'T1' })).status).toBe(400);
    }
    expect((await t.internal(INTERNAL.integrationState, { op: 'peek', nonceHash: 'a'.repeat(64), stage: 'new', provider: 'teams' })).status).toBe(400);
  });
});

describe('google chat requests (PAN-7672 WI-3)', () => {
  const index = async (t: Setup, provider: string, workspaceId: string) =>
    expect((await t.internal(INTERNAL.integrationInstalled, { provider, workspaceId, workspaceName: 'Ada', environmentId: ENV_1, installedAt: NOW })).status).toBe(200);

  it('refuses a machine token with bad_frame and asks no install object (D-5)', async () => {
    const t = setup({ googleChat: true });
    await index(t, 'google-chat', '42');
    expect(await t.request(t.machine(ENV_1), { type: 'integration-token', requestId: 'r1', provider: 'google-chat', workspaceId: '42', forceRefresh: false })).toEqual({
      type: 'error', code: 'bad_frame', message: 'This provider does not support that request', requestId: 'r1',
    });
    expect(t.installCalls).toEqual([]);
  });

  it('starts an install, and edits the allowlist and uninstalls through the google-chat object', async () => {
    const t = setup({ googleChat: true });
    const ws = t.machine(ENV_1);
    const started = await t.request(ws, { type: 'integration-install-start', requestId: 'r1', provider: 'google-chat' });
    expect(started?.['url']).toMatch(new RegExp(`^https://connect\\.test/i/google-chat/install\\?state=${DO_ID}\\.[0-9a-f]{32}$`));
    await index(t, 'google-chat', '42');
    await t.request(ws, { type: 'integration-allowlist', requestId: 'r2', provider: 'google-chat', workspaceId: '42', add: [{ id: '43', name: 'Bo' }], remove: [] });
    await t.request(ws, { type: 'integration-uninstall', requestId: 'r3', provider: 'google-chat', workspaceId: '42' });
    expect(t.installCalls.map((call) => `${call.name}${call.path}`)).toEqual(['google-chat:42/allowlist', 'google-chat:42/status', 'google-chat:42/uninstall']);
    expect(new Set(t.installProviders)).toEqual(new Set(['google-chat']));
  });

  it('answers integration_not_configured without the values, and still lists the other providers', async () => {
    const t = setup({ slack: true });
    const ws = t.machine(ENV_1);
    for (const [provider, workspaceId] of [['linear', 'org-1'], ['slack', 'T1'], ['jira', 'grant-1']] as const) await index(t, provider, workspaceId);
    t.installAnswer['/status'] = (call) => jsonAnswer(view(call.name));
    expect(await t.request(ws, { type: 'integration-install-start', requestId: 'r1', provider: 'google-chat' })).toMatchObject({ type: 'error', code: 'integration_not_configured', requestId: 'r1' });
    expect(t.db.prepare('SELECT * FROM integration_states').all()).toEqual([]);
    const listed = await t.request(ws, { type: 'integration-list', requestId: 'r2' });
    expect((listed?.['installs'] as Array<{ workspaceId: string }>).map((install) => install.workspaceId)).toEqual(['jira:grant-1', 'linear:org-1', 'slack:T1']);
  });
});

describe('integration-chat (PAN-7717 WI-2)', () => {
  const call = { op: 'post', postId: 'p1', space: 'AAAA', thread: null, viewer: null, message: { kind: 'text', text: 'Done.' } };
  const frame = (over: Record<string, unknown> = {}) => ({ type: 'integration-chat', requestId: 'r1', provider: 'google-chat', workspaceId: '42', call, ...over });
  async function world() {
    const t = setup({ googleChat: true, slack: true });
    await t.internal(INTERNAL.integrationInstalled, { provider: 'google-chat', workspaceId: '42', workspaceName: 'Ada', environmentId: ENV_1, installedAt: NOW });
    return t;
  }

  it('hands the target machine\'s call to the connection and returns its answer or its refusal', async () => {
    const t = await world();
    const results = [{ ok: true, answer: { op: 'post', thread: 't_1' } }, { ok: false, error: 'try_later', retryAfterSeconds: 7 }];
    t.installAnswer['/chat'] = () => jsonAnswer(results.shift());
    const ws = t.machine(ENV_1);
    expect(await t.request(ws, frame())).toEqual({ type: 'integration-chat-result', requestId: 'r1', ok: true, answer: { op: 'post', thread: 't_1' } });
    expect(await t.request(ws, frame({ requestId: 'r2' }))).toEqual({ type: 'integration-chat-result', requestId: 'r2', ok: false, error: 'try_later', retryAfterSeconds: 7 });
    expect(t.installCalls[0]).toEqual({ name: 'google-chat:42', path: '/chat', accountDo: DO_ID, body: { environmentId: ENV_1, call } });
    expect(t.installProviders).toEqual(['google-chat', 'google-chat']);
  });

  it('refuses another machine of the account, an unknown connection and another provider, and asks no connection', async () => {
    const t = await world();
    expect(await t.request(t.machine(ENV_2), frame())).toMatchObject({ type: 'error', code: 'not_target_machine', requestId: 'r1' });
    const ws = t.machine(ENV_1);
    expect(await t.request(ws, frame({ workspaceId: '43' }))).toMatchObject({ type: 'error', code: 'unknown_install', requestId: 'r1' });
    // Linear and Slack are configured here and Jira is not: the answer is the same.
    for (const provider of ['linear', 'slack', 'jira']) expect(await t.request(ws, frame({ provider })), provider).toMatchObject({ type: 'error', code: 'bad_frame', requestId: 'r1' });
    expect(t.installCalls).toEqual([]);
  });

  it('answers upstream_unavailable when Google did not answer the connection', async () => {
    const t = await world();
    t.installAnswer['/chat'] = () => jsonAnswer({ error: 'upstream_unavailable' }, 502);
    expect(await t.request(t.machine(ENV_1), frame())).toMatchObject({ type: 'error', code: 'upstream_unavailable', requestId: 'r1' });
  });

  it('answers bad_frame to a phone, and to a call that does not decode', async () => {
    const t = await world();
    expect(await t.request(t.phone(), frame())).toMatchObject({ type: 'error', code: 'bad_frame' });
    expect(await t.request(t.machine(ENV_1), frame({ call: { op: 'raw', url: 'https://chat.googleapis.com' } }))).toMatchObject({ type: 'error', code: 'bad_frame' });
    expect(t.installCalls).toEqual([]);
  });
});

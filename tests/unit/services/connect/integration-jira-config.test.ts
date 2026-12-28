/**
 * PAN-6924 WI-1: Jira in the Connect configuration and the account DO's Jira refusals, through
 * DirectoryHost on a fake Durable Object context (node:sqlite storage) with a stub INSTALLS namespace.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { DirectoryHost } from '../../../../services/connect/src/directory.ts';
import { SCHEMA } from '../../../../services/connect/src/directory-store.ts';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { INTERNAL, jiraInstallsOpen, parseJiraConfig, parseOwnerCheckConfig } from '../../../../services/connect/src/env.ts';
import { handle } from '../../../../services/connect/src/routes.ts';

const NOW = Date.UTC(2026, 11, 20, 12);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const GONE = '00000000-0000-4000-8000-000000000009';
const GRANT = 'ab'.repeat(32);
const TOKEN_KEYS = { INTEGRATION_TOKEN_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}` };
const JIRA = { JIRA_CLIENT_ID: 'jira-client-id-value', JIRA_CLIENT_SECRET: 'jira-client-secret-value', ...TOKEN_KEYS };
const LINEAR = { LINEAR_CLIENT_ID: 'l-id', LINEAR_CLIENT_SECRET: 'l-secret', LINEAR_WEBHOOK_SECRET: 'l-hook', ...TOKEN_KEYS };
const SLACK = { SLACK_CLIENT_ID: 's-id', SLACK_CLIENT_SECRET: 's-secret', SLACK_SIGNING_SECRET: 's-sign', ...TOKEN_KEYS };

const deps: Deps = {
  now: () => NOW,
  fetch: () => Promise.reject(new Error('unexpected outbound fetch')),
  randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
};

interface Socket {
  sent: Array<Record<string, unknown>>;
}

function setup(secrets: Partial<Env>) {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: Array<string | number | null | ArrayBuffer>) {
      const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  for (const statement of SCHEMA) sql.exec(statement);
  for (const env of [ENV_1, ENV_2]) {
    sql.exec(
      `INSERT INTO machines (environment_id, label, public_key_hex, fingerprint, endpoints_json, server_version, device_id, registered_at, last_seen_at)
       VALUES (?, 'Studio', ?, 'fp', '[]', '0.93.0', ?, ?, ?)`,
      env, '11'.repeat(32), `d-${env}`, NOW, NOW,
    );
  }
  const installCalls: Array<{ name: string; path: string }> = [];
  const INSTALLS = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (url: string) => {
        installCalls.push({ name: id.name, path: new URL(url).pathname });
        return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200 });
      },
    }),
  } as unknown as DurableObjectNamespace;
  const sockets: Socket[] = [];
  const ctx = {
    id: { toString: () => 'cd'.repeat(32) },
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} },
    getWebSockets: () => sockets,
    setWebSocketAutoResponse: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    waitUntil: () => {},
  } as unknown as DurableObjectState;
  const host = new DirectoryHost(ctx, { PUBLIC_BASE_URL: 'https://connect.test', ACCOUNT_BASE_URL: OWNER_CHECK.ACCOUNT_BASE_URL, INSTALLS, DEVICE_RECHECK_MS: '0', ...secrets } as unknown as Env, deps);

  return {
    installCalls,
    indexRows: () => db.prepare('SELECT provider, workspace_id, environment_id FROM integration_installs').all(),
    eventRows: () => db.prepare('SELECT * FROM integration_events').all(),
    async request(environmentId: string, frame: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
      const attachment: unknown = {
        environmentId,
        identity: { userId: 'u', githubId: 1, deviceId: 'd', environmentId: null, plan: 'free', maxDevices: 3 },
        verifiedAt: NOW,
      };
      const ws = {
        readyState: 1,
        sent: [] as Array<Record<string, unknown>>,
        send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); },
        close() {},
        deserializeAttachment: () => attachment,
        serializeAttachment() {},
      };
      sockets.push(ws);
      await host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ requestId: 'r1', ...frame }));
      return ws.sent.find((sent) => sent['requestId'] === 'r1');
    },
    async internal(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
      const res = await host.fetch(new Request(`https://directory${path}`, { method: 'POST', body: JSON.stringify(body) }));
      return { status: res.status, body: await res.json() };
    },
  };
}

/** PAN-6957: the owner check's account origin, needed for any new sign-in. */
const OWNER_CHECK = { ACCOUNT_BASE_URL: 'https://account.test' };

const installed = (provider: string, environmentId: string) => ({
  provider, workspaceId: GRANT, workspaceName: 'https://acme.atlassian.net', environmentId, installedAt: NOW,
});
const start = (provider: string) => ({ type: 'integration-install-start', provider });
const uninstall = { type: 'integration-uninstall', provider: 'jira', workspaceId: GRANT };

beforeAll(() => {
  (globalThis as Record<string, unknown>)['WebSocketRequestResponsePair'] ??= class { constructor(readonly request: string, readonly response: string) {} };
});

describe('Jira in the Connect configuration (PAN-6924 WI-1)', () => {
  it('missing Jira secrets leave Linear and Slack available', async () => {
    const t = setup({ ...LINEAR, ...SLACK });
    expect(await t.request(ENV_1, start('jira'))).toMatchObject({ type: 'error', code: 'integration_not_configured' });
    expect(await t.request(ENV_1, start('linear'))).toMatchObject({ type: 'integration-install-url' });
    expect(await t.request(ENV_1, start('slack'))).toMatchObject({ type: 'integration-install-url' });
  });

  it('starts a Jira sign-in with Jira alone configured', async () => {
    const t = setup(JIRA);
    const answer = await t.request(ENV_1, start('jira'));
    expect(answer).toMatchObject({ type: 'integration-install-url' });
    expect(String(answer?.['url'])).toMatch(/^https:\/\/connect\.test\/i\/jira\/install\?state=(cd){32}\.[0-9a-f]{32}$/);
    expect(await t.request(ENV_1, start('linear'))).toMatchObject({ type: 'error', code: 'integration_not_configured' });
  });

  it('needs both secrets, the token keys and an https public URL', () => {
    const env = { PUBLIC_BASE_URL: 'https://connect.test', ...JIRA } as unknown as Env;
    expect(parseJiraConfig(env)).toEqual({ clientId: 'jira-client-id-value', clientSecret: 'jira-client-secret-value', tokenKeysRaw: TOKEN_KEYS.INTEGRATION_TOKEN_KEYS });
    for (const name of ['JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'INTEGRATION_TOKEN_KEYS', 'PUBLIC_BASE_URL'] as const) {
      for (const missing of [undefined, '', '  ']) expect(parseJiraConfig({ ...env, [name]: missing }), `${name}=${String(missing)}`).toBeNull();
    }
    for (const url of ['http://connect.test', 'connect.test']) expect(parseJiraConfig({ ...env, PUBLIC_BASE_URL: url }), url).toBeNull();
  });

  it('reports jira in /healthz as a boolean, false while sign-ins are paused', async () => {
    const health = async (over: Partial<Env>): Promise<string> =>
      (await handle(new Request('https://connect.test/healthz'), { PUBLIC_BASE_URL: 'https://connect.test', ...OWNER_CHECK, ...over } as unknown as Env, deps)).text();
    const ready = await health(JIRA);
    expect(JSON.parse(ready)).toEqual({ ok: true, configured: true, turn: false, apns: false, fcm: false, linear: false, slack: false, jira: true, googleChat: false });
    for (const value of Object.values(JIRA)) expect(ready).not.toContain(value);
    expect(JSON.parse(await health({ ...JIRA, ...LINEAR, ...SLACK }))).toMatchObject({ linear: true, slack: true, jira: true });
    for (const over of [{}, { ...JIRA, JIRA_CLIENT_SECRET: undefined }, { ...JIRA, INTEGRATION_TOKEN_KEYS: undefined }, { ...JIRA, JIRA_INSTALLS_PAUSED: '1' }]) {
      expect(JSON.parse(await health(over))).toMatchObject({ jira: false });
    }
  });

  it('a Jira sign-in needs the owner check: no, http or path-carrying ACCOUNT_BASE_URL reads as paused (PAN-6957)', async () => {
    const env = { PUBLIC_BASE_URL: 'https://connect.test', ...JIRA, ...OWNER_CHECK } as unknown as Env;
    expect(jiraInstallsOpen(env)).toBe(true);
    expect(parseOwnerCheckConfig({ ...env, ACCOUNT_BASE_URL: ' https://account.test/ ' })).toEqual({ accountBaseUrl: 'https://account.test' });
    for (const value of [undefined, '', 'http://account.test', 'https://account.test/x', 'https://account.test/?a=1', 'https://u:p@account.test', 'account.test']) {
      expect(parseOwnerCheckConfig({ ...env, ACCOUNT_BASE_URL: value }), String(value)).toBeNull();
      expect(jiraInstallsOpen({ ...env, ACCOUNT_BASE_URL: value }), String(value)).toBe(false);
    }
    const health = await handle(new Request('https://connect.test/healthz'), { ...env, ACCOUNT_BASE_URL: undefined }, deps);
    expect(await health.json()).toMatchObject({ jira: false });
    const t = setup({ ...JIRA, ACCOUNT_BASE_URL: undefined });
    expect(await t.request(ENV_1, start('jira'))).toMatchObject({ type: 'error', code: 'integration_not_configured' });
  });

  it('a pause refuses new sign-ins only', async () => {
    const t = setup({ ...JIRA, JIRA_INSTALLS_PAUSED: '1' });
    expect(await t.request(ENV_1, start('jira'))).toMatchObject({ type: 'error', code: 'integration_not_configured' });
    expect((await t.internal(INTERNAL.integrationInstalled, installed('jira', ENV_1))).status).toBe(200);
    await t.request(ENV_1, { type: 'integration-token', provider: 'jira', workspaceId: GRANT, forceRefresh: false });
    expect(t.installCalls).toEqual([{ name: `jira:${GRANT}`, path: '/token' }]);
  });
});

describe('what the account object refuses for Jira (PAN-6924 WI-1)', () => {
  it('a Jira install cannot receive a delegation event or allowlist edit', async () => {
    const t = setup(JIRA);
    await t.internal(INTERNAL.integrationInstalled, installed('jira', ENV_1));
    expect(await t.request(ENV_1, { type: 'integration-allowlist', provider: 'jira', workspaceId: GRANT, add: [{ id: 'u-2', name: 'Bo' }], remove: [] }))
      .toMatchObject({ type: 'error', code: 'bad_frame' });
    const envelope = { eventId: '00000000-0000-4000-8000-00000000000e' };
    const event = { workspaceId: GRANT, environmentId: ENV_1, sessionId: 's-1', kind: 'created', plaintextB64: Buffer.from(JSON.stringify(envelope)).toString('base64') };
    expect(await t.internal(INTERNAL.integrationEvent, { ...event, provider: 'jira' })).toEqual({ status: 400, body: { error: 'bad_request' } });
    expect(t.eventRows()).toEqual([]);
    expect(t.installCalls).toEqual([]);
    // The same body is a valid event for a provider that has them.
    expect((await t.internal(INTERNAL.integrationEvent, { ...event, provider: 'linear' })).status).toBe(200);
  });

  it('a machine that left the directory gets no Jira index row', async () => {
    const t = setup({ ...JIRA, ...LINEAR });
    expect(await t.internal(INTERNAL.integrationInstalled, installed('jira', GONE))).toEqual({ status: 404, body: { error: 'unknown_machine' } });
    expect(t.indexRows()).toEqual([]);
    // Linear keeps its own rule.
    expect((await t.internal(INTERNAL.integrationInstalled, installed('linear', GONE))).status).toBe(200);
  });

  it('only the target machine can remove a Jira grant', async () => {
    const t = setup(JIRA);
    await t.internal(INTERNAL.integrationInstalled, installed('jira', ENV_1));
    expect(await t.request(ENV_2, uninstall)).toMatchObject({ type: 'error', code: 'not_target_machine' });
    expect(t.installCalls).toEqual([]);
    expect(t.indexRows()).toEqual([{ provider: 'jira', workspace_id: GRANT, environment_id: ENV_1 }]);
    expect(await t.request(ENV_1, uninstall)).toMatchObject({ type: 'integration-installs', installs: [] });
    expect(t.installCalls).toEqual([{ name: `jira:${GRANT}`, path: '/uninstall' }]);
  });

  it('removes a Jira grant after the Jira secrets are gone', async () => {
    const t = setup({});
    await t.internal(INTERNAL.integrationInstalled, installed('jira', ENV_1));
    expect(await t.request(ENV_1, uninstall)).toMatchObject({ type: 'integration-installs', installs: [] });
    expect(t.indexRows()).toEqual([]);
  });
});

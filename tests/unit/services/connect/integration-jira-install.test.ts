/**
 * PAN-6924 WI-3: JiraInstallHost against a fake Durable Object context (node:sqlite storage), a stub
 * account DO namespace and a stub Atlassian token endpoint.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { IntegrationInstallHost } from '../../../../services/connect/src/integrations/install.ts';
import { JiraInstallHost } from '../../../../services/connect/src/integrations/jira-install.ts';
import { installHostFor } from '../../../../services/connect/src/integrations/slack-install.ts';
import { decryptToken, parseTokenKeys } from '../../../../services/connect/src/integrations/token-crypto.ts';
import { eventually } from '../../../helpers/eventually.ts';

const NOW = Date.UTC(2026, 11, 20, 12);
const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const GRANT = 'cd'.repeat(32);
const SITE = 'https://acme.atlassian.net';
const CLOUD_ID = '1324a887-45db-1bf4-1e99-ef0ff456d421';
const PERSON = '557058:f58131cb-b67d';
const KEYS = `k1:${Buffer.alloc(32, 1).toString('base64')}`;
const SECRETS = { PUBLIC_BASE_URL: 'https://connect.test', JIRA_CLIENT_ID: 'jira-client', JIRA_CLIENT_SECRET: 'jira-secret', INTEGRATION_TOKEN_KEYS: KEYS };

function storageOf(db: DatabaseSync): DurableObjectStorage {
  const sql = {
    exec(query: string, ...params: Array<string | number | null>) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const transactionSync = <T>(closure: () => T): T => {
    db.exec('SAVEPOINT t');
    try {
      const value = closure();
      db.exec('RELEASE t');
      return value;
    } catch (err) {
      db.exec('ROLLBACK TO t');
      db.exec('RELEASE t');
      throw err;
    }
  };
  return { sql, transactionSync } as unknown as DurableObjectStorage;
}

function setup() {
  const db = new DatabaseSync(':memory:');
  const ctx = { storage: storageOf(db), waitUntil: () => {} } as unknown as DurableObjectState;
  const clock = { now: NOW };
  const accountCalls: Array<{ doId: string; path: string; body: Record<string, unknown> }> = [];
  /** The account DO's next answers; an empty queue answers 200. */
  const accountAnswers: Array<() => Response | Promise<Response>> = [];
  const DIRECTORY = {
    idFromString: (hex: string) => ({ hex }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        accountCalls.push({ doId: id.hex, path: new URL(url).pathname, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return (accountAnswers.shift() ?? (() => new Response('{}')))();
      },
    }),
  } as unknown as DurableObjectNamespace;
  const env: Record<string, unknown> = { DIRECTORY, ...SECRETS };
  const deps: Deps = {
    now: () => clock.now,
    fetch: async () => { throw new Error('unexpected request'); },
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
  const open = () => new JiraInstallHost(ctx, env as unknown as Env, deps);
  return { db, ctx, env, deps, clock, accountCalls, accountAnswers, open, h: open() };
}

type Setup = ReturnType<typeof setup>;

async function post(t: Setup, path: string, body: unknown, accountDoId?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { [HDR_PROVIDER]: 'jira', ...(accountDoId === undefined ? {} : { [HDR_ACCOUNT_DO]: accountDoId }) };
  const res = await t.h.fetch(new Request(`https://install${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const grant = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  accountDoId: ACCOUNT_A, environmentId: ENV_1, workspaceId: GRANT, site: SITE, cloudId: CLOUD_ID, accountId: PERSON,
  displayName: 'Ada', accessToken: 'access-token-1', refreshToken: 'refresh-token-1', expiresIn: 3600, ...over,
});

interface Row { status: string; installed_at: number; access_ct: string | null; refresh_ct: string | null; access_expires_at: number | null; installer_id: string; app_user_id: string }
const row = (t: Setup): Row | undefined => t.db.prepare('SELECT * FROM install').get() as Row | undefined;
const meta = (t: Setup) => t.db.prepare('SELECT cloud_id, revision FROM jira_meta').get() as { cloud_id: string | null; revision: number } | undefined;

async function plain(ct: string | null | undefined, kind: 'access' | 'refresh'): Promise<string> {
  const keys = parseTokenKeys(KEYS);
  if (keys === null || typeof ct !== 'string') throw new Error('no ciphertext');
  return (await decryptToken(keys, ct, `jira:${GRANT}:${kind}`)).plaintext;
}

async function installed(): Promise<Setup> {
  const t = setup();
  expect(await post(t, INSTALL_PATHS.install, grant())).toEqual({ status: 200, body: { ok: true } });
  return t;
}

describe('JiraInstallHost install and uninstall (PAN-6924 WI-3)', () => {
  it('stores both tokens only as ciphertext and shows the site', async () => {
    const t = await installed();
    for (const { name } of t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
      const text = JSON.stringify(t.db.prepare(`SELECT * FROM ${name}`).all());
      expect(text, name).not.toMatch(/access-token-1|refresh-token-1/);
    }
    expect(await plain(row(t)?.access_ct, 'access')).toBe('access-token-1');
    expect(await plain(row(t)?.refresh_ct, 'refresh')).toBe('refresh-token-1');
    expect(row(t)).toMatchObject({ access_expires_at: NOW + 3_600_000, app_user_id: PERSON, installer_id: await sha256Hex(PERSON) });
    expect(await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).toEqual({ status: 200, body: {
      provider: 'jira', workspaceId: GRANT, workspaceName: SITE, environmentId: ENV_1, status: 'active', installedAt: NOW,
      installer: { id: await sha256Hex(PERSON), name: 'Ada' }, allowlist: [], jira: { site: SITE, cloudId: CLOUD_ID },
    } });
    expect(t.accountCalls).toEqual([{ doId: ACCOUNT_A, path: INTERNAL.integrationInstalled, body: { provider: 'jira', workspaceId: GRANT, workspaceName: SITE, environmentId: ENV_1, installedAt: NOW } }]);
  });

  it('wipes a first-time grant that could not be published', async () => {
    for (const answer of [() => new Response('{"error":"unknown_machine"}', { status: 404 }), () => { throw new Error('account gone'); }]) {
      const t = setup();
      t.accountAnswers.push(answer);
      expect((await post(t, INSTALL_PATHS.install, grant())).status).toBe(502);
      expect(row(t)).toBeUndefined();
      expect(meta(t)).toEqual({ cloud_id: null, revision: 2 });
    }
  });

  it('restores the previous grant when a replacement could not be published', async () => {
    const t = await installed();
    const before = row(t);
    t.clock.now += 60_000;
    t.accountAnswers.push(() => new Response('{}', { status: 500 }));
    expect((await post(t, INSTALL_PATHS.install, grant({ accessToken: 'access-token-2', refreshToken: 'refresh-token-2' }))).status).toBe(502);
    expect(row(t)).toEqual(before);
    expect(meta(t)).toEqual({ cloud_id: CLOUD_ID, revision: 3 });
    expect((await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).body).toMatchObject({ status: 'active', jira: { site: SITE } });
  });

  it('a renewal of the same grant replaces both tokens', async () => {
    const t = await installed();
    t.clock.now += 60_000;
    expect((await post(t, INSTALL_PATHS.install, grant({ accessToken: 'access-token-2', refreshToken: 'refresh-token-2' }))).status).toBe(200);
    expect(await plain(row(t)?.access_ct, 'access')).toBe('access-token-2');
    expect(await plain(row(t)?.refresh_ct, 'refresh')).toBe('refresh-token-2');
    expect(row(t)?.installed_at).toBe(NOW + 60_000);
  });

  it('refuses another account, machine, person or site on an existing key', async () => {
    const t = await installed();
    const before = row(t);
    for (const over of [{ accountDoId: ACCOUNT_B }, { environmentId: ENV_2 }, { accountId: '557058:other' }, { cloudId: 'other-cloud' }]) {
      expect(await post(t, INSTALL_PATHS.install, grant({ ...over, accessToken: 'stolen-1' })), JSON.stringify(over)).toEqual({ status: 409, body: { error: 'conflict' } });
    }
    expect(row(t)).toEqual(before);
    expect(meta(t)?.revision).toBe(1);
    expect(t.accountCalls).toHaveLength(1);
  });

  it('refuses a malformed install and stores nothing', async () => {
    const t = setup();
    for (const over of [
      { workspaceId: 'short' }, { site: `${SITE}/` }, { site: 'http://acme.atlassian.net' }, { cloudId: '../x' }, { accountId: 'a/b' }, { displayName: '' },
      { accessToken: '' }, { refreshToken: 'x'.repeat(16_385) }, { expiresIn: 0 }, { expiresIn: '3600' },
    ]) expect((await post(t, INSTALL_PATHS.install, grant(over))).status, JSON.stringify(over).slice(0, 60)).toBe(400);
    expect(row(t)).toBeUndefined();
    expect((await post(t, INSTALL_PATHS.install, grant({ accessToken: 'x'.repeat(16_384) }))).status).toBe(200);
  });

  it('uninstall waits for an install that is being published, and wins', async () => {
    const t = setup();
    let publish: (res: Response) => void = () => {};
    t.accountAnswers.push(() => new Promise<Response>((resolve) => { publish = resolve; }));
    const installing = post(t, INSTALL_PATHS.install, grant());
    await eventually(() => expect(t.accountCalls).toHaveLength(1));
    const removing = post(t, INSTALL_PATHS.uninstall, { environmentId: ENV_1, revoke: true }, ACCOUNT_A);
    publish(new Response('{}', { status: 500 }));
    expect((await installing).status).toBe(502);
    expect(await removing).toEqual({ status: 404, body: { error: 'unknown_install' } });
    expect(row(t)).toBeUndefined();
  });

  it('without the Jira secrets, uninstall deletes the grant and keeps the revision counter', async () => {
    const t = await installed();
    delete t.env['JIRA_CLIENT_ID'];
    delete t.env['JIRA_CLIENT_SECRET'];
    expect((await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).status).toBe(200);
    expect((await post(t, INSTALL_PATHS.install, grant())).status).toBe(503);
    expect(await post(t, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: true } });
    expect(row(t)).toBeUndefined();
    expect(meta(t)).toEqual({ cloud_id: null, revision: 2 });
    t.h = t.open();
    expect(meta(t)?.revision).toBe(2);
  });

  it('only the owning account sees or removes the grant, and only for its target machine', async () => {
    const t = await installed();
    for (const caller of [undefined, ACCOUNT_B]) {
      expect((await post(t, INSTALL_PATHS.status, {}, caller)).status).toBe(404);
      expect((await post(t, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, caller)).status).toBe(404);
    }
    expect((await post(t, INSTALL_PATHS.uninstall, { environmentId: ENV_2, revoke: true }, ACCOUNT_A)).body).toEqual({ ok: true, removed: false });
    expect(row(t)).toBeDefined();
  });

  it('answers 404 to the event, allowlist, revoked and expired paths', async () => {
    const t = await installed();
    for (const path of [INSTALL_PATHS.event, INSTALL_PATHS.allowlist, INSTALL_PATHS.revoked, INSTALL_PATHS.expired]) {
      expect(await post(t, path, { add: [], remove: [] }, ACCOUNT_A), path).toEqual({ status: 404, body: { error: 'not_found' } });
    }
  });
});

describe('installHostFor with Jira (PAN-6924 WI-1)', () => {
  it('creates the Jira host only for a jira header; no header stays on Linear', () => {
    const t = setup();
    const db = new DatabaseSync(':memory:');
    const ctx = { storage: storageOf(db), waitUntil: () => {} } as unknown as DurableObjectState;
    const linear = new IntegrationInstallHost(ctx, {} as Env, t.deps);
    const slack = (): never => { throw new Error('the Slack host was created'); };
    const jira = () => new JiraInstallHost(ctx, {} as Env, t.deps);
    const tables = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all());
    const request = (headers: Record<string, string>) => new Request('https://install/status', { method: 'POST', headers });
    expect(installHostFor(request({}), linear, slack, jira)).toBe(linear);
    expect(tables()).not.toContain('jira_meta');
    expect(installHostFor(request({ [HDR_PROVIDER]: 'jira' }), linear, slack, jira)).toBeInstanceOf(JiraInstallHost);
    expect(tables()).toContain('jira_meta');
  });
});

/**
 * PAN-6924 WI-3: JiraInstallHost against a fake Durable Object context (node:sqlite storage), a stub
 * account DO namespace and a stub Atlassian token endpoint.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL } from '../../../../services/connect/src/env.ts';
import { sha256Hex } from '../../../../services/connect/src/inbox.ts';
import { IntegrationInstallHost } from '../../../../services/connect/src/integrations/install.ts';
import { JIRA_TOKEN_URL } from '../../../../services/connect/src/integrations/jira-api.ts';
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
  return { sql, transactionSync, setAlarm: async () => {} } as unknown as DurableObjectStorage;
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
  /** Each refresh token sent to Atlassian, and the next answers; an empty queue throws. */
  const refreshes: string[] = [];
  const atlassian: Array<() => Response | Promise<Response>> = [];
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (String(input) !== JIRA_TOKEN_URL) throw new Error('unexpected request');
    refreshes.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
    const next = atlassian.shift();
    if (next === undefined) throw new Error('unexpected refresh');
    return next();
  };
  const env: Record<string, unknown> = { DIRECTORY, ...SECRETS };
  const deps: Deps = {
    now: () => clock.now,
    fetch: fetchStub as typeof fetch,
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
  const open = () => new JiraInstallHost(ctx, env as unknown as Env, deps);
  return { db, ctx, env, deps, clock, accountCalls, accountAnswers, refreshes, atlassian, open, h: open() };
}

type Setup = ReturnType<typeof setup>;

async function post(t: Setup, path: string, body: unknown, accountDoId?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { [HDR_PROVIDER]: 'jira', ...(accountDoId === undefined ? {} : { [HDR_ACCOUNT_DO]: accountDoId }) };
  const res = await t.h.fetch(new Request(`https://install${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const grant = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  accountDoId: ACCOUNT_A, environmentId: ENV_1, workspaceId: GRANT, site: SITE, cloudId: CLOUD_ID,
  accessToken: 'access-token-1', refreshToken: 'refresh-token-1', expiresIn: 3600, ...over,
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
    expect(row(t)).toMatchObject({ access_expires_at: NOW + 3_600_000, app_user_id: '', installer_id: GRANT });
    expect(await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).toEqual({ status: 200, body: {
      provider: 'jira', workspaceId: GRANT, workspaceName: SITE, environmentId: ENV_1, status: 'active', installedAt: NOW,
      installer: { id: GRANT, name: 'Jira user' }, allowlist: [], jira: { site: SITE, cloudId: CLOUD_ID },
    } });
    expect(t.accountCalls).toEqual([{ doId: ACCOUNT_A, path: INTERNAL.integrationInstalled, body: { provider: 'jira', workspaceId: GRANT, workspaceName: SITE, environmentId: ENV_1, installedAt: NOW } }]);
  });

  it('keeps no name, account id or account id hash in any table', async () => {
    // The space is outside base64, so the random token ciphertext in the rows cannot spell the name (PAN-8495).
    const DISPLAY_NAME = 'Ada Lovelace';
    const t = setup();
    const noPerson = async (): Promise<void> => {
      const hash = await sha256Hex(PERSON);
      for (const { name } of t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
        const text = JSON.stringify(t.db.prepare(`SELECT * FROM ${name}`).all());
        expect(text, name).not.toContain(DISPLAY_NAME);
        expect(text, name).not.toContain(PERSON);
        expect(text, name).not.toContain(hash);
      }
    };
    expect((await post(t, INSTALL_PATHS.install, grant({ accountId: PERSON, displayName: DISPLAY_NAME }))).status).toBe(200);
    await noPerson();
    expect((await post(t, INSTALL_PATHS.install, grant({
      accountId: PERSON, displayName: DISPLAY_NAME, accessToken: 'access-token-2', refreshToken: 'refresh-token-2',
    }))).status).toBe(200);
    await noPerson();
    t.atlassian.push(pair(2));
    expect((await token(t, true)).status).toBe(200);
    await noPerson();
    expect((await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).body).toMatchObject({ installer: { id: GRANT, name: 'Jira user' } });
    expect((await token(t)).body['appUserId']).toBe('');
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

  it('refuses another account, machine or site on an existing key', async () => {
    const t = await installed();
    const before = row(t);
    for (const over of [{ accountDoId: ACCOUNT_B }, { environmentId: ENV_2 }, { cloudId: 'other-cloud' }]) {
      expect(await post(t, INSTALL_PATHS.install, grant({ ...over, accessToken: 'stolen-1' })), JSON.stringify(over)).toEqual({ status: 409, body: { error: 'conflict' } });
    }
    expect(row(t)).toEqual(before);
    expect(meta(t)?.revision).toBe(1);
    expect(t.accountCalls).toHaveLength(1);
  });

  it('refuses a malformed install and stores nothing', async () => {
    const t = setup();
    for (const over of [
      { workspaceId: 'short' }, { site: `${SITE}/` }, { site: 'http://acme.atlassian.net' }, { cloudId: '../x' },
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
    expect(await post(t, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: true, installedAt: NOW } });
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

const pair = (n: number) => () => Response.json({ access_token: `access-token-${n}`, refresh_token: `refresh-token-${n}`, expires_in: 3600 });
const refusedGrant = () => Response.json({ error: 'invalid_grant' }, { status: 403 });
const token = (t: Setup, forceRefresh = false, environmentId = ENV_1) => post(t, INSTALL_PATHS.token, { environmentId, forceRefresh }, ACCOUNT_A);
/** Queues an Atlassian answer that waits until the test sends it. */
function held(t: Setup): (res: () => Response) => void {
  let send: (res: Response) => void = () => {};
  t.atlassian.push(() => new Promise<Response>((resolve) => { send = resolve; }));
  return (res) => send(res());
}

describe('JiraInstallHost tokens (PAN-6924 WI-3, D-4)', () => {
  it('hands out a token that is not near its expiry without a refresh', async () => {
    const t = await installed();
    expect(await token(t)).toEqual({ status: 200, body: { accessToken: 'access-token-1', expiresAt: NOW + 3_600_000, appUserId: '' } });
    t.clock.now = NOW + 3_600_000 - 300_001;
    expect((await token(t)).body['accessToken']).toBe('access-token-1');
    expect(t.refreshes).toEqual([]);
  });

  it('ten callers rotate once', async () => {
    const t = await installed();
    t.clock.now = NOW + 3_600_000 - 300_000;
    const send = held(t);
    const callers = Array.from({ length: 10 }, (_, i) => token(t, i % 2 === 0));
    await eventually(() => expect(t.refreshes).toHaveLength(1));
    send(pair(2));
    for (const answer of await Promise.all(callers)) {
      expect(answer).toEqual({ status: 200, body: { accessToken: 'access-token-2', expiresAt: t.clock.now + 3_600_000, appUserId: '' } });
    }
    expect(t.refreshes).toEqual(['refresh-token-1']);
    expect(await plain(row(t)?.refresh_ct, 'refresh')).toBe('refresh-token-2');
    expect(meta(t)).toEqual({ cloud_id: CLOUD_ID, revision: 2 });
  });

  it('after a restart, refreshes from the stored ciphertext with the rotated token', async () => {
    const t = await installed();
    t.atlassian.push(pair(2), pair(3));
    expect((await token(t, true)).status).toBe(200);
    t.h = t.open();
    expect((await token(t, true)).body['accessToken']).toBe('access-token-3');
    expect(t.refreshes).toEqual(['refresh-token-1', 'refresh-token-2']);
  });

  it('re-encrypts under a new first key, and still refreshes what the old key wrote', async () => {
    const t = await installed();
    t.env['INTEGRATION_TOKEN_KEYS'] = `k2:${Buffer.alloc(32, 2).toString('base64')},${KEYS}`;
    expect((await token(t)).body['accessToken']).toBe('access-token-1');
    expect(row(t)?.access_ct).toMatch(/^k2\./);
    t.atlassian.push(pair(2));
    expect((await token(t, true)).status).toBe(200);
    expect(row(t)?.refresh_ct).toMatch(/^k2\./);
  });

  it('a late refresh cannot restore a removed grant', async () => {
    const t = await installed();
    const send = held(t);
    const pending = token(t, true);
    await eventually(() => expect(t.refreshes).toHaveLength(1));
    expect((await post(t, INSTALL_PATHS.uninstall, { environmentId: ENV_1, revoke: true }, ACCOUNT_A)).body).toEqual({ ok: true, removed: true, installedAt: NOW });
    send(pair(2));
    expect(await pending).toEqual({ status: 404, body: { error: 'unknown_install' } });
    expect(row(t)).toBeUndefined();
  });

  it('a late answer cannot change a replacement, and its caller gets the replacement token', async () => {
    for (const late of [refusedGrant, pair(9), () => Response.json({ access_token: 'only-access' })]) {
      const t = await installed();
      const send = held(t);
      const pending = token(t, true);
      await eventually(() => expect(t.refreshes).toHaveLength(1));
      expect((await post(t, INSTALL_PATHS.install, grant({ accessToken: 'access-token-2', refreshToken: 'refresh-token-2' }))).status).toBe(200);
      const calls = t.accountCalls.length;
      send(late);
      expect((await pending).body['accessToken']).toBe('access-token-2');
      expect(row(t)?.status).toBe('active');
      expect(await plain(row(t)?.refresh_ct, 'refresh')).toBe('refresh-token-2');
      expect(t.accountCalls).toHaveLength(calls);
    }
  });

  it('a dead or incomplete pair clears both tokens, tells the account and asks for a reconnect', async () => {
    for (const answer of [refusedGrant, () => Response.json({ access_token: 'only-access', expires_in: 3600 }), () => new Response('not json')]) {
      const t = await installed();
      t.atlassian.push(answer);
      expect(await token(t, true)).toEqual({ status: 409, body: { error: 'reconnect_required' } });
      expect(row(t)).toMatchObject({ status: 'reconnect', access_ct: null, refresh_ct: null, access_expires_at: null });
      expect(t.accountCalls.at(-1)?.path).toBe(INTERNAL.integrationNotify);
      expect((await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).body).toMatchObject({ status: 'reconnect', jira: { site: SITE, cloudId: CLOUD_ID } });
      expect((await token(t)).status).toBe(409);
      expect(t.refreshes).toHaveLength(1);
    }
  });

  it('transient failures preserve ciphertext', async () => {
    const down = () => new Response('', { status: 503 });
    const cases: Array<[string, Array<() => Response>, number]> = [
      ['5xx twice', [down, down], 2],
      ['network error twice', [() => { throw new Error('offline'); }, () => { throw new Error('offline'); }], 2],
      ['429', [() => new Response('{}', { status: 429 })], 1],
      ['client fault', [() => Response.json({ error: 'invalid_client' }, { status: 401 })], 1],
    ];
    for (const [name, answers, sent] of cases) {
      const t = await installed();
      const before = row(t);
      t.atlassian.push(...answers);
      expect(await token(t, true), name).toEqual({ status: 502, body: { error: 'upstream_unavailable' } });
      expect(row(t), name).toEqual(before);
      expect(t.refreshes, name).toEqual(Array.from({ length: sent }, () => 'refresh-token-1'));
    }
  });

  it('a lost answer is retried at once with the same refresh token', async () => {
    const t = await installed();
    t.atlassian.push(() => new Response('', { status: 502 }), pair(2));
    expect((await token(t, true)).body['accessToken']).toBe('access-token-2');
    expect(t.refreshes).toEqual(['refresh-token-1', 'refresh-token-1']);
  });

  it('two silent attempts end after eight seconds, inside the machine\'s ten', async () => {
    const t = await installed();
    vi.useFakeTimers();
    try {
      const silent = (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        t.refreshes.push('sent');
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      t.deps.fetch = silent as typeof fetch;
      let answer: { status: number } | null = null;
      void token(t, true).then((value) => { answer = value; });
      await eventually(() => expect(t.refreshes).toHaveLength(1), { intervalMs: 0 });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(t.refreshes).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(answer).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await eventually(() => expect(answer).toMatchObject({ status: 502 }), { intervalMs: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a different target receives nothing', async () => {
    const t = await installed();
    expect(await token(t, true, ENV_2)).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_B)).toEqual({ status: 404, body: { error: 'unknown_install' } });
    expect(t.refreshes).toEqual([]);
  });

  it('a token request waits for a replacement that is being published', async () => {
    const t = await installed();
    let publish: (res: Response) => void = () => {};
    t.accountAnswers.push(() => new Promise<Response>((resolve) => { publish = resolve; }));
    const installing = post(t, INSTALL_PATHS.install, grant({ accessToken: 'access-token-2', refreshToken: 'refresh-token-2' }));
    await eventually(() => expect(t.accountCalls).toHaveLength(2));
    const asking = token(t);
    publish(new Response('{}', { status: 500 }));
    expect((await installing).status).toBe(502);
    expect((await asking).body['accessToken']).toBe('access-token-1');
  });
});

describe('installHostFor with Jira (PAN-6924 WI-1)', () => {
  it('creates the Jira host only for jira; no provider stays on Linear', () => {
    const t = setup();
    const db = new DatabaseSync(':memory:');
    const ctx = { storage: storageOf(db), waitUntil: () => {} } as unknown as DurableObjectState;
    const linear = new IntegrationInstallHost(ctx, {} as Env, t.deps);
    const slack = (): never => { throw new Error('the Slack host was created'); };
    const jira = () => new JiraInstallHost(ctx, {} as Env, t.deps);
    const tables = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all());
    expect(installHostFor(null, linear, slack, jira)).toBe(linear);
    expect(tables()).not.toContain('jira_meta');
    expect(installHostFor('jira', linear, slack, jira)).toBeInstanceOf(JiraInstallHost);
    expect(tables()).toContain('jira_meta');
  });
});

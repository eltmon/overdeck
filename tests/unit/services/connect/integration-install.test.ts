/**
 * PAN-6140 WI-5: IntegrationInstallHost against a fake Durable Object context (node:sqlite storage),
 * a stub account DO namespace that records calls in order, and a stub Linear API.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { IntegrationInstallHost } from '../../../../services/connect/src/integrations/install.ts';
import { LINEAR_GRAPHQL_URL, LINEAR_REVOKE_URL, LINEAR_TOKEN_URL } from '../../../../services/connect/src/integrations/linear-api.ts';
import { decryptToken, parseTokenKeys } from '../../../../services/connect/src/integrations/token-crypto.ts';

const NOW = Date.UTC(2026, 11, 5, 12);
const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const KEY_1 = Buffer.alloc(32, 1).toString('base64');
const KEY_2 = Buffer.alloc(32, 2).toString('base64');
const CLIENT_ID = 'linear-client-id';
const DAY_S = 86_399;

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

type Answer = Response | Error | Promise<Response>;

interface AccountCall {
  doId: string;
  path: string;
  body: unknown;
}

function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function tokenAnswer(access: string, refresh: string, expiresIn = DAY_S): Response {
  return jsonAnswer({ access_token: access, refresh_token: refresh, expires_in: expiresIn, token_type: 'Bearer' });
}

function setup() {
  const db = new DatabaseSync(':memory:');
  const sql = sqlShim(db);
  const waits: Array<Promise<unknown>> = [];
  const ctx = { storage: { sql, setAlarm: async () => {} }, waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as unknown as DurableObjectState;
  const clock = { now: NOW };
  const accountCalls: AccountCall[] = [];
  /** Every account DO and Linear request, in order. */
  const order: string[] = [];
  /** The account DO's answer to `/integration-event`. */
  const eventAnswer: { next: () => Response | Promise<Response> } = { next: () => jsonAnswer({ delivered: true, label: 'Studio' }) };
  /** The account DO's answer for each other path; the default is 200 `{ ok: true }`. */
  const accountAnswer: Record<string, (doId: string) => Response | Promise<Response>> = {};
  const DIRECTORY = {
    idFromString: (hex: string) => ({ hex }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        accountCalls.push({ doId: id.hex, path, body: JSON.parse(String(init?.body ?? 'null')) });
        order.push(`account:${path}`);
        return path === '/integration-event' ? eventAnswer.next() : (accountAnswer[path]?.(id.hex) ?? jsonAnswer({ ok: true }));
      },
    }),
  } as unknown as DurableObjectNamespace;
  const linear = {
    token: [] as Answer[],
    graphql: [] as Answer[],
    tokenRequests: [] as URLSearchParams[],
    graphqlAuth: [] as Array<string | null>,
    graphqlBodies: [] as Array<{ query: string; variables: Record<string, unknown> }>,
    revoked: [] as Array<string | null>,
    /** Resolved each time the token endpoint is hit. */
    tokenWaiters: [] as Array<() => void>,
  };
  async function take(queue: Answer[]): Promise<Response> {
    const next = queue.shift();
    if (next === undefined) throw new Error('unexpected Linear request');
    if (next instanceof Error) throw next;
    return next;
  }
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    order.push(`linear:${new URL(url).pathname}`);
    if (url === LINEAR_TOKEN_URL) {
      linear.tokenRequests.push(new URLSearchParams(body));
      const waiting = linear.tokenWaiters;
      linear.tokenWaiters = [];
      for (const resolve of waiting) resolve();
      return take(linear.token);
    }
    if (url === LINEAR_GRAPHQL_URL) {
      linear.graphqlAuth.push(new Headers(init?.headers).get('authorization'));
      linear.graphqlBodies.push(JSON.parse(body) as { query: string; variables: Record<string, unknown> });
      return take(linear.graphql);
    }
    if (url === LINEAR_REVOKE_URL) {
      linear.revoked.push(new URLSearchParams(body).get('token'));
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
  const deps: Deps = { now: () => clock.now, fetch: fetchImpl, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) };
  const baseEnv = {
    DIRECTORY,
    LINEAR_CLIENT_ID: CLIENT_ID,
    LINEAR_CLIENT_SECRET: 'linear-client-secret',
    LINEAR_WEBHOOK_SECRET: 'linear-webhook-secret',
    INTEGRATION_TOKEN_KEYS: `k1:${KEY_1}`,
  };
  /** A new instance over the same storage, as after a redeploy (for key rotation). */
  function host(over: Partial<Env> = {}): IntegrationInstallHost {
    return new IntegrationInstallHost(ctx, { ...baseEnv, ...over } as unknown as Env, deps);
  }
  return { db, waits, clock, accountCalls, accountAnswer, order, eventAnswer, linear, host, h: host() };
}

async function post(host: IntegrationInstallHost, path: string, body: unknown, accountDoId?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (accountDoId !== undefined) headers[HDR_ACCOUNT_DO] = accountDoId;
  const res = await host.fetch(new Request(`https://install${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function installBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountDoId: ACCOUNT_A,
    environmentId: ENV_1,
    workspaceId: 'org-1',
    workspaceName: 'Acme',
    appUserId: 'app-user-1',
    installer: { id: 'user-1', name: 'Ada' },
    accessToken: 'ACCESS-PLAIN-1',
    refreshToken: 'REFRESH-PLAIN-1',
    expiresIn: DAY_S,
    ...over,
  };
}

interface Row {
  status: string;
  environment_id: string;
  account_do_id: string;
  access_ct: string | null;
  refresh_ct: string | null;
  access_expires_at: number | null;
}

function installRow(db: DatabaseSync): Row | undefined {
  return db.prepare('SELECT * FROM install').get() as Row | undefined;
}

function count(db: DatabaseSync, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** Waits, on stub events only, until the token endpoint has been hit `n` times. */
async function tokenRequestsReach(t: ReturnType<typeof setup>, n: number): Promise<void> {
  while (t.linear.tokenRequests.length < n) await new Promise<void>((resolve) => t.linear.tokenWaiters.push(resolve));
}

/** Lets pending promise chains run without any wall-clock delay. */
async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const CT_RE = /^k1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/;

describe('IntegrationInstallHost install (PAN-6140 WI-5)', () => {
  it('stores only ciphertext and tells the account DO about the install', async () => {
    const t = setup();
    expect(await post(t.h, INSTALL_PATHS.install, installBody())).toEqual({ status: 200, body: { ok: true } });

    const rows = t.db.prepare('SELECT * FROM install').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    for (const value of Object.values(rows[0] ?? {})) {
      expect(String(value)).not.toContain('ACCESS-PLAIN-1');
      expect(String(value)).not.toContain('REFRESH-PLAIN-1');
    }
    const row = installRow(t.db);
    expect(row?.access_ct).toMatch(CT_RE);
    expect(row?.refresh_ct).toMatch(CT_RE);
    expect(row?.status).toBe('active');
    expect(row?.access_expires_at).toBe(NOW + DAY_S * 1000);
    expect(t.accountCalls).toEqual([
      { doId: ACCOUNT_A, path: '/integration-installed', body: { provider: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', environmentId: ENV_1, installedAt: NOW } },
    ]);
  });

  it('binds each ciphertext to its workspace and kind', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const keys = parseTokenKeys(`k1:${KEY_1}`);
    if (keys === null) throw new Error('keys');
    const row = installRow(t.db);
    expect((await decryptToken(keys, row?.access_ct ?? '', 'linear:org-1:access')).plaintext).toBe('ACCESS-PLAIN-1');
    expect((await decryptToken(keys, row?.refresh_ct ?? '', 'linear:org-1:refresh')).plaintext).toBe('REFRESH-PLAIN-1');
    await expect(decryptToken(keys, row?.access_ct ?? '', 'linear:org-1:refresh')).rejects.toThrow();
  });

  it('refuses a malformed install body with 400', async () => {
    const t = setup();
    for (const over of [{ accountDoId: 'nope' }, { installer: { id: 'u', name: '' } }, { expiresIn: 0 }, { accessToken: '' }]) {
      expect((await post(t.h, INSTALL_PATHS.install, installBody(over))).status, JSON.stringify(over)).toBe(400);
    }
    expect(installRow(t.db)).toBeUndefined();
  });

  it('answers 503 integration_not_configured without the Linear secrets', async () => {
    const t = setup();
    const bare = t.host({ LINEAR_CLIENT_ID: undefined });
    expect(await post(bare, INSTALL_PATHS.install, installBody())).toEqual({ status: 503, body: { error: 'integration_not_configured' } });
    const badKeys = t.host({ INTEGRATION_TOKEN_KEYS: 'k1:short' });
    expect((await post(badKeys, INSTALL_PATHS.install, installBody())).status).toBe(503);
  });

  it('a different account replaces the install: the allowlist resets, and the old account loses its row last', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    expect(count(t.db, 'allowlist')).toBe(1);

    await post(t.h, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2, installer: { id: 'user-9', name: 'Cy' } }));
    expect(t.accountCalls.map((c) => [c.doId, c.path])).toEqual([
      [ACCOUNT_A, '/integration-installed'],
      [ACCOUNT_B, '/integration-installed'],
      [ACCOUNT_A, '/integration-removed'],
    ]);
    expect(t.accountCalls[2]?.body).toEqual({ provider: 'linear', workspaceId: 'org-1' });
    expect(count(t.db, 'allowlist')).toBe(0);
    const status = await post(t.h, INSTALL_PATHS.status, {}, ACCOUNT_B);
    expect(status.body).toMatchObject({ environmentId: ENV_2, installer: { id: 'user-9', name: 'Cy' }, allowlist: [] });
    expect((await post(t.h, INSTALL_PATHS.status, {}, ACCOUNT_A)).status).toBe(404);
  });

  it('the same account reinstalling keeps the allowlist and moves the target machine', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    await post(t.h, INSTALL_PATHS.install, installBody({ environmentId: ENV_2 }));
    expect(t.accountCalls.map((c) => c.path)).toEqual(['/integration-installed', '/integration-installed']);
    const status = await post(t.h, INSTALL_PATHS.status, {}, ACCOUNT_A);
    expect(status.body).toMatchObject({
      provider: 'linear',
      workspaceId: 'org-1',
      workspaceName: 'Acme',
      environmentId: ENV_2,
      status: 'active',
      installer: { id: 'user-1', name: 'Ada' },
      allowlist: [{ id: 'user-2', name: 'Bo' }],
    });
  });
});

/** Every way the account DO can fail to take a new install. */
const PUBLISH_FAILURES: Array<[string, () => Response]> = [
  ['answers 500', () => jsonAnswer({ error: 'boom' }, 500)],
  ['cannot be reached', () => { throw new Error('stub down'); }],
];

/** Every row of every table of the install object. */
function contents(db: DatabaseSync): Record<string, unknown[]> {
  return Object.fromEntries(['install', 'allowlist', 'seen_deliveries'].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
}

/** Holds the account DO's answer to the next publish: `asked` resolves when it is asked, `release` lets it take the install. */
function holdPublish(t: ReturnType<typeof setup>): { asked: Promise<void>; release: () => void } {
  let release!: () => void;
  const answer = new Promise<Response>((resolve) => { release = () => resolve(jsonAnswer({ ok: true })); });
  const asked = new Promise<void>((resolve) => {
    t.accountAnswer['/integration-installed'] = () => {
      resolve();
      return answer;
    };
  });
  return { asked, release };
}

describe('IntegrationInstallHost when an account cannot be told (PAN-7695 WI-1)', () => {
  it.each(PUBLISH_FAILURES)('a first install whose account %s leaves no row in any table', async (_name, failure) => {
    const t = setup();
    t.accountAnswer['/integration-installed'] = failure;
    expect(await post(t.h, INSTALL_PATHS.install, installBody())).toEqual({ status: 502, body: { error: 'publish_failed', kept: false } });
    expect(contents(t.db)).toEqual({ install: [], allowlist: [], seen_deliveries: [] });
  });

  it.each(PUBLISH_FAILURES)('a reinstall whose account %s keeps the earlier install as it was', async (_name, failure) => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    const before = contents(t.db);
    t.accountAnswer['/integration-installed'] = failure;
    t.clock.now = NOW + 60_000;
    const again = installBody({ environmentId: ENV_2, installer: { id: 'user-2', name: 'Bo' }, accessToken: 'ACCESS-NEW', refreshToken: 'REFRESH-NEW' });
    expect(await post(t.h, INSTALL_PATHS.install, again)).toEqual({ status: 502, body: { error: 'publish_failed', kept: true } });
    expect(contents(t.db)).toEqual(before);
    expect((await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).body).toMatchObject({ accessToken: 'ACCESS-PLAIN-1' });
  });

  it('a takeover whose new account fails tells the first account nothing and keeps its install', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    const before = contents(t.db);
    t.accountAnswer['/integration-installed'] = () => jsonAnswer({ error: 'boom' }, 500);
    expect((await post(t.h, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2 }))).body).toEqual({ error: 'publish_failed', kept: true });
    expect(t.accountCalls.map((c) => c.path)).not.toContain('/integration-removed');
    expect(contents(t.db)).toEqual(before);
  });

  it('a takeover succeeds when only the first account cannot be told', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    t.accountAnswer['/integration-removed'] = () => jsonAnswer({ error: 'boom' }, 500);
    expect(await post(t.h, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2 }))).toEqual({ status: 200, body: { ok: true } });
    expect(installRow(t.db)).toMatchObject({ account_do_id: ACCOUNT_B, environment_id: ENV_2 });
  });

  it('requests that arrive while the account takes the install wait for the new record', async () => {
    const t = setup();
    const publish = holdPublish(t);
    const installing = post(t.h, INSTALL_PATHS.install, installBody());
    await publish.asked;
    const status = post(t.h, INSTALL_PATHS.status, {}, ACCOUNT_A);
    const token = post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A);
    const allowlist = post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    await settle();
    publish.release();
    expect((await installing).status).toBe(200);
    expect(await status).toMatchObject({ status: 200, body: { workspaceId: 'org-1', environmentId: ENV_1, installedAt: NOW } });
    expect(await token).toMatchObject({ status: 200, body: { accessToken: 'ACCESS-PLAIN-1' } });
    expect((await allowlist).status).toBe(200);
  });

  it('a revoked probe that ends during a reinstall deletes neither the new record nor its index row', async () => {
    const t = setup();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await post(t.h, INSTALL_PATHS.install, installBody());
      let refuse!: (res: Response) => void;
      t.linear.graphql.push(jsonAnswer({ errors: [{ message: 'unauthorized' }] }, 401));
      t.linear.token.push(new Promise<Response>((resolve) => { refuse = resolve; }));
      await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: CLIENT_ID });
      await tokenRequestsReach(t, 1);

      const publish = holdPublish(t);
      const reinstalling = post(t.h, INSTALL_PATHS.install, installBody({ accessToken: 'ACCESS-NEW', refreshToken: 'REFRESH-NEW' }));
      await publish.asked;
      refuse(jsonAnswer({ error: 'invalid_grant' }, 400));
      // The refused refresh marks the earlier record; the probe's last step then waits for the reinstall.
      while (installRow(t.db)?.status === 'active') await settle(1);
      await settle();
      expect(installRow(t.db)?.status).toBe('reconnect');
      publish.release();
      expect((await reinstalling).status).toBe(200);
      await Promise.all(t.waits);

      expect(log.mock.calls.some(([line]) => String(line).includes('install-revoked') && String(line).includes('changed'))).toBe(true);
    } finally {
      log.mockRestore();
    }
    expect(t.accountCalls.map((c) => c.path)).not.toContain('/integration-removed');
    expect((await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).body).toMatchObject({ accessToken: 'ACCESS-NEW' });
  });
});

describe('IntegrationInstallHost tokens (PAN-6140 WI-5)', () => {
  it('hands out a fresh token without calling Linear', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const res = await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A);
    expect(res).toEqual({ status: 200, body: { accessToken: 'ACCESS-PLAIN-1', expiresAt: NOW + DAY_S * 1000, appUserId: 'app-user-1' } });
    expect(t.linear.tokenRequests).toHaveLength(0);
  });

  it('two concurrent requests for an expiring token make exactly one refresh and both get the new token', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    t.clock.now = NOW + DAY_S * 1000 - 240_000;
    let answer!: (res: Response) => void;
    t.linear.token.push(new Promise<Response>((resolve) => { answer = resolve; }));

    const first = post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A);
    const second = post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A);
    await tokenRequestsReach(t, 1);
    await settle();
    expect(t.linear.tokenRequests).toHaveLength(1);
    answer(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));

    const expected = { status: 200, body: { accessToken: 'ACCESS-PLAIN-2', expiresAt: t.clock.now + DAY_S * 1000, appUserId: 'app-user-1' } };
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(t.linear.tokenRequests).toHaveLength(1);
    expect(t.linear.tokenRequests[0]?.get('grant_type')).toBe('refresh_token');
    expect(t.linear.tokenRequests[0]?.get('refresh_token')).toBe('REFRESH-PLAIN-1');

    const keys = parseTokenKeys(`k1:${KEY_1}`);
    if (keys === null) throw new Error('keys');
    const row = installRow(t.db);
    expect((await decryptToken(keys, row?.refresh_ct ?? '', 'linear:org-1:refresh')).plaintext).toBe('REFRESH-PLAIN-2');
    expect(row?.access_expires_at).toBe(t.clock.now + DAY_S * 1000);
  });

  it('a caller whose account was replaced during its refresh gets 404, and the new install keeps its tokens', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    let answer!: (res: Response) => void;
    t.linear.token.push(new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    await tokenRequestsReach(t, 1);
    await post(t.h, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2, accessToken: 'ACCESS-B', refreshToken: 'REFRESH-B' }));
    answer(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));

    expect(await pending).toEqual({ status: 404, body: { error: 'unknown_install' } });
    const keys = parseTokenKeys(`k1:${KEY_1}`);
    if (keys === null) throw new Error('keys');
    const row = installRow(t.db);
    expect(row?.account_do_id).toBe(ACCOUNT_B);
    expect((await decryptToken(keys, row?.access_ct ?? '', 'linear:org-1:access')).plaintext).toBe('ACCESS-B');
    expect((await decryptToken(keys, row?.refresh_ct ?? '', 'linear:org-1:refresh')).plaintext).toBe('REFRESH-B');
  });

  it('a caller whose install moved to another machine during its refresh gets 403', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    let answer!: (res: Response) => void;
    t.linear.token.push(new Promise<Response>((resolve) => { answer = resolve; }));
    const pending = post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    await tokenRequestsReach(t, 1);
    await post(t.h, INSTALL_PATHS.install, installBody({ environmentId: ENV_2, accessToken: 'ACCESS-MOVED', refreshToken: 'REFRESH-MOVED' }));
    answer(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));

    expect(await pending).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    const keys = parseTokenKeys(`k1:${KEY_1}`);
    if (keys === null) throw new Error('keys');
    const row = installRow(t.db);
    expect(row?.environment_id).toBe(ENV_2);
    expect((await decryptToken(keys, row?.refresh_ct ?? '', 'linear:org-1:refresh')).plaintext).toBe('REFRESH-MOVED');
    expect((await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_2, forceRefresh: false }, ACCOUNT_A)).body).toMatchObject({ accessToken: 'ACCESS-MOVED' });
  });

  it('forceRefresh refreshes a token that is not yet expiring', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    t.linear.token.push(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));
    const res = await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    expect(res.body).toMatchObject({ accessToken: 'ACCESS-PLAIN-2' });
    expect(t.linear.tokenRequests).toHaveLength(1);
  });

  it('a refused refresh answers 409 reconnect_required, wipes both ciphertexts and notifies the account DO', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    t.clock.now = NOW + DAY_S * 1000 - 60_000;
    t.linear.token.push(jsonAnswer({ error: 'invalid_grant' }, 400));

    expect(await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).toEqual({ status: 409, body: { error: 'reconnect_required' } });
    const row = installRow(t.db);
    expect(row?.status).toBe('reconnect');
    expect(row?.access_ct).toBeNull();
    expect(row?.refresh_ct).toBeNull();
    expect(row?.access_expires_at).toBeNull();
    expect(count(t.db, 'allowlist')).toBe(1);
    expect(t.accountCalls.at(-1)).toEqual({ doId: ACCOUNT_A, path: '/integration-notify', body: {} });

    // Later requests answer 409 without calling Linear; reinstalling restores the install.
    expect((await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A)).status).toBe(409);
    expect(t.linear.tokenRequests).toHaveLength(1);
    await post(t.h, INSTALL_PATHS.install, installBody({ accessToken: 'ACCESS-PLAIN-3', refreshToken: 'REFRESH-PLAIN-3' }));
    expect((await post(t.h, INSTALL_PATHS.status, {}, ACCOUNT_A)).body).toMatchObject({ status: 'active', allowlist: [{ id: 'user-2', name: 'Bo' }] });
  });

  it('retries a refresh once on a network error, then answers 502 upstream_unavailable with no state change', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const before = installRow(t.db);
    t.linear.token.push(new TypeError('network down'), new Response('busy', { status: 503 }));
    const res = await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    expect(res).toEqual({ status: 502, body: { error: 'upstream_unavailable' } });
    expect(t.linear.tokenRequests.map((r) => r.get('refresh_token'))).toEqual(['REFRESH-PLAIN-1', 'REFRESH-PLAIN-1']);
    expect(installRow(t.db)).toEqual(before);
  });

  it('a retried refresh that succeeds stores the new tokens', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    t.linear.token.push(new TypeError('network down'), tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));
    const res = await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    expect(res.body).toMatchObject({ accessToken: 'ACCESS-PLAIN-2' });
  });

  it('refuses /token from another machine with 403 and from another account with 404', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    expect(await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_2, forceRefresh: false }, ACCOUNT_A)).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    expect(await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_B)).toEqual({ status: 404, body: { error: 'unknown_install' } });
    expect((await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false })).status).toBe(404);
    expect(t.linear.tokenRequests).toHaveLength(0);
  });

  it('answers 404 unknown_install before anything is installed', async () => {
    const t = setup();
    expect(await post(t.h, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).toEqual({ status: 404, body: { error: 'unknown_install' } });
    expect((await post(t.h, INSTALL_PATHS.status, {}, ACCOUNT_A)).status).toBe(404);
  });

  it('re-encrypts a token read under a rotated-out key with the first key', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const rotated = t.host({ INTEGRATION_TOKEN_KEYS: `k2:${KEY_2},k1:${KEY_1}` });
    const res = await post(rotated, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A);
    expect(res.body).toMatchObject({ accessToken: 'ACCESS-PLAIN-1' });
    expect(installRow(t.db)?.access_ct?.startsWith('k2.')).toBe(true);
    expect((await post(rotated, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).body).toMatchObject({ accessToken: 'ACCESS-PLAIN-1' });
  });
});

describe('IntegrationInstallHost allowlist and uninstall (PAN-6140 WI-5)', () => {
  it('skips the installer and existing users when adding, and never removes the installer', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const added = await post(t.h, INSTALL_PATHS.allowlist, {
      add: [{ id: 'user-1', name: 'Ada' }, { id: 'user-2', name: 'Bo' }, { id: 'user-2', name: 'Bo again' }, { id: 'user-3', name: 'Cy' }],
      remove: [],
    }, ACCOUNT_A);
    expect(added.body['allowlist']).toEqual([{ id: 'user-2', name: 'Bo' }, { id: 'user-3', name: 'Cy' }]);

    const removed = await post(t.h, INSTALL_PATHS.allowlist, { add: [], remove: ['user-1', 'user-2'] }, ACCOUNT_A);
    expect(removed.body['allowlist']).toEqual([{ id: 'user-3', name: 'Cy' }]);
    expect(removed.body['installer']).toEqual({ id: 'user-1', name: 'Ada' });
  });

  it('answers 409 allowlist_full past 200 users and changes nothing', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    for (let batch = 0; batch < 4; batch++) {
      const add = Array.from({ length: 50 }, (_, i) => ({ id: `u-${batch * 50 + i}`, name: `User ${batch * 50 + i}` }));
      expect((await post(t.h, INSTALL_PATHS.allowlist, { add, remove: [] }, ACCOUNT_A)).status).toBe(200);
    }
    expect(count(t.db, 'allowlist')).toBe(200);
    expect(await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'u-extra', name: 'Extra' }], remove: [] }, ACCOUNT_A)).toEqual({ status: 409, body: { error: 'allowlist_full' } });
    expect(count(t.db, 'allowlist')).toBe(200);
    // A swap that stays within the cap is allowed.
    expect((await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'u-extra', name: 'Extra' }], remove: ['u-0'] }, ACCOUNT_A)).status).toBe(200);
  });

  it('refuses an allowlist edit from another account', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    expect((await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_B)).status).toBe(404);
    expect(count(t.db, 'allowlist')).toBe(0);
  });

  it('uninstall with revoke revokes both tokens at Linear and deletes every row', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    expect(await post(t.h, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: true, installedAt: NOW } });
    expect(t.linear.revoked).toEqual(['REFRESH-PLAIN-1', 'ACCESS-PLAIN-1']);
    for (const table of ['install', 'allowlist', 'seen_deliveries']) expect(count(t.db, table), table).toBe(0);
    expect(t.accountCalls.map((c) => c.path)).toEqual(['/integration-installed']);
  });

  it('uninstall for another machine changes nothing', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    expect(await post(t.h, INSTALL_PATHS.uninstall, { environmentId: ENV_2, revoke: true }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: false } });
    expect(installRow(t.db)).toBeDefined();
    expect(t.linear.revoked).toEqual([]);
    expect(await post(t.h, INSTALL_PATHS.uninstall, { environmentId: ENV_1, revoke: false }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: true, installedAt: NOW } });
    expect(installRow(t.db)).toBeUndefined();
    expect(t.linear.revoked).toEqual([]);
  });
});

describe('IntegrationInstallHost /revoked (PAN-6140 WI-5, D-6140-20)', () => {
  it('ignores another OAuth client', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const before = installRow(t.db);
    expect(await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: 'someone-else' })).toEqual({ status: 200, body: { outcome: 'ignored' } });
    expect(installRow(t.db)).toEqual(before);
    expect(t.linear.graphqlAuth).toHaveLength(0);
  });

  it('answers before any Linear request, then probes in the background (NFR-2)', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    let answer!: (res: Response) => void;
    t.linear.graphql.push(new Promise<Response>((resolve) => { answer = resolve; }));
    expect(await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: CLIENT_ID })).toEqual({ status: 200, body: { outcome: 'checking' } });
    expect(t.waits).toHaveLength(1);
    answer(jsonAnswer({ data: { viewer: { id: 'app-user-1' } } }));
    await Promise.all(t.waits);
    expect(installRow(t.db)?.status).toBe('active');
  });

  it('changes nothing while the stored app token still works', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    const before = installRow(t.db);
    t.linear.graphql.push(jsonAnswer({ data: { viewer: { id: 'app-user-1' } } }));
    expect(await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: CLIENT_ID })).toEqual({ status: 200, body: { outcome: 'checking' } });
    await Promise.all(t.waits);
    expect(t.linear.graphqlAuth).toEqual(['Bearer ACCESS-PLAIN-1']);
    expect(t.linear.tokenRequests).toHaveLength(0);
    expect(installRow(t.db)).toEqual(before);
    expect(t.accountCalls.map((c) => c.path)).toEqual(['/integration-installed']);
  });

  it('changes nothing when the forced refresh after a 401 still succeeds', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    t.linear.graphql.push(jsonAnswer({ errors: [{ message: 'unauthorized' }] }, 401));
    t.linear.token.push(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));
    expect(await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: CLIENT_ID })).toEqual({ status: 200, body: { outcome: 'checking' } });
    await Promise.all(t.waits);
    expect(installRow(t.db)?.status).toBe('active');
    expect(t.linear.tokenRequests).toHaveLength(1);
  });

  it('deletes the install and tells the account DO when the probe answers 401 and the refresh is refused', async () => {
    const t = setup();
    await post(t.h, INSTALL_PATHS.install, installBody());
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    t.linear.graphql.push(jsonAnswer({ errors: [{ message: 'unauthorized' }] }, 401));
    t.linear.token.push(jsonAnswer({ error: 'invalid_grant' }, 400));
    expect(await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: CLIENT_ID })).toEqual({ status: 200, body: { outcome: 'checking' } });
    await Promise.all(t.waits);
    for (const table of ['install', 'allowlist', 'seen_deliveries']) expect(count(t.db, table), table).toBe(0);
    expect(t.accountCalls.at(-1)).toEqual({ doId: ACCOUNT_A, path: '/integration-removed', body: { provider: 'linear', workspaceId: 'org-1' } });
  });

  it('answers not_installed when there is no install', async () => {
    const t = setup();
    expect(await post(t.h, INSTALL_PATHS.revoked, { oauthClientId: CLIENT_ID })).toEqual({ status: 200, body: { outcome: 'not_installed' } });
  });
});

const SESSION = 'session-1';

function createdEvent(over: { creatorId?: string | null; sessionId?: string; organizationId?: string } = {}): Record<string, unknown> {
  const agentSession: Record<string, unknown> = { id: over.sessionId ?? SESSION, issue: { id: 'issue-1', title: 'Fix the thing' } };
  if (over.creatorId !== null) agentSession['creatorId'] = over.creatorId ?? 'user-1';
  return {
    kind: 'created',
    body: JSON.stringify({ type: 'AgentSessionEvent', action: 'created', organizationId: over.organizationId ?? 'org-1', agentSession }),
  };
}

function promptedEvent(userId: string, activityId = 'activity-1'): Record<string, unknown> {
  return {
    kind: 'prompted',
    body: JSON.stringify({
      type: 'AgentSessionEvent',
      action: 'prompted',
      organizationId: 'org-1',
      agentSession: { id: SESSION, creatorId: 'user-1' },
      agentActivity: { id: activityId, userId, content: { type: 'prompt', body: 'please also do X' } },
    }),
  };
}

const ACTIVITY_OK = (): Response => jsonAnswer({ data: { agentActivityCreate: { success: true } } });

/** The `content` of every agentActivityCreate the stub Linear API received, and `ephemeral` when it was sent. */
function activities(t: ReturnType<typeof setup>): unknown[] {
  return t.linear.graphqlBodies
    .filter((b) => b.query.includes('agentActivityCreate'))
    .map((b) => b.variables['input'] as { content: object; ephemeral?: boolean })
    .map(({ content, ephemeral }) => ({ ...content, ...(ephemeral === undefined ? {} : { ephemeral }) }));
}

async function installed(): Promise<ReturnType<typeof setup>> {
  const t = setup();
  await post(t.h, INSTALL_PATHS.install, installBody());
  return t;
}

describe('IntegrationInstallHost /event (PAN-6140 WI-6)', () => {
  it('forwards an allowed created event once, then posts that the message arrived, after the forward', async () => {
    const t = await installed();
    await post(t.h, INSTALL_PATHS.allowlist, { add: [{ id: 'user-2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    t.linear.graphql.push(ACTIVITY_OK());
    t.order.length = 0;

    const res = await post(t.h, INSTALL_PATHS.event, createdEvent({ creatorId: 'user-2' }));
    expect(res).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    // The forward is the last request before the answer; Linear is not called on the response path.
    expect(t.order).toEqual(['account:/integration-event']);
    await Promise.all(t.waits);
    expect(t.order).toEqual(['account:/integration-event', 'linear:/graphql']);
    expect(activities(t)).toEqual([{ type: 'thought', body: 'Overdeck got your message. The answer comes here.', ephemeral: true }]);
    expect(t.linear.graphqlBodies[0]?.variables['input']).toMatchObject({ agentSessionId: SESSION });

    const forwards = t.accountCalls.filter((c) => c.path === '/integration-event');
    expect(forwards).toHaveLength(1);
    const forward = forwards[0]?.body as Record<string, unknown>;
    expect(forward).toMatchObject({ provider: 'linear', workspaceId: 'org-1', environmentId: ENV_1, sessionId: SESSION, kind: 'created' });
    const envelope = JSON.parse(Buffer.from(String(forward['plaintextB64']), 'base64').toString('utf8')) as Record<string, unknown>;
    expect(envelope).toMatchObject({ v: 1, provider: 'linear', workspaceId: 'org-1', receivedAt: NOW, kind: 'created', sessionId: SESSION, actorId: 'user-2' });
    expect(envelope['eventId']).toMatch(/^[0-9a-f-]{36}$/);
    expect(envelope['body']).toBe(createdEvent({ creatorId: 'user-2' })['body']);
  });

  it('answers duplicate to a redelivery of the same session and forwards nothing', async () => {
    const t = await installed();
    t.linear.graphql.push(ACTIVITY_OK());
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent())).body).toEqual({ outcome: 'forwarded' });
    expect(await post(t.h, INSTALL_PATHS.event, createdEvent())).toEqual({ status: 200, body: { outcome: 'duplicate' } });
    await Promise.all(t.waits);
    expect(t.accountCalls.filter((c) => c.path === '/integration-event')).toHaveLength(1);
    expect(activities(t)).toHaveLength(1);
  });

  it('answers duplicate to a delivery that arrives while the same event is still being forwarded', async () => {
    const t = await installed();
    let release!: (res: Response) => void;
    t.eventAnswer.next = () => new Promise<Response>((resolve) => { release = resolve; });
    t.linear.graphql.push(ACTIVITY_OK());
    const first = post(t.h, INSTALL_PATHS.event, createdEvent());
    await settle();
    expect(await post(t.h, INSTALL_PATHS.event, createdEvent())).toEqual({ status: 200, body: { outcome: 'duplicate' } });
    expect(t.accountCalls.filter((c) => c.path === '/integration-event')).toHaveLength(1);
    release(jsonAnswer({ delivered: true, label: 'Studio' }));
    expect((await first).body).toEqual({ outcome: 'forwarded' });
  });

  it('dedupes prompted events by activity id, not by session', async () => {
    const t = await installed();
    t.eventAnswer.next = () => jsonAnswer({ delivered: true, label: 'Studio' });
    expect((await post(t.h, INSTALL_PATHS.event, promptedEvent('user-1', 'activity-1'))).body).toEqual({ outcome: 'forwarded' });
    expect((await post(t.h, INSTALL_PATHS.event, promptedEvent('user-1', 'activity-2'))).body).toEqual({ outcome: 'forwarded' });
    expect((await post(t.h, INSTALL_PATHS.event, promptedEvent('user-1', 'activity-1'))).body).toEqual({ outcome: 'duplicate' });
    await Promise.all(t.waits);
    // A delivered prompted event posts no status reply.
    expect(activities(t)).toEqual([]);
  });

  it('forgets dedupe keys after 24 hours', async () => {
    const t = await installed();
    t.linear.graphql.push(ACTIVITY_OK(), ACTIVITY_OK());
    await post(t.h, INSTALL_PATHS.event, createdEvent());
    t.clock.now = NOW + 86_400_000;
    // The stored access token is now expiring, so the status post refreshes it first.
    t.linear.token.push(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent())).body).toEqual({ outcome: 'forwarded' });
    await Promise.all(t.waits);
  });

  it('refuses a prompted event from a user who is not allowlisted and names the installer', async () => {
    const t = await installed();
    t.linear.graphql.push(ACTIVITY_OK());
    expect(await post(t.h, INSTALL_PATHS.event, promptedEvent('stranger'))).toEqual({ status: 200, body: { outcome: 'refused' } });
    await Promise.all(t.waits);
    expect(t.accountCalls.filter((c) => c.path === '/integration-event')).toHaveLength(0);
    expect(activities(t)).toEqual([{
      type: 'response',
      body: "Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask Ada to add you in Overdeck Settings → Anywhere → Integrations.",
    }]);
    // The refusal is recorded, so a redelivery is a duplicate.
    expect((await post(t.h, INSTALL_PATHS.event, promptedEvent('stranger'))).body).toEqual({ outcome: 'duplicate' });
  });

  it('refuses a created event with no creatorId', async () => {
    const t = await installed();
    t.linear.graphql.push(ACTIVITY_OK());
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent({ creatorId: null }))).body).toEqual({ outcome: 'refused' });
    await Promise.all(t.waits);
    expect(t.accountCalls.filter((c) => c.path === '/integration-event')).toHaveLength(0);
    expect(activities(t)).toEqual([{ type: 'response', body: expect.stringContaining('Ask Ada to add you') }]);
  });

  it('posts "Queued: Studio is offline" when a created event is held', async () => {
    const t = await installed();
    t.eventAnswer.next = () => jsonAnswer({ delivered: false, label: 'Studio' });
    t.linear.graphql.push(ACTIVITY_OK());
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent())).body).toEqual({ outcome: 'held' });
    await Promise.all(t.waits);
    expect(activities(t)).toEqual([{ type: 'thought', body: 'Queued: Studio is offline. Work starts when it reconnects (within 24 hours).' }]);
  });

  it('posts the prompted queued text when a prompted event is held', async () => {
    const t = await installed();
    t.eventAnswer.next = () => jsonAnswer({ delivered: false, label: 'Studio' });
    t.linear.graphql.push(ACTIVITY_OK());
    expect((await post(t.h, INSTALL_PATHS.event, promptedEvent('user-1'))).body).toEqual({ outcome: 'held' });
    await Promise.all(t.waits);
    expect(activities(t)).toEqual([{ type: 'thought', body: 'Queued: Studio is offline. Your reply is delivered when it reconnects.' }]);
  });

  it('answers 500 forward_failed without recording the key, so a retry forwards', async () => {
    const t = await installed();
    t.eventAnswer.next = () => jsonAnswer({ error: 'boom' }, 500);
    expect(await post(t.h, INSTALL_PATHS.event, createdEvent())).toEqual({ status: 500, body: { error: 'forward_failed' } });
    expect(t.waits).toEqual([]);
    t.eventAnswer.next = () => jsonAnswer({ delivered: true, label: 'Studio' });
    t.linear.graphql.push(ACTIVITY_OK());
    expect(await post(t.h, INSTALL_PATHS.event, createdEvent())).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(t.accountCalls.filter((c) => c.path === '/integration-event')).toHaveLength(2);
    await Promise.all(t.waits);
  });

  it('answers 500 forward_failed when the account DO stub throws', async () => {
    const t = await installed();
    t.eventAnswer.next = () => { throw new Error('stub down'); };
    expect(await post(t.h, INSTALL_PATHS.event, createdEvent())).toEqual({ status: 500, body: { error: 'forward_failed' } });
  });

  it('posts the unknown-machine error on 404 and the queue-full error on 429, recording the key', async () => {
    const t = await installed();
    t.eventAnswer.next = () => jsonAnswer({ error: 'unknown_machine' }, 404);
    t.linear.graphql.push(ACTIVITY_OK(), ACTIVITY_OK());
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent({ sessionId: 'session-a' }))).body).toEqual({ outcome: 'no_machine' });
    t.eventAnswer.next = () => jsonAnswer({ error: 'full', label: 'Studio' }, 429);
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent({ sessionId: 'session-b' }))).body).toEqual({ outcome: 'full' });
    await Promise.all(t.waits);
    expect(activities(t)).toEqual([
      { type: 'error', body: 'The machine this workspace was installed for is no longer signed in. Reinstall Overdeck from Settings → Anywhere → Integrations.' },
      { type: 'error', body: "Overdeck's queue for Studio is full, so this was not delivered. Try again later." },
    ]);
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent({ sessionId: 'session-a' }))).body).toEqual({ outcome: 'duplicate' });
  });

  it('answers not_installed with no install, a reconnect install or another organization', async () => {
    const t = setup();
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent())).body).toEqual({ outcome: 'not_installed' });
    await post(t.h, INSTALL_PATHS.install, installBody());
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent({ organizationId: 'org-2' }))).body).toEqual({ outcome: 'not_installed' });
    t.db.prepare(`UPDATE install SET status = 'reconnect', access_ct = NULL, refresh_ct = NULL, access_expires_at = NULL`).run();
    expect((await post(t.h, INSTALL_PATHS.event, createdEvent())).body).toEqual({ outcome: 'not_installed' });
    expect(t.accountCalls.filter((c) => c.path === '/integration-event')).toHaveLength(0);
  });

  it('answers 400 to a malformed event body', async () => {
    const t = await installed();
    for (const body of [{ kind: 'updated', body: '{}' }, { kind: 'created', body: 'not json' }, { kind: 'created', body: '{}' }, { kind: 'prompted', body: JSON.stringify({ agentSession: { id: SESSION } }) }]) {
      expect((await post(t.h, INSTALL_PATHS.event, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('retries a status post once with a refreshed token after a 401, and logs a failure without retrying', async () => {
    const t = await installed();
    t.linear.graphql.push(jsonAnswer({ errors: [{ message: 'unauthorized' }] }, 401), ACTIVITY_OK());
    t.linear.token.push(tokenAnswer('ACCESS-PLAIN-2', 'REFRESH-PLAIN-2'));
    await post(t.h, INSTALL_PATHS.event, createdEvent({ sessionId: 'session-a' }));
    await Promise.all(t.waits);
    expect(t.linear.graphqlAuth).toEqual(['Bearer ACCESS-PLAIN-1', 'Bearer ACCESS-PLAIN-2']);
    expect(t.linear.tokenRequests).toHaveLength(1);

    t.linear.graphql.push(new Response('down', { status: 503 }));
    const logs: string[] = [];
    const original = console.log;
    console.log = (line: string) => { logs.push(line); };
    try {
      await post(t.h, INSTALL_PATHS.event, createdEvent({ sessionId: 'session-b' }));
      await Promise.all(t.waits);
    } finally {
      console.log = original;
    }
    expect(t.linear.graphqlAuth).toHaveLength(3);
    expect(logs.some((l) => l.includes('linear-activity') && l.includes('failed_unavailable'))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain('Ada');
      expect(line).not.toContain('ACCESS-PLAIN');
      expect(line).not.toContain('Fix the thing');
    }
  });
});

describe('IntegrationInstallHost /expired (PAN-6140 WI-6, D-6140-9)', () => {
  it('posts the expiry error naming the machine', async () => {
    const t = await installed();
    t.linear.graphql.push(ACTIVITY_OK());
    expect(await post(t.h, INSTALL_PATHS.expired, { sessionId: SESSION, label: 'Studio' })).toEqual({ status: 200, body: { outcome: 'posted' } });
    await Promise.all(t.waits);
    expect(activities(t)).toEqual([{ type: 'error', body: 'Studio did not reconnect within 24 hours, so nothing ran. Delegate the issue again once it is online.' }]);
    expect(t.linear.graphqlBodies[0]?.variables['input']).toMatchObject({ agentSessionId: SESSION });
  });

  it('posts nothing without an active install', async () => {
    const t = setup();
    expect((await post(t.h, INSTALL_PATHS.expired, { sessionId: SESSION, label: 'Studio' })).body).toEqual({ outcome: 'not_installed' });
    expect(t.waits).toEqual([]);
  });
});

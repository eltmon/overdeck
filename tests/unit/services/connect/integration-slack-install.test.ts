/**
 * PAN-6141 WI-5 and WI-6: SlackInstallHost against a fake Durable Object context (node:sqlite
 * storage), a stub account DO namespace that records calls in order, and a stub Slack Web API.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Deps, Env } from '../../../../services/connect/src/env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { IntegrationInstallHost } from '../../../../services/connect/src/integrations/install.ts';
import { SLACK_THREAD_TTL_MS } from '../../../../services/connect/src/integrations/install-expiry.ts';
import { SLACK_API_BASE } from '../../../../services/connect/src/integrations/slack-api.ts';
import {
  installHostFor,
  SLACK_STATUS_TEXT,
  SLACK_THREADS_MAX,
  SLACK_TOKEN_LEASE_MS,
  SlackInstallHost,
} from '../../../../services/connect/src/integrations/slack-install.ts';
import { decryptToken, parseTokenKeys } from '../../../../services/connect/src/integrations/token-crypto.ts';

const NOW = Date.UTC(2026, 11, 15, 12);
const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);
const ENV_1 = '00000000-0000-4000-8000-000000000001';
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const KEY_1 = Buffer.alloc(32, 1).toString('base64');
// Built at run time: GitHub push protection blocks a literal bot-token fixture.
const BOT_TOKEN = ['xoxb', 'test', '1'].join('-');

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

type Answer = Response | Error | (() => Promise<Response>);

interface AccountCall {
  doId: string;
  path: string;
  body: Record<string, unknown>;
}

interface SlackCall {
  method: string;
  auth: string | null;
  body: Record<string, unknown>;
}

function jsonAnswer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function setup(envOver: Record<string, unknown> = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = sqlShim(db);
  const waits: Array<Promise<unknown>> = [];
  const ctx = { storage: { sql, setAlarm: async () => {} }, waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as unknown as DurableObjectState;
  const clock = { now: NOW };
  const accountCalls: AccountCall[] = [];
  /** Every account DO and Slack request, in order. */
  const order: string[] = [];
  /** The account DO's answer per path; the default is 200 `{ ok: true }`. */
  const accountAnswer: Record<string, () => Response | Promise<Response>> = {
    '/integration-event': () => jsonAnswer({ delivered: true, label: 'Studio' }),
  };
  const DIRECTORY = {
    idFromString: (hex: string) => ({ hex }),
    get: (id: { hex: string }) => ({
      fetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        accountCalls.push({ doId: id.hex, path, body: JSON.parse(String(init?.body ?? 'null')) as Record<string, unknown> });
        order.push(`account:${path}`);
        return (accountAnswer[path] ?? (() => jsonAnswer({ ok: true })))();
      },
    }),
  } as unknown as DurableObjectNamespace;
  /** Queued Slack answers per Web API method; an empty queue answers `{ ok: true }`. */
  const slackAnswers: Record<string, Answer[]> = {};
  const slackCalls: SlackCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(SLACK_API_BASE)) throw new Error(`unexpected request to ${url}`);
    const method = url.slice(SLACK_API_BASE.length);
    const raw = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    const body = headers.get('content-type')?.startsWith('application/json')
      ? (JSON.parse(raw) as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(raw));
    slackCalls.push({ method, auth: headers.get('authorization'), body });
    order.push(`slack:${method}`);
    const next = slackAnswers[method]?.shift();
    if (next === undefined) return jsonAnswer({ ok: true });
    if (next instanceof Error) throw next;
    if (typeof next === 'function') {
      // A hanging answer still honours the abort signal, as a real fetch does.
      const signal = init?.signal;
      return Promise.race([
        next(),
        new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
      ]);
    }
    return next;
  }) as typeof fetch;
  const deps: Deps = { now: () => clock.now, fetch: fetchImpl, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) };
  const env = {
    DIRECTORY,
    SLACK_CLIENT_ID: 'slack-client-id',
    SLACK_CLIENT_SECRET: 'slack-client-secret',
    SLACK_SIGNING_SECRET: 'slack-signing-secret',
    INTEGRATION_TOKEN_KEYS: `k1:${KEY_1}`,
    ...envOver,
  } as unknown as Env;
  const h = new SlackInstallHost(ctx, env, deps);
  return { db, ctx, env, deps, waits, clock, accountCalls, accountAnswer, order, slackAnswers, slackCalls, h };
}

type Setup = ReturnType<typeof setup>;

async function post(t: Setup, path: string, body: unknown, accountDoId?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', [HDR_PROVIDER]: 'slack' };
  if (accountDoId !== undefined) headers[HDR_ACCOUNT_DO] = accountDoId;
  const res = await t.h.fetch(new Request(`https://install${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));
  const text = await res.text();
  return { status: res.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

function installBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountDoId: ACCOUNT_A,
    environmentId: ENV_1,
    workspaceId: 'T1',
    workspaceName: 'Acme',
    appUserId: 'UBOT',
    installer: { id: 'U1', name: 'Ada' },
    accessToken: BOT_TOKEN,
    ...over,
  };
}

async function installed(over: Record<string, unknown> = {}): Promise<Setup> {
  const t = setup();
  expect(await post(t, INSTALL_PATHS.install, installBody(over))).toEqual({ status: 200, body: { ok: true } });
  t.accountCalls.length = 0;
  t.order.length = 0;
  return t;
}

interface Row {
  status: string;
  provider: string;
  account_do_id: string;
  access_ct: string | null;
  refresh_ct: string | null;
  access_expires_at: number | null;
  installed_at: number;
}

function installRow(db: DatabaseSync): Row | undefined {
  return db.prepare('SELECT * FROM install').get() as Row | undefined;
}

function count(db: DatabaseSync, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function tables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SlackInstallHost install (PAN-6141 WI-5)', () => {
  it('stores the bot token only as ciphertext bound to slack:<team>:access, with null expiry and refresh', async () => {
    const t = setup();
    expect(await post(t, INSTALL_PATHS.install, installBody())).toEqual({ status: 200, body: { ok: true } });
    const rows = t.db.prepare('SELECT * FROM install').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    for (const value of Object.values(rows[0] ?? {})) expect(String(value)).not.toContain(BOT_TOKEN);
    const row = installRow(t.db);
    expect(row).toMatchObject({ provider: 'slack', status: 'active', access_expires_at: null, refresh_ct: null });
    const keys = parseTokenKeys(`k1:${KEY_1}`);
    if (keys === null) throw new Error('keys');
    expect((await decryptToken(keys, row?.access_ct ?? '', 'slack:T1:access')).plaintext).toBe(BOT_TOKEN);
    await expect(decryptToken(keys, row?.access_ct ?? '', 'linear:T1:access')).rejects.toThrow();
    expect(t.accountCalls).toEqual([
      { doId: ACCOUNT_A, path: '/integration-installed', body: { provider: 'slack', workspaceId: 'T1', workspaceName: 'Acme', environmentId: ENV_1, installedAt: NOW } },
    ]);
  });

  it('answers the install view with provider slack to its owner only', async () => {
    const t = await installed();
    expect(await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).toEqual({
      status: 200,
      body: {
        provider: 'slack',
        workspaceId: 'T1',
        workspaceName: 'Acme',
        environmentId: ENV_1,
        status: 'active',
        installedAt: NOW,
        installer: { id: 'U1', name: 'Ada' },
        allowlist: [],
      },
    });
    expect((await post(t, INSTALL_PATHS.status, {}, ACCOUNT_B)).status).toBe(404);
    const edited = await post(t, INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    expect(edited.body['allowlist']).toEqual([{ id: 'U2', name: 'Bo' }]);
  });

  it('another account replaces the install: the allowlist and threads reset, and the old account hears of it last', async () => {
    const t = await installed();
    await post(t, INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    t.db.prepare('INSERT INTO slack_threads (key, at) VALUES (?, ?)').run('C1-1700000000_000100', NOW);
    t.accountCalls.length = 0;
    expect((await post(t, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2 }))).status).toBe(200);
    expect(t.accountCalls.map((c) => [c.doId, c.path])).toEqual([[ACCOUNT_B, '/integration-installed'], [ACCOUNT_A, '/integration-removed']]);
    expect(t.accountCalls[1]?.body).toEqual({ provider: 'slack', workspaceId: 'T1' });
    expect(count(t.db, 'allowlist')).toBe(0);
    expect(count(t.db, 'slack_threads')).toBe(0);
  });

  it('answers 503 integration_not_configured without the Slack secrets or with an unreadable key set', async () => {
    for (const over of [{ SLACK_SIGNING_SECRET: undefined }, { INTEGRATION_TOKEN_KEYS: 'not-a-key-set' }]) {
      const t = setup(over);
      expect(await post(t, INSTALL_PATHS.install, installBody())).toEqual({ status: 503, body: { error: 'integration_not_configured' } });
    }
  });

  it('answers 400 to a malformed install body', async () => {
    const t = setup();
    for (const over of [{ accessToken: '' }, { workspaceId: 'T 1' }, { accountDoId: 'nope' }, { installer: { id: 'U1' } }]) {
      expect((await post(t, INSTALL_PATHS.install, installBody(over))).status, JSON.stringify(over)).toBe(400);
    }
  });
});

/** Every way the account DO can fail to take a new install. */
const PUBLISH_FAILURES: Array<[string, () => Response]> = [
  ['answers 500', () => jsonAnswer({ error: 'boom' }, 500)],
  ['cannot be reached', () => { throw new Error('stub down'); }],
];

/** Every row of every table of the install object. */
function contents(db: DatabaseSync): Record<string, unknown[]> {
  return Object.fromEntries(['install', 'allowlist', 'seen_deliveries', 'slack_threads'].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
}

/** Lets pending promise chains run without any wall-clock delay. */
async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** An install of ACCOUNT_A with a person on its allowlist and a bound thread. */
async function inUse(): Promise<Setup> {
  const t = await installed();
  await post(t, INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
  t.db.prepare('INSERT INTO slack_threads (key, at) VALUES (?, ?)').run('C1-1700000000_000100', NOW);
  return t;
}

/** Holds the account DO's answer to the next publish: `asked` resolves when it is asked, `release` lets it take the install. */
function holdPublish(t: Setup): { asked: Promise<void>; release: () => void } {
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

describe('SlackInstallHost when an account cannot be told (PAN-7695 WI-1)', () => {
  const NEW_TOKEN = ['xoxb', 'test', '2'].join('-');

  it.each(PUBLISH_FAILURES)('a first install whose account %s leaves no row in any table', async (_name, failure) => {
    const t = setup();
    t.accountAnswer['/integration-installed'] = failure;
    expect(await post(t, INSTALL_PATHS.install, installBody())).toEqual({ status: 502, body: { error: 'publish_failed', kept: false } });
    expect(contents(t.db)).toEqual({ install: [], allowlist: [], seen_deliveries: [], slack_threads: [] });
  });

  it.each(PUBLISH_FAILURES)('a reinstall whose account %s keeps the earlier install as it was', async (_name, failure) => {
    const t = await inUse();
    const before = contents(t.db);
    t.accountAnswer['/integration-installed'] = failure;
    t.clock.now = NOW + 60_000;
    const again = installBody({ environmentId: ENV_2, installer: { id: 'U2', name: 'Bo' }, accessToken: NEW_TOKEN });
    expect(await post(t, INSTALL_PATHS.install, again)).toEqual({ status: 502, body: { error: 'publish_failed', kept: true } });
    expect(contents(t.db)).toEqual(before);
    expect((await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).body).toMatchObject({ accessToken: BOT_TOKEN });
  });

  it('a takeover whose new account fails tells the first account nothing and keeps its install', async () => {
    const t = await inUse();
    const before = contents(t.db);
    t.accountAnswer['/integration-installed'] = () => jsonAnswer({ error: 'boom' }, 500);
    expect((await post(t, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2 }))).body).toEqual({ error: 'publish_failed', kept: true });
    expect(t.accountCalls.map((c) => c.path)).not.toContain('/integration-removed');
    expect(contents(t.db)).toEqual(before);
  });

  it('a takeover succeeds when only the first account cannot be told', async () => {
    const t = await inUse();
    t.accountAnswer['/integration-removed'] = () => jsonAnswer({ error: 'boom' }, 500);
    expect(await post(t, INSTALL_PATHS.install, installBody({ accountDoId: ACCOUNT_B, environmentId: ENV_2 }))).toEqual({ status: 200, body: { ok: true } });
    expect(installRow(t.db)).toMatchObject({ account_do_id: ACCOUNT_B });
    expect([count(t.db, 'allowlist'), count(t.db, 'slack_threads')]).toEqual([0, 0]);
  });

  it('requests that arrive while the account takes the install wait for the new record', async () => {
    const t = setup();
    const publish = holdPublish(t);
    const installing = post(t, INSTALL_PATHS.install, installBody());
    await publish.asked;
    const status = post(t, INSTALL_PATHS.status, {}, ACCOUNT_A);
    const token = post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A);
    const allowlist = post(t, INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    await settle();
    publish.release();
    expect((await installing).status).toBe(200);
    expect(await status).toMatchObject({ status: 200, body: { workspaceId: 'T1', environmentId: ENV_1, installedAt: NOW } });
    expect(await token).toMatchObject({ status: 200, body: { accessToken: BOT_TOKEN } });
    expect((await allowlist).status).toBe(200);
  });

  it('a late app_uninstalled that meets a reinstall is stale and deletes nothing', async () => {
    const t = await inUse();
    t.clock.now = NOW + 60_000;
    const publish = holdPublish(t);
    const reinstalling = post(t, INSTALL_PATHS.install, installBody({ accessToken: NEW_TOKEN }));
    await publish.asked;
    // Newer than the first install, older than the reinstall.
    const late = post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW + 30_000 });
    await settle();
    publish.release();
    expect((await reinstalling).status).toBe(200);
    expect(await late).toEqual({ status: 200, body: { outcome: 'stale' } });
    expect(t.accountCalls.map((c) => c.path)).not.toContain('/integration-removed');
    expect((await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).body).toMatchObject({ accessToken: NEW_TOKEN });
  });
});

describe('SlackInstallHost tokens (PAN-6141 D-9)', () => {
  it('hands the target machine the bot token with a one-hour lease', async () => {
    const t = await installed();
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).toEqual({
      status: 200,
      body: { accessToken: BOT_TOKEN, expiresAt: NOW + SLACK_TOKEN_LEASE_MS, appUserId: 'UBOT' },
    });
    expect(SLACK_TOKEN_LEASE_MS).toBe(3_600_000);
    expect(t.slackCalls).toEqual([]);
  });

  it('refuses another machine with 403 and another account with 404', async () => {
    const t = await installed();
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_2, forceRefresh: false }, ACCOUNT_A)).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_B)).toEqual({ status: 404, body: { error: 'unknown_install' } });
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false })).toEqual({ status: 404, body: { error: 'unknown_install' } });
  });

  it('forceRefresh checks the token with auth.test and returns a live one again', async () => {
    const t = await installed();
    t.slackAnswers['auth.test'] = [jsonAnswer({ ok: true, team_id: 'T1', user_id: 'UBOT' })];
    const res = await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    expect(res).toEqual({ status: 200, body: { accessToken: BOT_TOKEN, expiresAt: NOW + SLACK_TOKEN_LEASE_MS, appUserId: 'UBOT' } });
    expect(t.slackCalls).toEqual([{ method: 'auth.test', auth: `Bearer ${BOT_TOKEN}`, body: {} }]);
  });

  it('a dead token answers 409 reconnect_required, clears the ciphertext and notifies the account', async () => {
    const t = await installed();
    t.slackAnswers['auth.test'] = [jsonAnswer({ ok: false, error: 'token_revoked' })];
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A)).toEqual({
      status: 409,
      body: { error: 'reconnect_required' },
    });
    expect(installRow(t.db)).toMatchObject({ status: 'reconnect', access_ct: null });
    expect(t.accountCalls).toEqual([{ doId: ACCOUNT_A, path: '/integration-notify', body: {} }]);
    // The record and its view stay, so the machine can show "reconnect".
    expect((await post(t, INSTALL_PATHS.status, {}, ACCOUNT_A)).body['status']).toBe('reconnect');
    expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: false }, ACCOUNT_A)).toEqual({
      status: 409,
      body: { error: 'reconnect_required' },
    });
  });

  it('an unreachable Slack answers 502 and keeps the row', async () => {
    const t = await installed();
    const before = installRow(t.db);
    for (const answer of [jsonAnswer({}, 503), new Error('offline'), jsonAnswer({ ok: false, error: 'ratelimited' })]) {
      t.slackAnswers['auth.test'] = [answer];
      expect(await post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A)).toEqual({
        status: 502,
        body: { error: 'upstream_unavailable' },
      });
    }
    expect(installRow(t.db)).toEqual(before);
    expect(t.accountCalls).toEqual([]);
  });

  it('a Slack timeout answers 502 after 5 s and keeps the row', async () => {
    const t = await installed();
    // Only the timeout's own timers are faked, so setImmediate can wait for the request to start.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.slackAnswers['auth.test'] = [() => new Promise<Response>(() => {})];
    const pending = post(t, INSTALL_PATHS.token, { environmentId: ENV_1, forceRefresh: true }, ACCOUNT_A);
    while (t.slackCalls.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(t.slackCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ status: 502, body: { error: 'upstream_unavailable' } });
    expect(installRow(t.db)).toMatchObject({ status: 'active' });
  });
});

describe('SlackInstallHost removal (PAN-6141 D-10, D-12)', () => {
  function seed(t: Setup): void {
    t.db.prepare('INSERT INTO allowlist (user_id, name, added_at) VALUES (?, ?, ?)').run('U2', 'Bo', NOW);
    t.db.prepare('INSERT INTO seen_deliveries (key, at) VALUES (?, ?)').run('msg:C1:1700000000.000100', NOW);
    t.db.prepare('INSERT INTO slack_threads (key, at) VALUES (?, ?)').run('C1-1700000000_000100', NOW);
  }

  function counts(t: Setup): number[] {
    return ['install', 'allowlist', 'seen_deliveries', 'slack_threads'].map((table) => count(t.db, table));
  }

  it('app_uninstalled newer than the install tells the account DO and deletes everything', async () => {
    const t = await installed();
    seed(t);
    expect(await post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW + 1_000 })).toEqual({ status: 200, body: { outcome: 'deleted' } });
    expect(t.accountCalls).toEqual([{ doId: ACCOUNT_A, path: '/integration-removed', body: { provider: 'slack', workspaceId: 'T1' } }]);
    expect(counts(t)).toEqual([0, 0, 0, 0]);
    expect(await post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW + 2_000 })).toEqual({ status: 200, body: { outcome: 'not_installed' } });
  });

  it('an event from the same second as the install still deletes it', async () => {
    const t = await installed();
    // Slack's event_time is in whole seconds: NOW - 999 ms rounds to the install's own second.
    expect(await post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW - 999 })).toEqual({ status: 200, body: { outcome: 'deleted' } });
  });

  it('an event older than the install is stale and keeps everything', async () => {
    const t = await installed();
    seed(t);
    expect(await post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW - 1_000 })).toEqual({ status: 200, body: { outcome: 'stale' } });
    expect(t.accountCalls).toEqual([]);
    expect(counts(t)).toEqual([1, 1, 1, 1]);
  });

  it('a failed account call answers 500 and keeps everything, so the retry finishes the job', async () => {
    const t = await installed();
    seed(t);
    t.accountAnswer['/integration-removed'] = () => jsonAnswer({ error: 'internal_error' }, 500);
    expect(await post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW + 1_000 })).toEqual({ status: 500, body: { error: 'remove_failed' } });
    expect(counts(t)).toEqual([1, 1, 1, 1]);
    delete t.accountAnswer['/integration-removed'];
    expect((await post(t, INSTALL_PATHS.revoked, { eventTimeMs: NOW + 1_000 })).body).toEqual({ outcome: 'deleted' });
    expect(counts(t)).toEqual([0, 0, 0, 0]);
  });

  it('answers 400 to a revoked body without an event time', async () => {
    const t = await installed();
    for (const body of [{}, { eventTimeMs: 'soon' }, { eventTimeMs: -1 }, { eventTimeMs: 1.5 }]) {
      expect((await post(t, INSTALL_PATHS.revoked, body)).status).toBe(400);
    }
  });

  it('uninstall with revoke calls apps.uninstall and deletes the install and its threads', async () => {
    const t = await installed();
    seed(t);
    expect(await post(t, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: true, installedAt: NOW } });
    expect(t.slackCalls).toEqual([
      { method: 'apps.uninstall', auth: `Bearer ${BOT_TOKEN}`, body: { client_id: 'slack-client-id', client_secret: 'slack-client-secret' } },
    ]);
    expect(counts(t)).toEqual([0, 0, 0, 0]);
  });

  it('uninstall for another machine removes nothing, and without revoke calls no Slack API', async () => {
    const t = await installed();
    expect(await post(t, INSTALL_PATHS.uninstall, { environmentId: ENV_2, revoke: true }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: false } });
    expect(count(t.db, 'install')).toBe(1);
    expect(await post(t, INSTALL_PATHS.uninstall, { environmentId: ENV_1, revoke: false }, ACCOUNT_A)).toEqual({ status: 200, body: { ok: true, removed: true, installedAt: NOW } });
    expect(t.slackCalls).toEqual([]);
    expect(count(t.db, 'install')).toBe(0);
  });

  it('a failed apps.uninstall still deletes the install', async () => {
    const t = await installed();
    t.slackAnswers['apps.uninstall'] = [new Error('offline')];
    expect((await post(t, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true }, ACCOUNT_A)).body).toEqual({ ok: true, removed: true, installedAt: NOW });
    expect(count(t.db, 'install')).toBe(0);
  });
});

describe('installHostFor (PAN-6141 D-8)', () => {
  function request(provider?: string): Request {
    const headers: Record<string, string> = {};
    if (provider !== undefined) headers[HDR_PROVIDER] = provider;
    return new Request('https://install/status', { method: 'POST', headers, body: '{}' });
  }

  it('picks the Linear host without the header or with linear, and never creates the Slack host', () => {
    const db = new DatabaseSync(':memory:');
    const ctx = { storage: { sql: sqlShim(db) }, waitUntil: () => {} } as unknown as DurableObjectState;
    const deps: Deps = { now: () => NOW, fetch: (async () => new Response(null)) as typeof fetch, randomBytes: (n) => new Uint8Array(n) };
    const linear = new IntegrationInstallHost(ctx, {} as Env, deps);
    let made = 0;
    const slack = (): SlackInstallHost => {
      made++;
      return new SlackInstallHost(ctx, {} as Env, deps);
    };
    const jira = (): never => { throw new Error('the Jira host was created'); };
    for (const provider of [undefined, 'linear', 'Slack', 'teams']) expect(installHostFor(request(provider), linear, slack, jira)).toBe(linear);
    expect(made).toBe(0);
    expect(tables(db)).not.toContain('slack_threads');

    const picked = installHostFor(request('slack'), linear, slack, jira);
    expect(picked).toBeInstanceOf(SlackInstallHost);
    expect(made).toBe(1);
    expect(tables(db)).toContain('slack_threads');
  });
});

// ---------------------------------------------------------------------------------------------
// /event and /expired (PAN-6141 WI-6)

const TS = '1700000000.000100';
const THREAD_TS = '1699999999.000001';
const KEY = 'C1-1700000000_000100';
const THREAD_KEY = 'C1-1699999999_000001';

function mention(event: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'event_callback',
    team_id: 'T1',
    api_app_id: 'A1',
    event_id: 'Ev1',
    event_time: 1_700_000_000,
    ...top,
    event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: TS, text: '<@UBOT> fix PAN-123', ...event },
  };
}

function threadReply(event: Record<string, unknown> = {}): Record<string, unknown> {
  return mention({ type: 'message', channel_type: 'channel', thread_ts: THREAD_TS, ts: '1700000001.000200', text: 'use the v2 API', ...event });
}

function click(user = 'U1'): Record<string, unknown> {
  return {
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: user },
    channel: { id: 'C1' },
    container: { type: 'message', message_ts: TS },
    message: { ts: TS, thread_ts: THREAD_TS },
    actions: [{ type: 'button', action_id: 'allow', value: 'tok_abc', action_ts: '1700000005.000300' }],
  };
}

async function sendEvent(t: Setup, payload: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  return post(t, INSTALL_PATHS.event, { body: JSON.stringify(payload) });
}

function forwards(t: Setup): Array<Record<string, unknown>> {
  return t.accountCalls.filter((c) => c.path === '/integration-event').map((c) => c.body);
}

function opened(forward: Record<string, unknown> | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(String(forward?.['plaintextB64']), 'base64').toString('utf8')) as Record<string, unknown>;
}

function posts(t: Setup): SlackCall[] {
  return t.slackCalls.filter((c) => c.method.startsWith('chat.'));
}

async function drain(t: Setup): Promise<void> {
  while (t.waits.length > 0) await Promise.all(t.waits.splice(0));
}

function boundKeys(t: Setup): string[] {
  return (t.db.prepare('SELECT key FROM slack_threads ORDER BY key').all() as Array<{ key: string }>).map((r) => r.key);
}

describe('SlackInstallHost /event (PAN-6141 WI-6)', () => {
  it('forwards an allowed mention once as kind created, binds the thread and posts nothing while online', async () => {
    const t = await installed();
    const payload = mention();
    expect(await sendEvent(t, payload)).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    const [forward] = forwards(t);
    expect(forward).toMatchObject({ provider: 'slack', workspaceId: 'T1', environmentId: ENV_1, sessionId: KEY, kind: 'created' });
    const envelope = opened(forward);
    expect(envelope).toMatchObject({ v: 2, provider: 'slack', installationId: 'T1', actorId: 'U1', receivedAt: NOW, body: JSON.stringify(payload) });
    expect(String(envelope['eventId'])).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(boundKeys(t)).toEqual([KEY]);

    await drain(t);
    expect(posts(t)).toEqual([]);

    // Slack's retry, and the message.channels twin with another event_id, are the same message.
    expect(await sendEvent(t, mention({}, { event_id: 'Ev2' }))).toEqual({ status: 200, body: { outcome: 'duplicate' } });
    expect(await sendEvent(t, mention({ type: 'message', channel_type: 'channel', thread_ts: TS }, { event_id: 'Ev3' })))
      .toEqual({ status: 200, body: { outcome: 'duplicate' } });
    await drain(t);
    expect(forwards(t)).toHaveLength(1);
    expect(posts(t)).toEqual([]);
  });

  it('posts that a held mention is queued, after the forward', async () => {
    const t = await installed();
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ delivered: false, label: 'Studio' });
    expect(await sendEvent(t, mention())).toEqual({ status: 200, body: { outcome: 'held' } });
    await drain(t);
    const text = SLACK_STATUS_TEXT.queuedStart('Studio');
    expect(posts(t)).toEqual([
      { method: 'chat.postMessage', auth: `Bearer ${BOT_TOKEN}`, body: { channel: 'C1', thread_ts: TS, text, unfurl_links: false, unfurl_media: false } },
    ]);
    expect(t.order.indexOf('account:/integration-event')).toBeLessThan(t.order.indexOf('slack:chat.postMessage'));
  });

  it('drops a thread reply in a thread that is not bound and records nothing', async () => {
    const t = await installed();
    expect(await sendEvent(t, threadReply())).toEqual({ status: 200, body: { outcome: 'not_bound' } });
    expect(forwards(t)).toEqual([]);
    expect(count(t.db, 'seen_deliveries')).toBe(0);
  });

  it('forwards an allowed reply in a bound thread as kind prompted and posts nothing while online', async () => {
    const t = await installed();
    await sendEvent(t, mention({ ts: '1699999999.000001' }));
    await drain(t);
    t.slackCalls.length = 0;
    expect(await sendEvent(t, threadReply())).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(forwards(t).at(-1)).toMatchObject({ sessionId: THREAD_KEY, kind: 'prompted' });
    await drain(t);
    expect(posts(t)).toEqual([]);

    // A mention in a thread Overdeck already works in is forwarded as prompted, with no Starting line.
    expect(await sendEvent(t, mention({ thread_ts: THREAD_TS, ts: '1700000002.000100' }))).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(forwards(t).at(-1)).toMatchObject({ sessionId: THREAD_KEY, kind: 'prompted' });
    await drain(t);
    expect(posts(t)).toEqual([]);
  });

  it('starts a top-level DM without binding it, and forwards a DM thread reply as prompted', async () => {
    const t = await installed();
    const dm = mention({ type: 'message', channel_type: 'im', channel: 'D1', text: 'fix the build' });
    expect(await sendEvent(t, dm)).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(forwards(t).at(-1)).toMatchObject({ sessionId: 'D1-1700000000_000100', kind: 'created' });
    expect(boundKeys(t)).toEqual([]);
    const reply = mention({ type: 'message', channel_type: 'im', channel: 'D1', thread_ts: TS, ts: '1700000003.000100', text: 'and docs' });
    expect(await sendEvent(t, reply)).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(forwards(t).at(-1)).toMatchObject({ sessionId: 'D1-1700000000_000100', kind: 'prompted' });
    await drain(t);
    expect(posts(t)).toEqual([]);
  });

  it('forwards an allowed click as prompted with the payload as body', async () => {
    const t = await installed();
    const payload = click();
    expect(await sendEvent(t, payload)).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(forwards(t)[0]).toMatchObject({ sessionId: THREAD_KEY, kind: 'prompted' });
    expect(opened(forwards(t)[0])['body']).toBe(JSON.stringify(payload));
  });

  it('refuses a person who is not allowed with one post only they see, and forwards nothing', async () => {
    const t = await installed();
    expect(await sendEvent(t, mention({ user: 'U9' }))).toEqual({ status: 200, body: { outcome: 'refused' } });
    expect(await sendEvent(t, mention({ user: 'U9' }, { event_id: 'Ev2' }))).toEqual({ status: 200, body: { outcome: 'duplicate' } });
    expect(await sendEvent(t, mention({ user: 'U9', ts: '1700000004.000100', thread_ts: THREAD_TS }))).toEqual({ status: 200, body: { outcome: 'refused' } });
    expect(await sendEvent(t, click('U9'))).toEqual({ status: 200, body: { outcome: 'refused' } });
    expect(await sendEvent(t, mention({ user: 'U9', type: 'message', channel_type: 'im', channel: 'D9' }))).toEqual({ status: 200, body: { outcome: 'refused' } });
    expect(forwards(t)).toEqual([]);
    await drain(t);
    const refusal = SLACK_STATUS_TEXT.refused('U1');
    expect(refusal).toContain('<@U1>');
    const shared = { text: refusal, unfurl_links: false, unfurl_media: false };
    expect(posts(t).map((c) => [c.method, c.body])).toEqual([
      ['chat.postEphemeral', { channel: 'C1', user: 'U9', ...shared }],
      ['chat.postEphemeral', { channel: 'C1', user: 'U9', thread_ts: THREAD_TS, ...shared }],
      ['chat.postEphemeral', { channel: 'C1', user: 'U9', thread_ts: THREAD_TS, ...shared }],
      ['chat.postMessage', { channel: 'D9', ...shared }],
    ]);
  });

  it('ignores a plain message from a person who is not allowed in a bound thread: no post and no key', async () => {
    const t = await installed();
    await sendEvent(t, mention({ ts: THREAD_TS }));
    await drain(t);
    t.slackCalls.length = 0;
    const seen = count(t.db, 'seen_deliveries');
    expect(await sendEvent(t, threadReply({ user: 'U9' }))).toEqual({ status: 200, body: { outcome: 'ignored' } });
    await drain(t);
    expect(posts(t)).toEqual([]);
    expect(count(t.db, 'seen_deliveries')).toBe(seen);
    // So the app_mention twin of that message is still refused.
    expect(await sendEvent(t, mention({ user: 'U9', ts: '1700000001.000200', thread_ts: THREAD_TS }))).toEqual({ status: 200, body: { outcome: 'refused' } });
  });

  it('lets an allowlisted person in', async () => {
    const t = await installed();
    await post(t, INSTALL_PATHS.allowlist, { add: [{ id: 'U2', name: 'Bo' }], remove: [] }, ACCOUNT_A);
    expect(await sendEvent(t, mention({ user: 'U2' }))).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(opened(forwards(t)[0])['actorId']).toBe('U2');
  });

  it('a failed forward answers 500 and records nothing, so the retry forwards once', async () => {
    const t = await installed();
    for (const failure of [() => jsonAnswer({ error: 'internal_error' }, 500), () => jsonAnswer({ label: 'Studio' }), () => Promise.reject(new Error('down'))]) {
      t.accountAnswer['/integration-event'] = failure;
      expect(await sendEvent(t, mention())).toEqual({ status: 500, body: { error: 'forward_failed' } });
    }
    expect(count(t.db, 'seen_deliveries')).toBe(0);
    expect(boundKeys(t)).toEqual([]);
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ delivered: true, label: 'Studio' });
    expect(await sendEvent(t, mention())).toEqual({ status: 200, body: { outcome: 'forwarded' } });
    expect(await sendEvent(t, mention())).toEqual({ status: 200, body: { outcome: 'duplicate' } });
    await drain(t);
    expect(posts(t)).toEqual([]);
  });

  it('posts the fixed texts for an unknown machine and a full queue', async () => {
    const t = await installed();
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ error: 'unknown_machine' }, 404);
    expect(await sendEvent(t, mention())).toEqual({ status: 200, body: { outcome: 'no_machine' } });
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ error: 'full', label: 'Studio' }, 429);
    expect(await sendEvent(t, mention({ ts: '1700000009.000100' }))).toEqual({ status: 200, body: { outcome: 'full' } });
    await drain(t);
    expect(posts(t).map((c) => [c.body['thread_ts'], c.body['text']])).toEqual([
      [TS, SLACK_STATUS_TEXT.unknownMachine],
      ['1700000009.000100', "Overdeck's queue for Studio is full, so this was not delivered. Try again later."],
    ]);
    expect(count(t.db, 'seen_deliveries')).toBe(2);
    expect(boundKeys(t)).toEqual([]);
  });

  it('posts the Queued texts while the machine is offline, and escapes the label', async () => {
    const t = await installed();
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ delivered: false, label: 'Studio' });
    expect(await sendEvent(t, mention({ ts: THREAD_TS }))).toEqual({ status: 200, body: { outcome: 'held' } });
    expect(forwards(t)[0]).toMatchObject({ kind: 'created' });
    expect(await sendEvent(t, threadReply())).toEqual({ status: 200, body: { outcome: 'held' } });
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ delivered: false, label: '<!channel> & co' });
    await sendEvent(t, mention({ ts: '1700000010.000100' }));
    await drain(t);
    expect(posts(t).map((c) => c.body['text'])).toEqual([
      'Queued: Studio is offline. It is delivered when it reconnects, within 24 hours.',
      'Queued: Studio is offline. Your message is delivered when it reconnects.',
      'Queued: &lt;!channel&gt; &amp; co is offline. It is delivered when it reconnects, within 24 hours.',
    ]);
  });

  it('/expired posts the 24-hour text to the channel and thread its key names', async () => {
    const t = await installed();
    expect(await post(t, INSTALL_PATHS.expired, { sessionId: THREAD_KEY, label: 'Studio' })).toEqual({ status: 200, body: { outcome: 'posted' } });
    await drain(t);
    expect(posts(t)).toEqual([
      {
        method: 'chat.postMessage',
        auth: `Bearer ${BOT_TOKEN}`,
        body: { channel: 'C1', thread_ts: THREAD_TS, text: SLACK_STATUS_TEXT.expired('Studio'), unfurl_links: false, unfurl_media: false },
      },
    ]);
    expect(SLACK_STATUS_TEXT.expired('Studio')).toBe('Studio did not reconnect within 24 hours, so nothing ran. Mention Overdeck again once it is online.');
    expect((await post(t, INSTALL_PATHS.expired, { sessionId: 'session-1', label: 'Studio' })).status).toBe(400);
  });

  it('answers not_installed for another team or a reconnect install, and 400 for a body it cannot read', async () => {
    const t = await installed();
    expect(await sendEvent(t, mention({}, { team_id: 'T2' }))).toEqual({ status: 200, body: { outcome: 'not_installed' } });
    for (const body of [{}, { body: '{not json' }, { body: JSON.stringify({ type: 'event_callback', team_id: 'T1', event: { type: 'reaction_added' } }) }]) {
      expect((await post(t, INSTALL_PATHS.event, body)).status).toBe(400);
    }
    t.db.prepare(`UPDATE install SET status = 'reconnect'`).run();
    expect(await sendEvent(t, mention())).toEqual({ status: 200, body: { outcome: 'not_installed' } });
    expect(forwards(t)).toEqual([]);
  });

  it('a post that finds the token dead marks the install reconnect', async () => {
    const t = await installed();
    t.slackAnswers['chat.postMessage'] = [jsonAnswer({ ok: false, error: 'invalid_auth' })];
    t.accountAnswer['/integration-event'] = () => jsonAnswer({ delivered: false, label: 'Studio' });
    await sendEvent(t, mention());
    await drain(t);
    expect(installRow(t.db)).toMatchObject({ status: 'reconnect', access_ct: null });
    expect(t.accountCalls.at(-1)?.path).toBe('/integration-notify');
  });

  it('forgets bound threads after 30 days and keeps the newest 5,000', async () => {
    const t = await installed();
    await sendEvent(t, mention({ ts: THREAD_TS }));
    t.clock.now = NOW + SLACK_THREAD_TTL_MS;
    expect(await sendEvent(t, threadReply())).toEqual({ status: 200, body: { outcome: 'not_bound' } });

    const insert = t.db.prepare('INSERT OR REPLACE INTO slack_threads (key, at) VALUES (?, ?)');
    for (let i = 0; i < SLACK_THREADS_MAX; i++) insert.run(`C9-${1_600_000_000 + i}_000001`, t.clock.now - 1_000 + (i % 500));
    await sendEvent(t, mention({ ts: '1700000020.000100' }));
    expect(count(t.db, 'slack_threads')).toBe(SLACK_THREADS_MAX);
    expect(boundKeys(t)).toContain('C1-1700000020_000100');
  });
});

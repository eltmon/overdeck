/**
 * PAN-8156 WI-6: the billing check tool. The account Worker's own code answers on the migrated schema, the directory
 * is a small WebSocket server. Keys are made at run time: a literal one would block the push.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ADMIN_GITHUB_ID, type CheckDeps, hide, runBillingCheck, STATE_FILE, TEST_ACCOUNT } from '../../../scripts/anywhere/billing-live-check-lib.ts';
import type { Deps, Env } from '../../../services/account/src/env.ts';
import { billingEnv, seedSubscription } from '../services/account/helpers/billing.ts';
import { applyMigrations, createTestD1, type D1Shim } from '../services/account/helpers/d1.ts';
import { call, makeDeps, makeEnv } from '../services/account/helpers/harness.ts';

const LOCAL_ACCOUNT = 'http://127.0.0.1:8791';
const WEBHOOK_SECRET = ['whsec', 'made', 'up'].join('_');
const TEST_KEY = ['creem', 'test', 'made', 'up'].join('_');
const DAY = 86_400_000;

interface SavedBuyer {
  userId: string;
  session: string;
  csrf: string;
  machine: { token: string };
  probe: { token: string };
}

let home: string;
let db: D1Shim;
let env: Env;
let workerDeps: Deps;
let directory: WebSocketServer;
let directoryAnswer: { maxMachines: number | null; relayAllowed: boolean; inboxAllowed: boolean; relayError: string | null };
let status: Record<string, unknown>;
let lines: string[];
let requests: string[];
let ranLocal: boolean[];
let deps: CheckDeps;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'billing-check-test-'));
  db = createTestD1();
  applyMigrations(db);
  env = makeEnv(billingEnv({ DB: db as unknown as D1Database, CREEM_WEBHOOK_SECRET: WEBHOOK_SECRET, SIGNUP_MODE: 'open' }));
  workerDeps = makeDeps();
  directoryAnswer = { maxMachines: 3, relayAllowed: false, inboxAllowed: false, relayError: 'relay_not_allowed' };
  status = { plan: 'free', relay: false, inbox: false, maxMachines: 3 };
  directory = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => directory.once('listening', resolve));
  directory.on('connection', (socket) => {
    socket.on('message', (data) => {
      const frame = JSON.parse(String(data)) as { type: string; requestId?: string };
      const { relayError, ...plan } = directoryAnswer;
      if (frame.type === 'hello') socket.send(JSON.stringify({ type: 'welcome', plan: 'free', relay: { used: 0 }, machines: [], ...plan }));
      else if (relayError !== null) socket.send(JSON.stringify({ type: 'error', code: relayError, message: 'x', requestId: frame.requestId }));
      else socket.send(JSON.stringify({ type: 'ice-servers', requestId: frame.requestId, iceServers: [] }));
    });
  });
  lines = [];
  requests = [];
  ranLocal = [];
  deps = {
    now: () => workerDeps.now(),
    print: (line) => void lines.push(line),
    env: { CREEM_WEBHOOK_SECRET: WEBHOOK_SECRET, CREEM_API_KEY: TEST_KEY, OVERDECK_HOME: join(home, 'in-use') },
    panStatus: async () => JSON.stringify(status),
    runSql: async (sql, local) => {
      ranLocal.push(local);
      try {
        db.raw.exec(sql);
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
      if (url.pathname === '/v1/webhooks') return Response.json({ items: [{ id: 'wh_1', url: `${TEST_ACCOUNT}/webhooks/creem` }], pagination: { total_pages: 1 } });
      if (url.pathname === '/v1/webhooks/wh_1/secret') return Response.json({ secret: WEBHOOK_SECRET });
      return call(init?.method ?? 'GET', url.pathname, {
        env, deps: workerDeps, headers: init?.headers as Record<string, string>, ...(init?.body ? { body: String(init.body) } : {}),
      });
    },
  };
});

afterEach(async () => {
  for (const socket of directory.clients) socket.terminate();
  await new Promise((resolve) => directory.close(resolve));
  await rm(home, { recursive: true, force: true });
});

const local = () => ['--home', home, '--account', LOCAL_ACCOUNT, '--connect', `http://127.0.0.1:${(directory.address() as AddressInfo).port}`];
const run = (...argv: string[]) => runBillingCheck([...argv, ...local()], deps);
const saved = async () => JSON.parse(await readFile(join(home, STATE_FILE), 'utf8')) as { adminSession: string; adminCsrf: string; users: SavedBuyer[] };
const count = (sql: string) => Object.values(db.raw.prepare(sql).get() as object)[0] as number;

describe('billing-live-check: hosts (PAN-8156)', () => {
  it.each(['seed', 'agree', 'replay', 'shift'])('%s refuses every host but the test ones, before any request', async (command) => {
    const rest = { seed: ['--users', '1'], agree: ['--user', '1', '--expect', 'free'], replay: ['--file', 'x.json'], shift: ['--user', '1', '--days', '1'] }[command]!;
    const refused = [
      ['--account', 'https://account.overdeck.ai'],
      ['--connect', 'https://connect.overdeck.ai'],
      ['--creem', 'https://api.creem.io'],
      ['--account', 'http://account-test.overdeck.ai'],
      ['--account', 'https://account-test.overdeck.ai.example.com'],
      ['--account', 'https://account-test.overdeck.ai/elsewhere'],
      ['--account', LOCAL_ACCOUNT],
    ];
    for (const host of refused) {
      lines.length = 0;
      expect(await runBillingCheck([command, ...rest, '--home', home, ...host], deps)).toBe(1);
      expect(lines.join('\n')).toMatch(/refused|must both be/);
    }
    expect(requests).toEqual([]);
    expect(ranLocal).toEqual([]);
  });

  it('refuses the home of an Overdeck in use', async () => {
    expect(await runBillingCheck(['seed', '--users', '1', '--home', join(home, 'in-use')], deps)).toBe(1);
    expect(lines[0]).toContain('not the home of an Overdeck in use');
  });

  it('uses the remote database for the test Workers and the local one for local Workers', async () => {
    await runBillingCheck(['seed', '--founding', '1', '--home', home], deps);
    await run('seed', '--founding', '1');
    expect(ranLocal).toEqual([false, true]);
  });
});

describe('billing-live-check: seed (PAN-8156)', () => {
  it('writes private files, prints no token and adds only new buyers on a second run', async () => {
    expect(await run('seed', '--users', '2')).toBe(0);
    const first = await saved();
    expect(await run('seed', '--users', '3')).toBe(0);
    const state = await saved();
    expect(state.users.slice(0, 2)).toEqual(first.users);
    expect([count('SELECT COUNT(*) FROM users'), count('SELECT COUNT(*) FROM devices'), count('SELECT COUNT(*) FROM admin_sessions')]).toEqual([4, 6, 1]);
    for (const file of [STATE_FILE, 'user-1/account.json', 'user-3/environment-id.json']) expect((await stat(join(home, file))).mode & 0o777).toBe(0o600);
    const out = lines.join('\n');
    for (const secret of [state.adminSession, state.adminCsrf, ...state.users.flatMap((u) => [u.session, u.csrf, u.machine.token, u.probe.token])]) expect(out).not.toContain(secret);
  });

  it('takes the given number of founding places and can give them back', async () => {
    expect(await run('seed', '--founding', '499')).toBe(0);
    expect(count('SELECT COUNT(*) FROM subscriptions WHERE founding = 1')).toBe(499);
    expect(await run('seed', '--founding', '0')).toBe(0);
    expect(count('SELECT COUNT(*) FROM subscriptions')).toBe(0);
  });
});

describe('billing-live-check: agree (PAN-8156)', () => {
  it('reads every place for a free account', async () => {
    await run('seed', '--users', '1');
    lines.length = 0;
    expect(await run('agree', '--user', '1', '--expect', 'free')).toBe(0);
    expect(lines).toEqual([
      'ok     page: Free account',
      'ok     /v1/me: plan free, relay false',
      'ok     pan account status: plan free, relay false, inbox false, machines 3',
      'ok     machine limit: 3',
      'ok     relay: not included, a request answers relay_not_allowed',
      'ok     inbox: not included',
      'ok     MCP host name: 403 relay_addon_required',
    ]);
  });

  it('fails each place that still shows the old plan, and names them all', async () => {
    await run('seed', '--users', '1');
    const { userId } = (await saved()).users[0]!;
    await seedSubscription(env, { subscriptionId: 'sub_1', userId, productKey: 'anywhere_annual', paidThrough: workerDeps.now() + 30 * DAY });
    lines.length = 0;
    expect(await run('agree', '--user', '1', '--expect', 'anywhere')).toBe(1);
    expect(lines.map((line) => line.split(':')[0])).toEqual([
      'ok     page', 'ok     /v1/me', 'FAILED pan account status', 'FAILED machine limit', 'ok     relay', 'FAILED inbox', 'ok     MCP host name',
    ]);
  });

  it('counts a missing TURN key as an included relay', async () => {
    await run('seed', '--users', '1');
    const { userId } = (await saved()).users[0]!;
    await seedSubscription(env, { subscriptionId: 'sub_1', userId, productKey: 'anywhere_annual_relay', paidThrough: workerDeps.now() + 30 * DAY });
    directoryAnswer = { maxMachines: null, relayAllowed: true, inboxAllowed: true, relayError: 'turn_unavailable' };
    lines.length = 0;
    await run('agree', '--user', '1', '--expect', 'anywhere_relay');
    expect(lines).toContain('ok     relay: included, a request answers turn_unavailable');
    expect(lines).toContain('ok     machine limit: unlimited');
  });

  it('goes on when the directory refuses the machine', async () => {
    await run('seed', '--users', '1');
    directory.on('connection', (socket) => socket.close(4401));
    lines.length = 0;
    expect(await run('agree', '--user', '1', '--expect', 'free')).toBe(1);
    expect(lines.filter((line) => line.includes('closed the connection with 4401'))).toHaveLength(3);
    expect(lines).toHaveLength(7);
  });
});

describe('billing-live-check: replay and shift (PAN-8156)', () => {
  it('signs a stored event with the secret from Creem and shows neither key nor secret', async () => {
    const file = join(home, 'event.json');
    await writeFile(file, JSON.stringify({ id: 'evt_1', eventType: 'dispute.created', created_at: workerDeps.now(), object: {} }));
    expect(await runBillingCheck(['replay', '--file', file, '--times', '2', '--home', home], deps)).toBe(0);
    expect(requests).toEqual([
      'GET https://test-api.creem.io/v1/webhooks', 'GET https://test-api.creem.io/v1/webhooks/wh_1/secret',
      `POST ${TEST_ACCOUNT}/webhooks/creem`, `POST ${TEST_ACCOUNT}/webhooks/creem`,
    ]);
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/made_up/);
  });

  it('refuses a live key', async () => {
    const file = join(home, 'event.json');
    await writeFile(file, '{}');
    deps.env.CREEM_API_KEY = ['creem', 'live'].join('_');
    expect(await runBillingCheck(['replay', '--file', file, '--home', home], deps)).toBe(1);
    expect(requests).toEqual([]);
  });

  it('moves the paid time of one buyer only', async () => {
    await run('seed', '--users', '2');
    const [one, two] = (await saved()).users;
    const paid = workerDeps.now() + 5 * DAY;
    await seedSubscription(env, { subscriptionId: 'sub_1', userId: one!.userId, paidThrough: paid });
    await seedSubscription(env, { subscriptionId: 'sub_2', userId: two!.userId, paidThrough: paid });
    expect(await run('shift', '--user', '1', '--days', '10')).toBe(0);
    expect(count("SELECT paid_through FROM subscriptions WHERE subscription_id = 'sub_1'")).toBe(paid - 10 * DAY);
    expect(count("SELECT paid_through FROM subscriptions WHERE subscription_id = 'sub_2'")).toBe(paid);
  });
});

describe('billing-live-check: hide (PAN-8156)', () => {
  it('takes tokens, sessions, keys and secrets out of a line', () => {
    const values = [`odd_${'a1'.repeat(32)}`, 'b2'.repeat(32), WEBHOOK_SECRET, TEST_KEY];
    expect(hide(`x ${values.join(' ')} y`)).toBe('x [hidden] [hidden] [hidden] [hidden] y');
    expect(hide(`owner ${ADMIN_GITHUB_ID}`)).toBe(`owner ${ADMIN_GITHUB_ID}`);
  });
});

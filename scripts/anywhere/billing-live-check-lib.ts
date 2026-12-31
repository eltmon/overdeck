/**
 * The logic of billing-live-check.ts (PAN-8156 WI-6): seed accounts in the test deployment of the account Worker, read
 * the plan in every place that shows it, replay Creem events and move a paid period into the past.
 *
 * It refuses every host but the two test Workers and Creem's test API. Workers on this computer (`http://127.0.0.1`)
 * are allowed too, so the tool can be tried before anything is deployed; the local D1 database is used for them.
 * Tokens and sessions stand only in 0600 files under the test home, and `hide` takes them out of every line.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import type { ConnectPlan, DirectoryToMachineFrame, MachineToDirectoryFrame } from '../../packages/contracts/src/connect.ts';
import { planAllowsInbox, planAllowsRelay } from '../../packages/contracts/src/connect.ts';
import { ACCOUNT_COOKIE } from '../../services/account/src/account-page/session.ts';
import { sha256Hex } from '../../services/account/src/crypto.ts';
import { FREE_PLAN_MAX_MACHINES } from '../../services/account/src/entitlement.ts';
import { PLAN_LABEL_ANYWHERE, PLAN_LABEL_ANYWHERE_RELAY, PLAN_LABEL_FREE, PLAN_LABEL_TESTER } from '../../services/account/src/billing/page-sections.ts';

export const TEST_ACCOUNT = 'https://account-test.overdeck.ai';
export const TEST_CONNECT = 'https://connect-test.overdeck.ai';
export const TEST_CREEM = 'https://test-api.creem.io';
/** `OWNER_GITHUB_ID` of env.test: the seeded admin. Buyer n has this number plus n. */
export const ADMIN_GITHUB_ID = 8_156_000;
export const STATE_FILE = 'billing-live-check.json';

const USAGE = `--home <dir> [--account ${TEST_ACCOUNT}] [--connect ${TEST_CONNECT}] [--creem ${TEST_CREEM}] and one of:
  seed --users <n> | seed --founding <n>
  agree --user <n> --expect free|tester|anywhere|anywhere_relay
  replay --file <event.json> [--times <n>]
  shift --user <n> --days <d>`;

const DAY_MS = 86_400_000;
/** Longer than the service's 12 hours, because one case runs over two days. */
const SESSION_MS = 30 * DAY_MS;
const TIMEOUT_MS = 15_000;
const PLAN_LABELS: Record<ConnectPlan, string> = {
  free: PLAN_LABEL_FREE, tester: PLAN_LABEL_TESTER, anywhere: PLAN_LABEL_ANYWHERE, anywhere_relay: PLAN_LABEL_ANYWHERE_RELAY,
};

type Json = Record<string, unknown>;

export interface CheckDeps {
  fetch: typeof fetch;
  now(): number;
  print(line: string): void;
  /** Runs SQL on the test database, the local one for local Workers; answers an error text or null. */
  runSql(sql: string, local: boolean): Promise<string | null>;
  /** stdout of `pan account status --json` with this OVERDECK_HOME. */
  panStatus(home: string): Promise<string>;
  env: Record<string, string | undefined>;
}

interface Device {
  deviceId: string;
  environmentId: string;
  token: string;
}

interface Buyer {
  n: number;
  userId: string;
  login: string;
  session: string;
  csrf: string;
  /** The machine of `<home>/user-<n>`, for the CLI and a dashboard. */
  machine: Device;
  /** A second machine that `agree` connects as, so it never replaces the dashboard's own socket. */
  probe: Device & { publicKeyHex: string };
}

interface State {
  v: 1;
  account: string;
  adminUserId: string;
  adminSession: string;
  adminCsrf: string;
  users: Buyer[];
}

/** Ends the run with one failed line. */
class Stop extends Error {}

/** Takes every token, session, hash, key and webhook secret out of a line. */
export function hide(text: string): string {
  return text.replace(/\b(?:odd_|whsec_|creem_)\w+/g, '[hidden]').replace(/\b[0-9a-f]{32,}\b/gi, '[hidden]');
}

function allowed(value: string, test: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url !== null && url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if (url === null || (url.origin !== test && !local) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Stop(`refused ${value}: only ${test} or a Worker on this computer`);
  }
  return url.origin;
}

const isLocal = (origin: string): boolean => origin.startsWith('http:');
const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
const text = (value: string): string => `'${value.replaceAll("'", "''")}'`;

async function writePrivate(path: string, content: string): Promise<void> {
  await writeFile(`${path}.tmp`, content, { mode: 0o600 });
  // The mode above counts only for a new file.
  await chmod(`${path}.tmp`, 0o600);
  await rename(`${path}.tmp`, path);
}

/** Runs one command and returns the exit code. */
export async function runBillingCheck(argv: readonly string[], deps: CheckDeps): Promise<0 | 1> {
  let failed = false;
  const print = (ok: boolean, name: string, detail: string): void => {
    if (!ok) failed = true;
    deps.print(hide(`${ok ? 'ok    ' : 'FAILED'} ${name}: ${detail}`));
  };
  const [command = '', ...rest] = argv;
  const option = (name: string): string | undefined => {
    const index = rest.indexOf(name);
    return index === -1 ? undefined : rest[index + 1];
  };
  const required = (name: string): string => {
    const value = option(name);
    if (value === undefined || value.startsWith('--')) throw new Stop(`${name} is required; ${USAGE}`);
    return value;
  };
  const count = (name: string, min: number, max: number): number => {
    const value = Number(required(name));
    if (!Number.isInteger(value) || value < min || value > max) throw new Stop(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };

  try {
    // Before anything else and for every command, so no command can reach a live host.
    const account = allowed(option('--account') ?? TEST_ACCOUNT, TEST_ACCOUNT);
    const connect = allowed(option('--connect') ?? TEST_CONNECT, TEST_CONNECT);
    const creem = allowed(option('--creem') ?? TEST_CREEM, TEST_CREEM);
    if (isLocal(account) !== isLocal(connect)) throw new Stop('--account and --connect must both be the test Workers or both be local');
    if (!['seed', 'agree', 'replay', 'shift'].includes(command)) throw new Stop(USAGE);
    const home = resolve(required('--home'));
    const own = join(homedir(), '.overdeck');
    if (home === own || home === resolve(deps.env.OVERDECK_HOME ?? own)) throw new Stop('--home must be a folder of its own, not the home of an Overdeck in use');

    const statePath = join(home, STATE_FILE);
    const load = async (): Promise<State | null> => {
      const raw = await readFile(statePath, 'utf8').catch(() => null);
      if (raw === null) return null;
      const state = JSON.parse(raw) as State;
      if (state.account !== account) throw new Stop(`the accounts in --home belong to ${state.account}`);
      return state;
    };
    const buyer = async (): Promise<Buyer> => {
      const n = count('--user', 1, 99);
      const found = (await load())?.users.find((user) => user.n === n);
      if (!found) throw new Stop(`buyer ${n} is not seeded`);
      return found;
    };
    const sql = async (statements: string[]): Promise<void> => {
      const error = await deps.runSql(`${statements.join(';\n')};\n`, isLocal(account));
      if (error !== null) throw new Stop(`the database refused it: ${error}`);
    };

    if (command === 'seed') {
      if (option('--founding') !== undefined) {
        const n = count('--founding', 0, 500);
        await sql(foundingSql(n, deps.now()));
        print(true, 'seed', `${n} founding places taken by seeded rows`);
      } else {
        const n = count('--users', 1, 99);
        await mkdir(home, { recursive: true, mode: 0o700 });
        const state = (await load()) ?? {
          v: 1, account, adminUserId: randomUUID(), adminSession: hex(32), adminCsrf: hex(16), users: [],
        };
        for (let i = state.users.length + 1; i <= n; i++) state.users.push(newBuyer(i));
        // The file first: a token whose hash is in the database but in no file would be lost.
        await writePrivate(statePath, `${JSON.stringify(state, null, 2)}\n`);
        for (const user of state.users) await writeHome(join(home, `user-${user.n}`), user, { account, connect, now: deps.now() });
        await sql(await seedSql(state, deps.now()));
        print(true, 'seed', `${state.users.length} buyers and the admin; tokens in ${statePath}`);
      }
    } else if (command === 'agree') {
      const expect = required('--expect') as ConnectPlan;
      if (!Object.hasOwn(PLAN_LABELS, expect)) throw new Stop(USAGE);
      await agree(await buyer(), expect, { account, connect, home }, deps, print);
    } else if (command === 'replay') {
      const times = option('--times') === undefined ? 1 : count('--times', 1, 20);
      const body = await readFile(resolve(required('--file')), 'utf8').catch(() => { throw new Stop('cannot read --file'); });
      const signature = createHmac('sha256', await webhookSecret(account, creem, deps)).update(body).digest('hex');
      for (let i = 1; i <= times; i++) {
        const res = await deps.fetch(`${account}/webhooks/creem`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'creem-signature': signature }, body, signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        print(res.ok, `replay ${i}`, `${res.status} ${(await res.text()).slice(0, 200)}`);
      }
    } else {
      const user = await buyer();
      const days = count('--days', 1, 400);
      await sql([`UPDATE subscriptions SET paid_through = paid_through - ${days * DAY_MS} WHERE user_id = ${text(user.userId)}`]);
      print(true, 'shift', `the paid time of buyer ${user.n} ends ${days} days earlier`);
    }
  } catch (error) {
    print(false, command || 'usage', error instanceof Error ? error.message : String(error));
  }
  return failed ? 1 : 0;
}

function newBuyer(n: number): Buyer {
  const device = (): Device => ({ deviceId: randomUUID(), environmentId: randomUUID(), token: `odd_${hex(32)}` });
  return {
    n, userId: randomUUID(), login: `pan-8156-buyer-${n}`, session: hex(32), csrf: hex(16),
    machine: device(), probe: { ...device(), publicKeyHex: hex(32) },
  };
}

/** An OVERDECK_HOME that is signed in as this buyer, for `pan account status` and for a dashboard. */
async function writeHome(dir: string, user: Buyer, at: { account: string; connect: string; now: number }): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const since = new Date(at.now).toISOString();
  const label = `buyer-${user.n}`;
  const record = {
    v: 1, baseUrl: at.account, accessToken: user.machine.token, deviceId: user.machine.deviceId, label,
    githubLogin: user.login, githubId: ADMIN_GITHUB_ID + user.n, signedInAt: since,
  };
  await writePrivate(join(dir, 'account.json'), `${JSON.stringify(record, null, 2)}\n`);
  await writePrivate(join(dir, 'environment-id.json'), `${JSON.stringify({ v: 1, environmentId: user.machine.environmentId, label, createdAt: since }, null, 2)}\n`);
  await writePrivate(join(dir, 'config.yaml'), `anywhere:\n  directory_url: ${at.connect}\n`);
}

/** Every statement may run again: a second `seed` adds only what is new and renews the sessions. */
async function seedSql(state: State, now: number): Promise<string[]> {
  const expires = now + SESSION_MS;
  const statements = [
    `INSERT OR IGNORE INTO users (user_id, github_id, github_login, created_at) VALUES (${text(state.adminUserId)}, ${ADMIN_GITHUB_ID}, 'pan-8156-admin', ${now})`,
    `INSERT OR REPLACE INTO admin_sessions (session_hash, github_id, csrf_token, created_at, expires_at) VALUES (${text(await sha256Hex(state.adminSession))}, ${ADMIN_GITHUB_ID}, ${text(state.adminCsrf)}, ${now}, ${expires})`,
  ];
  for (const user of state.users) {
    const githubId = ADMIN_GITHUB_ID + user.n;
    statements.push(
      `INSERT OR IGNORE INTO users (user_id, github_id, github_login, created_at) VALUES (${text(user.userId)}, ${githubId}, ${text(user.login)}, ${now})`,
      `INSERT OR IGNORE INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (${githubId}, ${text(user.login)}, 'free', ${now}, 'open-signup')`,
      `INSERT OR REPLACE INTO user_sessions (session_hash, user_id, csrf_token, created_at, expires_at) VALUES (${text(await sha256Hex(user.session))}, ${text(user.userId)}, ${text(user.csrf)}, ${now}, ${expires})`,
    );
    for (const [device, label] of [[user.machine, `buyer-${user.n}`], [user.probe, `probe-${user.n}`]] as const) {
      statements.push(
        `INSERT OR IGNORE INTO devices (device_id, user_id, token_hash, platform, label, environment_id, created_at) VALUES (${text(device.deviceId)}, ${text(user.userId)}, ${text(await sha256Hex(device.token))}, 'linux-x64', ${text(label)}, ${text(device.environmentId)}, ${now})`,
      );
    }
  }
  return statements;
}

/** Exactly n seeded founding rows, whatever an earlier run left. */
function foundingSql(n: number, now: number): string[] {
  const statements = ["DELETE FROM subscriptions WHERE subscription_id LIKE 'seed-founding-%'"];
  if (n > 0) {
    statements.push(
      `WITH RECURSIVE place(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM place WHERE i < ${n})
INSERT INTO subscriptions (subscription_id, user_id, customer_id, product_key, status, paid_through, founding, created_at, updated_at, last_event_at)
SELECT 'seed-founding-' || i, 'seed-founding-' || i, 'seed-founding-' || i, 'founding_annual', 'active', ${now + 365 * DAY_MS}, 1, ${now}, ${now}, ${now} FROM place`,
    );
  }
  return statements;
}

/** The secret of the test webhook: from Creem, or from the environment for a Worker on this computer. */
async function webhookSecret(account: string, creem: string, deps: CheckDeps): Promise<string> {
  if (isLocal(account)) {
    if (!deps.env.CREEM_WEBHOOK_SECRET) throw new Stop('CREEM_WEBHOOK_SECRET is not set');
    return deps.env.CREEM_WEBHOOK_SECRET;
  }
  const key = (deps.env.CREEM_API_KEY ?? '').trim();
  if (!key.startsWith('creem_test_')) throw new Stop('CREEM_API_KEY must be a test key');
  const get = async (path: string): Promise<Json> => {
    const res = await deps.fetch(`${creem}${path}`, { headers: { 'x-api-key': key, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Stop(`Creem answered ${res.status}`);
    return (await res.json()) as Json;
  };
  const items = (await get('/v1/webhooks?page_number=1&page_size=50')).items;
  const webhook = (Array.isArray(items) ? (items as Json[]) : []).find((item) => item.url === `${account}/webhooks/creem`);
  if (typeof webhook?.id !== 'string') throw new Stop('Creem has no webhook for the test Worker; run creem-setup.ts first');
  const { secret } = await get(`/v1/webhooks/${encodeURIComponent(webhook.id)}/secret`);
  if (typeof secret !== 'string' || secret === '') throw new Stop('Creem returned no webhook secret');
  return secret;
}

type Frame<T extends DirectoryToMachineFrame['type']> = Extract<DirectoryToMachineFrame, { type: T }>;

/** Registers as the probe machine; answers the `welcome` and the error code of one relay request (null: servers came). */
function askDirectory(connect: string, probe: Buyer['probe']): Promise<{ welcome: Frame<'welcome'>; relayError: string | null }> {
  return new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(`${connect.replace(/^http/, 'ws')}/v1/directory`, { headers: { Authorization: `Bearer ${probe.token}` }, handshakeTimeout: TIMEOUT_MS });
    const requestId = hex(16);
    let welcome: Frame<'welcome'> | null = null;
    const end = (error: Error | null, relayError: string | null = null): void => {
      clearTimeout(timer);
      socket.terminate();
      if (error === null && welcome !== null) resolvePromise({ welcome, relayError });
      else reject(error ?? new Stop('the directory sent no welcome'));
    };
    const timer = setTimeout(() => end(new Stop('the directory did not answer in time')), TIMEOUT_MS);
    const send = (frame: MachineToDirectoryFrame): void => socket.send(JSON.stringify(frame));
    socket.on('open', () => send({
      type: 'hello', protocol: 1, environmentId: probe.environmentId, label: 'billing-live-check', publicKeyHex: probe.publicKeyHex,
      serverVersion: '0.0.0', linkProtocol: 1, endpoints: [],
    }));
    socket.on('error', (error) => end(error));
    socket.on('close', (code) => end(new Stop(`the directory closed the connection with ${code}`)));
    socket.on('message', (data) => {
      const frame = JSON.parse(String(data)) as DirectoryToMachineFrame;
      if (frame.type === 'welcome') {
        welcome = frame;
        send({ type: 'ice-servers', requestId, relay: true });
      } else if (frame.type === 'ice-servers' && frame.requestId === requestId) end(null);
      else if (frame.type === 'error') end(welcome === null ? new Stop(`the directory refused the machine: ${frame.code}`) : null, frame.code);
    });
  });
}

/** One line for each place that shows or applies the plan. */
async function agree(
  user: Buyer,
  expect: ConnectPlan,
  at: { account: string; connect: string; home: string },
  deps: CheckDeps,
  print: (ok: boolean, name: string, detail: string) => void,
): Promise<void> {
  const relay = planAllowsRelay(expect);
  const inbox = planAllowsInbox(expect);
  const maxMachines = expect === 'free' ? FREE_PLAN_MAX_MACHINES : null;
  const plan = expect === 'anywhere_relay' ? 'anywhere' : expect;
  const call = (path: string, init: RequestInit) => deps.fetch(`${at.account}${path}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const bearer = { Authorization: `Bearer ${user.probe.token}` };
  /** One failing place never hides the others. */
  const place = async (name: string, read: () => Promise<[boolean, string]>): Promise<void> => {
    try {
      print(...(([ok, detail]) => [ok, name, detail] as const)(await read()));
    } catch (error) {
      print(false, name, error instanceof Error ? error.message : String(error));
    }
  };

  await place('page', async () => {
    const res = await call('/account', { headers: { Cookie: `${ACCOUNT_COOKIE}=${user.session}` } });
    const label = /<h2>Plan<\/h2>\s*<p>([^<]*)<\/p>/.exec(await res.text())?.[1];
    return [label === PLAN_LABELS[expect], label ?? `no plan on the page (${res.status})`];
  });
  await place('/v1/me', async () => {
    const res = await call('/v1/me', { headers: bearer });
    const entitlement = ((await res.json()) as { entitlement?: Json }).entitlement;
    return [entitlement?.plan === plan && entitlement.relay === relay, `plan ${String(entitlement?.plan)}, relay ${String(entitlement?.relay)}`];
  });
  await place('pan account status', async () => {
    const status = JSON.parse(await deps.panStatus(join(at.home, `user-${user.n}`))) as Json;
    const ok = status.plan === plan && status.relay === relay && status.inbox === inbox && status.maxMachines === maxMachines;
    return [ok, `plan ${String(status.plan)}, relay ${String(status.relay)}, inbox ${String(status.inbox)}, machines ${String(status.maxMachines ?? 'unlimited')}`];
  });
  const directory = await askDirectory(at.connect, user.probe).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  const directoryPlace = (name: string, read: (answer: Exclude<typeof directory, Error>) => [boolean, string]) =>
    place(name, async () => {
      if (directory instanceof Error) throw directory;
      return read(directory);
    });
  await directoryPlace('machine limit', ({ welcome }) => [welcome.maxMachines === maxMachines, String(welcome.maxMachines ?? 'unlimited')]);
  await directoryPlace('relay', ({ welcome, relayError }) => {
    // The directory checks the plan first; without a TURN key an included relay answers `turn_unavailable` (D-5).
    const granted = relayError === null || relayError === 'turn_unavailable';
    const ok = welcome.relayAllowed === relay && (relay ? granted : relayError === 'relay_not_allowed');
    return [ok, `${welcome.relayAllowed ? 'included' : 'not included'}, a request answers ${relayError ?? 'servers'}`];
  });
  await directoryPlace('inbox', ({ welcome }) => [welcome.inboxAllowed === inbox, welcome.inboxAllowed ? 'included' : 'not included']);
  await place('MCP host name', async () => {
    const res = await call('/v1/mcp-hostname', { method: 'POST', headers: bearer });
    const body = (await res.json().catch(() => ({}))) as Json;
    const ok = relay ? res.status === 200 || res.status === 201 : res.status === 403 && body.error === 'relay_addon_required';
    return [ok, relay && ok ? 'given' : `${res.status} ${String(body.error ?? '')}`.trim()];
  });
}


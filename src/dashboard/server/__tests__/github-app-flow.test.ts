/**
 * PAN-6896 WI-22: the whole GitHub setup against a fake GitHub.
 *
 * The routes, the connect service, the file store, the code exchange and the check are the real
 * ones. Only GitHub (`fetch`), the smee.io channel and the activation are fakes. HOME is a temp
 * folder before any server code is imported, so the real App folder is out of reach.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { GitHubAppView } from '@overdeck/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { GitHubAppConnectService } from '../services/github-app-connect.js';

vi.mock('../services/github-app-activation.js', () => ({ activateGitHubApp: vi.fn(async () => undefined) }));
vi.mock('../../../lib/github-quota/identity.js', () => ({ getGitHubLogin: async () => 'octo' }));
vi.mock('../../../lib/github-repo-identity.js', () => ({
  collectGitHubIdentities: async () => ({ ghLogin: 'octo', appSlug: null, owners: [] }),
}));

const CODE = 'one-time-code-123';
const HOOK_VALUE = 'fake-hook-value';
const APP_ID = 424242;
const KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;
const KEY_LINE = KEY.split('\n')[1]!;
const SESSION_TOKEN = 'github-app-flow-session-0123';
const ENV_KEYS = ['HOME', 'OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DASHBOARD_SESSION_TOKEN', 'OVERDECK_DISABLE_DEACON', 'API_PORT', 'PORT', 'HOST'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function loadModules() {
  return {
    auth: await import('../routes/dashboard-auth.js'),
    internal: await import('../../../lib/internal-token.js'),
    remote: await import('../../../lib/remote-access/config.js'),
    routes: await import('../routes/github-app.js'),
    connect: await import('../services/github-app-connect.js'),
    checks: await import('../services/github-app-check-service.js'),
    exchange: await import('../../../lib/github-app-exchange.js'),
    check: await import('../../../lib/github-app-check.js'),
    ledger: await import('../../../lib/github-quota/ledger.js'),
    requirements: await import('../../../lib/github-app-requirements.js'),
    appDir: (await import('../../../lib/github-app-auth.js')).APP_DIR,
  };
}

let home: string;
let m: Awaited<ReturnType<typeof loadModules>>;
let service: GitHubAppConnectService;
let clock: number;
/** Everything the user's browser sent, and everything that came back or was logged. */
let sent: string[];
let seen: string[];
let github: { grants: { permissions: Record<string, string>; events: string[] }; installed: boolean; acceptsCode: boolean; requests: string[] };

const completeGrants = () => ({
  permissions: Object.fromEntries(m.requirements.GITHUB_APP_PERMISSIONS.filter(({ tier }) => tier === 'required').map(({ name, access }) => [name, access as string])),
  events: m.requirements.GITHUB_APP_EVENTS.filter(({ tier }) => tier === 'required').map(({ name }) => name),
});

const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
  const { pathname } = new URL(String(input));
  github.requests.push(`${init?.method ?? 'GET'} ${pathname}`);
  const owner = { login: 'octo', type: 'User' };
  if (pathname === `/app-manifests/${CODE}/conversions` && github.acceptsCode) {
    return Response.json({ id: APP_ID, slug: 'overdeck-octo', pem: KEY, webhook_secret: HOOK_VALUE, client_secret: 'unused', owner }, { status: 201 });
  }
  if (pathname === '/app') return Response.json({ id: APP_ID, slug: 'overdeck-octo', owner, ...github.grants });
  if (pathname === '/app/installations') {
    return Response.json(github.installed ? [{ id: 77, account: owner, html_url: 'https://github.com/settings/installations/77', suspended_at: null, ...github.grants }] : []);
  }
  return Response.json({ message: `no such thing as ${CODE}` }, { status: 404 });
}) as typeof fetch;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-app-flow-'));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
  process.env.API_PORT = '3999';
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = SESSION_TOKEN;
  process.env.OVERDECK_INTERNAL_TOKEN = 'github-app-flow-internal-0123';
  m = await loadModules();
  expect(m.appDir.startsWith(home)).toBe(true);
}, 30_000);
afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetAuth();
  await rm(home, { recursive: true, force: true });
});

function resetAuth(): void {
  m.internal._resetInternalTokenCacheForTests();
  m.auth._resetDashboardSessionTokenForTests();
  m.remote.invalidateRemoteAccessConfig();
}

beforeEach(() => {
  resetAuth();
  clock = 1_000_000;
  sent = [];
  seen = [];
  github = { grants: completeGrants(), installed: false, acceptsCode: true, requests: [] };
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { seen.push(args.map(String).join(' ')); });
  }
  const findInstallation = () => m.check.findHomeInstallationId({ fetchImpl });
  m.checks.startGitHubAppCheckService({ check: () => m.check.checkGitHubApp({ fetchImpl }), findInstallation, activate: async () => undefined });
  service = new m.connect.GitHubAppConnectService({
    ...m.connect.defaultGitHubAppConnectDeps(),
    now: () => clock,
    createRelayChannel: async () => 'https://smee.io/fake',
    exchange: (code) => m.exchange.exchangeManifestCode(code, { fetchImpl }),
    activate: async () => undefined,
    findInstallation,
  });
  m.connect.setGitHubAppConnectServiceForTests(service);
});
afterEach(async () => {
  m.connect.setGitHubAppConnectServiceForTests(null);
  m.checks.stopGitHubAppCheckService();
  // Nothing that was printed, answered or written to the quota ledger holds a secret.
  await m.ledger.flushLedgerWrites();
  const ledgerDir = join(dirname(m.appDir), 'github-quota');
  const files = (await readdir(ledgerDir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile());
  const ledger = (await Promise.all(files.map((file) => readFile(join(file.parentPath, file.name), 'utf8')))).join('\n');
  if (github.requests.some((request) => request.includes('/conversions'))) expect(ledger).toContain('app-manifests/:code/conversions');
  const everything = `${seen.join('\n')}\n${ledger}`;
  for (const secret of [CODE, KEY_LINE, HOOK_VALUE]) expect(everything).not.toContain(secret);
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(dirname(m.appDir), { recursive: true, force: true });
});

/** One request of the user's browser on this machine. */
async function browser(method: 'GET' | 'POST', url: string, body?: unknown) {
  sent.push(`${method} ${url} ${JSON.stringify(body ?? null)}`);
  const headers: Record<string, string> = { cookie: `overdeck_session=${SESSION_TOKEN}` };
  if (method === 'POST') Object.assign(headers, { 'content-type': 'application/json', 'x-overdeck-csrf-token': m.auth.dashboardCsrfToken() });
  const request = HttpServerRequest.fromWeb(new Request(new URL(url, 'http://localhost:3999'), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
    .modify({ remoteAddress: Option.some('127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(m.routes.githubAppRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  seen.push(text);
  return { status: raw.status, text };
}
const view = async () => JSON.parse((await browser('GET', '/api/github/app')).text) as GitHubAppView;
const checkNow = async () => JSON.parse((await browser('POST', '/api/github/app/check', {})).text) as GitHubAppView;

/** Connect, load the start page and do what GitHub does with its form: return to the manifest's address. */
async function confirmOnGitHub() {
  const { startUrl } = JSON.parse((await browser('POST', '/api/github/app/connect', { kind: 'user' })).text) as { startUrl: string };
  const page = (await browser('GET', startUrl)).text;
  const action = new URL(/action="([^"]+)"/.exec(page)![1]!);
  const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(page)![1]!.replaceAll('&quot;', '"')) as { redirect_url: string; default_permissions: unknown; default_events: unknown };
  expect(action.origin).toBe('https://github.com');
  return { manifest, callbackUrl: `${manifest.redirect_url}?code=${CODE}&state=${action.searchParams.get('state')}` };
}

const appFolderExists = () => stat(m.appDir).then(() => true, () => false);

it('goes from no App to connected without the user sending an id or a key', async () => {
  expect((await view()).state).toBe('none');
  const { manifest, callbackUrl } = await confirmOnGitHub();
  expect({ permissions: manifest.default_permissions, events: manifest.default_events }).toEqual(completeGrants());

  // Only setTimeout is fake, and only for the watch: file access stays real.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const callback = await browser('GET', callbackUrl);
  expect(callback.status).toBe(200);
  expect(callback.text).toContain('https://github.com/apps/overdeck-octo/installations/new');
  expect(await view()).toMatchObject({ state: 'created', slug: 'overdeck-octo', installUrl: 'https://github.com/apps/overdeck-octo/installations/new' });

  github.installed = true;
  const checked = new Promise<void>((done) => {
    vi.spyOn(service['deps'], 'runCheck').mockImplementation(async () => {
      await m.checks.runGitHubAppCheck();
      done();
    });
  });
  vi.advanceTimersByTime(m.connect.INSTALL_POLL_MS);
  await checked;

  expect(await view()).toMatchObject({ state: 'connected', missingSince: null, check: { missing: [], installations: [{ id: '77', missing: [] }], error: null } });
  expect(await readFile(join(m.appDir, 'installation-id'), 'utf8')).toBe('77');
  // The state is Overdeck's own random hex value, so it can contain the digits of the id by chance.
  const typed = sent.map((request) => request.replace(/state=[0-9a-f]{64}/g, 'state='));
  for (const request of typed) for (const value of [String(APP_ID), KEY_LINE, HOOK_VALUE]) expect(request).not.toContain(value);
});

it('refuses a wrong and an expired state and leaves no App folder', async () => {
  const { callbackUrl } = await confirmOnGitHub();
  const wrong = new URL(callbackUrl);
  wrong.searchParams.set('state', 'wrong');
  expect((await browser('GET', wrong.href)).status).toBe(400);
  clock += m.connect.PENDING_CONNECT_TTL_MS;
  expect((await browser('GET', callbackUrl)).status).toBe(400);
  expect(github.requests).toEqual([]);
  expect(await appFolderExists()).toBe(false);
});

it('leaves no App folder when GitHub refuses the code, and refuses the same state again', async () => {
  github.acceptsCode = false;
  const { callbackUrl } = await confirmOnGitHub();
  const failed = await browser('GET', callbackUrl);
  expect(failed.text).toContain('GitHub refused the setup code (404).');
  expect(failed.text).toContain('https://github.com/settings/apps');
  expect((await browser('GET', callbackUrl)).status).toBe(400);
  expect(github.requests).toHaveLength(1);
  expect(await appFolderExists()).toBe(false);
  expect(await view()).toMatchObject({ state: 'none', canConnect: true, connect: { state: 'failed' } });
});

it('raises a missing event and permission, and clears them when they are granted', async () => {
  await browser('GET', (await confirmOnGitHub()).callbackUrl);
  github.installed = true;
  expect(await checkNow()).toMatchObject({ state: 'connected', missingSince: null, check: { missing: [] } });

  delete github.grants.permissions.issues;
  github.grants.events = github.grants.events.filter((name) => name !== 'check_suite');
  await checkNow();
  const incomplete = await view();
  expect(incomplete.check?.missing.map(({ name }) => name)).toEqual(['issues', 'check_suite']);
  expect(incomplete.missingSince).not.toBeNull();

  github.grants = completeGrants();
  await checkNow();
  expect(await view()).toMatchObject({ missingSince: null, check: { missing: [] } });
});

it('changes nothing in a hand-made App folder', async () => {
  const files = { 'app-id': `${APP_ID}\n`, 'private-key.pem': KEY, 'installation-id': '77', 'webhook-secret': HOOK_VALUE };
  await mkdir(m.appDir, { recursive: true, mode: 0o755 });
  for (const [name, value] of Object.entries(files)) await writeFile(join(m.appDir, name), value, { mode: 0o640 });
  const snapshot = async () => Promise.all((await readdir(m.appDir)).sort().map(async (name) => {
    const { mode, mtimeMs, ino } = await stat(join(m.appDir, name));
    return [name, mode, mtimeMs, ino, await readFile(join(m.appDir, name), 'utf8')];
  }));
  const before = [(await stat(m.appDir)).mode, await snapshot()];
  github.installed = true;

  expect((await checkNow()).check).toMatchObject({ slug: 'overdeck-octo', missing: [], error: null });
  expect((await browser('POST', '/api/github/app/connect', { kind: 'user' })).status).toBe(409);
  const read = vi.spyOn(service['deps'].store, 'readSetupState');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  service.watchInstallation();
  vi.advanceTimersByTime(m.connect.INSTALL_POLL_MS);
  expect(await read.mock.results.at(-1)!.value).toBe('connected');

  expect([(await stat(m.appDir)).mode, await snapshot()]).toEqual(before);
});

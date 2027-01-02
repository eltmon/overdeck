/**
 * PAN-6528: `/api/anywhere/integrations` routes. A fake directory stands in for the overdeck.ai
 * socket; the installs cache and the ledger store are the real classes, installed through their
 * process setters, so the routes read the same instances the intake uses (D-2).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, IntegrationInstallView, MachineToDirectoryFrame } from '@overdeck/contracts';

import { sealTo } from '../../../../../services/connect/src/seal.ts';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import type { MachineKeyPair } from '../../../../lib/anywhere/machine-key.js';

const THIS_ENV = '11111111-1111-4111-8111-111111111111';
const OTHER_ENV = '22222222-2222-4222-8222-222222222222';

const mocks = vi.hoisted(() => ({
  channelOfRequest: vi.fn((): unknown => null),
  delegation: false,
  peer: false,
  invalidateTracker: vi.fn(async (_tracker: string) => undefined),
}));
vi.mock('../../../../lib/boot-gates.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/boot-gates.js')>()),
  isPeerDashboardProcess: () => mocks.peer,
}));
vi.mock('../../services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ invalidateTracker: mocks.invalidateTracker }) }));

vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: mocks.channelOfRequest,
}));
vi.mock('../../../../lib/environment-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/environment-identity.js')>()),
  ensureEnvironmentIdentity: async () => ({ v: 1, environmentId: THIS_ENV, label: 'desk', createdAt: '2026-12-14T00:00:00.000Z' }),
}));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigNoMigration: async () => ({ config: { integrations: { linear: { delegation: mocks.delegation }, slack: { delegation: false }, googleChat: { delegation: false } } } }),
  };
});

const { clearConfigCache, getGlobalConfigPath } = await import('../../../../lib/config-yaml/load.js');
const { showsQuestionsInSharedPlaces } = await import('../../../../lib/integrations/outgoing-settings.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { _resetDashboardSessionTokenForTests } = await import('../dashboard-auth.js');
const { writeAccount } = await import('../../../../lib/account/store.js');
const { clearJiraBindingsSnapshot, jiraBindingsPath, jiraBindingsSnapshot, markDisconnected, selectBinding } = await import('../../../../lib/tracker/jira-bindings.js');
const { selectJiraCredentials } = await import('../../../../lib/tracker/jira-config.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { IntegrationInstalls, setIntegrationInstalls } = await import('../../services/integration-installs.js');
const { IntegrationLedgerStore, setIntegrationLedger } = await import('../../services/integration-ledger.js');
const { IntegrationTokens, setIntegrationTokens } = await import('../../services/integration-tokens.js');
const { setJiraOAuthClient } = await import('../../services/jira-oauth.js');
const { jiraSignInAvailability, resetJiraSignInAvailabilityForTests } = await import('../../services/jira-sign-in-availability.js');
const { setPageStatusWake } = await import('../../services/page-status-wake.js');
const { anywhereIntegrationsRouteLayer } = await import('../anywhere-integrations.js');

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;
const keys: MachineKeyPair = { publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(32) };
sodium.crypto_box_seed_keypair(keys.publicKey, keys.secretKey, Buffer.alloc(32, 9));

type DirectoryClientType = import('../../services/directory-client.js').DirectoryClient;
type RecordedRequest = import('../../services/integration-ledger.js').RecordedRequest;
type AnyHandler = (frame: DirectoryToMachineFrame) => void;

const INTERNAL_TOKEN = 'anywhere-integrations-internal-token-0123';
const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DASHBOARD_SESSION_TOKEN', 'API_PORT'] as const;

class FakeDirectory {
  online = true;
  readonly sent: MachineToDirectoryFrame[] = [];
  readonly handlers = new Map<string, Set<AnyHandler>>();

  isOnline(): boolean {
    return this.online;
  }

  send(frame: MachineToDirectoryFrame): boolean {
    this.sent.push(frame);
    return true;
  }

  on<T extends DirectoryToMachineFrame['type']>(type: T, handler: (frame: Extract<DirectoryToMachineFrame, { type: T }>) => void): () => void {
    const set = this.handlers.get(type) ?? new Set<AnyHandler>();
    this.handlers.set(type, set);
    set.add(handler as AnyHandler);
    return () => {
      set.delete(handler as AnyHandler);
    };
  }

  emit(frame: DirectoryToMachineFrame): void {
    for (const handler of [...(this.handlers.get(frame.type) ?? [])]) handler(frame);
  }

  status() {
    return {
      signedIn: true,
      state: this.online ? 'online' : 'connecting',
      url: 'https://overdeck.ai',
      plan: 'free',
      refusal: null,
      machines: [
        { environmentId: THIS_ENV, label: 'desk' },
        { environmentId: OTHER_ENV, label: 'laptop' },
      ],
      approvals: [],
      joins: [],
      relay: null,
    };
  }

  framesOf(type: MachineToDirectoryFrame['type']): MachineToDirectoryFrame[] {
    return this.sent.filter((frame) => frame.type === type);
  }
}

function view(workspaceId: string, environmentId: string, overrides: Partial<IntegrationInstallView> = {}): IntegrationInstallView {
  return {
    provider: 'linear',
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    environmentId,
    status: 'active',
    installedAt: 1_700_000_000_000,
    installer: { id: 'u-installer', name: 'Installer' },
    allowlist: [{ id: 'u-ann', name: 'Ann' }],
    ...overrides,
  };
}

function recorded(at: number, deliveryId: string): RecordedRequest {
  return {
    at,
    deliveryId,
    provider: 'linear',
    installationId: 'ws-1',
    action: 'created',
    disposition: 'dashboard',
    actorId: 'u-ann',
    subject: { tracker: 'linear', ref: 'ENG-1', url: null },
  } as RecordedRequest;
}

async function call(method: string, path: string, options: { body?: unknown; token?: boolean } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token !== false) headers[INTERNAL_TOKEN_HEADER] = INTERNAL_TOKEN;
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
  );
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(anywhereIntegrationsRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  return { status: raw.status, headers: raw.headers, json: text ? JSON.parse(text) : null };
}

/** Waits until `predicate` holds. The route reads files before it sends a frame, so no turn count is long enough (PAN-6939). */
async function until(predicate: () => boolean): Promise<void> {
  await eventually(() => expect(predicate()).toBe(true));
}

let savedEnv: Record<string, string | undefined>;
let home: string;
let directory: FakeDirectory;
let installs: InstanceType<typeof IntegrationInstalls>;
/** overdeck.ai's /healthz, the only request these routes make besides directory frames. */
const healthz = vi.fn<typeof fetch>();

beforeEach(async () => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  home = await mkdtemp(join(tmpdir(), 'pan-6528-integrations-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'anywhere-integrations-session-token-0123';
  process.env.API_PORT = '3999';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  mocks.channelOfRequest.mockReturnValue(null);
  mocks.delegation = false;
  clearJiraBindingsSnapshot();
  mocks.peer = false;
  mocks.invalidateTracker.mockClear();
  healthz.mockReset();
  healthz.mockImplementation(async () => Response.json({ ok: true, jira: false }));
  vi.stubGlobal('fetch', healthz);
  directory = new FakeDirectory();
  setDirectoryClient(directory as unknown as DirectoryClientType);
  installs = new IntegrationInstalls(directory);
  installs.start();
  setIntegrationInstalls(installs);
});

afterEach(async () => {
  installs.stop();
  await resetJiraSignInAvailabilityForTests();
  vi.unstubAllGlobals();
  setJiraOAuthClient(null);
  setIntegrationInstalls(null);
  setIntegrationTokens(null);
  setIntegrationLedger(null);
  setDirectoryClient(null);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  await rm(home, { recursive: true, force: true });
});

function fillCache(list: readonly IntegrationInstallView[]): void {
  directory.emit({ type: 'integration-installs', requestId: 'seed', installs: list });
}

describe('GET /api/anywhere/integrations (PAN-6528 WI-1)', () => {
  it('answers from a filled cache with no-store, the target machine and requests newest first', async () => {
    const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
    setIntegrationLedger(ledger);
    await ledger.record(recorded(1, 'd-1'));
    await ledger.record(recorded(2, 'd-2'));
    fillCache([view('ws-1', THIS_ENV), view('ws-2', OTHER_ENV, { status: 'reconnect' })]);
    mocks.delegation = true;

    const response = await call('GET', '/api/anywhere/integrations');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.environmentId).toBe(THIS_ENV);
    expect(response.json.directory).toEqual({ signedIn: true, state: 'online' });
    expect(response.json.installsError).toBeNull();
    expect(response.json.installs.map((row: { workspaceId: string; target: unknown }) => [row.workspaceId, row.target])).toEqual([
      ['ws-1', { thisMachine: true, label: 'desk' }],
      ['ws-2', { thisMachine: false, label: 'laptop' }],
    ]);
    expect(response.json.requests.map((r: RecordedRequest) => r.deliveryId)).toEqual(['d-2', 'd-1']);
    expect(response.json.delegation).toEqual({ linear: true, slack: false, googleChat: false });
    expect(directory.sent).toHaveLength(0);
    // The ledger's own order is untouched by the reversed answer.
    expect((await ledger.snapshot()).requests.map((r) => r.deliveryId)).toEqual(['d-1', 'd-2']);
  });

  it('sends exactly one integration-list with ?fresh=1 and none without it', async () => {
    fillCache([view('ws-1', THIS_ENV)]);
    await call('GET', '/api/anywhere/integrations');
    expect(directory.framesOf('integration-list')).toHaveLength(0);

    const pending = call('GET', '/api/anywhere/integrations?fresh=1');
    await until(() => directory.framesOf('integration-list').length === 1);
    const frame = directory.framesOf('integration-list')[0] as { requestId: string };
    directory.emit({ type: 'integration-installs', requestId: frame.requestId, installs: [view('ws-1', THIS_ENV), view('ws-3', THIS_ENV)] });
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.json.installs.map((row: { workspaceId: string }) => row.workspaceId)).toEqual(['ws-1', 'ws-3']);
    expect(directory.framesOf('integration-list')).toHaveLength(1);
    // The answer refilled the cache.
    await expect(installs.list()).resolves.toHaveLength(2);
  });

  it('answers 200 with installs null and the recorded requests when the directory is offline', async () => {
    const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
    setIntegrationLedger(ledger);
    await ledger.record(recorded(5, 'd-offline'));
    directory.online = false;

    const response = await call('GET', '/api/anywhere/integrations');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.installs).toBeNull();
    expect(response.json.installsError.code).toBe('offline');
    expect(response.json.requests.map((r: RecordedRequest) => r.deliveryId)).toEqual(['d-offline']);
    expect(directory.sent).toHaveLength(0);
  });

  it('answers installs null and requests [] with no installs cache and no ledger (peer dashboard)', async () => {
    setIntegrationInstalls(null);
    setDirectoryClient(null);

    const response = await call('GET', '/api/anywhere/integrations?fresh=1');

    expect(response.status).toBe(200);
    expect(response.json.installs).toBeNull();
    expect(response.json.installsError.code).toBe('offline');
    expect(response.json.requests).toEqual([]);
    expect(response.json.directory).toEqual({ signedIn: false, state: 'off' });
    expect(response.json.delegation).toEqual({ linear: false, slack: false, googleChat: false });
  });

  it('refuses a channel request with 403 and no-store', async () => {
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    fillCache([view('ws-1', THIS_ENV)]);

    const response = await call('GET', '/api/anywhere/integrations');

    expect(response.status).toBe(403);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.installs).toBeUndefined();
  });

  it('refuses a request without a dashboard credential with no-store', async () => {
    const response = await call('GET', '/api/anywhere/integrations', { token: false });

    expect(response.status).toBeGreaterThanOrEqual(401);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('serves the booted ledger instance: a request recorded after set appears', async () => {
    const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
    fillCache([]);
    await ledger.snapshot(); // the store now caches its (empty) file
    setIntegrationLedger(ledger);
    await ledger.record(recorded(9, 'd-booted'));

    const response = await call('GET', '/api/anywhere/integrations');

    expect(response.json.installs).toEqual([]);
    expect(response.json.requests.map((r: RecordedRequest) => r.deliveryId)).toEqual(['d-booted']);
  });
});

describe('POST /api/anywhere/integrations/install (PAN-6528 WI-2)', () => {
  const INSTALL_URL = 'https://overdeck.ai/i/linear/install?state=acct-do.nonce-secret';

  function spyConsole() {
    return [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')].map((spy) => {
      spy.mockImplementation(() => undefined);
      return spy;
    });
  }

  function loggedLines(spies: ReturnType<typeof spyConsole>): string[] {
    return spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(' ')));
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function answerInstall(answer: (requestId: string) => DirectoryToMachineFrame) {
    const pending = call('POST', '/api/anywhere/integrations/install', { body: { provider: 'linear' } });
    await until(() => directory.framesOf('integration-install-start').length === 1);
    const frame = directory.framesOf('integration-install-start')[0] as { requestId: string; provider: string };
    expect(frame.provider).toBe('linear');
    directory.emit(answer(frame.requestId));
    return pending;
  }

  it('answers 200 with the url and expiresAt and no-store', async () => {
    const spies = spyConsole();
    const response = await answerInstall((requestId) => ({ type: 'integration-install-url', requestId, url: INSTALL_URL, expiresAt: 1_800_000_000_000 }));

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json).toEqual({ url: INSTALL_URL, expiresAt: 1_800_000_000_000 });
    expect(loggedLines(spies).some((line) => line.includes('state='))).toBe(false);
  });

  it('rejects a provider that cannot be connected here, or any extra field, with 400 and sends no frame', async () => {
    for (const body of [{ provider: 'slack', extra: 1 }, { provider: 'other' }, { provider: 'linear', extra: 1 }, { provider: 'jira', site: 'https://a.atlassian.net' }, { provider: ['jira'] }, {}, 'linear']) {
      const response = await call('POST', '/api/anywhere/integrations/install', { body });
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(directory.sent).toHaveLength(0);
  });

  it('answers 503 offline when the directory is offline', async () => {
    directory.online = false;
    const response = await call('POST', '/api/anywhere/integrations/install', { body: { provider: 'linear' } });

    expect(response.status).toBe(503);
    expect(response.json.code).toBe('offline');
    expect(directory.sent).toHaveLength(0);
  });

  it('answers 503 for integration_not_configured and logs no install URL', async () => {
    const spies = spyConsole();
    const response = await answerInstall((requestId) => ({
      type: 'error',
      requestId,
      code: 'integration_not_configured',
      message: 'This directory does not serve that integration',
    }));

    expect(response.status).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.code).toBe('integration_not_configured');
    expect(loggedLines(spies).some((line) => line.includes('state='))).toBe(false);
  });

  it('refuses a channel request with 403 and sends no frame', async () => {
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    const response = await call('POST', '/api/anywhere/integrations/install', { body: { provider: 'linear' } });

    expect(response.status).toBe(403);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(directory.sent).toHaveLength(0);
  });
});

describe('Jira sign-ins (PAN-6924 WI-4)', () => {
  const GRANT = 'ab'.repeat(32);
  const jira = (environmentId: string) => view(GRANT, environmentId, { provider: 'jira', workspaceName: 'https://acme.atlassian.net', allowlist: [], jira: { site: 'https://acme.atlassian.net', cloudId: 'cloud-1' } });

  it('starts a sign-in with one jira frame and answers its URL with no-store', async () => {
    const url = 'https://overdeck.ai/i/jira/install?state=acct-do.nonce';
    const pending = call('POST', '/api/anywhere/integrations/install', { body: { provider: 'jira' } });
    await until(() => directory.framesOf('integration-install-start').length === 1);
    const frame = directory.sent[0] as { requestId: string };
    expect(directory.sent).toEqual([{ type: 'integration-install-start', provider: 'jira', requestId: frame.requestId }]);
    directory.emit({ type: 'integration-install-url', requestId: frame.requestId, url, expiresAt: 1_800_000_000_000 });
    const response = await pending;
    expect(response).toMatchObject({ status: 200, json: { url, expiresAt: 1_800_000_000_000 } });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('has no members and no allowlist, and refuses both before any frame', async () => {
    fillCache([jira(THIS_ENV)]);
    const members = await call('GET', `/api/anywhere/integrations/jira/${GRANT}/members`);
    const allowlist = await call('POST', `/api/anywhere/integrations/jira/${GRANT}/allowlist`, { body: { add: [{ id: 'u', name: 'U' }], remove: [] } });
    for (const response of [members, allowlist]) {
      expect(response).toMatchObject({ status: 400, json: { code: 'bad_request' } });
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(directory.sent).toEqual([]);
  });

  const SITE = 'https://acme.atlassian.net';
  const OTHER = 'cd'.repeat(32);
  const selected = (workspaceId: string) => ({ state: 'selected', cloudId: 'cloud-1', workspaceId, deviceId: 'device-1' });
  const account = (deviceId: string) => writeAccount({
    v: 1, baseUrl: 'https://overdeck.ai', accessToken: `odd_${'0'.repeat(64)}`, deviceId, label: 'desk', githubLogin: null, githubId: null, signedInAt: '2026-12-20T00:00:00.000Z',
  });
  const activate = (body: unknown) => call('POST', '/api/anywhere/integrations/jira/activate', { body });
  /** Answers the n-th frame of `type` with the account's list, or with an error. */
  async function answerNth(type: 'integration-list' | 'integration-uninstall', n: number, answer: readonly IntegrationInstallView[] | { code: string }): Promise<void> {
    await until(() => directory.framesOf(type).length >= n);
    const { requestId } = directory.framesOf(type)[n - 1] as { requestId: string };
    directory.emit((Array.isArray(answer)
      ? { type: 'integration-installs', requestId, installs: answer }
      : { type: 'error', requestId, message: 'directory text', ...answer }) as DirectoryToMachineFrame);
  }
  const selection = (site = SITE) =>
    selectJiraCredentials({ site, deployment: undefined, keys: { token: 'configured', email: 'a@b.c' }, bindings: jiraBindingsSnapshot() });

  it('only the target activates a verified grant, and the answer waits for the file', async () => {
    await account('device-1');
    const pending = activate({ workspaceId: GRANT, expectedPreviousId: null });
    await answerNth('integration-list', 1, [jira(THIS_ENV)]);
    const response = await pending;
    expect(response).toMatchObject({ status: 200, json: { jiraBindings: { defaultSite: SITE, sites: [{ site: SITE, state: 'selected', workspaceId: GRANT }] } } });
    expect(response.headers['cache-control']).toBe('no-store');
    const file = await readFile(jiraBindingsPath(), 'utf8');
    expect(JSON.parse(file)).toEqual({ version: 1, defaultSite: SITE, sites: { [SITE]: selected(GRANT) } });
    expect(file + JSON.stringify(response.json)).not.toContain('odd_');
    expect(mocks.invalidateTracker).toHaveBeenCalledWith('jira', { drop: true });
    expect((await call('GET', '/api/anywhere/integrations')).json.jiraBindings.sites).toEqual([{ site: SITE, state: 'selected', workspaceId: GRANT, refused: false }]);

    // Jira refused the last call, although the directory still calls the grant active.
    setJiraOAuthClient({ personName: async () => null, lastOutcome: () => 'needs_reconnect', forget: () => undefined } as unknown as Parameters<typeof setJiraOAuthClient>[0]);
    expect((await call('GET', '/api/anywhere/integrations')).json.jiraBindings.sites).toMatchObject([{ site: SITE, refused: true }]);
  });

  it('refuses a grant that is missing, inactive, from another machine or without a site', async () => {
    await account('device-1');
    const cases: Array<[IntegrationInstallView[], number, string]> = [
      [[], 404, 'unknown_install'],
      [[{ ...jira(THIS_ENV), status: 'reconnect' }], 409, 'reconnect_required'],
      [[jira(OTHER_ENV)], 409, 'not_target_machine'],
      [[{ ...jira(THIS_ENV), jira: undefined }], 502, 'malformed_answer'],
    ];
    for (const [i, [list, status, code]] of cases.entries()) {
      const pending = activate({ workspaceId: GRANT, expectedPreviousId: null });
      await answerNth('integration-list', i + 1, list);
      expect(await pending, code).toMatchObject({ status, json: { code } });
    }
    expect(jiraBindingsSnapshot().sites).toEqual({});
  });

  it('of two activations that saw the same grant, one is refused', async () => {
    await account('device-1');
    const both = [GRANT, OTHER].map((workspaceId) => activate({ workspaceId, expectedPreviousId: null }));
    const list = [jira(THIS_ENV), { ...jira(THIS_ENV), workspaceId: OTHER }];
    await Promise.all([answerNth('integration-list', 1, list), answerNth('integration-list', 2, list)]);
    const answers = await Promise.all(both);
    expect(answers.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(answers.find((response) => response.status === 409)?.json.code).toBe('binding_changed');
  });

  it('takes exactly the two ids, and only from this dashboard', async () => {
    for (const body of [{}, { workspaceId: GRANT }, { workspaceId: GRANT, expectedPreviousId: 'x' }, { workspaceId: 'x', expectedPreviousId: null }, { workspaceId: GRANT, expectedPreviousId: null, site: SITE }]) {
      expect((await activate(body)).status, JSON.stringify(body)).toBe(400);
    }
    const body = { workspaceId: GRANT, expectedPreviousId: null };
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    expect((await activate(body)).status).toBe(403);
    mocks.channelOfRequest.mockReturnValue(null);
    expect((await call('POST', '/api/anywhere/integrations/jira/activate', { body, token: false })).status).toBeGreaterThanOrEqual(401);
    expect(directory.sent).toEqual([]);
  });

  it('disconnect never restores an old key', async () => {
    await selectBinding(SITE, { cloudId: 'cloud-1', workspaceId: GRANT, deviceId: 'device-1' }, null);
    fillCache([jira(THIS_ENV)]);
    const pending = call('DELETE', `/api/anywhere/integrations/jira/${GRANT}`);
    await answerNth('integration-uninstall', 1, []);
    expect(await pending).toMatchObject({ status: 200, json: { installs: [] } });
    expect(jiraBindingsSnapshot().sites[SITE]).toEqual({ state: 'disconnected' });
    expect(() => selection()).toThrow(/disconnected/);
  });

  it('removing a grant no site uses keeps the current one', async () => {
    await selectBinding(SITE, { cloudId: 'cloud-1', workspaceId: OTHER, deviceId: 'device-1' }, null);
    fillCache([jira(THIS_ENV)]);
    const pending = call('DELETE', `/api/anywhere/integrations/jira/${GRANT}`);
    await answerNth('integration-uninstall', 1, []);
    expect((await pending).status).toBe(200);
    expect(jiraBindingsSnapshot().sites[SITE]).toEqual(selected(OTHER));
  });

  it('after a lost answer, disconnects only when a fresh list no longer has the grant', async () => {
    await selectBinding(SITE, { cloudId: 'cloud-1', workspaceId: GRANT, deviceId: 'device-1' }, null);
    fillCache([jira(THIS_ENV)]);
    const kept = call('DELETE', `/api/anywhere/integrations/jira/${GRANT}`);
    await answerNth('integration-uninstall', 1, { code: 'timeout' });
    await answerNth('integration-list', 1, [jira(THIS_ENV)]);
    expect(await kept).toMatchObject({ status: 504, json: { code: 'timeout' } });
    expect(jiraBindingsSnapshot().sites[SITE]).toEqual(selected(GRANT));

    const gone = call('DELETE', `/api/anywhere/integrations/jira/${GRANT}`);
    await answerNth('integration-uninstall', 2, { code: 'timeout' });
    await answerNth('integration-list', 2, []);
    expect((await gone).status).toBe(200);
    expect(jiraBindingsSnapshot().sites[SITE]).toEqual({ state: 'disconnected' });
  });

  it('disconnects a site whose grant the directory no longer has', async () => {
    await selectBinding(SITE, { cloudId: 'cloud-1', workspaceId: GRANT, deviceId: 'device-1' }, null);
    fillCache([]);
    expect((await call('DELETE', `/api/anywhere/integrations/jira/${GRANT}`)).status).toBe(200);
    expect(jiraBindingsSnapshot().sites[SITE]).toEqual({ state: 'disconnected' });
    expect(directory.sent).toEqual([]);
  });

  it('still lists the installs when the bindings file cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fillCache([jira(THIS_ENV)]);
    await mkdir(join(home, 'integrations'), { recursive: true });
    await writeFile(jiraBindingsPath(), 'not json');
    const response = await call('GET', '/api/anywhere/integrations');
    expect(response).toMatchObject({ status: 200, json: { jiraBindings: null } });
    expect(response.json.installs).toHaveLength(1);
    warn.mockRestore();
  });

  it('removes only a sign-in made on this machine', async () => {
    fillCache([jira(OTHER_ENV)]);
    const foreign = await call('DELETE', `/api/anywhere/integrations/jira/${GRANT}`);
    expect(foreign).toMatchObject({ status: 409, json: { code: 'not_target_machine', targetLabel: 'laptop', error: expect.stringContaining('laptop') } });
    expect((await call('DELETE', `/api/anywhere/integrations/jira/${'cd'.repeat(32)}`)).status).toBe(404);
    expect(directory.sent).toEqual([]);
  });

  it('answers at once while /healthz hangs, then with what it said', async () => {
    let answer: (response: Response) => void = () => {};
    healthz.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    fillCache([]);
    expect((await call('GET', '/api/anywhere/integrations')).json.jiraSignIn).toBe('unknown');
    await until(() => healthz.mock.calls.length === 1);
    expect(String(healthz.mock.calls[0]?.[0])).toMatch(/\/healthz$/);
    expect((await call('GET', '/api/anywhere/integrations')).json.jiraSignIn).toBe('unknown');
    answer(Response.json({ ok: true, jira: true }));
    // The refresh still has to read the answer's body before it stores it.
    await eventually(async () => expect((await call('GET', '/api/anywhere/integrations')).json.jiraSignIn).toBe('available'));
    expect(healthz).toHaveBeenCalledTimes(1);
  });

  it('?fresh=1 reads the availability again although the last answer was no answer (PAN-8217)', async () => {
    healthz.mockImplementation(async () => new Response(null, { status: 503 }));
    fillCache([]);
    await call('GET', '/api/anywhere/integrations');
    await until(() => healthz.mock.calls.length === 1);
    healthz.mockImplementation(async () => Response.json({ ok: true, jira: true }));
    expect((await call('GET', '/api/anywhere/integrations')).json.jiraSignIn).toBe('unknown');
    const pending = call('GET', '/api/anywhere/integrations?fresh=1');
    await answerNth('integration-list', 1, []);
    expect((await pending).json.jiraSignIn).toBe('available');
    expect(healthz).toHaveBeenCalledTimes(2);
  });

  it('a refused start says at once that the sign-in is not offered (PAN-8217)', async () => {
    const wake = vi.fn();
    setPageStatusWake(wake);
    try {
      healthz.mockImplementation(async () => Response.json({ ok: true, jira: true }));
      fillCache([]);
      await eventually(async () => expect((await call('GET', '/api/anywhere/integrations')).json.jiraSignIn).toBe('available'));
      wake.mockClear();
      const pending = call('POST', '/api/anywhere/integrations/install', { body: { provider: 'jira' } });
      await until(() => directory.framesOf('integration-install-start').length === 1);
      const { requestId } = directory.framesOf('integration-install-start')[0] as { requestId: string };
      directory.emit({ type: 'error', requestId, code: 'integration_not_configured', message: 'directory text' });
      expect(await pending).toMatchObject({ status: 503, json: { code: 'integration_not_configured' } });
      expect(jiraSignInAvailability(true)).toBe('unavailable');
      expect(wake.mock.calls).toEqual([['trackerStatus']]);
      expect(healthz).toHaveBeenCalledTimes(1);
    } finally {
      setPageStatusWake(() => undefined);
    }
  });

  it('a signed-out machine asks overdeck.ai nothing', async () => {
    fillCache([]);
    setDirectoryClient(null);
    const fresh = call('GET', '/api/anywhere/integrations?fresh=1');
    expect((await fresh).json).toMatchObject({ directory: { signedIn: false }, jiraSignIn: 'unknown' });
    expect((await call('GET', '/api/anywhere/integrations')).json).toMatchObject({ directory: { signedIn: false }, jiraSignIn: 'unknown' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(healthz).not.toHaveBeenCalled();
  });

  it("names this machine's Jira sign-in from Jira on the list and on the uninstall answer (PAN-6978)", async () => {
    setJiraOAuthClient({
      personName: async (v: IntegrationInstallView) => (v.provider === 'jira' && v.workspaceId === GRANT ? 'Jo Jira' : null),
      lastOutcome: () => null,
      forget: () => undefined,
    } as unknown as Parameters<typeof setJiraOAuthClient>[0]);

    fillCache([jira(THIS_ENV), view('ws-1', THIS_ENV)]);
    const list = await call('GET', '/api/anywhere/integrations');
    expect(list.json.installs.find((install: { workspaceId: string }) => install.workspaceId === GRANT)?.jiraPerson).toBe('Jo Jira');

    const pending = call('DELETE', '/api/anywhere/integrations/linear/ws-1');
    await until(() => directory.framesOf('integration-uninstall').length === 1);
    const frame = directory.framesOf('integration-uninstall')[0] as { requestId: string };
    directory.emit({ type: 'integration-installs', requestId: frame.requestId, installs: [jira(THIS_ENV)] });
    const response = await pending;
    expect(response.json.installs).toHaveLength(1);
    expect(response.json.installs[0].jiraPerson).toBe('Jo Jira');
  });

  it('leaves jiraPerson out when Jira does not say or no client runs (PAN-6978)', async () => {
    fillCache([jira(THIS_ENV)]);
    const noClient = await call('GET', '/api/anywhere/integrations');
    expect(noClient.status).toBe(200);
    expect(noClient.json.installs).toHaveLength(1);
    expect(noClient.json.installs[0].jiraPerson).toBeUndefined();

    setJiraOAuthClient({ personName: async () => null, lastOutcome: () => null, forget: () => undefined } as unknown as Parameters<typeof setJiraOAuthClient>[0]);
    const noName = await call('GET', '/api/anywhere/integrations');
    expect(noName.status).toBe(200);
    expect(noName.json.installs).toHaveLength(1);
    expect(noName.json.installs[0].jiraPerson).toBeUndefined();
  });
});

describe('GET /api/anywhere/integrations/:provider/:workspaceId/members (PAN-6528 WI-4)', () => {
  const TOKEN_VALUE = 'lin_oauth_route_members_token_0123456789';
  const MEMBERS_PAGE = {
    data: {
      users: {
        nodes: [
          { id: 'u-zoe', name: 'Zoe Secretname', displayName: 'zoe', active: true },
          { id: 'u-ann', name: 'Ann Lee', displayName: 'ann', active: true },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  };
  let fetchCalls: string[];
  let consoleLines: string[];

  beforeEach(() => {
    const tokens = new IntegrationTokens({ directory, keyPair: async () => keys, now: () => 1_700_000_000_000 });
    tokens.start();
    setIntegrationTokens(tokens);
    fetchCalls = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      fetchCalls.push(new Headers(init?.headers).get('authorization') ?? '');
      return new Response(JSON.stringify(MEMBERS_PAGE), { status: 200 });
    });
    consoleLines = [];
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(String).join(' '));
      });
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function tokenFrames() {
    return directory.framesOf('integration-token') as Array<{ requestId: string; workspaceId: string }>;
  }

  function answerToken(): void {
    const last = tokenFrames().at(-1);
    if (!last) throw new Error('no integration-token sent');
    const payload = { accessToken: TOKEN_VALUE, expiresAt: 1_800_000_000_000, appUserId: 'app-user-1' };
    const sealed = Buffer.from(sealTo(keys.publicKey, Buffer.from(JSON.stringify(payload)))).toString('base64');
    directory.emit({ type: 'integration-token-result', requestId: last.requestId, sealed });
  }

  function expectNoSecretsLogged(): void {
    for (const line of consoleLines) {
      expect(line).not.toContain(TOKEN_VALUE);
      expect(line).not.toContain('Zoe Secretname');
      expect(line).not.toContain('Ann Lee');
    }
  }

  it('lists the members on the target machine, sorted, with no-store', async () => {
    fillCache([view('ws-1', THIS_ENV)]);

    const pending = call('GET', '/api/anywhere/integrations/linear/ws-1/members');
    await until(() => tokenFrames().length === 1);
    expect(tokenFrames()[0]?.workspaceId).toBe('ws-1');
    answerToken();
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json).toEqual({
      members: [
        { id: 'u-ann', name: 'Ann Lee', displayName: 'ann' },
        { id: 'u-zoe', name: 'Zoe Secretname', displayName: 'zoe' },
      ],
      truncated: false,
    });
    expect(fetchCalls).toEqual([`Bearer ${TOKEN_VALUE}`]);
    expectNoSecretsLogged();
  });

  it('answers 409 not_target_machine with the target label and asks for no token elsewhere', async () => {
    fillCache([view('ws-2', OTHER_ENV)]);

    const response = await call('GET', '/api/anywhere/integrations/linear/ws-2/members');

    expect(response.status).toBe(409);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.code).toBe('not_target_machine');
    expect(response.json.targetLabel).toBe('laptop');
    expect(response.json.error).toContain('laptop');
    expect(tokenFrames()).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  it('answers 404 for an unknown workspace and 400 for a bad provider or workspace id', async () => {
    fillCache([view('ws-1', THIS_ENV)]);

    const unknown = await call('GET', '/api/anywhere/integrations/linear/ws-missing/members');
    expect(unknown.status).toBe(404);
    expect(unknown.json.code).toBe('unknown_install');
    const github = await call('GET', '/api/anywhere/integrations/github/ws-1/members');
    expect(github.status).toBe(404);
    expect(github.json.code).toBe('unknown_install');
    expect((await call('GET', '/api/anywhere/integrations/invalid-provider/ws-1/members')).status).toBe(400);
    expect((await call('GET', '/api/anywhere/integrations/linear/bad%20id/members')).status).toBe(400);
    expect(tokenFrames()).toHaveLength(0);
  });

  it('answers 409 when the directory says the install needs a reconnect', async () => {
    fillCache([view('ws-1', THIS_ENV)]);

    const pending = call('GET', '/api/anywhere/integrations/linear/ws-1/members');
    await until(() => tokenFrames().length === 1);
    directory.emit({ type: 'error', requestId: tokenFrames()[0]!.requestId, code: 'reconnect_required', message: 'Reconnect the Linear installation' });
    const response = await pending;

    expect(response.status).toBe(409);
    expect(response.json.code).toBe('reconnect_required');
    expect(fetchCalls).toHaveLength(0);
    expectNoSecretsLogged();
  });
});

describe('POST /api/anywhere/integrations/:provider/:workspaceId/allowlist (PAN-6528 WI-5)', () => {
  const PATH = '/api/anywhere/integrations/linear/ws-1/allowlist';

  function allowlistFrames() {
    return directory.framesOf('integration-allowlist') as Array<{
      requestId: string;
      provider: string;
      workspaceId: string;
      add: Array<{ id: string; name: string }>;
      remove: string[];
    }>;
  }

  it('sends one frame carrying the body, answers the installs, and refills the cache with no integration-list (Epic AC-6)', async () => {
    fillCache([view('ws-1', THIS_ENV)]);
    const body = { add: [{ id: 'u-bob', name: 'Bob' }], remove: ['u-ann'] };

    const pending = call('POST', PATH, { body });
    await until(() => allowlistFrames().length === 1);
    const frame = allowlistFrames()[0]!;
    expect(frame).toMatchObject({ provider: 'linear', workspaceId: 'ws-1', add: body.add, remove: body.remove });
    const updated = view('ws-1', THIS_ENV, { allowlist: [{ id: 'u-bob', name: 'Bob' }] });
    directory.emit({ type: 'integration-installs', requestId: frame.requestId, installs: [updated] });
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.installs).toHaveLength(1);
    expect(response.json.installs[0].allowlist).toEqual([{ id: 'u-bob', name: 'Bob' }]);
    expect(response.json.installs[0].target).toEqual({ thisMachine: true, label: 'desk' });
    await expect(installs.get('linear', 'ws-1')).resolves.toEqual(updated);
    expect(directory.framesOf('integration-list')).toHaveLength(0);
    expect(allowlistFrames()).toHaveLength(1);
  });

  it('rejects removing the installer, 51 adds, a control character, an empty edit and a bad shape with 400 and no frame', async () => {
    fillCache([view('ws-1', THIS_ENV)]);
    const fiftyOne = Array.from({ length: 51 }, (_, index) => ({ id: `u-${index}`, name: `User ${index}` }));
    const installer = await call('POST', PATH, { body: { add: [], remove: ['u-installer'] } });
    expect(installer.status).toBe(400);
    expect(installer.json.error).toBe('The installer is always allowed and cannot be removed');
    for (const body of [
      { add: fiftyOne, remove: [] },
      { add: [{ id: 'u-x', name: 'Line\nbreak' }], remove: [] },
      { add: [{ id: 'u-x', name: '' }], remove: [] },
      { add: [{ id: 'u-x', name: 'N'.repeat(129) }], remove: [] },
      { add: [{ id: 'bad id', name: 'Bad' }], remove: [] },
      { add: [], remove: ['bad id'] },
      { add: [], remove: [] },
      { add: 'u-x' },
      'nope',
    ]) {
      const response = await call('POST', PATH, { body });
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(directory.sent).toHaveLength(0);
  });

  it('answers 409 with the Worker message for allowlist_full', async () => {
    fillCache([view('ws-1', THIS_ENV)]);

    const pending = call('POST', PATH, { body: { add: [{ id: 'u-bob', name: 'Bob' }], remove: [] } });
    await until(() => allowlistFrames().length === 1);
    directory.emit({
      type: 'error',
      requestId: allowlistFrames()[0]!.requestId,
      code: 'allowlist_full',
      message: 'The allowlist holds at most 200 people besides the installer',
    });
    const response = await pending;

    expect(response.status).toBe(409);
    expect(response.json).toEqual({ error: 'The allowlist holds at most 200 people besides the installer', code: 'allowlist_full' });
  });

  it('answers 404 for an install the cache does not know, with no frame', async () => {
    fillCache([view('ws-1', THIS_ENV)]);

    const response = await call('POST', '/api/anywhere/integrations/linear/ws-9/allowlist', { body: { add: [{ id: 'u-bob', name: 'Bob' }], remove: [] } });

    expect(response.status).toBe(404);
    expect(response.json.code).toBe('unknown_install');
    expect(directory.sent).toHaveLength(0);
  });
});

describe('DELETE /api/anywhere/integrations/:provider/:workspaceId (PAN-6528 WI-6)', () => {
  function uninstallFrames() {
    return directory.framesOf('integration-uninstall') as Array<{ requestId: string; provider: string; workspaceId: string }>;
  }

  it('sends integration-uninstall and answers the installs without the removed one', async () => {
    fillCache([view('ws-1', THIS_ENV), view('ws-2', OTHER_ENV)]);
    const { approvalGate } = await import('../../services/approval-gate.js');
    const forgetWork = vi.spyOn(approvalGate, 'forgetWork').mockImplementation(() => undefined);

    const pending = call('DELETE', '/api/anywhere/integrations/linear/ws-1');
    await until(() => uninstallFrames().length === 1);
    const frame = uninstallFrames()[0]!;
    expect(frame).toMatchObject({ provider: 'linear', workspaceId: 'ws-1' });
    directory.emit({ type: 'integration-installs', requestId: frame.requestId, installs: [view('ws-2', OTHER_ENV)] });
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json.installs.map((row: { workspaceId: string }) => row.workspaceId)).toEqual(['ws-2']);
    // Nobody of this account may ask for work any more (PAN-8477).
    expect(forgetWork.mock.calls).toEqual([['linear', 'ws-1']]);
    forgetWork.mockRestore();
  });

  it('answers 404 with the Worker message for unknown_install', async () => {
    const pending = call('DELETE', '/api/anywhere/integrations/linear/ws-9');
    await until(() => uninstallFrames().length === 1);
    directory.emit({ type: 'error', requestId: uninstallFrames()[0]!.requestId, code: 'unknown_install', message: 'This account has no install in that workspace' });
    const response = await pending;

    expect(response.status).toBe(404);
    expect(response.json).toEqual({ error: 'This account has no install in that workspace', code: 'unknown_install' });
  });

  it('refuses a DELETE without the mutation credential with no-store and sends nothing', async () => {
    const response = await call('DELETE', '/api/anywhere/integrations/linear/ws-1', { token: false });

    expect(response.status).toBeGreaterThanOrEqual(401);
    expect(response.status).toBeLessThan(500);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(directory.sent).toHaveLength(0);
  });
});

describe('POST /api/anywhere/integrations/questions (PAN-8481)', () => {
  const PATH = '/api/anywhere/integrations/questions';
  // Fixed when the module loads: inside the temporary home of this test file, never the operator's.
  const CONFIG = getGlobalConfigPath();
  const clean = async (): Promise<void> => {
    await rm(CONFIG, { force: true });
    clearConfigCache();
  };
  beforeEach(async () => {
    expect(CONFIG).toBe(join(savedEnv.OVERDECK_HOME!, 'config.yaml'));
    await clean();
  });
  afterEach(clean);

  it('saves the setting, and the next list and its readers know it without a restart', async () => {
    fillCache([]);
    await writeFile(CONFIG, '# mine\nintegrations:\n  outgoing:\n    show_first: true\n');
    expect((await call('GET', '/api/anywhere/integrations')).json.questionsInSharedPlaces).toBe(false);

    const saved = await call('POST', PATH, { body: { inSharedPlaces: true } });
    expect(saved).toMatchObject({ status: 200, json: { questionsInSharedPlaces: true } });
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(await readFile(CONFIG, 'utf8')).toBe('# mine\nintegrations:\n  outgoing:\n    show_first: true\n    questions_in_shared_places: true\n');
    expect(showsQuestionsInSharedPlaces()).toBe(true);
    expect((await call('GET', '/api/anywhere/integrations')).json.questionsInSharedPlaces).toBe(true);

    expect((await call('POST', PATH, { body: { inSharedPlaces: false } })).json).toEqual({ questionsInSharedPlaces: false });
    expect((await call('GET', '/api/anywhere/integrations')).json.questionsInSharedPlaces).toBe(false);
  });

  it.each([undefined, {}, [], { inSharedPlaces: 'yes' }, { inSharedPlaces: null }, { inSharedPlaces: true, more: 1 }])('answers 400 for the body %j and writes nothing', async (body) => {
    expect(await call('POST', PATH, { body })).toMatchObject({ status: 400, json: { code: 'bad_request' } });
    await expect(readFile(CONFIG, 'utf8')).rejects.toThrow('ENOENT');
  });

  it('answers 422 for a config file that does not load, and keeps it', async () => {
    const broken = 'integrations:\n  outgoing:\n    show_first: maybe\n';
    await writeFile(CONFIG, broken);
    expect(await call('POST', PATH, { body: { inSharedPlaces: true } })).toMatchObject({ status: 422, json: { code: 'config_invalid' } });
    expect(await readFile(CONFIG, 'utf8')).toBe(broken);
  });

  it('refuses a linked machine and a caller without a credential', async () => {
    expect((await call('POST', PATH, { body: { inSharedPlaces: true }, token: false })).status).toBe(401);
    mocks.channelOfRequest.mockReturnValue({});
    expect(await call('POST', PATH, { body: { inSharedPlaces: true } })).toMatchObject({ status: 403, json: { code: 'channel' } });
    await expect(readFile(CONFIG, 'utf8')).rejects.toThrow('ENOENT');
  });
});

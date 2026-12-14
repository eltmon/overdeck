/**
 * PAN-6528: `/api/anywhere/integrations` routes. A fake directory stands in for the overdeck.ai
 * socket; the installs cache and the ledger store are the real classes, installed through their
 * process setters, so the routes read the same instances the intake uses (D-2).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, IntegrationInstallView, MachineToDirectoryFrame } from '@overdeck/contracts';

const THIS_ENV = '11111111-1111-4111-8111-111111111111';
const OTHER_ENV = '22222222-2222-4222-8222-222222222222';

const mocks = vi.hoisted(() => ({
  channelOfRequest: vi.fn((): unknown => null),
  delegation: false,
}));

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
    loadConfigNoMigration: async () => ({ config: { integrations: { linear: { delegation: mocks.delegation } } } }),
  };
});

const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { _resetDashboardSessionTokenForTests } = await import('../dashboard-auth.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { IntegrationInstalls, setIntegrationInstalls } = await import('../../services/integration-installs.js');
const { IntegrationLedgerStore, setIntegrationLedger } = await import('../../services/integration-ledger.js');
const { anywhereIntegrationsRouteLayer } = await import('../anywhere-integrations.js');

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

/** Yields event-loop turns until `predicate` holds; the route reads files before it sends a frame. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !predicate(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  if (!predicate()) throw new Error('condition never held');
}

let savedEnv: Record<string, string | undefined>;
let home: string;
let directory: FakeDirectory;
let installs: InstanceType<typeof IntegrationInstalls>;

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
  directory = new FakeDirectory();
  setDirectoryClient(directory as unknown as DirectoryClientType);
  installs = new IntegrationInstalls(directory);
  installs.start();
  setIntegrationInstalls(installs);
});

afterEach(async () => {
  installs.stop();
  setIntegrationInstalls(null);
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
    expect(response.json.delegation).toEqual({ linear: true });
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
    expect(response.json.delegation).toEqual({ linear: false });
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

  it('rejects a provider other than linear, or any extra field, with 400 and sends no frame', async () => {
    for (const body of [{ provider: 'slack' }, { provider: 'linear', extra: 1 }, {}, 'linear']) {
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

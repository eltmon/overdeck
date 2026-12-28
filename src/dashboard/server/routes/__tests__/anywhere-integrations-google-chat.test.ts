/**
 * PAN-7720: the Google Chat parts of `/api/anywhere/integrations`, with the real config loader and writer.
 *
 * `GLOBAL_CONFIG_PATH` is fixed when `src/lib/paths.ts` loads, so this file keeps the temporary home
 * that `tests/setup/overdeck-home.ts` gave it and removes config.yaml between the tests.
 */
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryToMachineFrame, IntegrationInstallView, MachineToDirectoryFrame } from '@overdeck/contracts';

import { eventually } from '../../../../../tests/helpers/eventually.js';

const THIS_ENV = '11111111-1111-4111-8111-111111111111';
const OTHER_ENV = '22222222-2222-4222-8222-222222222222';

const mocks = vi.hoisted(() => ({ channelOfRequest: vi.fn((): unknown => null) }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: mocks.channelOfRequest,
}));
vi.mock('../../../../lib/environment-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/environment-identity.js')>()),
  ensureEnvironmentIdentity: async () => ({ v: 1, environmentId: THIS_ENV, label: 'desk', createdAt: '2026-12-14T00:00:00.000Z' }),
}));

const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { clearConfigCache, getGlobalConfigPath } = await import('../../../../lib/config-yaml/load.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { IntegrationInstalls, setIntegrationInstalls } = await import('../../services/integration-installs.js');
const { resetJiraSignInAvailabilityForTests } = await import('../../services/jira-sign-in-availability.js');
const { anywhereIntegrationsRouteLayer } = await import('../anywhere-integrations.js');

type DirectoryClientType = import('../../services/directory-client.js').DirectoryClient;
type AnyHandler = (frame: DirectoryToMachineFrame) => void;

const INTERNAL_TOKEN = 'anywhere-integrations-google-chat-internal-token';
const CONFIG = getGlobalConfigPath();
const INSTALL_URL = 'https://overdeck.ai/i/google-chat/install?state=acct-do.nonce-secret';
const NOT_OFFERED = { status: 503, json: { code: 'integration_not_configured', error: 'overdeck.ai does not offer the Google Chat app yet' } };

class FakeDirectory {
  online = true;
  readonly sent: MachineToDirectoryFrame[] = [];
  private readonly handlers = new Map<string, Set<AnyHandler>>();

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
    return () => void set.delete(handler as AnyHandler);
  }

  emit(frame: DirectoryToMachineFrame): void {
    for (const handler of [...(this.handlers.get(frame.type) ?? [])]) handler(frame);
  }

  status() {
    return { signedIn: true, state: this.online ? 'online' : 'connecting', url: 'https://overdeck.ai', plan: 'free', refusal: null, machines: [{ environmentId: THIS_ENV, label: 'desk' }, { environmentId: OTHER_ENV, label: 'laptop' }], approvals: [], joins: [], relay: null };
  }
}

function connection(overrides: Partial<IntegrationInstallView> = {}): IntegrationInstallView {
  return {
    provider: 'google-chat',
    workspaceId: '1001',
    workspaceName: 'Ada Lovelace',
    environmentId: THIS_ENV,
    status: 'active',
    installedAt: 1_700_000_000_000,
    installer: { id: '1001', name: 'Ada Lovelace' },
    allowlist: [],
    ...overrides,
  };
}

async function call(method: string, path: string, body?: unknown) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  return { status: raw.status, headers: raw.headers, text, json: text ? JSON.parse(text) : null };
}

function spyConsole(): () => string {
  const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation(() => undefined));
  return () => spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
}

const seed = (...list: IntegrationInstallView[]) => directory.emit({ type: 'integration-installs', requestId: 'seed', installs: list });
/** What overdeck.ai answers at /healthz. */
const health = (answer: () => Promise<Response>) => vi.stubGlobal('fetch', vi.fn<typeof fetch>(answer));

let directory: FakeDirectory;
let installs: InstanceType<typeof IntegrationInstalls>;

beforeEach(async () => {
  // Never the operator's file: the path is inside this test file's own temporary home.
  expect(dirname(CONFIG)).toBe(process.env.OVERDECK_HOME);
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL_TOKEN);
  _resetInternalTokenCacheForTests();
  await rm(CONFIG, { force: true });
  clearConfigCache();
  mocks.channelOfRequest.mockReturnValue(null);
  health(async () => Response.json({ ok: true, jira: false, googleChat: true }));
  directory = new FakeDirectory();
  setDirectoryClient(directory as unknown as DirectoryClientType);
  installs = new IntegrationInstalls(directory);
  installs.start();
  setIntegrationInstalls(installs);
});

afterEach(async () => {
  installs.stop();
  await resetJiraSignInAvailabilityForTests();
  setIntegrationInstalls(null);
  setDirectoryClient(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  _resetInternalTokenCacheForTests();
  await rm(CONFIG, { force: true });
  clearConfigCache();
});

describe('POST /api/anywhere/integrations/install for Google Chat (PAN-7720 WI-2)', () => {
  const connect = () => call('POST', '/api/anywhere/integrations/install', { provider: 'google-chat' });

  async function connectWith(answer: 'url' | { code: string }) {
    const pending = connect();
    await eventually(() => expect(directory.sent).toHaveLength(1));
    const { requestId } = directory.sent[0] as { requestId: string };
    expect(directory.sent).toEqual([{ type: 'integration-install-start', provider: 'google-chat', requestId }]);
    directory.emit((answer === 'url'
      ? { type: 'integration-install-url', requestId, url: INSTALL_URL, expiresAt: 1_800_000_000_000 }
      : { type: 'error', requestId, message: 'directory text', ...answer }) as DirectoryToMachineFrame);
    return pending;
  }

  it.each([
    ['is older than Google Chat', { ok: true, linear: true, slack: false, jira: true }],
    ['has no Google Chat app', { ok: true, googleChat: false }],
  ])('says at once that it is not offered when overdeck.ai %s: no frame and no file', async (_name, body) => {
    health(async () => Response.json(body));
    const response = await connect();
    expect(response).toMatchObject(NOT_OFFERED);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(directory.sent).toEqual([]);
    expect(existsSync(CONFIG)).toBe(false);
  });

  it('keeps the bytes of a config file when it is not offered, by the health check or by the directory', async () => {
    const before = 'integrations: { google_chat:   { delegation: false } }\n';
    await writeFile(CONFIG, before);

    health(async () => Response.json({ ok: true }));
    expect(await connect()).toMatchObject(NOT_OFFERED);
    // No valid answer of /healthz: the directory decides.
    health(async () => { throw new Error('no route'); });
    expect(await connectWith({ code: 'integration_not_configured' })).toMatchObject(NOT_OFFERED);

    expect(await readFile(CONFIG, 'utf8')).toBe(before);
  });

  it('answers the URL and turns Google Chat requests on, keeping comments and other keys; the next list says so', async () => {
    await writeFile(CONFIG, '# mine\nintegrations:\n  linear:\n    delegation: true # on\n  google_chat:\n    delegation: false\n');
    seed(connection());
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: true, slack: false, googleChat: false });

    const response = await connectWith('url');

    expect(response).toMatchObject({ status: 200, json: { url: INSTALL_URL, expiresAt: 1_800_000_000_000 } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await readFile(CONFIG, 'utf8')).toBe('# mine\nintegrations:\n  linear:\n    delegation: true # on\n  google_chat:\n    delegation: true\n');
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: true, slack: false, googleChat: true });
  });

  it('goes on with the frame when /healthz does not answer', async () => {
    health(async () => new Response('busy', { status: 502 }));
    expect((await connectWith('url')).status).toBe(200);
  });

  it('answers offline without a health request, a frame or a write', async () => {
    directory.online = false;
    expect(await connect()).toMatchObject({ status: 503, json: { code: 'offline' } });
    expect(fetch).not.toHaveBeenCalled();
    expect(directory.sent).toEqual([]);
    expect(existsSync(CONFIG)).toBe(false);
  });

  it.each([
    ['a YAML error', 'integrations:\n  google_chat: {\n'],
    ['a block the loader refuses', 'integrations:\n  google_chat:\n    delegation: maybe\n'],
  ])('answers 422 without the URL for %s, and logs none', async (_name, before) => {
    const logged = spyConsole();
    await writeFile(CONFIG, before);

    const response = await connectWith('url');

    expect(response).toMatchObject({ status: 422, json: { code: 'config_invalid' } });
    expect(response.text).not.toContain('state=');
    expect(await readFile(CONFIG, 'utf8')).toBe(before);
    expect(logged()).not.toMatch(/state=|Lovelace/);
  });
});

/**
 * PAN-6603: the Slack parts of `/api/anywhere/integrations`, with the real config loader and writer.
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

vi.mock('../../../../lib/environment-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/environment-identity.js')>()),
  ensureEnvironmentIdentity: async () => ({ v: 1, environmentId: THIS_ENV, label: 'desk', createdAt: '2026-12-14T00:00:00.000Z' }),
}));

const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { clearConfigCache, getGlobalConfigPath } = await import('../../../../lib/config-yaml/load.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { setIntegrationTokens } = await import('../../services/integration-tokens.js');
const { IntegrationInstalls, setIntegrationInstalls } = await import('../../services/integration-installs.js');
const { resetJiraSignInAvailabilityForTests } = await import('../../services/jira-sign-in-availability.js');
const { anywhereIntegrationsRouteLayer } = await import('../anywhere-integrations.js');

type DirectoryClientType = import('../../services/directory-client.js').DirectoryClient;
type AnyHandler = (frame: DirectoryToMachineFrame) => void;

const INTERNAL_TOKEN = 'anywhere-integrations-slack-internal-token';
const CONFIG = getGlobalConfigPath();
const INSTALL_URL = 'https://overdeck.ai/i/slack/install?state=acct-do.nonce-secret';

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

function slackInstall(overrides: Partial<IntegrationInstallView> = {}): IntegrationInstallView {
  return {
    provider: 'slack',
    workspaceId: 'T0123ABCD',
    workspaceName: 'Acme',
    environmentId: THIS_ENV,
    status: 'active',
    installedAt: 1_700_000_000_000,
    installer: { id: 'U0INSTALL', name: 'Installer' },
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

// Built at run time: push protection reads a literal token as a leak.
const TOKEN_VALUE = ['xoxb', 'test', 'slack'].join('-');
/** Records the workspaces a token was asked for; `answers` are Slack's, in order. */
function stubSlack(...answers: unknown[]) {
  const asked: string[] = [];
  const requests: Array<{ url: string; form: Record<string, string> }> = [];
  setIntegrationTokens({
    withToken: async (_provider: string, teamId: string, run: (token: unknown) => Promise<unknown>) => {
      asked.push(teamId);
      return run({ accessToken: TOKEN_VALUE, expiresAt: Number.MAX_SAFE_INTEGER, appUserId: 'U0BOT' });
    },
  } as unknown as Parameters<typeof setIntegrationTokens>[0]);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    requests.push({ url: String(url), form: Object.fromEntries(new URLSearchParams(String(init?.body))) });
    return Response.json(answers.shift());
  }));
  return { asked, requests };
}

function spyConsole(): () => string {
  const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation(() => undefined));
  return () => spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
}

const seed = (...list: IntegrationInstallView[]) => directory.emit({ type: 'integration-installs', requestId: 'seed', installs: list });

let directory: FakeDirectory;
let installs: InstanceType<typeof IntegrationInstalls>;

beforeEach(async () => {
  // Never the operator's file: the path is inside this test file's own temporary home.
  expect(dirname(CONFIG)).toBe(process.env.OVERDECK_HOME);
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL_TOKEN);
  _resetInternalTokenCacheForTests();
  await rm(CONFIG, { force: true });
  clearConfigCache();
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ ok: true, jira: false })));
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
  setIntegrationTokens(null);
  setDirectoryClient(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  _resetInternalTokenCacheForTests();
  await rm(CONFIG, { force: true });
  clearConfigCache();
});

describe('POST /api/anywhere/integrations/install for Slack (PAN-6603 WI-1)', () => {
  async function install(provider: 'slack' | 'linear', answer: 'url' | { code: string }) {
    const pending = call('POST', '/api/anywhere/integrations/install', { provider });
    await eventually(() => expect(directory.sent).toHaveLength(1));
    const { requestId } = directory.sent[0] as { requestId: string };
    expect(directory.sent).toEqual([{ type: 'integration-install-start', provider, requestId }]);
    directory.emit((answer === 'url'
      ? { type: 'integration-install-url', requestId, url: INSTALL_URL, expiresAt: 1_800_000_000_000 }
      : { type: 'error', requestId, message: 'directory text', ...answer }) as DirectoryToMachineFrame);
    return pending;
  }

  it('answers the URL and turns Slack requests on, keeping comments and other keys; the next list says so', async () => {
    await writeFile(CONFIG, '# mine\nintegrations:\n  linear:\n    delegation: true # on\n  slack:\n    delegation: false\n');
    seed(slackInstall());
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: true, slack: false });

    const response = await install('slack', 'url');

    expect(response).toMatchObject({ status: 200, json: { url: INSTALL_URL, expiresAt: 1_800_000_000_000 } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await readFile(CONFIG, 'utf8')).toBe('# mine\nintegrations:\n  linear:\n    delegation: true # on\n  slack:\n    delegation: true\n');
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: true, slack: true });
  });

  it('turns it on without a config file, and a Linear install writes no config', async () => {
    seed(slackInstall());
    await install('linear', 'url');
    expect(existsSync(CONFIG)).toBe(false);

    directory.sent.length = 0;
    expect((await install('slack', 'url')).status).toBe(200);
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: false, slack: true });
  });

  it('says that overdeck.ai does not offer the Slack app yet, only for Slack, and changes nothing here', async () => {
    const before = 'integrations: { slack: { delegation: false } }\n';
    await writeFile(CONFIG, before);

    const response = await install('slack', { code: 'integration_not_configured' });
    expect(response).toMatchObject({ status: 503, json: { code: 'integration_not_configured', error: 'overdeck.ai does not offer the Slack app yet' } });
    expect(await readFile(CONFIG, 'utf8')).toBe(before);

    directory.sent.length = 0;
    expect((await install('linear', { code: 'integration_not_configured' })).json.error).not.toContain('Slack');
  });

  it('answers offline without a write', async () => {
    directory.online = false;
    expect(await call('POST', '/api/anywhere/integrations/install', { provider: 'slack' })).toMatchObject({ status: 503, json: { code: 'offline' } });
    expect(existsSync(CONFIG)).toBe(false);
  });

  it.each([
    ['a YAML error', 'integrations:\n  slack: {\n'],
    ['a block the loader refuses', 'integrations:\n  slack:\n    delegation: maybe\n'],
  ])('answers 422 without the URL for %s, and logs none', async (_name, before) => {
    const logged = spyConsole();
    await writeFile(CONFIG, before);

    const response = await install('slack', 'url');

    expect(response).toMatchObject({ status: 422, json: { code: 'config_invalid' } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text).not.toContain('state=');
    expect(await readFile(CONFIG, 'utf8')).toBe(before);
    expect(logged()).not.toContain('state=');
  });
});

describe('GET /api/anywhere/integrations/slack/:workspaceId/members (PAN-6603 WI-2)', () => {
  const PATH = '/api/anywhere/integrations/slack/T0123ABCD/members';
  const PAGE = { ok: true, members: [{ id: 'U2', name: 'zoe', real_name: 'Zoe Secretname' }, { id: 'U1', name: 'ann', real_name: 'Ann Lee', profile: { display_name: 'Annie' } }] };

  it('lists the people on the target machine and logs no name and no token', async () => {
    const logged = spyConsole();
    seed(slackInstall());
    const { asked, requests } = stubSlack(PAGE);

    const response = await call('GET', PATH);

    expect(response).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(response.json).toEqual({ members: [{ id: 'U1', name: 'Annie', displayName: 'Ann Lee' }, { id: 'U2', name: 'Zoe Secretname', displayName: 'Zoe Secretname' }], truncated: false });
    expect(asked).toEqual(['T0123ABCD']);
    expect(requests).toEqual([{ url: 'https://slack.com/api/users.list', form: { limit: '200' } }]);
    expect(logged()).not.toMatch(new RegExp(`${TOKEN_VALUE}|Secretname|Annie`));
  });

  it('names the target machine elsewhere and asks for no token', async () => {
    seed(slackInstall({ environmentId: OTHER_ENV }));
    const { asked } = stubSlack();
    expect(await call('GET', PATH)).toMatchObject({ status: 409, json: { error: 'Only laptop can read the Slack member list', code: 'not_target_machine', targetLabel: 'laptop' } });
    expect(asked).toEqual([]);
  });

  it.each([
    ['missing_scope', 'slack_refused'],
    ['internal_error', 'slack_unavailable'],
    ['ratelimited', 'slack_rate_limited'],
  ])('answers 502 when Slack says %s', async (error, code) => {
    const logged = spyConsole();
    seed(slackInstall());
    stubSlack({ ok: false, error });
    expect(await call('GET', PATH)).toMatchObject({ status: 502, json: { code } });
    expect(logged()).not.toContain(TOKEN_VALUE);
  });

  it('answers 404 for an unknown workspace', async () => {
    seed(slackInstall({ workspaceId: 'T9' }));
    stubSlack();
    expect(await call('GET', PATH)).toMatchObject({ status: 404, json: { code: 'unknown_install' } });
  });
});

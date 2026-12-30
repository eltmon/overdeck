/**
 * PAN-7720: the Google Chat parts of `/api/anywhere/integrations`, with the real config loader and writer.
 *
 * `GLOBAL_CONFIG_PATH` is fixed when `src/lib/paths.ts` loads, so this file keeps the temporary home
 * that `tests/setup/overdeck-home.ts` gave it and removes config.yaml between the tests.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeDelegation, googleChatForwardBody } from '@overdeck/contracts';
import type { ConnectErrorCode, DirectoryToMachineFrame, IntegrationChatCall, IntegrationChatResult, IntegrationInstallView, MachineToDirectoryFrame } from '@overdeck/contracts';

import { PASSED_OWNER } from '../../../../../tests/helpers/passed.js';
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
const { PROJECTS_CONFIG_FILE } = await import('../../../../lib/projects.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { createGoogleChatHandler } = await import('../../services/factory-google-chat.js');
const { GoogleChatThreadStore } = await import('../../services/google-chat-threads.js');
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
  /** Answers each `integration-chat` call at once; null leaves it open. */
  chat: ((call: IntegrationChatCall) => IntegrationChatResult | { code: ConnectErrorCode }) | null = null;
  private readonly handlers = new Map<string, Set<AnyHandler>>();

  isOnline(): boolean {
    return this.online;
  }

  send(frame: MachineToDirectoryFrame): boolean {
    this.sent.push(frame);
    if (frame.type === 'integration-chat' && this.chat) {
      const { requestId } = frame;
      const result = this.chat(frame.call);
      queueMicrotask(() => this.emit('ok' in result ? { type: 'integration-chat-result', requestId, ...result } : { type: 'error', requestId, message: 'directory text', ...result }));
    }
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

async function call(method: string, path: string, body?: unknown, signedIn = true) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(signedIn ? { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN } : {}) },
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

describe('GET /api/anywhere/integrations/google-chat/:workspaceId/members (PAN-7720 WI-3)', () => {
  const PATH = '/api/anywhere/integrations/google-chat/1001/members';
  const spaces: IntegrationChatResult = { ok: true, answer: { op: 'spaces', spaces: [{ space: 'AAAA', name: 'Team', direct: false }, { space: 'DDDD', name: null, direct: true }] } };
  const people: IntegrationChatResult = { ok: true, answer: { op: 'people', people: [{ id: '1002', name: 'Bo Secretname' }, { id: '1001', name: 'Ada Lovelace' }], nextPage: null } };

  it('lists the people of the spaces on the target machine and logs no name', async () => {
    const logged = spyConsole();
    seed(connection());
    directory.chat = (chatCall) => (chatCall.op === 'spaces' ? spaces : people);

    const response = await call('GET', PATH);

    expect(response).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(response.json).toEqual({
      members: [{ id: '1001', name: 'Ada Lovelace', displayName: 'Ada Lovelace' }, { id: '1002', name: 'Bo Secretname', displayName: 'Bo Secretname' }],
      truncated: false,
    });
    expect(directory.sent.map((frame) => (frame.type === 'integration-chat' ? [frame.provider, frame.workspaceId, frame.call] : frame.type))).toEqual([
      ['google-chat', '1001', { op: 'spaces' }],
      ['google-chat', '1001', { op: 'people', space: 'AAAA', page: null }],
    ]);
    expect(logged()).not.toMatch(/Secretname|Lovelace/);
  });

  it('names the target machine elsewhere without a frame, and also when the Worker says so', async () => {
    const refused = { status: 409, json: { code: 'not_target_machine' } };
    seed(connection({ environmentId: OTHER_ENV }));
    expect(await call('GET', PATH)).toMatchObject({ ...refused, json: { error: 'Only laptop can read the Google Chat member list', targetLabel: 'laptop' } });
    expect(directory.sent).toEqual([]);

    seed(connection());
    directory.chat = () => ({ code: 'not_target_machine' });
    expect(await call('GET', PATH)).toMatchObject(refused);
  });

  it.each([
    ['try_later', 'Google Chat asks to wait. Try again in a minute.'],
    ['refused', 'Google Chat did not answer. Try again.'],
  ] as const)('answers 502 when the space list fails with %s', async (error, message) => {
    seed(connection());
    directory.chat = () => ({ ok: false, error, retryAfterSeconds: error === 'try_later' ? 60 : null });
    expect(await call('GET', PATH)).toMatchObject({ status: 502, json: { code: `google_chat_${error}`, error: message } });
  });

  it('answers 404 for an unknown connection and 503 while offline', async () => {
    seed(connection({ workspaceId: '9' }));
    expect(await call('GET', PATH)).toMatchObject({ status: 404, json: { code: 'unknown_install' } });
    setIntegrationInstalls(null);
    expect(await call('GET', PATH)).toMatchObject({ status: 503, json: { code: 'offline' } });
  });

  describe('with ?place= (PAN-7895)', () => {
    const two: IntegrationChatResult = { ok: true, answer: { op: 'spaces', spaces: [{ space: 'BBBB', name: 'Ops', direct: false }, { space: 'AAAA', name: 'Team', direct: false }] } };

    it('answers only the people of that space and its name', async () => {
      seed(connection());
      directory.chat = (chatCall) => {
        if (chatCall.op === 'spaces') return two;
        const id = 'space' in chatCall && chatCall.space === 'AAAA' ? '1002' : '1003';
        return { ok: true, answer: { op: 'people', people: [{ id, name: `P${id}` }], nextPage: null } };
      };
      expect(await call('GET', `${PATH}?place=AAAA`)).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect((await call('GET', `${PATH}?place=AAAA`)).json).toEqual({ members: [{ id: '1002', name: 'P1002', displayName: 'P1002' }], truncated: false, place: { id: 'AAAA', name: 'Team' } });
    });

    it('answers 404 for a space that the connection does not have, and 400 without a frame for a malformed place', async () => {
      seed(connection());
      directory.chat = () => two;
      expect(await call('GET', `${PATH}?place=GONE`)).toMatchObject({ status: 404, json: { code: 'unknown_place', error: 'Overdeck is not in this space any more.' } });
      directory.sent.length = 0;
      for (const place of ['', 'spaces%2FAAAA', 'a%20b']) {
        expect(await call('GET', `${PATH}?place=${place}`)).toMatchObject({ status: 400, json: { code: 'bad_request', error: 'The place id is not valid' } });
      }
      expect(directory.sent).toEqual([]);
    });

    it('refuses a request without a sign-in exactly as without a place', async () => {
      seed(connection());
      const without = await call('GET', PATH, undefined, false);
      expect(without.status).toBeGreaterThanOrEqual(401);
      expect(await call('GET', `${PATH}?place=AAAA`, undefined, false)).toEqual(without);
      expect(await call('GET', `${PATH}?place=a%20b`, undefined, false)).toEqual(without);
      expect(directory.sent).toEqual([]);
    });
  });
});

describe('/api/anywhere/integrations/google-chat/:workspaceId/spaces (PAN-7720 WI-4)', () => {
  const PATH = '/api/anywhere/integrations/google-chat/1001/spaces';
  const PROJECTS = 'projects:\n  site:\n    name: The Site\n    path: /work/site\n  krux:\n    name: Krux\n    path: /work/krux\n';
  const BEFORE = '# mine\nintegrations:\n  google_chat:\n    delegation: true # on\n    space_projects:\n      DDDD: gone\n';
  const spaces: IntegrationChatResult = {
    ok: true,
    answer: { op: 'spaces', spaces: [{ space: 'BBBB', name: null, direct: false }, { space: 'DDDD', name: null, direct: true }, { space: '123456', name: 'Team Secretname', direct: false }] },
  };

  beforeEach(async () => {
    expect(dirname(PROJECTS_CONFIG_FILE)).toBe(process.env.OVERDECK_HOME);
    await writeFile(PROJECTS_CONFIG_FILE, PROJECTS);
    await writeFile(CONFIG, BEFORE);
    directory.chat = () => spaces;
  });

  afterEach(async () => {
    await rm(PROJECTS_CONFIG_FILE, { force: true });
  });

  it('lists the spaces without direct messages, the stored map and the registered projects, and logs no name', async () => {
    const logged = spyConsole();
    seed(connection());
    const response = await call('GET', PATH);
    expect(response).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(response.json).toEqual({
      spaces: [{ id: '123456', name: 'Team Secretname' }, { id: 'BBBB', name: null }],
      truncated: false,
      spaceProjects: { DDDD: 'gone' },
      projects: [{ key: 'krux', name: 'Krux' }, { key: 'site', name: 'The Site' }],
    });
    expect(logged()).not.toContain('Secretname');
  });

  /** The project that a request from `space` gets from the real Google Chat handler and its own config read. */
  async function projectOfRequestFrom(space: string): Promise<string | undefined> {
    const createConversation = vi.fn(async (_body: { message: string; projectKey: string }) => ({ status: 201, body: { name: 'otter-1' } }));
    const store = new GoogleChatThreadStore(() => join(dirname(CONFIG), `google-chat-threads-${randomUUID()}.json`));
    const asks = { click: async () => 'ask_closed', hasOpenCard: async () => false, idle: async () => undefined };
    const handler = createGoogleChatHandler({ store, api: { post: async () => undefined }, asks, createConversation, conversationLastMessageId: async () => null, log: () => undefined });
    const person = { name: 'users/1001', displayName: 'Ada', type: 'HUMAN' };
    const body = googleChatForwardBody({
      chat: {
        user: person,
        messagePayload: {
          space: { name: `spaces/${space}`, displayName: 'Team', spaceType: 'SPACE' },
          message: { name: `spaces/${space}/messages/m1`, sender: person, argumentText: ' tidy up the readme', thread: { name: `spaces/${space}/threads/t1` } },
        },
      },
    });
    const envelope = { v: 2, eventId: randomUUID(), provider: 'google-chat', installationId: '1001', receivedAt: Date.now(), actorId: '1001', body };
    const decoded = decodeDelegation(envelope, { provider: 'google-chat', installationId: '1001', capabilities: { start: true, steer: true, answer: true } });
    if (!decoded.ok) throw new Error(`not decoded: ${decoded.code}`);
    await handler.handle({ kind: 'run', command: decoded.command }, { install: {} as never, tokens: null, now: Date.now() }, PASSED_OWNER);
    await handler.idle();
    return createConversation.mock.calls[0]?.[0].projectKey;
  }

  it('saves a default that the next GET and the Google Chat handler read, and clears it with null', async () => {
    seed(connection());
    expect(await projectOfRequestFrom('123456')).toBeUndefined();

    const saved = await call('POST', PATH, { spaceId: '123456', projectKey: 'site' });
    // An object lists whole numbers first.
    expect(saved).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, json: { spaceProjects: { DDDD: 'gone', 123456: 'site' } } });
    expect((await call('GET', PATH)).json.spaceProjects).toEqual({ DDDD: 'gone', 123456: 'site' });
    expect(await projectOfRequestFrom('123456')).toBe('site');
    expect(await readFile(CONFIG, 'utf8')).toBe(`${BEFORE}      "123456": "site"\n`);

    expect((await call('POST', PATH, { spaceId: '123456', projectKey: null })).json).toEqual({ spaceProjects: { DDDD: 'gone' } });
    expect(await readFile(CONFIG, 'utf8')).toBe(BEFORE);
    // A stored entry can be cleared though no listed space or project matches it.
    expect((await call('POST', PATH, { spaceId: 'DDDD', projectKey: null })).json).toEqual({ spaceProjects: {} });
  });

  it.each([
    ['no body', undefined],
    ['a missing field', { spaceId: 'AAAA' }],
    ['an extra field', { spaceId: 'AAAA', projectKey: 'site', extra: 1 }],
    ['a full space name', { spaceId: 'spaces/AAAA', projectKey: 'site' }],
    ['a project that is not text', { spaceId: 'AAAA', projectKey: 7 }],
    ['an unregistered project', { spaceId: 'AAAA', projectKey: 'nope' }],
  ])('refuses %s with 400 and writes nothing', async (_name, body) => {
    seed(connection());
    expect(await call('POST', PATH, body)).toMatchObject({ status: 400, headers: { 'cache-control': 'no-store' }, json: { code: 'bad_request' } });
    expect(await readFile(CONFIG, 'utf8')).toBe(BEFORE);
    expect(directory.sent).toEqual([]);
  });

  it('refuses an unknown connection, another target machine and a linked machine on both routes', async () => {
    const expectBoth = async (status: number, body: object) => {
      for (const response of [await call('GET', PATH), await call('POST', PATH, { spaceId: 'AAAA', projectKey: 'site' })]) {
        expect(response).toMatchObject({ status, headers: { 'cache-control': 'no-store' }, json: body });
      }
    };
    seed(connection({ workspaceId: '9' }));
    await expectBoth(404, { code: 'unknown_install' });
    seed(connection({ environmentId: OTHER_ENV }));
    await expectBoth(409, { code: 'not_target_machine', targetLabel: 'laptop', error: 'Only laptop can change the space defaults of this connection' });
    seed(connection());
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    await expectBoth(403, { code: 'channel' });
    mocks.channelOfRequest.mockReturnValue(null);
    setIntegrationInstalls(null);
    await expectBoth(503, { code: 'offline' });
    expect(directory.sent).toEqual([]);
    expect(await readFile(CONFIG, 'utf8')).toBe(BEFORE);
  });

  it('answers 422 for a config that does not load, and 502 when Google Chat fails', async () => {
    seed(connection());
    directory.chat = () => ({ ok: false, error: 'refused', retryAfterSeconds: null });
    expect(await call('GET', PATH)).toMatchObject({ status: 502, json: { code: 'google_chat_refused' } });
    await writeFile(CONFIG, 'integrations: [');
    expect(await call('POST', PATH, { spaceId: 'AAAA', projectKey: 'site' })).toMatchObject({ status: 422, json: { code: 'config_invalid' } });
    expect(await readFile(CONFIG, 'utf8')).toBe('integrations: [');
  });
});

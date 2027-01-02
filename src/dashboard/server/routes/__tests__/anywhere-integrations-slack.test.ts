/**
 * PAN-6603: the Slack parts of `/api/anywhere/integrations`, with the real config loader and writer.
 *
 * `GLOBAL_CONFIG_PATH` is fixed when `src/lib/paths.ts` loads, so this file keeps the temporary home
 * that `tests/setup/overdeck-home.ts` gave it and removes config.yaml between the tests.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeDelegation, type DirectoryToMachineFrame, type IntegrationInstallView, type MachineToDirectoryFrame } from '@overdeck/contracts';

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
const { createSlackHandler } = await import('../../services/factory-slack.js');
const { SlackThreadStore } = await import('../../services/slack-threads.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { setIntegrationTokens } = await import('../../services/integration-tokens.js');
const { IntegrationInstalls, setIntegrationInstalls } = await import('../../services/integration-installs.js');
const { resetJiraSignInAvailabilityForTests } = await import('../../services/jira-sign-in-availability.js');
const { chatReactions } = await import('../../services/chat-reactions.js');
const { slackReactionPort } = await import('../../services/slack-thread-relay.js');
const { SlackApiError } = await import('../../services/slack-web-api.js');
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
  mocks.channelOfRequest.mockReturnValue(null);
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

describe('slackWithoutReactions (PAN-8485)', () => {
  it('names a workspace whose connection lacks the right, until it is connected again', async () => {
    const unregister = chatReactions.register('slack', slackReactionPort({ react: () => Promise.reject(new SlackApiError('missing_scope', 'no')) }));
    const message = async (eventId: string): Promise<void> => {
      chatReactions.seen({ provider: 'slack', installationId: 'T0123ABCD', eventId });
      await chatReactions.idle();
    };
    const listed = async (): Promise<unknown> => (await call('GET', '/api/anywhere/integrations')).json.slackWithoutReactions;
    try {
      seed(slackInstall(), slackInstall({ workspaceId: 'T2' }));
      expect(await listed()).toEqual([]);
      await message('msg:C1:1.2');
      expect(await listed()).toEqual(['T0123ABCD']);
      seed(slackInstall({ installedAt: Date.now() + 1 }));
      expect(await listed()).toEqual([]);
      await message('msg:C1:1.3');
      expect(await listed()).toEqual([]);
    } finally {
      unregister();
    }
  });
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
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: true, slack: false, googleChat: false });

    const response = await install('slack', 'url');

    expect(response).toMatchObject({ status: 200, json: { url: INSTALL_URL, expiresAt: 1_800_000_000_000 } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await readFile(CONFIG, 'utf8')).toBe('# mine\nintegrations:\n  linear:\n    delegation: true # on\n  slack:\n    delegation: true\n');
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: true, slack: true, googleChat: false });
  });

  it('turns it on without a config file, and a Linear install writes no config', async () => {
    seed(slackInstall());
    await install('linear', 'url');
    expect(existsSync(CONFIG)).toBe(false);

    directory.sent.length = 0;
    expect((await install('slack', 'url')).status).toBe(200);
    expect((await call('GET', '/api/anywhere/integrations')).json.delegation).toEqual({ linear: false, slack: true, googleChat: false });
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

  describe('with ?place= (PAN-7895)', () => {
    /** Slack by method, because the name and the people are asked for at the same time. */
    function stubMethods(info: unknown) {
      const stub = stubSlack();
      const answers: Record<string, unknown> = { 'conversations.members': { ok: true, members: ['U2', 'U7'] }, 'conversations.info': info, 'users.list': PAGE };
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => Response.json(answers[String(url).split('/').at(-1)!])));
      return stub;
    }

    it('answers only the people of that channel and its name', async () => {
      seed(slackInstall());
      stubMethods({ ok: true, channel: { id: 'C0WEB', name: 'web' } });
      const response = await call('GET', `${PATH}?place=C0WEB`);
      expect(response).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(response.json).toEqual({ members: [{ id: 'U2', name: 'Zoe Secretname', displayName: 'Zoe Secretname' }], truncated: false, place: { id: 'C0WEB', name: 'web' } });
    });

    it('answers the people also when Slack does not give the name', async () => {
      seed(slackInstall());
      stubMethods({ ok: false, error: 'internal_error' });
      expect(await call('GET', `${PATH}?place=C0WEB`)).toMatchObject({ status: 200, json: { members: { length: 1 }, place: { id: 'C0WEB', name: null } } });
    });

    it('answers 400 for a malformed place, and for a place on Linear', async () => {
      seed(slackInstall());
      const { asked } = stubSlack();
      const invalid = { status: 400, json: { code: 'bad_request', error: 'The place id is not valid' } };
      expect(await call('GET', `${PATH}?place=U0ANN`)).toMatchObject(invalid);
      expect(await call('GET', `${PATH}?place=`)).toMatchObject(invalid);
      expect(await call('GET', '/api/anywhere/integrations/linear/ws/members?place=C0WEB')).toMatchObject(invalid);
      expect(asked).toEqual([]);
    });

    it('refuses a request without a sign-in exactly as without a place', async () => {
      seed(slackInstall());
      const { asked } = stubSlack();
      const without = await call('GET', PATH, undefined, false);
      expect(without.status).toBeGreaterThanOrEqual(401);
      expect(await call('GET', `${PATH}?place=C0WEB`, undefined, false)).toEqual(without);
      expect(asked).toEqual([]);
    });
  });
});

describe('/api/anywhere/integrations/slack/:workspaceId/channels (PAN-6603 WI-3)', () => {
  const PATH = '/api/anywhere/integrations/slack/T0123ABCD/channels';
  const LISTED = { ok: true, channels: [{ id: 'C0WEB', name: 'web' }, { id: 'G0APP', name: 'app', is_private: true }] };
  const PROJECTS = 'projects:\n  site:\n    name: The Site\n    path: /work/site\n  krux:\n    name: Krux\n    path: /work/krux\n';
  const BEFORE = '# mine\nintegrations:\n  slack:\n    delegation: true # on\n    channel_projects:\n      D0DM: gone\n';

  beforeEach(async () => {
    expect(dirname(PROJECTS_CONFIG_FILE)).toBe(process.env.OVERDECK_HOME);
    await writeFile(PROJECTS_CONFIG_FILE, PROJECTS);
    await writeFile(CONFIG, BEFORE);
  });

  afterEach(async () => {
    await rm(PROJECTS_CONFIG_FILE, { force: true });
  });

  it('lists the channels, the stored map and the registered projects', async () => {
    seed(slackInstall());
    const { requests } = stubSlack(LISTED);
    const response = await call('GET', PATH);
    expect(response).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(response.json).toEqual({
      channels: [{ id: 'G0APP', name: 'app', isPrivate: true }, { id: 'C0WEB', name: 'web', isPrivate: false }],
      truncated: false,
      channelProjects: { D0DM: 'gone' },
      projects: [{ key: 'krux', name: 'Krux' }, { key: 'site', name: 'The Site' }],
    });
    expect(requests).toEqual([{ url: 'https://slack.com/api/users.conversations', form: { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200' } }]);
  });

  /** The project that a request from `channel` gets from the real Slack handler and its own config read. */
  async function projectOfRequestFrom(channel: string): Promise<string | undefined> {
    const createConversation = vi.fn(async (_body: { message: string; projectKey: string }) => ({ status: 201, body: { name: 'otter-1' } }));
    const store = new SlackThreadStore(() => join(dirname(CONFIG), `threads-${randomUUID()}.json`));
    const api = {
      post: async () => undefined, postEphemeral: async () => undefined, readThread: async () => ({ messages: [], more: false }),
      openDirect: async () => 'D1', postDirect: async () => '1.1', updateDirect: async () => undefined,
    };
    // No message here is in the thread of a question or a permission request (PAN-6602).
    const asks = { click: async () => 'ask_closed', reply: async () => null, idle: async () => undefined };
    const handler = createSlackHandler({ store, api, asks, createConversation, conversationLastMessageId: async () => null, log: () => undefined });
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T0123ABCD',
      event: { type: 'app_mention', user: 'U0ALICE', channel, ts: '1700000000.000100', text: '<@U0BOT> tidy up the readme' },
    });
    const envelope = { v: 2, eventId: randomUUID(), provider: 'slack', installationId: 'T0123ABCD', receivedAt: Date.now(), actorId: 'U0ALICE', body };
    const decoded = decodeDelegation(envelope, { provider: 'slack', installationId: 'T0123ABCD', capabilities: { start: true, steer: true, answer: true } });
    if (!decoded.ok) throw new Error(`not decoded: ${decoded.code}`);
    await handler.handle({ kind: 'run', command: decoded.command }, { install: {} as never, tokens: null, now: Date.now() }, PASSED_OWNER);
    await handler.idle();
    return createConversation.mock.calls[0]?.[0].projectKey;
  }

  it('saves a default that the next GET and the Slack handler read, and clears it with null', async () => {
    seed(slackInstall());
    stubSlack(LISTED, LISTED);

    const saved = await call('POST', PATH, { channelId: 'C0WEB', projectKey: 'site' });
    expect(saved).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, json: { channelProjects: { D0DM: 'gone', C0WEB: 'site' } } });
    expect((await call('GET', PATH)).json.channelProjects).toEqual({ D0DM: 'gone', C0WEB: 'site' });
    expect(await projectOfRequestFrom('C0WEB')).toBe('site');
    expect(await readFile(CONFIG, 'utf8')).toBe(`${BEFORE}      C0WEB: "site"\n`);

    expect((await call('POST', PATH, { channelId: 'C0WEB', projectKey: null })).json).toEqual({ channelProjects: { D0DM: 'gone' } });
    expect(await readFile(CONFIG, 'utf8')).toBe(BEFORE);
    // A stored entry can be cleared though no channel or project matches it.
    expect((await call('POST', PATH, { channelId: 'D0DM', projectKey: null })).json).toEqual({ channelProjects: {} });
  });

  it.each([
    ['no body', undefined],
    ['a missing field', { channelId: 'C0WEB' }],
    ['an extra field', { channelId: 'C0WEB', projectKey: 'site', extra: 1 }],
    ['a channel name', { channelId: '#web', projectKey: 'site' }],
    ['a project that is not text', { channelId: 'C0WEB', projectKey: 7 }],
    ['an unregistered project', { channelId: 'C0WEB', projectKey: 'nope' }],
  ])('refuses %s with 400 and writes nothing', async (_name, body) => {
    seed(slackInstall());
    const { asked } = stubSlack();
    expect(await call('POST', PATH, body)).toMatchObject({ status: 400, headers: { 'cache-control': 'no-store' }, json: { code: 'bad_request' } });
    expect(await readFile(CONFIG, 'utf8')).toBe(BEFORE);
    expect(asked).toEqual([]);
  });

  it('refuses an unknown install, another target machine and a linked machine on both routes', async () => {
    const { asked } = stubSlack();
    const both = async () => [await call('GET', PATH), await call('POST', PATH, { channelId: 'C0WEB', projectKey: 'site' })];
    const expectBoth = async (status: number, body: object) => {
      for (const response of await both()) expect(response).toMatchObject({ status, headers: { 'cache-control': 'no-store' }, json: body });
    };
    seed(slackInstall({ workspaceId: 'T9' }));
    await expectBoth(404, { code: 'unknown_install' });
    seed(slackInstall({ environmentId: OTHER_ENV }));
    await expectBoth(409, { code: 'not_target_machine', targetLabel: 'laptop', error: 'Only laptop can change the channel defaults of this workspace' });
    seed(slackInstall());
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    await expectBoth(403, { code: 'channel' });
    mocks.channelOfRequest.mockReturnValue(null);
    setIntegrationInstalls(null);
    await expectBoth(503, { code: 'offline' });
    expect(asked).toEqual([]);
    expect(await readFile(CONFIG, 'utf8')).toBe(BEFORE);
  });

  it('answers 422 for a config that does not load, and 502 when Slack fails', async () => {
    seed(slackInstall());
    stubSlack({ ok: false, error: 'missing_scope' });
    expect(await call('GET', PATH)).toMatchObject({ status: 502, json: { code: 'slack_refused' } });
    await writeFile(CONFIG, 'integrations: [');
    expect(await call('POST', PATH, { channelId: 'C0WEB', projectKey: 'site' })).toMatchObject({ status: 422, json: { code: 'config_invalid' } });
    expect(await readFile(CONFIG, 'utf8')).toBe('integrations: [');
  });
});

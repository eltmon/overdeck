/**
 * PAN-8217 WI-2: `POST /api/trackers/jira/token`. A loopback server stands in for Jira; config.yaml and the
 * bindings file are the real ones in this worker's temporary home.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';

import type { JiraProjectConfig } from '../../../../lib/tracker/jira-config.js';

const mocks = vi.hoisted(() => ({
  channelOfRequest: vi.fn((): unknown => null),
  peer: false,
  projects: [] as Array<{ key: string; config: { jira?: unknown } }>,
  invalidateTracker: vi.fn(async (_tracker: string) => undefined),
  /** Runs right after the token is written. */
  afterSave: async (): Promise<unknown> => undefined,
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  listProjectsSync: () => mocks.projects.map(({ key, config }) => ({ key, config: { ...config, tracker: 'jira' } })),
}));
vi.mock('../../../../lib/settings-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/settings-api.js')>();
  return { ...actual, saveJiraToken: (keys: Parameters<typeof actual.saveJiraToken>[0]) => actual.saveJiraToken(keys).then(() => mocks.afterSave()) };
});
vi.mock('../../../../lib/boot-gates.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/boot-gates.js')>()),
  isPeerDashboardProcess: () => mocks.peer,
}));
vi.mock('../../../../lib/tracker/tracker-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker/tracker-projects.js')>()),
  findJiraProjectsAsync: async () => mocks.projects,
}));
vi.mock('../../services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ invalidateTracker: mocks.invalidateTracker }) }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: mocks.channelOfRequest,
}));

const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { clearConfigCache, getGlobalConfigPath } = await import('../../../../lib/config-yaml.js');
const { clearJiraBindingsSnapshot, jiraBindingsPath, jiraBindingsSnapshot, markDisconnected, selectBinding } = await import('../../../../lib/tracker/jira-bindings.js');
const { setPageStatusWake } = await import('../../services/page-status-wake.js');
const { trackerStatus } = await import('../misc/trackers.js');
const { JIRA_TOKEN_CHECK_LIMIT_MS, jiraTokenRouteLayer } = await import('../jira-token.js');

// Built at runtime so push protection never sees a token-shaped literal.
const TOKEN = ['typed', 'jira', 'token', '4321'].join('-');
const SAVED = ['saved', 'jira', 'token', '8765'].join('-');
const EMAIL = 'ada@example.com';
const GRANT = 'ab'.repeat(32);
const INTERNAL_TOKEN = 'jira-token-internal-token-0123456789';
const basic = (email: string, token: string) => `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;

/** What the stand-in does with `GET /myself`; every request it got. */
let answer: (request: IncomingMessage, response: ServerResponse) => void;
let requests: Array<{ url: string; authorization: string | undefined }> = [];
const send = (status: number, body: unknown, headers: Record<string, string> = {}) => (_request: IncomingMessage, response: ServerResponse) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
};
const jira = createServer((request, response) => {
  requests.push({ url: request.url ?? '', authorization: request.headers.authorization });
  answer(request, response);
});
let SITE = '';
let HOST = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => { jira.listen(0, '127.0.0.1', resolve); });
  HOST = `127.0.0.1:${(jira.address() as AddressInfo).port}`;
  SITE = `http://${HOST}`;
});
afterAll(() => { jira.closeAllConnections(); jira.close(); });

const project = (config: JiraProjectConfig | undefined) => ({ key: 'p', config: { jira: config } });
const cloud = () => project({ site: SITE, deployment: 'cloud' });
const wake = vi.fn();
let logged: string[] = [];

async function writeConfig(config: unknown): Promise<void> {
  await mkdir(dirname(getGlobalConfigPath()), { recursive: true });
  await writeFile(getGlobalConfigPath(), stringify(config));
  clearConfigCache();
}
const configText = () => readFile(getGlobalConfigPath(), 'utf8');
const trackerKeys = async () => (parse(await configText()) as { tracker_keys?: Record<string, string> }).tracker_keys ?? {};

beforeEach(async () => {
  for (const name of ['JIRA_API_TOKEN', 'JIRA_EMAIL', 'JIRA_BASE_URL']) vi.stubEnv(name, '');
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL_TOKEN);
  vi.stubEnv('PAN8217_LINEAR', 'linear-value-behind-a-reference');
  _resetInternalTokenCacheForTests();
  mocks.channelOfRequest.mockReturnValue(null);
  mocks.peer = false;
  mocks.afterSave = async () => undefined;
  mocks.projects = [cloud()];
  mocks.invalidateTracker.mockClear();
  wake.mockReset();
  setPageStatusWake(wake);
  requests = [];
  answer = send(200, { displayName: 'Ada Lovelace' });
  await rm(jiraBindingsPath(), { force: true });
  clearJiraBindingsSnapshot();
  await writeConfig({ tracker_keys: { linear: '$PAN8217_LINEAR', github: 'github-key' } });
  logged = [];
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  }
});
afterEach(async () => {
  vi.useRealTimers();
  expect(logged.join('\n')).not.toMatch(new RegExp(`${TOKEN}|${SAVED}`));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setPageStatusWake(() => undefined);
  _resetInternalTokenCacheForTests();
  await rm(getGlobalConfigPath(), { force: true });
  clearConfigCache();
});

async function post(fields: Record<string, unknown> = {}, { raw, authorized = true }: { raw?: unknown; authorized?: boolean } = {}) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/trackers/jira/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorized ? { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN } : {}) },
    body: JSON.stringify(raw ?? { site: SITE, email: EMAIL, token: TOKEN, expectedPreviousId: null, ...fields }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(jiraTokenRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const body = response.body as { body?: Uint8Array } | null;
  const text = body?.body ? new TextDecoder().decode(body.body) : '{}';
  expect(text).not.toMatch(new RegExp(`${TOKEN}|${SAVED}`));
  expect(response.headers['cache-control']).toBe('no-store');
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

/** Runs `run`, which must fail, and proves that neither file changed. */
async function writesNothing<T>(run: () => Promise<T>): Promise<T> {
  const bindings = () => readFile(jiraBindingsPath(), 'utf8').catch(() => null);
  const before = [await configText(), await bindings()];
  const result = await run();
  expect([await configText(), await bindings()]).toEqual(before);
  expect(wake).not.toHaveBeenCalled();
  expect(mocks.invalidateTracker).not.toHaveBeenCalled();
  return result;
}

describe('a token that Jira accepts', () => {
  it('is saved, with the name of its account in the answer, and nothing else changes', async () => {
    const answered = await post();
    expect(answered).toEqual({ status: 200, body: { site: SITE, name: 'Ada Lovelace', keys: { jira: '••••••••4321', jira_email: EMAIL } } });
    expect(requests).toEqual([{ url: '/rest/api/3/myself', authorization: basic(EMAIL, TOKEN) }]);
    expect(await trackerKeys()).toEqual({ linear: '$PAN8217_LINEAR', github: 'github-key', jira: TOKEN, jira_email: EMAIL });
    expect(wake.mock.calls).toEqual([['trackerStatus']]);
    expect(mocks.invalidateTracker).toHaveBeenCalledWith('jira', { drop: true });
  });

  it('writes the address only when no Jira project names it', async () => {
    mocks.projects = [project(undefined), project({ site: 'https://other.atlassian.net' })];
    // Without a declared deployment the stand-in is asked what it is, without the token.
    answer = (request, response) => send(200, request.url === '/rest/api/2/serverInfo' ? { deploymentType: 'Cloud' } : { displayName: 'Ada' })(request, response);
    const answered = await post({ site: ` ${SITE}/ ` });
    expect(answered.body).toMatchObject({ site: SITE, keys: { jira_base_url: SITE } });
    expect(requests[0]).toEqual({ url: '/rest/api/2/serverInfo', authorization: undefined });
    expect((await trackerKeys()).jira_base_url).toBe(SITE);
  });

  it('for Data Center needs no e-mail and keeps the path of the address', async () => {
    mocks.projects = [project({ site: `${SITE}/jira`, deployment: 'datacenter' })];
    const answered = await post({ site: `${SITE}/jira/`, email: '' });
    expect(answered).toEqual({ status: 200, body: { site: `${SITE}/jira`, name: 'Ada Lovelace', keys: { jira: '••••••••4321' } } });
    expect(requests).toEqual([{ url: '/jira/rest/api/2/myself', authorization: `Bearer ${TOKEN}` }]);
  });

  it('works from the address of the status row for a site with a path, and from its host alone', async () => {
    answer = (request, response) => send(request.url === '/jira/rest/api/2/myself' ? 200 : 404, { displayName: 'Ada' })(request, response);
    const rowOf = () => trackerStatus().configured.find(({ type }) => type === 'jira')?.jiraSites?.[0];
    const accepted = { status: 200, body: { site: `${SITE}/jira`, name: 'Ada' } };

    mocks.projects = [project({ site: `${SITE}/jira`, deployment: 'datacenter' })];
    expect(rowOf()).toMatchObject({ site: SITE, address: `${SITE}/jira`, repair: 'token' });
    expect(await post({ site: rowOf()?.address, email: '' })).toMatchObject(accepted);
    expect(await post({ email: '' })).toMatchObject(accepted);

    // The project names no site, and Settings holds an address with a path.
    mocks.projects = [project({ deployment: 'datacenter' })];
    await writeConfig({ tracker_keys: { jira_base_url: `${SITE}/jira` } });
    expect(rowOf()).toMatchObject({ site: SITE, address: `${SITE}/jira`, repair: 'token' });
    answer = (request, response) => send(request.url?.startsWith('/jira/rest/api/2/') ? 200 : 404, { deploymentType: 'Server', displayName: 'Ada' })(request, response);
    expect(await post({ email: '' })).toMatchObject(accepted);
    expect((await trackerKeys()).jira_base_url).toBe(`${SITE}/jira`);
  });

  it('shows a cleaned name of at most 100 characters, or none', async () => {
    answer = send(200, { displayName: `\u001b[31m${'é'.repeat(200)}` });
    expect((await post()).body.name).toBe(`[31m${'é'.repeat(96)}`);
    answer = send(200, { accountId: 'x' });
    expect((await post()).body.name).toBeNull();
  });
});

describe('a failure names its field and writes nothing', () => {
  const NO_SITE = 'Enter the address of your Jira site, for example https://acme.atlassian.net.';
  const NO_TOKEN = 'Enter the API token for this site.';

  it('refuses an address, e-mail or token it cannot use, without a request', async () => {
    for (const site of ['', '   ', 'ftp://acme.atlassian.net', 'http://acme.atlassian.net', 'https://user:pw@acme.atlassian.net', 'https://', 'mailto:a@b.c', 'a b']) {
      expect(await writesNothing(() => post({ site })), site).toMatchObject({ status: 422, body: { field: 'site', error: NO_SITE } });
    }
    expect(await writesNothing(() => post({ email: ' ' }))).toMatchObject({ status: 422, body: { field: 'email', error: 'Enter the e-mail address of the Atlassian account that made the token.' } });
    expect(await writesNothing(() => post({ site: 'acme.atlassian.net', email: '' }))).toMatchObject({ status: 422, body: { field: 'email' } });
    for (const token of ['', ' ', '••••••••4321', 'two words', null]) {
      expect(await writesNothing(() => post({ token })), String(token)).toMatchObject({ status: 422, body: { field: 'token', error: NO_TOKEN } });
    }
    expect(requests).toEqual([]);
  });

  it('says what Jira answered', async () => {
    const notReached = `Overdeck could not reach ${HOST}. Nothing was saved. Try again.`;
    for (const [reply, status, field, error] of [
      [send(401, 'no'), 422, 'token', 'Jira did not accept this e-mail and token. Check both. Use a token made with Create API token, not one with scopes.'],
      [send(403, 'no'), 422, 'token', `Jira knows this account but refuses it access to ${HOST}.`],
      [send(404, 'no'), 422, 'site', `There is no Jira at ${HOST}. Check the address.`],
      [send(500, 'no'), 502, 'site', notReached],
      [send(200, '<html>'), 502, 'site', notReached],
      [send(200, '"text"'), 502, 'site', notReached],
      [(request: IncomingMessage) => { request.socket.destroy(); }, 502, 'site', notReached],
    ] as const) {
      answer = reply;
      expect(await writesNothing(() => post())).toMatchObject({ status, body: { field, error } });
    }
    mocks.projects = [project({ site: SITE, deployment: 'datacenter' })];
    answer = send(401, 'no');
    expect((await writesNothing(() => post())).body.error).toBe('Jira did not accept this e-mail and token. Check both.');
  });

  it('asks for the e-mail once the site says that it is Cloud', async () => {
    mocks.projects = [project({ site: SITE })];
    answer = send(200, { deploymentType: 'Cloud' });
    expect(await writesNothing(() => post({ email: '' }))).toMatchObject({ status: 422, body: { field: 'email' } });
    expect(requests.every(({ url }) => url === '/rest/api/2/serverInfo')).toBe(true);
  });

  it('gives up after 30 s while Jira only asks to wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answer = send(429, 'later', { 'retry-after': '60' });
    const result = await writesNothing(async () => {
      const pending = post();
      while (requests.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(JIRA_TOKEN_CHECK_LIMIT_MS);
      return pending;
    });
    expect(result).toMatchObject({ status: 502, body: { field: 'site' } });
  });

  it('takes exactly the four fields, and only from this dashboard', async () => {
    for (const raw of [{}, [], 'x', { site: SITE, email: EMAIL, token: TOKEN }, { site: SITE, email: EMAIL, token: 1, expectedPreviousId: null }, { site: SITE, email: EMAIL, token: TOKEN, expectedPreviousId: 'x' }, { site: SITE, email: EMAIL, token: TOKEN, expectedPreviousId: null, more: 1 }]) {
      expect(await writesNothing(() => post({}, { raw }))).toMatchObject({ status: 400, body: { code: 'bad_request' } });
    }
    expect((await writesNothing(() => post({}, { authorized: false }))).status).toBeGreaterThanOrEqual(401);
    mocks.channelOfRequest.mockReturnValue({ peer: 'other' });
    expect(await writesNothing(() => post())).toMatchObject({ status: 403, body: { code: 'channel' } });
    expect(requests).toEqual([]);
  });
});

describe('the saved token', () => {
  beforeEach(() => writeConfig({ tracker_keys: { linear: '$PAN8217_LINEAR', jira: SAVED, jira_email: 'old@example.com', jira_base_url: 'https://saved.atlassian.net' } }));

  it('is used for the site of a project, and is not in what was written', async () => {
    const answered = await post({ token: null });
    expect(answered).toMatchObject({ status: 200, body: { keys: { jira_email: EMAIL } } });
    expect(answered.body.keys).not.toHaveProperty('jira');
    expect(requests[0]?.authorization).toBe(basic(EMAIL, SAVED));
    expect(await trackerKeys()).toEqual({ linear: '$PAN8217_LINEAR', jira: SAVED, jira_email: EMAIL, jira_base_url: 'https://saved.atlassian.net' });
  });

  it('is used for the saved address', async () => {
    mocks.projects = [];
    await writeConfig({ tracker_keys: { jira: SAVED, jira_base_url: SITE } });
    answer = (request, response) => send(200, request.url === '/rest/api/2/serverInfo' ? { deploymentType: 'Cloud' } : { displayName: 'Ada' })(request, response);
    expect((await post({ token: null })).status).toBe(200);
    expect(requests.at(-1)?.authorization).toBe(basic(EMAIL, SAVED));
  });

  it('that changed during the check is not mixed with the e-mail that was checked', async () => {
    const other = { tracker_keys: { jira: TOKEN, jira_email: 'other@example.com' } };
    answer = (request, response) => { void writeConfig(other).then(() => send(200, { displayName: 'Ada' })(request, response)); };
    expect(await post({ token: null })).toMatchObject({ status: 422, body: { field: 'token', code: 'token_changed' } });
    expect(await trackerKeys()).toEqual(other.tracker_keys);
  });

  it('is never sent to another host', async () => {
    mocks.projects = [project({ site: 'https://other.atlassian.net' })];
    expect(await writesNothing(() => post({ token: null }))).toMatchObject({ status: 422, body: { field: 'token' } });
    expect(requests).toEqual([]);
  });
});

describe('the sign-in of the site', () => {
  const connect = (workspaceId = GRANT) => selectBinding(SITE, { cloudId: 'cloud-1', workspaceId, deviceId: 'device-1' }, null);

  it('is kept when the check fails and forgotten when it succeeds', async () => {
    await connect();
    answer = send(401, 'no');
    await writesNothing(() => post({ expectedPreviousId: GRANT }));
    expect(jiraBindingsSnapshot().sites[SITE]).toMatchObject({ workspaceId: GRANT });
    answer = send(200, { displayName: 'Ada' });
    expect((await post({ expectedPreviousId: GRANT })).status).toBe(200);
    expect(jiraBindingsSnapshot()).toMatchObject({ defaultSite: null, sites: {} });
    expect((await trackerKeys()).jira).toBe(TOKEN);
  });

  it('that is disconnected is forgotten too', async () => {
    await connect();
    await markDisconnected(GRANT);
    expect((await post()).status).toBe(200);
    expect(jiraBindingsSnapshot().sites).toEqual({});
  });

  it('that changed since the page read it is a conflict, before the check and after it', async () => {
    await connect();
    for (const expectedPreviousId of [null, 'cd'.repeat(32)]) {
      expect(await writesNothing(() => post({ expectedPreviousId }))).toMatchObject({ status: 409, body: { code: 'binding_changed' } });
    }
    expect(requests).toEqual([]);

    await rm(jiraBindingsPath());
    const before = await configText();
    answer = (request, response) => { void connect().then(() => send(200, { displayName: 'Ada' })(request, response)); };
    expect(await post()).toMatchObject({ status: 409, body: { code: 'binding_changed' } });
    expect(await configText()).toBe(before);
    expect(jiraBindingsSnapshot().sites[SITE]).toMatchObject({ workspaceId: GRANT });
  });

  it('that is made while the token is written keeps the site, and the token stays saved', async () => {
    await connect();
    await markDisconnected(GRANT);
    mocks.afterSave = () => connect('cd'.repeat(32));
    expect((await post()).status).toBe(200);
    expect((await trackerKeys()).jira).toBe(TOKEN);
    expect(jiraBindingsSnapshot().sites[SITE]).toMatchObject({ workspaceId: 'cd'.repeat(32) });
    expect(wake).toHaveBeenCalledWith('trackerStatus');
  });

  it('can only be forgotten by the main dashboard; a peer saves a token for a site without one', async () => {
    mocks.peer = true;
    expect((await post()).status).toBe(200);
    await connect();
    wake.mockClear();
    mocks.invalidateTracker.mockClear();
    expect(await writesNothing(() => post({ expectedPreviousId: GRANT }))).toMatchObject({ status: 503 });
  });
});

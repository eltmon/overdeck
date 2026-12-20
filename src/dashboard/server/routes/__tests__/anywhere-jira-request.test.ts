/** PAN-6924 WI-5 step 5: the route local processes use to make one Jira call through the primary. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ channelOfRequest: vi.fn((): unknown => null), peer: false }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: mocks.channelOfRequest,
}));
vi.mock('../../../../lib/boot-gates.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/boot-gates.js')>()),
  isPeerDashboardProcess: () => mocks.peer,
}));

const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { JiraOAuthError, setJiraOAuthTransport } = await import('../../../../lib/tracker/jira-request.js');
const { setJiraOAuthClient } = await import('../../services/jira-oauth.js');
const { _resetDashboardSessionTokenForTests, DASHBOARD_SESSION_COOKIE } = await import('../dashboard-auth.js');
const { anywhereIntegrationsRouteLayer } = await import('../anywhere-integrations.js');

type Client = import('../../services/jira-oauth.js').JiraOAuthClient;
const INTERNAL = 'anywhere-jira-request-internal-token-0123';
const SESSION = 'anywhere-jira-request-session-token-0123';
const GET = { workspaceId: 'ab'.repeat(32), method: 'GET', path: '/rest/api/3/myself' };
const REPLY = { status: 200, retryAfter: null, body: '{"accountId":"a"}' };

const jira = vi.fn(async (_request: unknown): Promise<unknown> => REPLY);
const registered = vi.fn(async () => REPLY);
let home = '';

async function post(body: unknown, headers: Record<string, string> = { [INTERNAL_TOKEN_HEADER]: INTERNAL }) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/anywhere/integrations/jira/request', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(anywhereIntegrationsRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  expect(raw.headers['cache-control']).toBe('no-store');
  return { status: raw.status, json: JSON.parse(new TextDecoder().decode(raw.body.body)) as Record<string, unknown> };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-jira-request-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', INTERNAL);
  vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', SESSION);
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  mocks.channelOfRequest.mockReturnValue(null);
  mocks.peer = false;
  jira.mockReset();
  jira.mockResolvedValue(REPLY);
  registered.mockClear();
  setJiraOAuthClient({ call: jira } as unknown as Client);
  setJiraOAuthTransport(registered);
});
afterEach(async () => {
  setJiraOAuthClient(null);
  setJiraOAuthTransport(null);
  vi.unstubAllEnvs();
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  await rm(home, { recursive: true, force: true });
});

describe('POST /api/anywhere/integrations/jira/request (PAN-6924)', () => {
  it('makes one allowlisted call and returns only its result', async () => {
    const comment = { workspaceId: GET.workspaceId, method: 'POST', path: '/rest/api/3/issue/PROJ-1/comment', body: { body: 'x' } };
    expect(await post(comment)).toEqual({ status: 200, json: REPLY });
    expect(jira.mock.calls).toEqual([[comment]]);
  });

  it('refuses a browser session, an agent token, a linked channel and no credential', async () => {
    for (const headers of [{ cookie: `${DASHBOARD_SESSION_COOKIE}=${SESSION}` }, { authorization: `Bearer odk_${'0'.repeat(64)}` }, { [INTERNAL_TOKEN_HEADER]: 'wrong' }, {}]) {
      expect(await post(GET, headers)).toMatchObject({ status: 403, json: { code: 'not_allowed' } });
    }
    mocks.channelOfRequest.mockReturnValue({ mode: 'link' });
    expect((await post(GET)).status).toBe(403);
    expect(jira).not.toHaveBeenCalled();
  });

  it('refuses anything outside the allowlist before any call', async () => {
    for (const body of [{ ...GET, path: '/rest/api/3/project' }, { ...GET, path: 'https://evil.test/' }, { ...GET, method: 'DELETE' }, { ...GET, headers: {} }, null]) {
      expect(await post(body), JSON.stringify(body)).toMatchObject({ status: 400, json: { code: 'bad_request' } });
    }
    expect(jira).not.toHaveBeenCalled();
  });

  it('answers 503 offline without a token service, and never goes through the registered transport', async () => {
    setJiraOAuthClient(null);
    expect(await post(GET)).toMatchObject({ status: 503, json: { code: 'offline' } });
    setJiraOAuthClient({ call: jira } as unknown as Client);
    mocks.peer = true;
    expect(await post(GET)).toMatchObject({ status: 503, json: { code: 'offline' } });
    expect(jira).not.toHaveBeenCalled();
    expect(registered).not.toHaveBeenCalled();
  });

  it('answers each failure with its code and text, and an unexpected one without its text', async () => {
    for (const [code, status] of [['reconnect_required', 409], ['binding_changed', 409], ['offline', 503], ['timeout', 504], ['unavailable', 502]] as const) {
      jira.mockRejectedValueOnce(new JiraOAuthError(code, `the ${code} text`));
      expect(await post(GET)).toEqual({ status, json: { code, error: `the ${code} text` } });
    }
    jira.mockRejectedValueOnce(new Error('secret-host refused'));
    const odd = await post(GET);
    expect(odd.status).toBe(502);
    expect(JSON.stringify(odd.json)).not.toContain('secret-host');
  });
});

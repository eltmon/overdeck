/** PAN-6924 WI-2: the Worker's Atlassian client, against a stub fetch. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JiraConfig } from '../../../../services/connect/src/env.ts';
import type { JiraApiContext } from '../../../../services/connect/src/integrations/jira-api.ts';
import {
  exchangeJiraCode,
  JIRA_REFRESH_TIMEOUT_MS,
  JIRA_TIMEOUT_MS,
  jiraAuthorizeUrl,
  listJiraSites,
  readJiraIdentity,
  refreshJiraTokens,
} from '../../../../services/connect/src/integrations/jira-api.ts';

const CONFIG: JiraConfig = { clientId: 'jira-client', clientSecret: 'jira-client-secret-value', tokenKeysRaw: 'k1:unused' };
const CALLBACK = 'https://connect.test/i/jira/callback';
const CLOUD_ID = '1324a887-45db-1bf4-1e99-ef0ff456d421';
const SCOPES = ['write:jira-work', 'read:jira-user', 'read:jira-work'];
const PAIR = { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'x', token_type: 'Bearer' };

interface Sent { url: string; init: RequestInit }

function stub(...answers: Array<{ status?: number; body: unknown } | Error>): { ctx: JiraApiContext; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchStub = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    sent.push({ url: String(input), init });
    const next = answers.shift();
    if (next === undefined) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status ?? 200 });
  };
  return { ctx: { fetch: fetchStub as typeof fetch, config: CONFIG }, sent };
}

const site = (over: Record<string, unknown> = {}) => ({ id: CLOUD_ID, name: 'Acme', url: 'https://acme.atlassian.net', scopes: SCOPES, ...over });

describe('Atlassian token endpoint (PAN-6924 WI-2)', () => {
  it('sends a JSON code exchange with the client secret and the identical redirect URI', async () => {
    const { ctx, sent } = stub({ body: PAIR });
    expect(await exchangeJiraCode(ctx, 'code-1', CALLBACK)).toEqual({ kind: 'ok', value: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresIn: 3600 } });
    expect(sent[0]?.url).toBe('https://auth.atlassian.com/oauth/token');
    expect(sent[0]?.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(new Headers(sent[0]?.init.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      grant_type: 'authorization_code', code: 'code-1', redirect_uri: CALLBACK, client_id: 'jira-client', client_secret: 'jira-client-secret-value',
    });
  });

  it('sends a JSON refresh', async () => {
    const { ctx, sent } = stub({ body: PAIR });
    expect((await refreshJiraTokens(ctx, 'refresh-0')).kind).toBe('ok');
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      grant_type: 'refresh_token', refresh_token: 'refresh-0', client_id: 'jira-client', client_secret: 'jira-client-secret-value',
    });
  });

  it('reads a dead refresh token from the body, whatever the status', async () => {
    for (const status of [400, 401, 403, 500]) {
      const { ctx } = stub({ status, body: { error: 'invalid_grant', error_description: 'Unknown or invalid refresh token.' } });
      expect(await refreshJiraTokens(ctx, 'r'), String(status)).toEqual({ kind: 'invalid_grant' });
    }
  });

  it('keeps the grant on a service fault or an outage', async () => {
    const cases = [
      [{ status: 403, body: { error: 'invalid_client' } }, { kind: 'service_fault', status: 403 }],
      [{ status: 401, body: { error: 'unauthorized_client' } }, { kind: 'service_fault', status: 401 }],
      [{ status: 403, body: 'invalid_grant' }, { kind: 'service_fault', status: 403 }],
      [{ status: 302, body: '' }, { kind: 'service_fault', status: 302 }],
      [{ status: 429, body: {} }, { kind: 'unavailable', retry: false }],
      [{ status: 503, body: 'down' }, { kind: 'unavailable', retry: true }],
      [new Error('connect failed for secret-host'), { kind: 'unavailable', retry: true }],
    ] as const;
    for (const [answer, outcome] of cases) expect(await refreshJiraTokens(stub(answer).ctx, 'r')).toEqual(outcome);
  });

  it('refuses an incomplete pair and returns no tokens', async () => {
    const { refresh_token: _refresh, ...noRefresh } = PAIR;
    const { access_token: _access, ...noAccess } = PAIR;
    for (const body of [
      noRefresh, noAccess, { ...PAIR, refresh_token: '' }, { ...PAIR, access_token: 'a b' }, { ...PAIR, access_token: 'x'.repeat(16_385) },
      { ...PAIR, expires_in: 0 }, { ...PAIR, expires_in: -1 }, { ...PAIR, expires_in: '3600' }, { ...PAIR, expires_in: null }, [], 'not json',
    ]) {
      expect(await exchangeJiraCode(stub({ body }).ctx, 'c', CALLBACK), JSON.stringify(body).slice(0, 80)).toEqual({ kind: 'malformed' });
    }
    expect((await exchangeJiraCode(stub({ body: { ...PAIR, access_token: 'x'.repeat(16_384) } }).ctx, 'c', CALLBACK)).kind).toBe('ok');
  });
});

describe('Atlassian request timeouts (PAN-6924 D-4)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A fetch that settles only when it is aborted. */
  const silent = { config: CONFIG, fetch: ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  })) as typeof fetch };

  it('gives a silent refresh 4 seconds and other calls 5', async () => {
    for (const [start, limit] of [
      [() => refreshJiraTokens(silent, 'r'), JIRA_REFRESH_TIMEOUT_MS],
      [() => exchangeJiraCode(silent, 'c', CALLBACK), JIRA_TIMEOUT_MS],
    ] as const) {
      let outcome: unknown = null;
      void start().then((value) => { outcome = value; });
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(outcome).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toEqual({ kind: 'unavailable', retry: true });
    }
    expect([JIRA_REFRESH_TIMEOUT_MS, JIRA_TIMEOUT_MS]).toEqual([4_000, 5_000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('also covers a body that never ends', async () => {
    const stalled = { config: CONFIG, fetch: (async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted'))); },
    }))) as typeof fetch };
    const pending = refreshJiraTokens(stalled, 'r');
    await vi.advanceTimersByTimeAsync(JIRA_REFRESH_TIMEOUT_MS);
    expect(await pending).toEqual({ kind: 'unavailable', retry: true });
  });
});

describe('the approved site and person (PAN-6924 WI-2)', () => {
  it('lists Jira sites with their canonical origin and whether every scope is there', async () => {
    const { ctx, sent } = stub({ body: [site({ url: 'https://ACME.atlassian.net/' }), site({ id: 'b-2', url: 'https://b.atlassian.net', scopes: ['read:jira-work'] }), site({ scopes: ['read:confluence-content.all'] })] });
    expect(await listJiraSites(ctx, 'access-1')).toEqual({ kind: 'ok', value: { rejected: 0, sites: [
      { cloudId: CLOUD_ID, site: 'https://acme.atlassian.net', complete: true },
      { cloudId: 'b-2', site: 'https://b.atlassian.net', complete: false },
    ] } });
    expect(sent[0]?.url).toBe('https://api.atlassian.com/oauth/token/accessible-resources');
    expect(sent[0]?.init.redirect).toBe('manual');
    expect(new Headers(sent[0]?.init.headers).get('Authorization')).toBe('Bearer access-1');
  });

  it('rejects a site whose URL is not a bare https origin, and still counts it', async () => {
    for (const url of [
      'http://acme.atlassian.net', 'https://acme.atlassian.net/wiki', 'https://acme.atlassian.net/?a=1', 'https://acme.atlassian.net/?', 'https://acme.atlassian.net/#x',
      'https://user:pw@acme.atlassian.net', 'acme.atlassian.net', `https://${'a'.repeat(130)}.net`, undefined,
    ]) {
      expect(await listJiraSites(stub({ body: [site({ url })] }).ctx, 't'), String(url)).toEqual({ kind: 'ok', value: { sites: [], rejected: 1 } });
    }
    for (const id of ['../x', '', undefined]) {
      expect(await listJiraSites(stub({ body: [site({ id })] }).ctx, 't')).toEqual({ kind: 'ok', value: { sites: [], rejected: 1 } });
    }
    expect(await listJiraSites(stub({ body: { sites: [] } }).ctx, 't')).toEqual({ kind: 'malformed' });
  });

  it('reads the person on that site, with account ids that contain a colon', async () => {
    const { ctx, sent } = stub({ body: { accountId: '557058:f58131cb-b67d', displayName: 'Ada' } });
    expect(await readJiraIdentity(ctx, 'access-1', CLOUD_ID)).toEqual({ kind: 'ok', value: { accountId: '557058:f58131cb-b67d', displayName: 'Ada' } });
    expect(sent[0]?.url).toBe(`https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`);
    for (const body of [{ displayName: 'Ada' }, { accountId: 'a/b' }, { accountId: '' }, []]) {
      expect(await readJiraIdentity(stub({ body }).ctx, 't', CLOUD_ID)).toEqual({ kind: 'malformed' });
    }
    expect(await readJiraIdentity(stub({ status: 403, body: {} }).ctx, 't', CLOUD_ID)).toEqual({ kind: 'service_fault', status: 403 });
  });
});

describe('the consent URL (PAN-6924 WI-2)', () => {
  it('carries exactly the documented parameters', () => {
    const url = new URL(jiraAuthorizeUrl(CONFIG, CALLBACK, 'state-1'));
    expect(url.origin + url.pathname).toBe('https://auth.atlassian.com/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      audience: 'api.atlassian.com', client_id: 'jira-client', redirect_uri: CALLBACK, state: 'state-1', response_type: 'code', prompt: 'consent',
      scope: 'read:jira-work write:jira-work read:jira-user offline_access',
    });
  });
});

import { describe, expect, it } from 'vitest';
import {
  authorizeUrl,
  checkHealth,
  exerciseGrant,
  INTERNAL_TOKEN_HEADER,
  JIRA_SCOPES,
  scanText,
  stepLines,
} from '../../../scripts/anywhere/jira-live-check-lib.mjs';

const CONNECT = 'https://connect.example.test';
const ACCOUNT = 'https://account.example.test';
const DASHBOARD = 'http://127.0.0.1:3421';
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const now = () => NOW;
// Built at runtime so no token-shaped literal sits in the repository (GitHub push protection).
const LEAK = `leak-${'Zq'.repeat(12)}`;
const INTERNAL_TOKEN = `internal-${'k'.repeat(8)}`;
const WORKSPACE_ID = 'ab'.repeat(32);

interface SentRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Answer = (req: SentRequest) => { status: number; body: unknown };

function fakeFetch(answer: Answer) {
  const sent: SentRequest[] = [];
  const fetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const req: SentRequest = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body };
    sent.push(req);
    const { status, body } = answer(req);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { fetch, sent };
}

/** The Workers after the operator deploy, with both Jira secrets set. */
const deployed: Answer = (req) => {
  if (req.url === `${CONNECT}/healthz`) return { status: 200, body: { ok: true, configured: true, linear: true, slack: false, jira: true, note: LEAK } };
  if (req.url === `${CONNECT}/i/jira/install`) return { status: 400, body: `<html>Sign-in link expired ${LEAK}</html>` };
  if (req.url === `${ACCOUNT}/auth/connect-install`) return { status: 400, body: `<html>Invalid sign-in request ${LEAK}</html>` };
  return { status: 500, body: 'unexpected' };
};

/** The Workers deployed today: no jira key in /healthz, no install route and no owner-check route. */
const old: Answer = (req) => {
  if (req.url === `${CONNECT}/healthz`) return { status: 200, body: { ok: true, configured: true, linear: true } };
  return { status: 404, body: { error: 'not_found' } };
};

describe('jira live check', () => {
  it('jiraLive health accepts the deployed shape and refuses the old one', async () => {
    const good = fakeFetch(deployed);
    const passed = await checkHealth({ connect: CONNECT, account: ACCOUNT, fetch: good.fetch });
    const passedLines = stepLines(passed.steps);
    expect(passed.ok).toBe(true);
    expect(passedLines).toHaveLength(3);
    expect(passedLines.every((line: string) => line.startsWith('ok   '))).toBe(true);
    expect(good.sent.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${CONNECT}/healthz`,
      `GET ${CONNECT}/i/jira/install`,
      `GET ${ACCOUNT}/auth/connect-install`,
    ]);

    const stale = fakeFetch(old);
    const refused = await checkHealth({ connect: CONNECT, account: ACCOUNT, fetch: stale.fetch });
    const refusedLines = stepLines(refused.steps);
    expect(refused.ok).toBe(false);
    expect(stale.sent).toHaveLength(3);
    const failures = refusedLines.filter((line: string) => line.startsWith('FAILED '));
    expect(failures).toHaveLength(3);
    expect(failures.some((line: string) => line.startsWith('FAILED healthz:') && line.includes('jira'))).toBe(true);
    expect(failures.some((line: string) => line.includes('owner check'))).toBe(true);

    // A Worker without the Jira secrets answers 503 on install; that is a failure too.
    const unconfigured = fakeFetch((req) =>
      req.url.endsWith('/healthz') ? { status: 200, body: { ok: true, jira: false } } : { status: 503, body: { error: 'jira_not_configured' } },
    );
    const closed = await checkHealth({ connect: CONNECT, account: ACCOUNT, fetch: unconfigured.fetch });
    expect(closed.steps.map((s: { ok: boolean }) => s.ok)).toEqual([false, false, false]);
    expect(unconfigured.sent).toHaveLength(3);

    for (const line of [...passedLines, ...refusedLines, ...stepLines(closed.steps)]) expect(line).not.toContain(LEAK);
  });

  it('jiraLive authorize URL mirrors production', () => {
    const redirectUri = 'http://localhost:8719/callback';
    const state = 'c0ffee'.repeat(4);
    const url = new URL(authorizeUrl({ clientId: 'dev-client-id', redirectUri, state }));
    expect(`${url.origin}${url.pathname}`).toBe('https://auth.atlassian.com/authorize');
    expect(JIRA_SCOPES).toEqual(['read:jira-work', 'write:jira-work', 'read:jira-user', 'offline_access']);
    expect(url.searchParams.get('audience')).toBe('api.atlassian.com');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('read:jira-work write:jira-work read:jira-user offline_access');
    expect(url.searchParams.get('state')).toBe(state);
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(url.searchParams.get('client_id')).toBe('dev-client-id');
  });

  it('jiraLive exercise sends the fixed sequence and stops on refusal', async () => {
    const jira = (status: number, body: unknown) => ({ status: 200, body: { status, retryAfter: null, body: body === '' ? '' : JSON.stringify(body) } });
    const site: Answer = (req) => {
      const { method, path } = JSON.parse(req.body ?? '{}') as { method: string; path: string };
      if (method === 'GET' && path === '/rest/api/3/myself') return jira(200, { accountId: 'acc-1', displayName: LEAK });
      if (method === 'POST' && path === '/rest/api/3/issue') return jira(201, { id: '10001', key: 'ODK-7', self: LEAK });
      if (method === 'GET' && path === '/rest/api/3/issue/ODK-7') return jira(200, { key: 'ODK-7', fields: { summary: LEAK } });
      if (method === 'POST' && path === '/rest/api/3/issue/ODK-7/comment') return jira(201, { id: '1', body: LEAK });
      if (method === 'GET' && path === '/rest/api/3/issue/ODK-7/transitions') return jira(200, { transitions: [{ id: '21', name: LEAK }, { id: '31' }] });
      if (method === 'POST' && path === '/rest/api/3/issue/ODK-7/transitions') return jira(204, '');
      if (method === 'POST' && path === '/rest/api/3/issue/ODK-7/remotelink') return jira(201, { id: 5, self: LEAK });
      return { status: 400, body: { error: 'Overdeck does not make that call', code: 'bad_request' } };
    };
    const good = fakeFetch(site);
    const result = await exerciseGrant({ dashboard: DASHBOARD, token: INTERNAL_TOKEN, workspaceId: WORKSPACE_ID, project: 'ODK', fetch: good.fetch, now });
    expect(result.ok).toBe(true);
    expect(result.key).toBe('ODK-7');
    expect(good.sent).toHaveLength(7);
    for (const req of good.sent) {
      expect(req.url).toBe(`${DASHBOARD}/api/anywhere/integrations/jira/request`);
      expect(req.method).toBe('POST');
      expect(req.headers[INTERNAL_TOKEN_HEADER]).toBe(INTERNAL_TOKEN);
    }
    const calls = good.sent.map((r) => JSON.parse(r.body ?? '{}') as { workspaceId: string; method: string; path: string; body?: unknown });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /rest/api/3/myself',
      'POST /rest/api/3/issue',
      'GET /rest/api/3/issue/ODK-7',
      'POST /rest/api/3/issue/ODK-7/comment',
      'GET /rest/api/3/issue/ODK-7/transitions',
      'POST /rest/api/3/issue/ODK-7/transitions',
      'POST /rest/api/3/issue/ODK-7/remotelink',
    ]);
    expect(calls.every((c) => c.workspaceId === WORKSPACE_ID)).toBe(true);
    expect(calls[0]).not.toHaveProperty('body');
    expect(calls[1]?.body).toEqual({ fields: { project: { key: 'ODK' }, issuetype: { name: 'Task' }, summary: 'odk check 2026-12-21T12:00:00.000Z' } });
    expect(calls[3]?.body).toEqual({ body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'odk check comment' }] }] } });
    expect(calls[5]?.body).toEqual({ transition: { id: '21' } });
    expect(calls[6]?.body).toEqual({ object: { url: 'https://example.com/odk-check', title: 'odk check link' } });

    const lines = stepLines(result.steps);
    expect(lines).toHaveLength(7);
    expect(lines.every((line: string) => line.startsWith('ok   '))).toBe(true);
    expect(lines[1]).toBe('ok   POST /issue HTTP 201 ODK-7');
    for (const line of lines) expect(line).not.toContain(LEAK);

    const refusing = fakeFetch((req) => {
      const { path } = JSON.parse(req.body ?? '{}') as { path: string };
      return path === '/rest/api/3/issue' ? jira(401, '') : site(req);
    });
    const stopped = await exerciseGrant({ dashboard: DASHBOARD, token: INTERNAL_TOKEN, workspaceId: WORKSPACE_ID, project: 'ODK', fetch: refusing.fetch, now });
    expect(refusing.sent).toHaveLength(2);
    expect(stopped.ok).toBe(false);
    expect(stepLines(stopped.steps)).toEqual(['ok   GET /myself HTTP 200', 'FAILED POST /issue: HTTP 401']);

    // The dashboard's own refusal (for instance after a revoke) stops the run the same way and names its code.
    const revoked = fakeFetch(() => ({ status: 409, body: { error: LEAK, code: 'reconnect_required' } }));
    const reconnect = await exerciseGrant({ dashboard: DASHBOARD, token: INTERNAL_TOKEN, workspaceId: WORKSPACE_ID, project: 'ODK', fetch: revoked.fetch, now });
    expect(revoked.sent).toHaveLength(1);
    expect(stepLines(reconnect.steps)).toEqual(['FAILED GET /myself: dashboard HTTP 409 reconnect_required']);
  });

  it('jiraLive scan flags tokens and allows workspace ids', () => {
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}`;
    const mixedRun = 'XyZw'.repeat(12);
    const text = [
      `token ${jwt}`,
      'the grant file holds a refresh_' + 'token field',
      `secret ${mixedRun}`,
      `workspace ${'0123456789abcdef'.repeat(4)}`,
      'cloudId 1324a887-45db-1bf4-1e99-ef0ff456d421',
      'status ok',
    ].join('\n');
    expect(mixedRun).toHaveLength(48);
    const findings = scanText(text);
    const lines = new Set(findings.map((f: { line: number }) => f.line));
    expect(lines).toEqual(new Set([1, 2, 3]));
    expect(findings).toContainEqual({ pattern: 'jwt', line: 1 });
    expect(findings).toContainEqual({ pattern: 'refresh_token', line: 2 });
    expect(findings).toContainEqual({ pattern: 'long-token-run', line: 3 });
    expect(JSON.stringify(findings)).not.toContain(mixedRun);
  });
});

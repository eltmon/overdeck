import { afterEach, describe, expect, it, vi } from 'vitest';

import { jiraDisconnectedError } from '../../../src/lib/tracker/jira-config.js';
import { JiraOAuthError, type JiraOAuthReply, setJiraOAuthTransport } from '../../../src/lib/tracker/jira-request.js';
import { checkJiraCredentials } from '../../../src/cli/commands/doctor-jira.js';

// Built at runtime so push protection never sees a token-shaped literal (NFR-3).
const fakeToken = ['fake', 'jira', 'token'].join('-');

const TOKEN_FIX = 'Open Settings → Tracker Keys → Connect Jira, and sign in or save an API token there.';
const jiraProject = (site: string) => ({ key: 'acme', config: { jira: { site, deployment: 'datacenter' as const } } });
const credentials = (site: string) => async () => ({ token: fakeToken, site });

describe('checkJiraCredentials (PAN-5152)', () => {
  it('reports a 401 as an error whose fix names the place in Settings', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', { status: 401 }));
    const rows = await checkJiraCredentials({
      listJiraProjects: async () => [jiraProject('https://jira.example.com')],
      resolveCredentials: credentials('https://jira.example.com'),
      fetchImpl,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Jira (https://jira.example.com)', status: 'error', message: 'Jira rejected the credentials (HTTP 401)' });
    expect(rows[0].fix).toBe(TOKEN_FIX);
    expect(JSON.stringify(rows)).not.toContain(fakeToken);
  });

  it('reports an ok row with the display name on success', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ displayName: 'Ada Lovelace' })));
    const rows = await checkJiraCredentials({
      listJiraProjects: async () => [jiraProject('https://jira.example.com')],
      resolveCredentials: credentials('https://jira.example.com'),
      fetchImpl,
    });

    expect(rows).toEqual([{ name: 'Jira (https://jira.example.com)', status: 'ok', message: 'Authenticated as Ada Lovelace' }]);
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://jira.example.com/rest/api/2/myself');
  });

  it('checks each distinct site once', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ displayName: 'Ada' })));
    const rows = await checkJiraCredentials({
      listJiraProjects: async () => [jiraProject('https://jira.example.com'), { ...jiraProject('https://jira.example.com'), key: 'beta' }],
      resolveCredentials: credentials('https://jira.example.com'),
      fetchImpl,
    });

    expect(rows).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports missing credentials with the fix and no request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const rows = await checkJiraCredentials({
      listJiraProjects: async () => [jiraProject('https://acme.atlassian.net')],
      resolveCredentials: async () => null,
      fetchImpl,
    });

    expect(rows[0]).toMatchObject({ status: 'error', message: expect.stringContaining('No Jira API token configured') });
    expect(rows[0].fix).toBe(TOKEN_FIX);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('warns when the site cannot be reached', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error('getaddrinfo ENOTFOUND'); });
    const rows = await checkJiraCredentials({
      listJiraProjects: async () => [jiraProject('https://jira.example.com')],
      resolveCredentials: credentials('https://jira.example.com'),
      fetchImpl,
    });

    expect(rows[0]).toMatchObject({ status: 'warn', fix: 'Check the site address: jira.site of the project in projects.yaml, or, when the project names none, Settings → Tracker Keys → Connect Jira.' });
    expect(rows[0].message).toMatch(/^Jira site unreachable: /);
  });

  it('returns no rows and makes no request without a Jira project', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const resolveCredentials = vi.fn();
    await expect(checkJiraCredentials({ listJiraProjects: async () => [], resolveCredentials, fetchImpl })).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolveCredentials).not.toHaveBeenCalled();
  });
});

describe('checkJiraCredentials for connected sites (PAN-6924)', () => {
  const A = 'https://a.atlassian.net';
  const B = 'https://b.atlassian.net';
  const project = (site: string) => ({ key: site, config: { jira: { site } } });
  const reply = (status: number, body: unknown = ''): JiraOAuthReply => ({ status, retryAfter: null, body: body === '' ? '' : JSON.stringify(body) });
  const fetchImpl = vi.fn<typeof fetch>();

  afterEach(() => {
    setJiraOAuthTransport(null);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  /** One row per site, each connected with its own grant; `answer` is what Jira or the dashboard says. */
  function check(answer: (workspaceId: string) => JiraOAuthReply | Error, sites = [A]) {
    setJiraOAuthTransport(async ({ workspaceId }) => {
      const next = answer(workspaceId);
      if (next instanceof Error) throw next;
      return next;
    });
    return checkJiraCredentials({
      listJiraProjects: async () => sites.map(project),
      resolveCredentials: async ({ jira }) => ({ kind: 'oauth', site: jira?.site ?? '', cloudId: 'c', workspaceId: jira?.site ?? '' }),
      fetchImpl,
    });
  }

  it('prints the verified identity, one row per site', async () => {
    const rows = await check((workspaceId) => reply(200, { displayName: workspaceId === A ? 'Ada' : 'Bo' }), [A, B, A]);
    expect(rows).toEqual([
      { name: `Jira (${A})`, status: 'ok', message: 'Authenticated as Ada' },
      { name: `Jira (${B})`, status: 'ok', message: 'Authenticated as Bo' },
    ]);
  });

  it('gives each failure its own message and fix', async () => {
    const cases: Array<[JiraOAuthReply | Error, 'error' | 'warn', RegExp, RegExp]> = [
      [new JiraOAuthError('reconnect_required', 'x'), 'error', /no longer works/, /^Reconnect Jira, or save an API token, under Settings → Tracker Keys → Connect Jira\.$/],
      [reply(401), 'error', /no longer works/, /Reconnect Jira/],
      [reply(403), 'error', /no permission/, /administrator/],
      [new JiraOAuthError('dashboard_unavailable', 'x'), 'warn', /dashboard/, /pan up/],
      [new JiraOAuthError('offline', 'x'), 'warn', /not connected to overdeck\.ai/, /pan account login/],
      [new JiraOAuthError('unavailable', 'Jira could not be reached.'), 'warn', /could not be reached/, /again/],
    ];
    for (const [answer, status, message, fix] of cases) {
      const [row] = await check(() => answer);
      expect(row).toMatchObject({ name: `Jira (${A})`, status, message: expect.stringMatching(message), fix: expect.stringMatching(fix) });
      expect(row?.fix).not.toContain('JIRA_');
    }
  });

  it('prints a disconnected site as disconnected beside a healthy one, and names an unreadable file', async () => {
    setJiraOAuthTransport(async () => reply(200, { displayName: 'Bo' }));
    const run = (failure: Error) => checkJiraCredentials({
      listJiraProjects: async () => [project(A), project(B)],
      resolveCredentials: async ({ jira }) => {
        if (jira?.site === A) throw failure;
        return { kind: 'oauth', site: B, cloudId: 'c', workspaceId: B };
      },
      fetchImpl,
    });
    expect(await run(jiraDisconnectedError(A) as unknown as Error)).toEqual([
      { name: `Jira (${A})`, status: 'error', message: 'Disconnected', fix: 'Reconnect Jira, or save an API token, under Settings → Tracker Keys → Connect Jira.' },
      { name: `Jira (${B})`, status: 'ok', message: 'Authenticated as Bo' },
    ]);
    expect((await run(new Error('Cannot read /x/jira-sites.json')))[0]).toMatchObject({ status: 'error', message: 'Cannot read /x/jira-sites.json' });
  });
});

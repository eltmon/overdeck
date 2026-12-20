/** PAN-6924 D-2: a process without the token cache makes its Jira calls through the dashboard. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ dashboardFetch: vi.fn() }));
vi.mock('../../../../src/lib/dashboard-client/agent-credential.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/dashboard-client/agent-credential.js')>()),
  dashboardFetch: mocks.dashboardFetch,
}));

import { AgentCredentialError } from '../../../../src/lib/dashboard-client/agent-credential.js';
import { JiraTracker } from '../../../../src/lib/tracker/jira.js';
import { JIRA_DASHBOARD_TIMEOUT_MS } from '../../../../src/lib/tracker/jira-dashboard-transport.js';
import { currentJiraOAuthTransport, type JiraOAuthRequest, setJiraOAuthTransport } from '../../../../src/lib/tracker/jira-request.js';

const GRANT = 'ab'.repeat(32);
const READ: JiraOAuthRequest = { workspaceId: GRANT, method: 'GET', path: '/rest/api/3/myself' };
const WRITE: JiraOAuthRequest = { workspaceId: GRANT, method: 'POST', path: '/rest/api/3/issue/PROJ-1/comment', body: { body: 'x' } };
const failed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
const send = (request: JiraOAuthRequest) => currentJiraOAuthTransport()(request);

beforeEach(() => {
  setJiraOAuthTransport(null);
  mocks.dashboardFetch.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

describe('the default Jira transport (PAN-6924 D-2)', () => {
  it('a tracker call with nothing registered sends one dashboard request and returns the issue', async () => {
    mocks.dashboardFetch.mockResolvedValue(Response.json({ status: 200, retryAfter: null, body: JSON.stringify({ id: '1', key: 'PROJ-1', fields: { summary: 'Hi' } }) }));
    const tracker = new JiraTracker({ credentials: { kind: 'oauth', site: 'https://acme.atlassian.net', cloudId: 'c', workspaceId: GRANT }, projectKey: 'PROJ' });
    expect(await Effect.runPromise(tracker.getIssue('PROJ-1'))).toMatchObject({ title: 'Hi', url: 'https://acme.atlassian.net/browse/PROJ-1' });
    expect(mocks.dashboardFetch).toHaveBeenCalledTimes(1);
    const [path, init] = mocks.dashboardFetch.mock.calls[0] as [string, RequestInit];
    expect(path).toBe('/api/anywhere/integrations/jira/request');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ workspaceId: GRANT, method: 'GET', path: expect.stringMatching(/^\/rest\/api\/3\/issue\/PROJ-1\?/) });
  });

  it('with the dashboard down, says to run pan up', async () => {
    for (const code of ['ECONNREFUSED', 'ENOENT']) {
      for (const request of [READ, WRITE]) {
        mocks.dashboardFetch.mockRejectedValueOnce(failed(code));
        await expect(send(request)).rejects.toMatchObject({ code: 'dashboard_unavailable', message: expect.stringContaining('pan up') });
      }
    }
  });

  it('a write whose connection broke has an unknown outcome and is not sent again', async () => {
    mocks.dashboardFetch.mockRejectedValueOnce(failed('ECONNRESET'));
    await expect(send(WRITE)).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('not known whether the change was made') });
    expect(mocks.dashboardFetch).toHaveBeenCalledTimes(1);
    mocks.dashboardFetch.mockRejectedValueOnce(failed('ECONNRESET'));
    await expect(send(READ)).rejects.toMatchObject({ code: 'dashboard_unavailable' });
  });

  it('passes on the code and text the dashboard answered', async () => {
    for (const [status, code] of [[409, 'reconnect_required'], [503, 'offline'], [504, 'timeout'], [400, 'bad_request']] as const) {
      mocks.dashboardFetch.mockResolvedValueOnce(Response.json({ code, error: `the ${code} text` }, { status }));
      await expect(send(READ)).rejects.toMatchObject({ code, message: `the ${code} text` });
    }
  });

  it('explains a refusal, an older dashboard and an unreadable answer', async () => {
    const cases: Array<[() => Response, string, RegExp]> = [
      [() => Response.json({ error: 'forbidden', code: 'scope' }, { status: 403 }), 'not_allowed', /Overdeck dashboard/],
      [() => new Response('', { status: 401 }), 'not_allowed', /Overdeck dashboard/],
      [() => new Response('Not found', { status: 404 }), 'dashboard_unavailable', /too old/],
      [() => new Response('<html>', { status: 500 }), 'unavailable', /HTTP 500/],
      [() => Response.json({ status: '200' }), 'unavailable', /cannot read/],
    ];
    for (const [answer, code, text] of cases) {
      mocks.dashboardFetch.mockResolvedValueOnce(answer());
      await expect(send(READ)).rejects.toMatchObject({ code, message: expect.stringMatching(text) });
    }
    mocks.dashboardFetch.mockRejectedValueOnce(new AgentCredentialError('token file secret-path'));
    const refused = await send(READ).catch((error: Error) => error);
    expect(refused).toMatchObject({ code: 'not_allowed' });
    expect((refused as Error).message).not.toContain('secret-path');
  });

  it('gives up after 40 seconds', async () => {
    vi.useFakeTimers();
    mocks.dashboardFetch.mockImplementation((_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const pending = send(WRITE).catch((error: unknown) => error);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(JIRA_DASHBOARD_TIMEOUT_MS);
    expect(await pending).toMatchObject({ code: 'timeout' });
    expect(mocks.dashboardFetch).toHaveBeenCalledTimes(1);
  });
});

/** PAN-6924 WI-5 step 6: the Jira OAuth request allowlist. */
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/tracker/jira-dashboard-transport.js', () => ({
  requestJiraThroughDashboard: async () => ({ code: 'dashboard_unavailable', message: 'run pan up' }),
}));

import { JiraTracker } from '../../../../src/lib/tracker/jira.js';
import {
  currentJiraOAuthTransport,
  JIRA_OAUTH_BODY_MAX_BYTES,
  JiraOAuthError,
  type JiraOAuthRequest,
  parseJiraOAuthRequest,
  setJiraOAuthTransport,
} from '../../../../src/lib/tracker/jira-request.js';

const GRANT = 'ab'.repeat(32);
const SITE = 'https://acme.atlassian.net';

/** A Cloud stub that records every call and answers enough for each tracker method to finish. */
function recorder() {
  const calls: JiraOAuthRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      workspaceId: GRANT, method: init?.method as JiraOAuthRequest['method'], path: url.pathname + url.search,
      ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) as unknown }),
    });
    const route = url.pathname.replace('/rest/api/3', '');
    if (init?.method === 'PUT') return new Response(null, { status: 204 });
    if (route === '/user/search') return Response.json([{ accountId: '557058:ada', displayName: 'Ada', accountType: 'atlassian' }]);
    if (route === '/myself') return Response.json({ accountId: '557058:ada', displayName: 'Ada' });
    if (route === '/search/jql') {
      return Response.json(url.searchParams.has('nextPageToken') ? { issues: [], isLast: true } : { issues: [{ id: '1', key: 'PROJ-1', fields: {} }], nextPageToken: 'Ch0j/+=', isLast: false });
    }
    if (route.endsWith('/transitions')) {
      return init?.method === 'POST' ? new Response(null, { status: 204 }) : Response.json({ transitions: [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }] });
    }
    return Response.json({ id: '10', key: 'PROJ-1', comments: [], fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } });
  }) as typeof fetch;
  const tracker = new JiraTracker({ credentials: { token: ['t', '1'].join('-'), email: 'dev@example.com', site: SITE }, projectKey: 'PROJ', fetchImpl });
  return { calls, tracker };
}

const parse = (over: Record<string, unknown>): JiraOAuthRequest => parseJiraOAuthRequest({ workspaceId: GRANT, method: 'GET', path: '/rest/api/3/myself', ...over });
function refused(over: Record<string, unknown>): JiraOAuthError {
  try {
    parse(over);
  } catch (error) {
    if (error instanceof JiraOAuthError) return error;
    throw error;
  }
  throw new Error(`accepted ${JSON.stringify(over).slice(0, 120)}`);
}

afterEach(() => { setJiraOAuthTransport(null); });

describe('parseJiraOAuthRequest (PAN-6924)', () => {
  it('accepts every call JiraTracker makes on Cloud, unchanged', async () => {
    const { calls, tracker } = recorder();
    const runs: Record<string, Effect.Effect<unknown, unknown>> = {
      listIssues: tracker.listIssues({ state: 'open', labels: ['a "b"', 'ü/%&'], assignee: 'me', query: "it's 100% (done)! ~*" }),
      getIssue: tracker.getIssue('proj-1'),
      updateIssue: tracker.updateIssue('PROJ-1', { title: 'T', description: '**x**', labels: ['a'], assignee: 'Ada Löve & co', priority: 1, dueDate: '2027-01-01', state: 'closed' }),
      createIssue: tracker.createIssue({ title: 'New' }),
      getComments: tracker.getComments('PROJ-1'),
      addComment: tracker.addComment('PROJ-1', 'hi'),
      currentUser: tracker.currentUser(),
      findUsers: tracker.findUsers('ada+test@example.com'),
      getDelegationIssue: tracker.getDelegationIssue('PROJ-1'),
      getCommentDetail: tracker.getCommentDetail('PROJ-1', '10001'),
      updateComment: tracker.updateComment('PROJ-1', '10001', 'edited'),
      findCommentBy: tracker.findCommentBy('PROJ-1', '557058:ada', 'marker'),
      transitionToCanonical: tracker.transitionToCanonical('PROJ-1', 'done'),
      transitionIssue: tracker.transitionIssue('PROJ-1', 'closed'),
      linkPR: tracker.linkPR('PROJ-1', 'https://github.com/o/r/pull/7'),
      getChildIssues: tracker.getChildIssues('PROJ-1'),
    };
    // A public method added to JiraTracker must be added above, and to the allowlist if it makes a new call.
    const internal = ['constructor', 'site', 'toMarkdown', 'fromMarkdown', 'toIssue', 'toComment', 'issueKey', 'search', 'assigneeField', 'writeFields', 'toCommentDetail', 'commentId'];
    expect(Object.getOwnPropertyNames(JiraTracker.prototype).filter(name => !internal.includes(name)).sort()).toEqual(Object.keys(runs).sort());
    for (const [name, run] of Object.entries(runs)) {
      calls.length = 0;
      await Effect.runPromise(run);
      expect(calls.length, name).toBeGreaterThan(0);
      for (const call of calls) expect(parseJiraOAuthRequest(call), name).toEqual(call);
    }
  });

  it('refuses absolute URLs, traversal, encoded separators and other REST paths', () => {
    for (const path of [
      `${SITE}/rest/api/3/myself`, '//evil.test/rest/api/3/myself', 'rest/api/3/myself', '/rest/api/3/../2/myself', '/rest/api/3/issue/../myself', '/rest/api/3/issue/PROJ-1/./comment',
      '/rest/api/3/issue/PROJ-1%2Fcomment', '/rest/api/3/issue/PROJ-1%5Ccomment', '/rest/api/3/issue/PROJ-1\\comment', '/rest/api/3/issue/PROJ-1/comment/%31', '/rest/api/3/myself/', '/rest/api/3/myself#x',
      '/rest/api/3/myself\n', '/rest/api/2/myself', '/rest/api/3/issue/proj-1', '/rest/api/3/issue/PROJ-1/attachments', '/rest/api/3/issue/PROJ-1/comment/abc', '/rest/api/3/project', '/rest/agile/1.0/board', '/rest/api/3/issue', '', 7, undefined,
    ]) expect(refused({ path }).code, String(path)).toBe('bad_request');
  });

  it('refuses unknown, repeated, unencoded or unexpected query parameters', () => {
    for (const path of [
      '/rest/api/3/myself?expand=groups', '/rest/api/3/myself?', '/rest/api/3/user/search?query=a&query=b', '/rest/api/3/user/search?query=a&maxResults=1000', '/rest/api/3/user/search?accountId=x',
      '/rest/api/3/user/search?query=a b', '/rest/api/3/user/search?query=%zz', '/rest/api/3/user/search?query', '/rest/api/3/user/search?query=', '/rest/api/3/user/search?query=a#b', '/rest/api/3/user/search?query=a/b',
      '/rest/api/3/search/jql?jql=a&maxResults=5000', '/rest/api/3/search/jql?jql=a&fields=*all', '/rest/api/3/issue/PROJ-1?expand=renderedFields', '/rest/api/3/issue/PROJ-1?constructor=x', '/rest/api/3/issue/PROJ-1/transitions?expand=x',
    ]) expect(refused({ path }).code, path).toBe('bad_request');
    expect(refused({ method: 'PUT', path: '/rest/api/3/issue/PROJ-1/comment/1?notifyUsers=true', body: {} }).code).toBe('bad_request');
    // An encoded slash is only text inside a query value.
    expect(parse({ path: '/rest/api/3/user/search?query=a%2Fb' }).path).toContain('a%2Fb');
  });

  it('refuses other methods, unknown fields, a wrong workspaceId and a body where none belongs', () => {
    for (const over of [
      { method: 'DELETE', path: '/rest/api/3/issue/PROJ-1' }, { method: 'get' }, { method: 'POST' }, { method: 'PUT', path: '/rest/api/3/issue', body: {} },
      { headers: { Authorization: 'x' } }, { site: SITE }, { workspaceId: 'org-1' }, { workspaceId: undefined }, { body: {} }, { body: null },
      { method: 'POST', path: '/rest/api/3/issue' }, { method: 'POST', path: '/rest/api/3/issue', body: 'text' }, { method: 'POST', path: '/rest/api/3/issue', body: [] },
    ]) expect(refused(over).code, JSON.stringify(over)).toBe('bad_request');
    for (const value of [null, 'x', [], undefined]) expect(() => parseJiraOAuthRequest(value)).toThrow(JiraOAuthError);
  });

  it('refuses a body over 1 MiB, counted in bytes, and never quotes the input', () => {
    const body = (text: string) => ({ method: 'POST', path: '/rest/api/3/issue/PROJ-1/comment', body: { body: text } });
    const overhead = JSON.stringify({ body: '' }).length;
    expect(parse(body('x'.repeat(JIRA_OAUTH_BODY_MAX_BYTES - overhead))).method).toBe('POST');
    expect(refused(body('x'.repeat(JIRA_OAUTH_BODY_MAX_BYTES - overhead + 1))).code).toBe('bad_request');
    expect(refused(body('é'.repeat(JIRA_OAUTH_BODY_MAX_BYTES / 2))).code).toBe('bad_request');
    expect(refused({ path: '/rest/api/3/sentinel-path' }).message).not.toContain('sentinel');
  });
});

describe('the transport slot (PAN-6924 D-2)', () => {
  it('returns the default slot with nothing registered, and the registered transport until it is cleared', async () => {
    const fallback = currentJiraOAuthTransport();
    await expect(fallback({ workspaceId: GRANT, method: 'GET', path: '/rest/api/3/myself' })).rejects.toMatchObject({ code: 'dashboard_unavailable' });
    const direct = async () => ({ status: 200, retryAfter: null, body: '{}' });
    setJiraOAuthTransport(direct);
    expect(currentJiraOAuthTransport()).toBe(direct);
    setJiraOAuthTransport(null);
    expect(currentJiraOAuthTransport()).toBe(fallback);
  });
});

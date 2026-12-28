import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/agents/messaging.js', () => ({ messageAgent: vi.fn(async () => ({ delivered: true })) }));

import { agentRequests } from '../../services/agent-requests.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { BY_HEADER, BY_TOKEN, OPERATOR, OTHER_AGENT, resetSignInAuth, signInHarness, stopSignInHarness } from './sign-in-harness.js';

// PAN-7797 WI-3: the agent asks for a sign-in and waits; only a person answers.

const ASK = '/api/browser/agent/sign-in';
const PERSON = { credential: { kind: 'root-session' } };
const slack = { site: 'Slack', reason: 'Create the app' };

beforeEach(resetSignInAuth);
afterEach(async () => {
  for (const { id } of agentRequests.listPending()) agentRequests.settle(id, 'declined');
  await stopSignInHarness();
});

describe('asking for a sign-in', () => {
  it('answers one request with its issue to the tool (token) and the command (header) for the same tab', async () => {
    const { call, openTab } = signInHarness();
    const { tabId } = await openTab();
    const first = await call(BY_TOKEN, 'POST', ASK, { tabId, ...slack, doneUrl: 'https://app.slack.com/client?code=1#x' });
    expect(first).toMatchObject({ status: 201, body: { status: 'pending', message: expect.stringContaining('Slack') } });
    const requestId = first.body.requestId as string;
    expect(first.body.next).toEqual({ tool: 'sign_in_wait', arguments: { requestId } });
    const second = await call(BY_HEADER, 'POST', ASK, { tabId, ...slack });
    expect(second).toMatchObject({ status: 200, body: { requestId, next: { tool: 'sign_in_wait' } } });
    expect(agentRequests.listPending()).toMatchObject([{
      id: requestId, agentId: 'abc', agentKind: 'conversation', issueId: 'PAN-1', label: 'Slack app', name: 'Slack', prompt: 'Create the app',
      signIn: { tabId, startOrigin: 'https://slack.com', doneUrl: 'https://app.slack.com/client' },
    }]);
    expect(await call(BY_HEADER, 'GET', `${ASK}/${requestId}/wait?timeoutMs=1`)).toMatchObject({ status: 200, body: { status: 'pending', next: { tool: 'sign_in_wait' } } });
  });

  it('releases the claim, so the person who opens the tab gets control at once, and closes the tab to agents', async () => {
    const { call, openTab, personOpens, runtime } = signInHarness();
    const { tabId, tab } = await openTab();
    const caller = { kind: 'agent', agentId: 'abc', agentKind: 'conversation', label: 'Slack app', scopes: [{ kind: 'issue', issueId: 'PAN-1' }], projectKey: null, uploadRoots: [] } as const;
    await (await runtime()).sessions.claim(caller, { tabId, agent: null });
    await call(BY_TOKEN, 'POST', ASK, { tabId, ...slack });
    await personOpens(tabId);
    expect(tab.control.controller).not.toBeNull();
    for (const who of [BY_TOKEN, OTHER_AGENT]) {
      expect(await call(who, 'POST', '/api/browser/agent/screenshot', { tabId })).toMatchObject({ status: 409, body: { error: 'browser_sign_in_pending' } });
    }
    expect(await call(OTHER_AGENT, 'POST', ASK, { tabId, ...slack })).toMatchObject({ status: 409, body: { error: 'browser_sign_in_pending' } });
  });

  it.each([
    ['no site', { reason: 'x' }],
    ['a site of 61 characters', { site: 'x'.repeat(61), reason: 'x' }],
    ['a site with a line break', { site: 'a\nb', reason: 'x' }],
    ['an empty reason', { site: 'Slack', reason: '  ' }],
    ['a reason of 201 characters', { site: 'Slack', reason: 'x'.repeat(201) }],
    ['a doneUrl that is no web address', { ...slack, doneUrl: 'file:///etc/passwd' }],
    ['a doneUrl that does not parse', { ...slack, doneUrl: 'slack' }],
    ['a tabId that is no string', { ...slack, tabId: 7 }],
  ])('refuses %s', async (_name, body) => {
    const { call, openTab } = signInHarness();
    const { tabId } = await openTab();
    expect(await call(BY_TOKEN, 'POST', ASK, { tabId, ...body })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect(agentRequests.listPending()).toEqual([]);
  });

  it('refuses the operator, an unknown tab, a tab without a page and a tab another agent drives', async () => {
    const { harness, call, openTab } = signInHarness();
    const { tabId } = await openTab();
    const empty = await openTab(null);
    expect(await call(OPERATOR, 'POST', ASK, { tabId, ...slack })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect(await call(BY_TOKEN, 'POST', ASK, { tabId: 'nope', ...slack })).toMatchObject({ status: 404, body: { error: 'tab_not_found' } });
    expect(await call(BY_TOKEN, 'POST', ASK, { tabId: empty.tabId, ...slack })).toMatchObject({ status: 409, body: { error: 'bad_request' } });
    await Effect.runPromise((await harness.host()).claimForAgent(tabId, { agentId: 'agent-pan-1', label: 'PAN-1 · work' }));
    expect(await call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).toMatchObject({ status: 409, body: { error: 'browser_agent_mismatch' } });
    expect(agentRequests.listPending()).toEqual([]);
  });

  it('answers 501 to an agent whose browser is on another machine', async () => {
    const { call } = signInHarness(() => 'env-home');
    expect(await call(BY_TOKEN, 'POST', ASK, slack)).toMatchObject({ status: 501, body: { error: 'browser_bridge_unsupported' } });
    expect((await call(BY_TOKEN, 'GET', `${ASK}/r1/wait`)).status).toBe(501);
  });
});

describe('waiting for the end', () => {
  it.each([
    ['signed-in', 'The page left the sign-in to Slack. Take a snapshot to check, then go on.'],
    ['done', 'The operator says the sign-in to Slack is done. Take a snapshot to check, then go on.'],
    ['declined', 'The operator declined the sign-in to Slack.'],
    ['tab-closed', 'The tab was closed before the sign-in to Slack was done. Open a new tab and ask again if you still need it.'],
    ['expired', 'Nobody signed in to Slack in 24 hours.'],
  ] as const)('answers %s with its message to a wait that was running', async (outcome, message) => {
    const { call, openTab, runtime } = signInHarness();
    const { tabId } = await openTab();
    const { requestId } = (await call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    const waiting = call(BY_TOKEN, 'GET', `${ASK}/${requestId}/wait?timeoutMs=50000`);
    await (await runtime()).signIns.end(requestId, outcome);
    expect(await waiting).toEqual({ status: 200, body: { requestId, status: outcome, message } });
  });

  it("answers 404 for another agent's request and 400 for a wait of more than 50 s", async () => {
    const { call, openTab } = signInHarness();
    const { tabId } = await openTab();
    const { requestId } = (await call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    expect((await call(OTHER_AGENT, 'GET', `${ASK}/${requestId}/wait`)).status).toBe(404);
    expect((await call(BY_TOKEN, 'GET', `${ASK}/${requestId}/wait?timeoutMs=50001`)).status).toBe(400);
  });
});

describe('Done and Decline', () => {
  async function pending() {
    const harness = signInHarness();
    const { tabId } = await harness.openTab();
    const { requestId } = (await harness.call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    return { ...harness, tabId, requestId, path: `/api/agent-requests/${requestId}/sign-in` };
  }

  it.each([
    ['the root session', { kind: 'root-session' }, 'done'],
    ['the root session', { kind: 'root-session' }, 'declined'],
    ['a phone with operate', { kind: 'phone', tokenId: 'p', scopes: ['read:state', 'operate'] }, 'done'],
    ['a phone with operate', { kind: 'phone', tokenId: 'p', scopes: ['read:state', 'operate'] }, 'declined'],
  ])('takes an answer from %s', async (_name, credential, outcome) => {
    const { call, path, requestId, tabId } = await pending();
    expect(await call({ credential }, 'POST', path, { outcome })).toEqual({ status: 200, body: { requestId, status: outcome } });
    expect(agentRequests.listPending()).toEqual([]);
    expect((await call(BY_TOKEN, 'GET', `/api/browser/agent/status?tabId=${tabId}`)).body).toMatchObject({ title: 'Sign in' });
    expect(await call({ credential }, 'POST', path, { outcome })).toMatchObject({ status: 409, body: { code: 'not-pending', status: outcome } });
  });

  it.each([
    ['the internal token', { kind: 'internal-token' }],
    ['an agent token', { kind: 'token', agentId: 'abc', agentKind: 'conversation', scopes: ['admin'] }],
    ['a connector', { kind: 'connector', scopes: ['operate'] }],
    ['a linked machine', { kind: 'machine', scopes: ['operate'] }],
  ])('refuses %s with 403', async (_name, credential) => {
    const { call, path } = await pending();
    expect((await call({ credential }, 'POST', path, { outcome: 'done' })).status).toBe(403);
    expect(agentRequests.listPending()).toHaveLength(1);
  });

  it('refuses another outcome, an unknown request and a request of another kind', async () => {
    const { call, path } = await pending();
    expect((await call(PERSON, 'POST', path, { outcome: 'signed-in' })).status).toBe(400);
    expect((await call(PERSON, 'POST', path, 'x')).status).toBe(400);
    expect((await call(PERSON, 'POST', '/api/agent-requests/nope/sign-in', { outcome: 'done' })).status).toBe(404);
    const secret = agentRequests.createSecret(
      { agentId: 'abc', agentKind: 'conversation', role: null, cwd: '', issueId: null, tmuxSession: null },
      { name: 'API_KEY', prompt: 'p', timeoutMs: 60_000, label: 'abc' },
    );
    if (!secret.ok) throw new Error('no secret request');
    expect(await call(PERSON, 'POST', `/api/agent-requests/${secret.request.id}/sign-in`, { outcome: 'done' })).toMatchObject({ status: 409, body: { code: 'wrong-kind' } });
  });

  it('is admin in the scope table, so an agent token never reaches it', () => {
    expect(requiredScopeFor('POST', '/api/agent-requests/r1/sign-in')).toBe('admin');
    expect(requiredScopeFor('POST', ASK)).toBe('tell');
    expect(requiredScopeFor('GET', `${ASK}/r1/wait`)).toBe('read:state');
  });
});

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { messageAgent } = vi.hoisted(() => ({ messageAgent: vi.fn(async (..._args: unknown[]) => ({ delivered: true })) }));
vi.mock('../../../../lib/agents/messaging.js', () => ({ messageAgent }));
// The watch asks every minute whether the asker still works; these tests hold for longer.
vi.mock('../../services/agent-questions.js', () => ({ liveAsker: async () => ({ ended: false }) }));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { ownSignInMessage } from '../../../../lib/browser/sign-in/own.js';
import { SIGN_IN_TELL_AFTER_MS } from '../../../../lib/browser/sign-in/watch.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import type { StoredTabRow } from '../../../../lib/browser/stored-tabs.js';
import { ownerKey } from '../../../../lib/browser/owner-work.js';
import { stopServerBrowser } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { agentRequests } from '../../services/agent-requests.js';
import { ownSignIns } from '../../services/sign-ins.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { BY_HEADER, BY_TOKEN, OPERATOR, OTHER_AGENT, resetSignInAuth, signInHarness, stopSignInHarness } from './sign-in-harness.js';

// PAN-7797 WI-3: the agent asks for a sign-in and waits; only a person answers.

const ASK = '/api/browser/agent/sign-in';
const PERSON = { credential: { kind: 'root-session' } };
const why = 'The session stays open for hours.';
/** On the agent's tab in Overdeck's browser. */
const slack = { browser: 'overdeck', why, site: 'Slack', reason: 'Create the app' };
/** In the operator's own browser. */
const OWN_URL = 'https://api.slack.com/apps?team=T1';
const own = { url: OWN_URL, site: 'Slack', reason: 'Create the app' };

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
      signIn: { tabId, startOrigin: 'https://slack.com', doneUrl: 'https://app.slack.com/client', why },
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
    ['no site', { browser: 'overdeck', why, reason: 'x' }],
    ['no why', { browser: 'overdeck', site: 'Slack', reason: 'x' }],
    ['a why of 201 characters', { ...slack, why: 'x'.repeat(201) }],
    ['a why with a link to localhost', { ...slack, why: 'See http://localhost:3011/m/browser' }],
    ['a reason with a link to localhost', { ...slack, reason: 'See http://localhost:3011/' }],
    ['a url', { ...slack, url: OWN_URL }],
    ['another browser', { ...slack, browser: 'chrome' }],
    ['a site of 61 characters', { ...slack, site: 'x'.repeat(61) }],
    ['a site with a line break', { ...slack, site: 'a\nb' }],
    ['an empty reason', { ...slack, reason: '  ' }],
    ['a reason of 201 characters', { ...slack, reason: 'x'.repeat(201) }],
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

describe('a sign-in in the operator\'s own browser (PAN-7838)', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => {
    for (const { id } of agentRequests.listPending()) ownSignIns.end(id, 'declined');
    vi.clearAllTimers();
    vi.useRealTimers();
    messageAgent.mockClear();
  });

  async function pending() {
    const harness = signInHarness();
    const { requestId } = (await harness.call(OTHER_AGENT, 'POST', ASK, own)).body as { requestId: string };
    return { ...harness, requestId, path: `/api/agent-requests/${requestId}/sign-in` };
  }

  it('needs no tab, and is one request for the same address', async () => {
    const { call } = signInHarness();
    const first = await call(BY_TOKEN, 'POST', ASK, own);
    expect(first).toMatchObject({ status: 201, body: { status: 'pending', message: expect.stringContaining('their own browser'), next: { tool: 'sign_in_wait' } } });
    expect(first.body).not.toHaveProperty('tabId');
    expect(await call(BY_HEADER, 'POST', ASK, { ...own, browser: 'own' })).toMatchObject({ status: 200, body: { requestId: first.body.requestId } });
    const [view] = agentRequests.listPending();
    expect(view).toMatchObject({ agentId: 'abc', issueId: 'PAN-1', name: 'Slack', prompt: 'Create the app', url: OWN_URL });
    expect(view).not.toHaveProperty('signIn');
  });

  it.each([
    ['whose browser is on another machine', () => signInHarness(() => 'env-home')],
    ['whose browser use is turned off', () => signInHarness(() => null, {}, { access: { config: () => ({ ...DEFAULT_NORMALIZED_BROWSER.agentAccess, enabled: false }), readPolicy: async () => null } })],
  ])('is open to an agent %s, who can also wait for it', async (_name, make) => {
    const { call } = make();
    const { status, body } = await call(OTHER_AGENT, 'POST', ASK, own);
    expect(status).toBe(201);
    expect(await call(OTHER_AGENT, 'GET', `${ASK}/${body.requestId as string}/wait?timeoutMs=50001`)).toMatchObject({ status: 400 });
    const waiting = call(OTHER_AGENT, 'GET', `${ASK}/${body.requestId as string}/wait?timeoutMs=1`);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toMatchObject({ status: 200, body: { status: 'pending' } });
    expect((await call(OTHER_AGENT, 'POST', ASK, slack)).status).toBeGreaterThanOrEqual(400);
  });

  it('refuses an old request without an address, and names both forms', async () => {
    const { call } = signInHarness();
    expect(await call(BY_TOKEN, 'POST', ASK, { tabId: 't1', site: 'Slack', reason: 'x' })).toEqual({
      status: 400,
      body: { error: 'bad_request', message: "Give the public address of the sign-in page as url. For a sign-in that must be in Overdeck's browser, set browser to 'overdeck' and say why." },
    });
  });

  it.each([
    'http://localhost:3011/m/browser', 'http://127.0.0.1/', 'http://0.0.0.0/', 'http://[::1]/', 'https://me:pw@slack.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'slack.com', '',
  ])('refuses the address %j', async (url) => {
    const { call } = signInHarness();
    expect(await call(BY_TOKEN, 'POST', ASK, { ...own, url })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect(agentRequests.listPending()).toEqual([]);
  });

  it.each([
    ['a tab', { tabId: 't1' }],
    ['a doneUrl', { doneUrl: 'https://app.slack.com' }],
    ['a why', { why }],
    ['a link to localhost in the reason', { reason: 'Then see http://localhost:3011/m/browser?tab=x' }],
  ])('refuses %s', async (_name, extra) => {
    const { call } = signInHarness();
    expect((await call(BY_TOKEN, 'POST', ASK, { ...own, ...extra })).status).toBe(400);
    expect((await call(OPERATOR, 'POST', ASK, own)).status).toBe(400);
    expect(agentRequests.listPending()).toEqual([]);
  });

  it.each([
    ['done', 'delegate_task with chrome: true'],
    ['declined', 'The operator declined the sign-in to Slack.'],
  ] as const)('ends %s by a person, and sends the agent one message after 10 s', async (outcome, text) => {
    const { call, path, requestId } = await pending();
    expect((await call(OTHER_AGENT, 'POST', path, { outcome })).status).toBe(403);
    expect(await call(PERSON, 'POST', path, { outcome })).toEqual({ status: 200, body: { requestId, status: outcome } });
    expect(await call(PERSON, 'POST', path, { outcome })).toMatchObject({ status: 409, body: { code: 'not-pending', status: outcome } });
    expect(messageAgent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS);
    await eventually(() => expect(messageAgent.mock.calls).toEqual([['agent-pan-1', expect.stringContaining(text), 'sign-in', { dedupKey: requestId }]]));
  });

  it('gives the end to a running wait instead, without a tab and without a message', async () => {
    const { call, path, requestId } = await pending();
    const waiting = call(OTHER_AGENT, 'GET', `${ASK}/${requestId}/wait?timeoutMs=50000`);
    await call(PERSON, 'POST', path, { outcome: 'done' });
    expect(await waiting).toEqual({ status: 200, body: { requestId, status: 'done', message: ownSignInMessage('done', 'Slack') } });
    await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS * 2);
    expect(messageAgent).not.toHaveBeenCalled();
  });

  it('has no tab to open', async () => {
    const { call, path } = await pending();
    expect(await call(PERSON, 'POST', `${path}/open`)).toMatchObject({ status: 409, body: { code: 'own-browser' } });
  });
});

describe('waiting for the end', () => {
  it.each([
    ['signed-in', 'The page left the sign-in to Slack. Take a snapshot of tab {tab} to check, then go on.'],
    ['done', 'The operator says the sign-in to Slack is done. Take a snapshot of tab {tab} to check, then go on.'],
    ['declined', 'The operator declined the sign-in to Slack.'],
    ['tab-closed', 'The tab was closed before the sign-in to Slack was done. Open a new tab and ask again if you still need it.'],
    ['expired', 'Nobody signed in to Slack in 24 hours.'],
  ] as const)('answers %s with its message to a wait that was running', async (outcome, message) => {
    const { call, openTab, runtime } = signInHarness();
    const { tabId } = await openTab();
    const { requestId } = (await call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    const waiting = call(BY_TOKEN, 'GET', `${ASK}/${requestId}/wait?timeoutMs=50000`);
    await (await runtime()).signIns.end(requestId, outcome);
    expect(await waiting).toEqual({ status: 200, body: { requestId, status: outcome, tabId, message: message.replace('{tab}', tabId) } });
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

describe('the tab while the sign-in waits', () => {
  const OWNER = { kind: 'issue', issueId: 'PAN-1' } as const;
  const MINUTE = 60_000;

  /** The restore list as a restart finds it: `stored` of the tabs that were open. */
  const restoreList = (rows: StoredTabRow[]) => ({ listRows: async () => rows, insert: async () => {}, update: async () => {}, remove: async () => {} });
  const rowOf = (tabId: string): StoredTabRow => ({
    tab_id: tabId, owner_kind: 'issue', owner_ref: 'PAN-1', profile_id: 'default', url: 'https://slack.com/signin', title: 'Sign in',
    history_json: null, scroll_json: null, viewport_json: '{"width":1280,"height":800}', hidden: 0, opener_tab_id: null,
    position: 1, created_at: 1, updated_at: 1,
  });
  /** A host with room for one tab, whose issue finished long ago: the strictest rules for closing a tab. */
  const strict = (rows: StoredTabRow[] = []) => signInHarness(() => null, {
    config: { maxTabs: 1 },
    deps: {
      store: restoreList(rows),
      ownerWork: async () => new Map([[ownerKey(OWNER), { work: 'finished', finishedAt: 1, title: null }]]),
      closedTabs: { record: async () => 'row', list: async () => [], remove: async () => true },
    },
  });
  const tabIds = async (host: Awaited<ReturnType<ReturnType<typeof signInHarness>['harness']['host']>>) =>
    (await Effect.runPromise(host.listTabs({ includeHidden: true }))).tabs.map((tab) => tab.tabId);

  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }));
  afterEach(() => void vi.useRealTimers());

  it('stays open for 40 minutes at the tab limit and over a restart, and the button still opens it', async () => {
    const before = strict();
    const { tabId } = await before.openTab();
    const { requestId } = (await before.call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    const open = `/api/agent-requests/${requestId}/sign-in/open`;
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    expect((await before.call(OTHER_AGENT, 'POST', '/api/browser/agent/open', { url: 'https://a.test/', reuse: false })).status).toBe(409);
    expect(await tabIds(await before.harness.host())).toEqual([tabId]);
    await stopServerBrowser();

    const after = strict([rowOf(tabId)]);
    await after.runtime();
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    expect((await after.call(OTHER_AGENT, 'POST', '/api/browser/agent/open', { url: 'https://a.test/', reuse: false })).status).toBe(409);
    expect(await tabIds(await after.harness.host())).toEqual([tabId]);
    expect(await after.call(PERSON, 'POST', open)).toEqual({ status: 200, body: { requestId, status: 'pending', tabId } });
    await after.personOpens(tabId);
    const controller = await Effect.runPromise((await after.harness.host()).withLiveTab(tabId, async (tab) => tab.control.controller));
    expect(controller).not.toBeNull();
  });

  it('is opened again when it is gone after a restart, and the agent gets the new tab', async () => {
    const before = strict();
    const { tabId } = await before.openTab();
    const { requestId } = (await before.call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    await stopServerBrowser();

    const after = signInHarness(() => null, { deps: { conversationExists: async () => true } });
    await after.runtime();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const open = `/api/agent-requests/${requestId}/sign-in/open`;
    const { body } = await after.call(PERSON, 'POST', open);
    expect(body).toEqual({ requestId, status: 'pending', tabId: expect.any(String) });
    expect(body.tabId).not.toBe(tabId);
    const [tab] = (await Effect.runPromise((await after.harness.host()).listTabs({}))).tabs;
    expect(tab).toMatchObject({ tabId: body.tabId, owner: { kind: 'conversation', name: 'abc' } });
    expect(agentRequests.listPending()).toMatchObject([{ id: requestId, signIn: { tabId: body.tabId } }]);
    expect(await after.call(BY_TOKEN, 'POST', '/api/browser/agent/screenshot', { tabId: body.tabId })).toMatchObject({ status: 409, body: { error: 'browser_sign_in_pending' } });

    await after.call(PERSON, 'POST', `/api/agent-requests/${requestId}/sign-in`, { outcome: 'done' });
    expect((await after.call(BY_TOKEN, 'GET', `${ASK}/${requestId}/wait?timeoutMs=1`)).body).toMatchObject({ status: 'done', tabId: body.tabId });
    expect(await after.call(PERSON, 'POST', open)).toEqual({ status: 200, body: { requestId, status: 'done' } });
  });

  it('opens it only for a person, and says why it could not', async () => {
    const before = signInHarness();
    const { tabId } = await before.openTab();
    const { requestId } = (await before.call(BY_TOKEN, 'POST', ASK, { tabId, ...slack })).body as { requestId: string };
    const open = `/api/agent-requests/${requestId}/sign-in/open`;
    expect((await before.call(BY_TOKEN, 'POST', open)).status).toBe(403);
    expect((await before.call(OPERATOR, 'POST', open)).status).toBe(403);
    expect((await before.call(PERSON, 'POST', '/api/agent-requests/nope/sign-in/open')).status).toBe(404);
    await stopServerBrowser();

    const full = signInHarness(() => null, { config: { maxTabs: 1 }, deps: { conversationExists: async () => true } });
    await full.openTab();
    expect(await full.call(PERSON, 'POST', open)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/tab/), code: expect.any(String) } });
    expect(agentRequests.listPending()).toMatchObject([{ id: requestId }]);
  });
});

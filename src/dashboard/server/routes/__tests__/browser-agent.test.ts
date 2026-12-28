import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { insertNote } from '../../../../lib/browser/design/note-store.js';

import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { AGENT_TOKEN_SCOPES } from '../../../../lib/mcp/agent-token.js';
import { scopeSatisfies } from '../../../../lib/access-tokens.js';
import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserAgentAccess } from '../../../../lib/config-yaml/browser.js';
import type { BrowserCallerCredential } from '../../../../lib/browser/agent-caller.js';
import { ownerKey } from '../../../../lib/browser/owner-work.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import type { ManagedPolicyResult } from '../../../../lib/policy/managed-policy.js';
import { hostHarness, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { agentErrorResponse, makeBrowserAgentRouteLayer, type BrowserAgentRouteDeps } from '../browser-agent.js';
import { BrowserUnavailableError } from '../../../../lib/browser/host-errors.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6042 WI-14: agent browser routes — caller from the credential, access gate, scope, settings.

const CREDENTIAL_HEADER = 'x-test-credential';

let access: NormalizedBrowserAgentAccess = { ...DEFAULT_NORMALIZED_BROWSER.agentAccess };
let policy: ManagedPolicyResult = null;
let configDir: string;

function deps(): BrowserAgentRouteDeps {
  return {
    credential: (request) => {
      const raw = request.headers[CREDENTIAL_HEADER];
      return typeof raw === 'string' ? (JSON.parse(raw) as BrowserCallerCredential) : null;
    },
    trustedLocal: () => false,
    callerDeps: {
      agentState: (id) =>
        id === 'agent-pan-1'
          ? { issueId: 'PAN-1', role: 'work', workspace: '/w/feature-pan-1' }
          : id === 'agent-pan-2'
            ? { issueId: 'PAN-2', role: 'work', workspace: '/w/feature-pan-2' }
            : null,
      conversation: () => null,
      projectForIssue: () => 'acme',
      overdeckTmpDir: () => '/tmp/overdeck',
    },
    access: { config: () => access, readPolicy: async () => policy },
    settings: { configPath: join(configDir, 'config.yaml'), readPolicy: async () => policy },
    publish: () => 0,
    deckKeyFor: async () => null,
    agentProfile: async () => 'agents',
  };
}

const AGENT_1 = JSON.stringify({ kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent' });
const AGENT_2 = JSON.stringify({ kind: 'token', agentId: 'agent-pan-2', agentKind: 'agent' });
const ROOT = JSON.stringify({ kind: 'internal-token' });

async function callRoute(
  harness: HostHarness,
  method: string,
  path: string,
  credential: string | null,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  // The internal token passes the dashboard mutation guard; the caller comes from the test credential.
  const headers: Record<string, string> = { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token' };
  if (credential !== null) headers[CREDENTIAL_HEADER] = credential;
  Object.assign(headers, extraHeaders);
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const service = await harness.host();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(makeBrowserAgentRouteLayer(deps())), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

const openTab = (harness: HostHarness, issueId: string) =>
  harness.run(
    Effect.gen(function* () {
      return yield* (yield* ServerBrowser).openTab({ owner: { kind: 'issue', issueId }, profileId: 'agents' });
    }),
  );

beforeEach(async () => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  access = { ...DEFAULT_NORMALIZED_BROWSER.agentAccess };
  policy = null;
  configDir = await mkdtemp(join(tmpdir(), 'pan-6042-routes-'));
});

afterEach(async () => {
  await stopServerBrowser();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  await rm(configDir, { recursive: true, force: true });
});

describe('agent browser route scopes', () => {
  it('reads need read:state, writes tell, settings admin', () => {
    expect(requiredScopeFor('GET', '/api/browser/agent/status')).toBe('read:state');
    expect(requiredScopeFor('GET', '/api/browser/agent/notes')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/browser/agent/snapshot')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/browser/agent/act')).toBe('tell');
    expect(requiredScopeFor('POST', '/api/browser/agent/evaluate')).toBe('tell');
    expect(requiredScopeFor('PUT', '/api/browser/agent-access')).toBe('admin');
  });

  it('gives a work agent token no access to the settings route (insufficient_scope at the gate)', () => {
    const scopes = AGENT_TOKEN_SCOPES.work;
    expect(scopeSatisfies(scopes, requiredScopeFor('PUT', '/api/browser/agent-access'))).toBe(false);
    expect(scopeSatisfies(scopes, requiredScopeFor('POST', '/api/browser/agent/act'))).toBe(true);
    expect(scopeSatisfies(AGENT_TOKEN_SCOPES.review, requiredScopeFor('POST', '/api/browser/agent/act'))).toBe(true);
  });
});

describe('agent browser routes', () => {
  it('opens at the limit when finished work makes room, and closes no idle tab of another agent (PAN-7711)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const harness = hostHarness({
        config: { maxTabs: 2 },
        deps: {
          store: {
            listRows: async () => [{
              tab_id: 'done', owner_kind: 'issue', owner_ref: 'PAN-9', profile_id: 'default', url: 'https://done.test/', title: 'done', history_json: null, scroll_json: null,
              viewport_json: '{"width":1280,"height":800}', hidden: 0, opener_tab_id: null, position: 0, created_at: 1, updated_at: 1,
            }],
            insert: async () => {}, update: async () => {}, remove: async () => {},
          },
          ownerWork: async () => new Map([[ownerKey({ kind: 'issue', issueId: 'PAN-9' }), { work: 'finished', finishedAt: 0, title: null }]]),
          closedTabs: { record: async () => 'row', list: async () => [], remove: async () => true, clear: async () => 0 },
        },
      });
      const other = await callRoute(harness, 'POST', '/api/browser/agent/open', AGENT_2, {});
      expect(other.status).toBeLessThan(300);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      const mine = await callRoute(harness, 'POST', '/api/browser/agent/open', AGENT_1, {});
      expect(mine.status).toBeLessThan(300);
      const { tabs } = await Effect.runPromise((await harness.host()).listTabs({ includeHidden: true }));
      expect(tabs.map((tab) => tab.owner)).toEqual([{ kind: 'issue', issueId: 'PAN-2' }, { kind: 'issue', issueId: 'PAN-1' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a bot token with browser_agent_only', async () => {
    const harness = hostHarness();
    const res = await callRoute(harness, 'POST', '/api/browser/agent/act', JSON.stringify({ kind: 'token' }), { action: 'click', target: { selector: '#x' } });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'browser_agent_only' });
  });

  it("answers 404 tab_not_found for another issue's tab", async () => {
    const harness = hostHarness();
    const other = await openTab(harness, 'PAN-2');
    const res = await callRoute(harness, 'GET', `/api/browser/agent/status?tabId=${other.tabId}`, AGENT_1);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'tab_not_found' });
    const mine = await openTab(harness, 'PAN-1');
    const ok = await callRoute(harness, 'GET', `/api/browser/agent/status?tabId=${mine.tabId}`, AGENT_1);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ tabId: mine.tabId });
  });

  it('refuses agents with browser_use_disabled while root still passes the gate', async () => {
    const harness = hostHarness();
    const tab = await openTab(harness, 'PAN-1');
    access = { ...access, enabled: false, enabledSet: true };
    const refused = await callRoute(harness, 'POST', '/api/browser/agent/snapshot', AGENT_1, { tabId: tab.tabId });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'browser_use_disabled' });
    const root = await callRoute(harness, 'GET', `/api/browser/agent/status?tabId=${tab.tabId}`, ROOT);
    expect(root.status).toBe(200);
  });

  it('acts as the agent a root caller names in the header, and as the operator without it', async () => {
    const harness = hostHarness();
    const mine = await openTab(harness, 'PAN-1');
    await openTab(harness, 'PAN-2');
    const asAgent = await callRoute(harness, 'GET', '/api/browser/agent/tabs', ROOT, undefined, { 'x-overdeck-browser-agent': 'agent-pan-1' });
    expect(asAgent.status).toBe(200);
    expect((asAgent.body as unknown as Array<{ tabId: string }>).map((tab) => tab.tabId)).toEqual([mine.tabId]);
    const asOperator = await callRoute(harness, 'GET', '/api/browser/agent/tabs', ROOT);
    expect(asOperator.body as unknown as unknown[]).toHaveLength(2);
  });

  it('passes an engine refusal to agents with its own reason and message', async () => {
    const response = agentErrorResponse(
      new BrowserUnavailableError({ reason: 'launch_failed', detail: 'Chromium failed to start: boom', fixCommand: null }),
    );
    expect(response.status).toBe(503);
    const body = JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as { reason: string; message: string };
    expect(body.reason).toBe('launch_failed');
    expect(body.message).toBe('Chromium failed to start: boom');
  });

  it('answers 400 bad_request for an invalid body', async () => {
    const harness = hostHarness();
    const res = await callRoute(harness, 'POST', '/api/browser/agent/act', AGENT_1, { action: 'exec' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'bad_request' });
  });

  it('answers 409 browser_policy_locked when a locked policy covers enabled', async () => {
    const harness = hostHarness();
    policy = { path: '/etc/overdeck/policy.json', organization: 'Acme IT', supportUrl: null, settings: { 'browser.agentAccess': { value: false, locked: true } } };
    const locked = await callRoute(harness, 'PUT', '/api/browser/agent-access', ROOT, { enabled: true });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ error: 'browser_policy_locked' });
    const read = await callRoute(harness, 'GET', '/api/browser/agent-access', ROOT);
    expect(read.body).toMatchObject({ enabled: false, policy: { organization: 'Acme IT', lockedAgentAccess: false } });
    const bad = await callRoute(harness, 'PUT', '/api/browser/agent-access', ROOT, { privateNetwork: 'lan' });
    expect(bad.status).toBe(400);
  });
});

describe('agent notes route (PAN-6041)', () => {
  it("returns the caller's in-scope notes and 404s another issue's tab", async () => {
    const harness = hostHarness();
    const mine = await openTab(harness, 'PAN-1');
    const other = await openTab(harness, 'PAN-2');
    await openTab(harness, 'PAN-1');
    await insertNote({
      id: `note-${mine.tabId}`,
      tabId: mine.tabId,
      kind: 'region',
      page: {
        sanitizedUrl: 'https://a.test/',
        title: 'A',
        viewportWidth: 1280,
        viewportHeight: 800,
        scrollX: 0,
        scrollY: 0,
        devicePixelRatio: 1,
        capturedAt: '2026-12-06T12:00:00.000Z',
      },
      comment: 'Wider',
      intent: 'change',
      priority: 'suggestion',
      elements: [],
      regions: [{ x: 0, y: 0, width: 10, height: 10 }],
      styleChanges: [],
      screenshot: null,
      screenshotFailed: false,
      images: [],
      createdAt: '2026-12-06T12:00:00.000Z',
    });
    const read = await callRoute(harness, 'GET', '/api/browser/agent/notes', AGENT_1);
    expect(read.status).toBe(200);
    const tabs = read.body.tabs as Array<{ tabId: string; markdown: string; notes: unknown[] }>;
    expect(tabs.map((tab) => tab.tabId)).toEqual([mine.tabId]);
    expect(tabs[0]!.notes).toHaveLength(1);
    expect(tabs[0]!.markdown.startsWith('## Design Feedback:')).toBe(true);
    const refused = await callRoute(harness, 'GET', `/api/browser/agent/notes?tabId=${other.tabId}`, AGENT_1);
    expect(refused).toMatchObject({ status: 404, body: { error: 'tab_not_found' } });
  });
});

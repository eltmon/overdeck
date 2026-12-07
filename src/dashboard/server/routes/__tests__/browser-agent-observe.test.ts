import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserAgentAccess } from '../../../../lib/config-yaml/browser.js';
import type { BrowserCallerCredential } from '../../../../lib/browser/agent-caller.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { browserSecretDir, makeBrowserAgentRouteLayer, type BrowserAgentRouteDeps } from '../browser-agent.js';
import { makeBrowserAgentObserveRouteLayer } from '../browser-agent-observe.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6043 WI-17: the observe routes share P6's caller, access gate and body decoding, and the
// claim's end runs the observation enders.

const CREDENTIAL_HEADER = 'x-test-credential';
const AGENT_1 = JSON.stringify({ kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent' });

let access: NormalizedBrowserAgentAccess = { ...DEFAULT_NORMALIZED_BROWSER.agentAccess };

function deps(): BrowserAgentRouteDeps {
  return {
    credential: (request) => {
      const raw = request.headers[CREDENTIAL_HEADER];
      return typeof raw === 'string' ? (JSON.parse(raw) as BrowserCallerCredential) : null;
    },
    trustedLocal: () => false,
    callerDeps: {
      agentState: (id) => (id === 'agent-pan-1' ? { issueId: 'PAN-1', role: 'work', workspace: '/w/feature-pan-1' } : null),
      conversation: () => null,
      projectForIssue: () => 'acme',
      overdeckTmpDir: () => '/tmp/overdeck',
    },
    access: { config: () => access, readPolicy: async () => null },
    publish: () => 0,
    deckKeyFor: async () => null,
    agentProfile: async () => 'agents',
  };
}

async function callRoute(harness: HostHarness, path: string, credential: string, body: unknown) {
  const headers = { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token', [CREDENTIAL_HEADER]: credential };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));
  const service = await harness.host();
  const routes = Layer.mergeAll(makeBrowserAgentRouteLayer(deps()), makeBrowserAgentObserveRouteLayer(deps()));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(routes), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

const openTab = (harness: HostHarness, profileId = 'agents') =>
  harness.run(
    Effect.gen(function* () {
      return yield* (yield* ServerBrowser).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId });
    }),
  );

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  access = { ...DEFAULT_NORMALIZED_BROWSER.agentAccess };
});

afterEach(async () => {
  await stopServerBrowser();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
});

describe('browserSecretDir (D-8)', () => {
  const conversationCaller = (agentId: string) =>
    ({ kind: 'agent', agentId, agentKind: 'conversation', label: 'c', scopes: [], projectKey: null, uploadRoots: [] }) as const;
  const lookup = (name: string) => (name === 'uat-6043' ? { tmuxSession: 'conv-uat-6043' } : null);

  it("is the request_secret owner folder of a conversation, with or without the conv- prefix", () => {
    const expected = join(getOverdeckHome(), 'conversations', 'conv-uat-6043', 'secrets');
    expect(browserSecretDir(conversationCaller('uat-6043'), lookup)).toBe(expected);
    expect(browserSecretDir(conversationCaller('conv-uat-6043'), lookup)).toBe(expected);
  });

  it("is the agent's own folder for an issue agent, and null for the operator", () => {
    const agent = { kind: 'agent', agentId: 'agent-pan-1', agentKind: 'agent', label: 'a', scopes: [], projectKey: null, uploadRoots: [] } as const;
    expect(browserSecretDir(agent, lookup)).toBe(join(getOverdeckHome(), 'agents', 'agent-pan-1', 'secrets'));
    expect(browserSecretDir({ kind: 'operator', label: 'Operator' }, lookup)).toBeNull();
  });
});

describe('observe route scopes', () => {
  it('reads need read:state and the rest tell', () => {
    for (const name of ['console', 'network', 'pdf']) expect(requiredScopeFor('POST', `/api/browser/agent/${name}`)).toBe('read:state');
    for (const name of ['capture', 'intercept', 'emulate', 'cookies', 'storage', 'clipboard', 'download', 'recording']) {
      expect(requiredScopeFor('POST', `/api/browser/agent/${name}`)).toBe('tell');
    }
  });
});

describe('observe routes', () => {
  it('refuses a bot token with browser_agent_only', async () => {
    const res = await callRoute(hostHarness(), '/api/browser/agent/console', JSON.stringify({ kind: 'token' }), {});
    expect(res).toMatchObject({ status: 403, body: { error: 'browser_agent_only' } });
  });

  it('refuses agents with browser_use_disabled', async () => {
    const harness = hostHarness();
    const tab = await openTab(harness);
    access = { ...access, enabled: false, enabledSet: true };
    const res = await callRoute(harness, '/api/browser/agent/emulate', AGENT_1, { tabId: tab.tabId, offline: true });
    expect(res).toMatchObject({ status: 403, body: { error: 'browser_use_disabled' } });
  });

  it('answers 400 bad_request for an invalid body', async () => {
    const harness = hostHarness();
    const tab = await openTab(harness);
    const res = await callRoute(harness, '/api/browser/agent/cookies', AGENT_1, { tabId: tab.tabId, action: 'eat' });
    expect(res).toMatchObject({ status: 400, body: { error: 'bad_request' } });
  });

  it('reads the console of the tab', async () => {
    const harness = hostHarness();
    const tab = await openTab(harness);
    const res = await callRoute(harness, '/api/browser/agent/console', AGENT_1, { tabId: tab.tabId });
    expect(res).toMatchObject({ status: 200, body: { entries: [], total: 0, truncated: false, untrusted: true } });
  });

  it('refuses cookies on a tab of another profile with browser_profile_data_denied', async () => {
    const harness = hostHarness();
    const tab = await openTab(harness, 'default');
    const service = await harness.host();
    // A person watching makes the foreign-profile tab usable at all (D-9); the data rule still refuses.
    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(
      service.attachViewer({ tabId: tab.tabId, canOperate: false, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
    );
    const res = await callRoute(harness, '/api/browser/agent/cookies', AGENT_1, { tabId: tab.tabId, action: 'get' });
    expect(res).toMatchObject({ status: 403, body: { error: 'browser_profile_data_denied' } });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it('ends the agent environment when the agent releases the tab', async () => {
    const harness = hostHarness();
    const tab = await openTab(harness);
    const emulated = await callRoute(harness, '/api/browser/agent/emulate', AGENT_1, { tabId: tab.tabId, offline: true });
    expect(emulated).toMatchObject({ status: 200, body: { environment: { offline: true } } });
    const page = harness.contexts.get('agents')!.pagesOpened.at(-1)!;
    const cdp = harness.contexts.get('agents')!.cdps.get(page)!;
    const offlineCalls = () => cdp.sent.filter((entry) => entry.method === 'Network.emulateNetworkConditions').map((entry) => (entry.params as { offline: boolean }).offline);
    expect(offlineCalls()).toEqual([true]);
    const released = await callRoute(harness, '/api/browser/agent/release', AGENT_1, { tabId: tab.tabId });
    expect(released.status).toBe(204);
    await settle();
    await vi.waitFor(() => expect(offlineCalls()).toEqual([true, false]));
  });
});

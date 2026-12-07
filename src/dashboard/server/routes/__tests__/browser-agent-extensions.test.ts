import * as NodeEvents from 'node:events';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { BrowserContext } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import type { BrowserCallerCredential } from '../../../../lib/browser/agent-caller.js';
import type { StoredExtension, StoredProfileExtension } from '../../../../lib/browser/extensions/install-store.js';
import { MANAGER_EXTENSION_ID } from '../../../../lib/browser/extensions/manager-extension.js';
import { openPartitionRuntime, type PartitionRuntimeDeps } from '../../../../lib/browser/extensions/partition-runtime.js';
import { registerExtensionRuntime } from '../../../../lib/browser/extensions/runtime-registry.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { hostHarness, settle, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { callTool, connectClient, fakeApi, resultText } from '../../../../../tests/unit/lib/mcp/harness.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { makeBrowserAgentRouteLayer, type BrowserAgentRouteDeps } from '../browser-agent.js';
import { makeBrowserAgentExtensionsRouteLayer } from '../browser-agent-extensions.js';
import { makeBrowserAgentObserveRouteLayer } from '../browser-agent-observe.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6048 WI-18: agents list and restart extensions, and never drive extension pages (D-11).

const CREDENTIAL_HEADER = 'x-test-credential';
const AGENT_1 = JSON.stringify({ kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent' });
const A = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const B = 'nngceckbapebfimnlniiiahkandclblb';

const install = (extensionId: string, name: string): StoredExtension => ({
  extensionId,
  source: 'webstore',
  sourcePath: null,
  version: '1.2',
  manifest: { name },
  installedAt: 1,
  updatedAt: 1,
});
const row = (profileId: string, extensionId: string, enabled: boolean): StoredProfileExtension => ({
  profileId,
  extensionId,
  enabled,
  pinned: false,
  granted: { permissions: [], hostPermissions: [] },
  updatedAt: 1,
});
const ROWS = [row('default', A, true), row('default', B, false), row('default', MANAGER_EXTENSION_ID, true), row('p-other', B, true)];
const store = {
  listProfileStates: async (profileId?: string) => ROWS.filter((entry) => profileId === undefined || entry.profileId === profileId),
  getInstall: async (extensionId: string) => install(extensionId, extensionId === A ? 'Alpha' : 'Other'),
  getProfileState: async (profileId: string, extensionId: string) => ROWS.find((entry) => entry.profileId === profileId && entry.extensionId === extensionId) ?? null,
};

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
    access: { config: () => ({ ...DEFAULT_NORMALIZED_BROWSER.agentAccess }), readPolicy: async () => null },
    publish: () => 0,
    deckKeyFor: async () => null,
    // The agent's own profile is `default` here, so its tabs are not foreign.
    agentProfile: async () => 'default',
  };
}

async function callRoute(harness: HostHarness, method: 'GET' | 'POST', path: string, body?: unknown) {
  const headers = { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token', [CREDENTIAL_HEADER]: AGENT_1 };
  const init: RequestInit = { method, headers, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const service = await harness.host();
  const routes = Layer.mergeAll(makeBrowserAgentRouteLayer(deps()), makeBrowserAgentObserveRouteLayer(deps()), makeBrowserAgentExtensionsRouteLayer(deps(), store));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(routes), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  const text = raw && raw.length > 0 ? new TextDecoder().decode(raw) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

async function openTab(harness: HostHarness, url: string) {
  const snapshot = await harness.run(
    Effect.gen(function* () {
      return yield* (yield* ServerBrowser).openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default' });
    }),
  );
  harness.context.pagesOpened.at(-1)!.load(url, 'Page');
  await settle();
  return snapshot.tabId;
}

/** A real partition runtime over a fake browser session, with A loaded and a spied prepare. */
async function runtimeWithSpies() {
  const sent: Array<[string, Record<string, unknown> | undefined]> = [];
  let workers: unknown[] = [];
  const manager = { url: () => `chrome-extension://${MANAGER_EXTENSION_ID}/worker.js`, evaluate: vi.fn(async () => undefined) };
  const session = {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push([method, params]);
      if (method !== 'Extensions.loadUnpacked') return {};
      const path = String(params?.path);
      if (path === '/root/manager') workers = [manager];
      return { id: path === '/root/manager' ? MANAGER_EXTENSION_ID : path.split('/').at(-1) };
    }),
    detach: async () => undefined,
  };
  const events = new NodeEvents.EventEmitter();
  const context = {
    browser: () => ({ newBrowserCDPSession: async () => session }),
    serviceWorkers: () => workers,
    waitForEvent: async () => manager,
    on: (event: string, listener: () => void) => events.on(event, listener),
    off: (event: string, listener: () => void) => events.off(event, listener),
  } as unknown as BrowserContext;
  const prepare = vi.fn(async ({ extensionId }: { extensionId: string }) => ({ directory: `/prep/${extensionId}`, extensionId, manifest: {} }));
  const runtime = await openPartitionRuntime(context, 'default', {
    store,
    decide: async () => ({ enabled: true, locked: false, message: null }),
    root: '/root',
    prepare,
    writeManager: async () => '/root/manager',
    warn: () => undefined,
    linkNativeHosts: async () => undefined,
  } as unknown as PartitionRuntimeDeps);
  return { runtime, prepare, sent };
}

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

afterEach(async () => {
  await stopServerBrowser();
});

describe('agent extension routes (PAN-6048 D-11)', () => {
  it("lists only the extensions on in the tab's profile, never the manager", async () => {
    const harness = hostHarness();
    await openTab(harness, 'https://a.test/');
    const answer = await callRoute(harness, 'GET', '/api/browser/agent/extensions');
    expect(answer).toEqual({
      status: 200,
      body: { profileId: 'default', extensions: [{ id: A, name: 'Alpha', version: '1.2', source: 'webstore', enabled: true }] },
    });
    expect(requiredScopeFor('GET', '/api/browser/agent/extensions')).toBe('read:state');
    expect(requiredScopeFor('POST', `/api/browser/agent/extensions/${A}/reload`)).toBe('tell');
  });

  it('restarts from the loaded folder without preparing or copying anything', async () => {
    const harness = hostHarness();
    const { runtime, prepare, sent } = await runtimeWithSpies();
    registerExtensionRuntime(harness.context as unknown as BrowserContext, Promise.resolve(runtime));
    await openTab(harness, 'https://a.test/');
    prepare.mockClear();
    const before = sent.length;
    expect(await callRoute(harness, 'POST', `/api/browser/agent/extensions/${A}/reload`)).toEqual({ status: 200, body: { reloaded: A } });
    expect(prepare).toHaveBeenCalledTimes(0);
    expect(sent.slice(before)).toEqual([['Extensions.loadUnpacked', { path: `/prep/${A}` }]]);
    expect((await callRoute(harness, 'POST', `/api/browser/agent/extensions/${B}/reload`)).body).toMatchObject({ error: 'extension_not_found' });
  });

  it('refuses act, snapshot, screenshot and evaluate on an extension page, and still runs teardown', async () => {
    const harness = hostHarness();
    const tabId = await openTab(harness, `chrome-extension://${A}/options.html`);
    for (const [path, body] of [
      ['/api/browser/agent/act', { tabId, action: 'click', target: { ref: 'aria-ref=e1' } }],
      ['/api/browser/agent/snapshot', { tabId }],
      ['/api/browser/agent/screenshot', { tabId }],
      ['/api/browser/agent/evaluate', { tabId, expression: '1' }],
    ] as const) {
      expect(await callRoute(harness, 'POST', path, body), path).toMatchObject({ status: 403, body: { error: 'extension_page', message: 'Agents cannot drive extension pages.' } });
    }
    // Teardown is not refused: it reaches the HAR module, which says no capture runs.
    const teardown = await callRoute(harness, 'POST', '/api/browser/agent/capture', { tabId, action: 'stop' });
    expect(teardown.body.error).not.toBe('extension_page');
    expect(String(teardown.body.message)).toContain('No capture is running on this tab');
  });
});

describe('browser_extensions MCP tool (D-11)', () => {
  it('returns the same list as the route for action=list and reaches the reload route', async () => {
    const listed = { profileId: 'default', extensions: [{ id: A, name: 'Alpha', version: '1.2', source: 'webstore', enabled: true }] };
    const api = fakeApi({
      'GET /api/browser/agent/extensions': { status: 200, json: listed },
      [`POST /api/browser/agent/extensions/${A}/reload`]: { status: 200, json: { reloaded: A } },
    });
    const client = await connectClient(api, ['read:state', 'tell'], true);
    expect(JSON.parse(resultText(await callTool(client, 'browser_extensions', { action: 'list' })))).toEqual(listed);
    expect(JSON.parse(resultText(await callTool(client, 'browser_extensions', { action: 'reload', extensionId: A })))).toEqual({ reloaded: A });
  });
});

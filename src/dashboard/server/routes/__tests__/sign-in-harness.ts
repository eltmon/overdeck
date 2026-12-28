/** What the PAN-7797 route and privacy tests share: the sign-in routes over a faked browser host. */
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Layer, Scope } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { BROWSER_AGENT_HEADER, type BrowserCallerCredential } from '../../../../lib/browser/agent-caller.js';
import type { ServerTab } from '../../../../lib/browser/host-types.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { hostHarness, settle, stopServerBrowser, type FakePage } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { type BrowserAgentRouteDeps, makeBrowserAgentRouteLayer, runtimeFor } from '../browser-agent.js';
import { makeBrowserAgentObserveRouteLayer } from '../browser-agent-observe.js';
import { makeBrowserAgentSignInRouteLayer } from '../browser-agent-sign-in.js';
import { _resetDashboardSessionTokenForTests, type DashboardCredential } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

const CREDENTIAL_HEADER = 'x-test-credential';
/** Conversation `abc` of PAN-1: its token names it without the prefix, `pan browser` with it. */
export const BY_TOKEN = { credential: { kind: 'token', agentId: 'abc', agentKind: 'conversation' } } as const;
export const BY_HEADER = { credential: { kind: 'internal-token' }, header: 'conv-abc' } as const;
export const OTHER_AGENT = { credential: { kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent' } } as const;
export const OPERATOR = { credential: { kind: 'internal-token' } } as const;

export interface Caller {
  readonly credential: { readonly kind: string; readonly [key: string]: unknown };
  readonly header?: string;
}

const credentialOf = (request: HttpServerRequest.HttpServerRequest) => {
  const raw = request.headers[CREDENTIAL_HEADER];
  return typeof raw === 'string' ? (JSON.parse(raw) as unknown) : null;
};

/** The agent's routes and the person's answer route over `host`, as HTTP calls. */
export function signInCalls(host: () => Promise<ServerBrowser['Service']>, bridge: () => string | null = () => null, extra: Partial<BrowserAgentRouteDeps> = {}) {
  const deps: BrowserAgentRouteDeps = {
    credential: (request) => credentialOf(request) as BrowserCallerCredential | null,
    trustedLocal: () => false,
    callerDeps: {
      agentState: (id) => (id === 'agent-pan-1' ? { issueId: 'PAN-1', role: 'work', workspace: '/w' } : null),
      conversation: (id) => (id === 'abc' || id === 'conv-abc' ? { name: 'abc', title: 'Slack app', issueId: 'PAN-1', projectKey: 'acme', cwd: '/w' } : null),
      projectForIssue: () => 'acme',
      overdeckTmpDir: () => '/tmp/overdeck',
    },
    access: { config: () => ({ ...DEFAULT_NORMALIZED_BROWSER.agentAccess }), readPolicy: async () => null },
    publish: () => 0,
    deckKeyFor: async () => null,
    agentProfile: async () => 'default',
    bridgeFor: bridge,
    bridges: { call: async () => ({ status: 200, body: { bridged: true } }) },
    ...extra,
  };
  const routes = Layer.mergeAll(
    makeBrowserAgentRouteLayer(deps),
    makeBrowserAgentObserveRouteLayer(deps),
    makeBrowserAgentSignInRouteLayer(deps, (request) => credentialOf(request) as DashboardCredential | null),
  );

  async function call(caller: Caller, method: 'GET' | 'POST', path: string, body: unknown = {}) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      [INTERNAL_TOKEN_HEADER]: 'test-token',
      [CREDENTIAL_HEADER]: JSON.stringify(caller.credential),
      ...(caller.header ? { [BROWSER_AGENT_HEADER]: caller.header } : {}),
    };
    const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method, headers, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }));
    const service = await host();
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(HttpRouter.toHttpEffect(routes), (app) =>
          app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
        ),
      ).pipe(Effect.provideService(ServerBrowser, service)),
    );
    const raw = (response.body as { body?: Uint8Array } | null)?.body;
    return { status: response.status, body: JSON.parse(raw && raw.length > 0 ? new TextDecoder().decode(raw) : '{}') as Record<string, unknown> };
  }

  return { call, runtime: async () => runtimeFor(await host(), deps) };
}

export function signInHarness(bridge: () => string | null = () => null, options: Parameters<typeof hostHarness>[0] = {}, extra: Partial<BrowserAgentRouteDeps> = {}) {
  const harness = hostHarness(options);
  const { call, runtime } = signInCalls(harness.host, bridge, extra);

  /** A tab of PAN-1 that shows `url`; its page has `fields.count` visible sign-in fields. */
  async function openTab(url: string | null = 'https://slack.com/signin') {
    const service = await harness.host();
    const { tabId } = await Effect.runPromise(service.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default' }));
    const page = harness.context.pagesOpened.at(-1)! as FakePage & { frames?: () => unknown[] };
    const fields = { count: 1 };
    page.frames = () => [{ locator: () => ({ count: async () => fields.count }), isDetached: () => false }];
    if (url !== null) page.load(url, 'Sign in');
    await settle();
    const tab = await Effect.runPromise(service.withLiveTab(tabId, async (live: ServerTab) => live));
    return { tabId, page, tab, fields };
  }

  /** The operator opens the tab: with no claim on it, the first viewer gets control by itself. */
  async function personOpens(tabId: string) {
    const service = await harness.host();
    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(service.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, person: true }).pipe(Scope.provide(scope)));
    await settle();
  }

  return { harness, call, openTab, personOpens, runtime };
}

export function resetSignInAuth(): void {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
}

export async function stopSignInHarness(): Promise<void> {
  await stopServerBrowser();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
}

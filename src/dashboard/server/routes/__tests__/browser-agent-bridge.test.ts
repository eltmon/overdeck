import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserCaller, BrowserCallerCredential } from '../../../../lib/browser/agent-caller.js';
import type { BridgeRequest } from '../../../../lib/browser/bridge/bridge-protocol.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../../../../lib/config-yaml/browser.js';
import { ServerBrowser } from '../../../../lib/browser/server-browser.js';
import { hostHarness, stopServerBrowser, type HostHarness } from '../../../../lib/browser/__tests__/browser-host-fakes.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { forwardToBridge, makeBrowserAgentRouteLayer, type BrowserAgentRouteDeps } from '../browser-agent.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';

// PAN-6047 WI-19 (§5.9, D-18): a linked machine forwards its agents' browser calls home.

const CREDENTIAL_HEADER = 'x-test-credential';
const AGENT = JSON.stringify({ kind: 'token', agentId: 'conv-abc', agentKind: 'conversation' });
const ROOT = JSON.stringify({ kind: 'internal-token' });

let workspace: string;
let sent: BridgeRequest[];
let bridgeFor: (caller: BrowserCaller) => string | null;

function deps(): BrowserAgentRouteDeps {
  return {
    credential: (request) => {
      const raw = request.headers[CREDENTIAL_HEADER];
      return typeof raw === 'string' ? (JSON.parse(raw) as BrowserCallerCredential) : null;
    },
    trustedLocal: () => false,
    callerDeps: {
      agentState: () => null,
      conversation: (name) => (name === 'conv-flywheel' ? { name, title: 'Flywheel', issueId: null, projectKey: 'acme', cwd: workspace } : name === 'abc' || name === 'conv-abc' ? { name: 'abc', title: 'Fix login', issueId: 'PAN-1', projectKey: 'acme', cwd: workspace } : null),
      projectForIssue: () => 'acme',
      overdeckTmpDir: () => join(workspace, 'tmp'),
    },
    access: { config: () => DEFAULT_NORMALIZED_BROWSER.agentAccess, readPolicy: async () => null },
    publish: () => 0,
    deckKeyFor: async () => null,
    agentProfile: async () => 'agents',
    bridgeFor: (caller) => bridgeFor(caller),
    bridges: {
      call: async (_environmentId, request) => {
        sent.push(request);
        return { status: 200, body: { bridged: true, path: request.path } };
      },
    },
  };
}

async function callRoute(harness: HostHarness, path: string, credential: string, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token', [CREDENTIAL_HEADER]: credential };
  const init: RequestInit = body === undefined ? { method: 'GET', headers } : { method: 'POST', headers, body: JSON.stringify(body) };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const service = await harness.host();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(makeBrowserAgentRouteLayer(deps())), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provideService(ServerBrowser, service)),
      ),
    ).pipe(Effect.provideService(ServerBrowser, service)),
  );
  const raw = response.body as { body?: Uint8Array } | null;
  const text = raw?.body && raw.body.length > 0 ? new TextDecoder().decode(raw.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
  workspace = mkdtempSync(join(tmpdir(), 'pan-6047-bridge-'));
  sent = [];
  bridgeFor = (caller) => (caller.kind === 'agent' ? 'env-home' : null);
});

afterEach(async () => {
  await stopServerBrowser();
  rmSync(workspace, { recursive: true, force: true });
});

describe('agent browser routes over the bridge (PAN-6047)', () => {
  it("sends an agent's act down the bridge and answers the bridged status and body", async () => {
    const answer = await callRoute(hostHarness(), '/api/browser/agent/act', AGENT, { action: 'click', target: { ref: 'e1' } });
    expect(answer).toEqual({ status: 200, body: { bridged: true, path: '/api/browser/agent/act' } });
    expect(sent[0]).toMatchObject({
      method: 'POST',
      path: '/api/browser/agent/act',
      body: { action: 'click' },
      caller: { agentId: 'conv-abc', conversation: 'abc', issueId: 'PAN-1', label: 'Fix login' },
      uploads: [],
    });
  });

  it('never forwards the operator, and runs a call locally when no bridge applies', async () => {
    const harness = hostHarness();
    const operator = await callRoute(harness, '/api/browser/agent/tabs', ROOT);
    expect(operator.status).toBe(200);
    expect(sent).toEqual([]);
    bridgeFor = () => null;
    expect((await callRoute(harness, '/api/browser/agent/tabs', AGENT)).status).toBe(200);
    expect(sent).toEqual([]);
  });

  it('names conv-flywheel by its stored name (PAN-6885)', async () => {
    const flywheel = JSON.stringify({ kind: 'token', agentId: 'conv-flywheel', agentKind: 'conversation' });
    const answer = await callRoute(hostHarness(), '/api/browser/agent/act', flywheel, { action: 'click' });
    expect(answer.status).toBe(200);
    expect(sent[0]).toMatchObject({ caller: { agentId: 'conv-flywheel', conversation: 'conv-flywheel', issueId: null } });
  });

  it('sends upload files as bytes with blanked paths, and refuses a path outside the roots locally', async () => {
    const file = join(workspace, 'shot.png');
    writeFileSync(file, 'PNGDATA');
    const answer = await callRoute(hostHarness(), '/api/browser/agent/act', AGENT, { action: 'upload', paths: [file] });
    expect(answer.status).toBe(200);
    expect(sent[0]).toMatchObject({ body: { action: 'upload', paths: [] }, uploads: [{ index: 0, name: 'shot.png', base64: Buffer.from('PNGDATA').toString('base64') }] });
    const outside = await callRoute(hostHarness(), '/api/browser/agent/act', AGENT, { action: 'upload', paths: ['/etc/hostname'] });
    expect(outside).toMatchObject({ status: 403, body: { error: 'browser_upload_path_denied' } });
    expect(sent).toHaveLength(1);
  });

  it('answers 501 browser_bridge_unsupported for a path outside the allow-list', async () => {
    const caller = { kind: 'agent', agentId: 'conv-abc', agentKind: 'conversation', label: 'x', scopes: [], projectKey: null, uploadRoots: [] } as const;
    const call = vi.fn();
    const answer = await forwardToBridge('env-home', { method: 'POST', path: '/api/browser/agent/download', query: new URLSearchParams(), body: {} }, caller, { ...deps(), bridges: { call } });
    expect(answer).toMatchObject({ status: 501, body: { error: 'browser_bridge_unsupported', message: 'This browser command does not work for agents on a linked machine yet.' } });
    expect(call).not.toHaveBeenCalled();
  });
});

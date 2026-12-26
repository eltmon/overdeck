import { BrowserDevServerList, type BrowserStopDevServerError, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Schema } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it } from 'vitest';

import type { BrowserCallerCredential } from '../../../../lib/browser/agent-caller.js';
import { DevServers, PORT_DISCOVERY_OFF_MESSAGE, type DevServersDeps } from '../../../../lib/browser/dev-servers/dev-servers.js';
import { DevServerStopError } from '../../../../lib/browser/dev-servers/stop-server.js';
import type { ListeningSocket } from '../../../../lib/browser/dev-servers/listeners.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { readPlatformConfig } from '../../../../lib/platform-lifecycle.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { devServerRefusedPorts, makeBrowserDevServersRouteLayer, type BrowserDevServersRouteDeps } from '../browser-dev-servers.js';

// PAN-6047 WI-3: GET /api/browser/dev-servers — caller rules, discovery off, refused ports.

const CREDENTIAL_HEADER = 'x-test-credential';
const AGENT_1 = JSON.stringify({ kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent' });
const ROOT = JSON.stringify({ kind: 'internal-token' });
const DEVICE = JSON.stringify({ kind: 'device' });

const PAN_1: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
const PAN_2: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-2' };

let discovery = true;
let sockets: ListeningSocket[] = [];
let owners: Record<number, ReadonlyArray<BrowserTabOwner>> = {};
let stopCalls: Array<{ pid: number; port: number }> = [];
let stopFailure: BrowserStopDevServerError | null = null;
let linked: DevServersDeps['linked'];
let linkedStops: Array<{ environmentId: string; pid: number; port: number }> = [];

function deps(): BrowserDevServersRouteDeps {
  const service = new DevServers({
    collect: async () => ({ supported: true, sockets }),
    attributionInputs: async () => ({ projectRoots: [], conversations: [], agentIssue: () => null }),
    attribute: async (pid) => owners[pid] ?? null,
    webProbe: { isWeb: async () => true },
    configuredPorts: async (owner) => (owner.kind === 'issue' && owner.issueId === 'PAN-1' ? [{ port: 8090, label: 'api' }] : []),
    refusedPorts: devServerRefusedPorts,
    portDiscovery: () => discovery,
    ...(linked ? { linked } : {}),
  });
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
    devServers: () => service,
    stop: async (input) => {
      stopCalls.push(input);
      if (stopFailure !== null) throw new DevServerStopError(stopFailure);
    },
    stopLinked: async (environmentId, input) => {
      linkedStops.push({ environmentId, ...input });
      if (environmentId === 'env-offline') throw new Error('machine-offline');
      return { status: 204, json: null };
    },
  };
}

async function callRoute(path: string, credential: string | null, body?: unknown) {
  const headers: Record<string, string> = { [INTERNAL_TOKEN_HEADER]: 'test-token', 'Content-Type': 'application/json' };
  if (credential !== null) headers[CREDENTIAL_HEADER] = credential;
  const init: RequestInit = body === undefined ? { method: 'GET', headers } : { method: 'POST', headers, body: JSON.stringify(body) };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(makeBrowserDevServersRouteLayer(deps())), (app) =>
        app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body && responseBody.body.length > 0 ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

const decodeList = Schema.decodeUnknownSync(BrowserDevServerList);

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  discovery = true;
  sockets = [
    { host: '127.0.0.1', port: 5173, pid: 200, processName: 'vite' },
    { host: '127.0.0.1', port: 5174, pid: 300, processName: 'vite' },
  ];
  owners = { 200: [PAN_1], 300: [PAN_2] };
  stopCalls = [];
  stopFailure = null;
  linkedStops = [];
  linked = undefined;
});

describe('GET /api/browser/dev-servers', () => {
  it('is a read:state route', () => {
    expect(requiredScopeFor('GET', '/api/browser/dev-servers')).toBe('read:state');
  });

  it('lists an issue for the operator as a BrowserDevServerList', async () => {
    const response = await callRoute('/api/browser/dev-servers?issue=PAN-1', ROOT);
    expect(response.status).toBe(200);
    const list = decodeList(response.body);
    expect(list.discovery).toBe('on');
    expect(list.servers.map(({ port, status, source }) => ({ port, status, source }))).toEqual([
      { port: 5173, status: 'running', source: 'discovered' },
      { port: 8090, status: 'stopped', source: 'configured' },
    ]);
  });

  it('lists every server for the operator with all=1 or no filter', async () => {
    for (const path of ['/api/browser/dev-servers?all=1', '/api/browser/dev-servers']) {
      const list = decodeList((await callRoute(path, ROOT)).body);
      expect(list.servers.map((server) => server.port)).toEqual([5173, 5174]);
    }
  });

  it('lists an agent its own issue and refuses another issue and all=1 with 403 browser_no_scope', async () => {
    expect(decodeList((await callRoute('/api/browser/dev-servers', AGENT_1)).body).servers.map((server) => server.port)).toEqual([
      5173, 8090,
    ]);
    expect(await callRoute('/api/browser/dev-servers?issue=PAN-2', AGENT_1)).toMatchObject({
      status: 403,
      body: { error: 'browser_no_scope' },
    });
    expect(await callRoute('/api/browser/dev-servers?all=1', AGENT_1)).toMatchObject({
      status: 403,
      body: { error: 'browser_no_scope' },
    });
  });

  it('answers a paired phone like the operator, every server included (PAN-6051 D-1)', async () => {
    const phone = JSON.stringify({ kind: 'phone' });
    expect(decodeList((await callRoute('/api/browser/dev-servers?issue=PAN-1', phone)).body).servers.map((server) => server.port)).toEqual([
      5173, 8090,
    ]);
    expect(decodeList((await callRoute('/api/browser/dev-servers?all=1', phone)).body).servers.map((server) => server.port)).toEqual([
      5173, 5174,
    ]);
  });

  describe('?issues= (PAN-7369)', () => {
    const LAPTOP = { environmentId: 'env-lap', label: 'laptop' };

    it('lists for the operator the rows of one request per issue, and each unreachable machine once', async () => {
      const single = [];
      for (const issue of ['PAN-1', 'PAN-2']) single.push(...decodeList((await callRoute(`/api/browser/dev-servers?issue=${issue}`, ROOT)).body).servers);
      const list = decodeList((await callRoute('/api/browser/dev-servers?issues=pan-1,PAN-2,PAN-1', ROOT)).body);
      expect(list.servers).toEqual(single);
      expect(list.servers.map(({ port, status, source, owner }) => [port, status, source, owner])).toEqual([
        [5173, 'running', 'discovered', PAN_1],
        [8090, 'stopped', 'configured', PAN_1],
        [5174, 'running', 'discovered', PAN_2],
      ]);
      expect(list.unreachable).toEqual([]);

      linked = {
        machinesFor: (owner) => [
          { ...LAPTOP, query: 'x' },
          ...(owner.kind === 'issue' && owner.issueId === 'PAN-2' ? [{ environmentId: 'env-desk', label: 'desk', query: 'y' }] : []),
        ],
        fetch: async (environmentId) => {
          if (environmentId === 'env-lap') throw new Error('offline');
          return { servers: [{ label: 'docs', url: 'http://localhost:3000/', port: 3000, status: 'running', source: 'discovered', owner: PAN_2, machine: null, pid: 9, processName: 'node', stoppable: true }], discovery: 'on', unreachable: [] };
        },
      };
      const withMachines = decodeList((await callRoute('/api/browser/dev-servers?issues=PAN-1,PAN-2', ROOT)).body);
      expect(withMachines.servers.map(({ port, machine }) => [port, machine?.label ?? null])).toEqual([[5173, null], [8090, null], [5174, null], [3000, 'desk']]);
      expect(withMachines.unreachable).toEqual([LAPTOP]);
    });

    it('is for the operator only', async () => {
      expect(await callRoute('/api/browser/dev-servers?issues=PAN-1', AGENT_1)).toMatchObject({ status: 403, body: { error: 'browser_no_scope' } });
    });

    it.each([
      ['an empty list', 'issues='],
      ['over 10 issues', `issues=${Array.from({ length: 11 }, (_, i) => `PAN-${i + 1}`).join(',')}`],
      ['a bad id', 'issues=PAN-1,../etc'],
      ['a missing id', 'issues=PAN-1,,PAN-2'],
      ['another filter beside it', 'issues=PAN-1&issue=PAN-2'],
      ['all beside it', 'issues=PAN-1&all=1'],
    ])('answers 400 for %s', async (_label, query) => {
      expect(await callRoute(`/api/browser/dev-servers?${query}`, ROOT)).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    });
  });

  it('refuses other credentials with browser_agent_only and two filters with 400', async () => {
    expect(await callRoute('/api/browser/dev-servers?issue=PAN-1', DEVICE)).toMatchObject({
      status: 403,
      body: { error: 'browser_agent_only' },
    });
    expect(await callRoute('/api/browser/dev-servers?issue=PAN-1&conversation=foo', ROOT)).toMatchObject({
      status: 400,
      body: { error: 'bad_request' },
    });
  });

  it('answers discovery off with no rows and the Settings → Browser → Network message', async () => {
    discovery = false;
    const list = decodeList((await callRoute('/api/browser/dev-servers?issue=PAN-1', ROOT)).body);
    expect(list).toEqual({ servers: [], discovery: 'off', message: PORT_DISCOVERY_OFF_MESSAGE, unreachable: [] });
    expect(list.message).toContain('Settings → Browser → Network');
  });

  it('never lists a listener on the dashboard API port', async () => {
    const apiPort = readPlatformConfig().dashboardApiPort;
    sockets = [{ host: '127.0.0.1', port: apiPort, pid: 200, processName: 'node' }, ...sockets];
    const list = decodeList((await callRoute('/api/browser/dev-servers?all=1', ROOT)).body);
    expect(list.servers.map((server) => server.port)).not.toContain(apiPort);
    expect(list.servers.map((server) => server.port)).toEqual([5173, 5174]);
  });
});

describe('POST /api/browser/dev-servers/stop', () => {
  it('is an admin route', () => {
    expect(requiredScopeFor('POST', '/api/browser/dev-servers/stop')).toBe('admin');
  });

  it('answers 204 after the stop', async () => {
    expect((await callRoute('/api/browser/dev-servers/stop', ROOT, { pid: 200, port: 5173 })).status).toBe(204);
    expect(stopCalls).toEqual([{ pid: 200, port: 5173 }]);
  });

  it.each([
    ['not-found', 404],
    ['shared-group', 409],
    ['unsupported', 501],
    ['signal-failed', 502],
  ] as const)('maps %s to %i', async (failure, status) => {
    stopFailure = failure;
    expect(await callRoute('/api/browser/dev-servers/stop', ROOT, { pid: 200, port: 5173 })).toMatchObject({
      status,
      body: { error: failure },
    });
  });

  it('refuses a bad body with 400', async () => {
    expect(await callRoute('/api/browser/dev-servers/stop', ROOT, { pid: 0, port: 5173 })).toMatchObject({
      status: 400,
      body: { error: 'bad_request' },
    });
    expect(stopCalls).toEqual([]);
  });

  it('forwards a stop with environmentId to that machine, and answers 503 when it cannot be reached (PAN-6047 WI-17)', async () => {
    expect((await callRoute('/api/browser/dev-servers/stop', ROOT, { pid: 77, port: 3000, environmentId: 'env-fly' })).status).toBe(204);
    expect(linkedStops).toEqual([{ environmentId: 'env-fly', pid: 77, port: 3000 }]);
    expect(stopCalls).toEqual([]);
    expect(await callRoute('/api/browser/dev-servers/stop', ROOT, { pid: 77, port: 3000, environmentId: 'env-offline' })).toMatchObject({
      status: 503,
      body: { error: 'machine-offline' },
    });
  });
});

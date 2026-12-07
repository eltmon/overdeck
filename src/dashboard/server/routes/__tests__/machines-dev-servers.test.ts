import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MACHINE_TOKEN_SCOPES } from '../../../../lib/access-tokens.js';
import { DevServers } from '../../../../lib/browser/dev-servers/dev-servers.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { makeMachinesDevServersRouteLayer } from '../machines-dev-servers.js';

// PAN-6047 WI-17: the machine door for dev servers.

let credential: DashboardCredential | null = null;
const stop = vi.fn(async () => undefined);

const machine = (access: 'operator' | 'agent-fenced' = 'operator'): DashboardCredential => ({
  kind: 'machine',
  tokenId: 't',
  environmentId: 'env-home',
  scopes: MACHINE_TOKEN_SCOPES('operator'),
  actor: 'operator',
  access,
});

const service = new DevServers({
  collect: async () => ({ supported: true, sockets: [{ host: '127.0.0.1', port: 3000, pid: 77, processName: 'node' }] }),
  attributionInputs: async () => ({ projectRoots: [], conversations: [], agentIssue: () => null }),
  attribute: async () => [{ kind: 'issue', issueId: 'PAN-1' }],
  webProbe: { isWeb: async () => true },
  configuredPorts: async () => [],
  refusedPorts: async () => new Set(),
  portDiscovery: () => true,
  linked: { machinesFor: () => [{ environmentId: 'env-other', label: 'other', query: 'issue=PAN-1' }], fetch: async () => { throw new Error('never asked'); } },
});

/**
 * `asLink` sends the headers `linkFetch` sends (a bearer and the link actor, no internal token and
 * no CSRF token), so a browser mutation guard on the route would refuse it.
 */
async function call(method: string, path: string, body?: unknown, asLink = false) {
  const headers: Record<string, string> = asLink
    ? { 'Content-Type': 'application/json', authorization: 'Bearer odk_test', 'x-overdeck-link-actor': 'operator' }
    : { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token' };
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const layer = makeMachinesDevServersRouteLayer({ credential: () => credential, devServers: () => service, stop });
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)))),
  );
  const raw = response.body as { body?: Uint8Array } | null;
  const text = raw?.body && raw.body.length > 0 ? new TextDecoder().decode(raw.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(() => {
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  _resetInternalTokenCacheForTests();
  credential = null;
  stop.mockClear();
});

describe('/api/machines/dev-servers', () => {
  it('has its scopes', () => {
    expect(requiredScopeFor('GET', '/api/machines/dev-servers')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/machines/dev-servers/stop')).toBe('operate');
  });

  it('refuses a non-machine credential with 403 machine-only', async () => {
    credential = { kind: 'internal-token' } as DashboardCredential;
    expect(await call('GET', '/api/machines/dev-servers?issue=PAN-1')).toMatchObject({ status: 403, body: { code: 'machine-only' } });
    expect(await call('POST', '/api/machines/dev-servers/stop', { pid: 77, port: 3000 })).toMatchObject({ status: 403, body: { code: 'machine-only' } });
    expect(stop).not.toHaveBeenCalled();
  });

  it("answers a machine with this machine's rows only", async () => {
    credential = machine();
    const listed = await call('GET', '/api/machines/dev-servers?issue=pan-1');
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ discovery: 'on', unreachable: [], servers: [{ port: 3000, machine: null, pid: 77 }] });
  });

  it('stops for an operator-level link, as linkFetch sends it (no CSRF token), and refuses an agent-fenced one', async () => {
    credential = machine();
    expect((await call('POST', '/api/machines/dev-servers/stop', { pid: 77, port: 3000 }, true)).status).toBe(204);
    expect(stop).toHaveBeenCalledWith({ pid: 77, port: 3000 });
    expect((await call('POST', '/api/machines/dev-servers/stop', { pid: 0 }, true)).status).toBe(400);
    credential = machine('agent-fenced');
    expect(await call('POST', '/api/machines/dev-servers/stop', { pid: 77, port: 3000 }, true)).toMatchObject({ status: 403, body: { code: 'machine-access-insufficient' } });
  });
});

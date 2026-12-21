import { describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { isolatedAgentFence, ISOLATED_FENCED, type IsolatedFenceDeps } from '../../isolated-agent-fence.js';
import { requiredScopeFor } from '../../route-scopes.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { createTicketWorkRouteLayer, type TicketWorkRouteDeps } from '../tickets.js';
import type { TicketWorkResult } from '../../../../lib/tickets/ticket-work-search.js';

const CREDENTIAL_HEADER = 'x-test-credential';

const operator: DashboardCredential = { kind: 'internal-token' };
function token(agentId: string, agentKind: 'agent' | 'conversation', role?: string): DashboardCredential {
  return { kind: 'token', tokenId: 't1', scopes: ['read:state'], agentId, agentKind, ...(role ? { role } : {}) };
}

const fakeResult: TicketWorkResult = {
  key: 'ABC-123',
  home: { projectKey: 'widgets' },
  commitMessageScope: 'candidate-prs',
  projects: [],
};

function fakeDeps(overrides: Partial<TicketWorkRouteDeps> = {}): TicketWorkRouteDeps & { findWork: ReturnType<typeof vi.fn> } {
  const deps: TicketWorkRouteDeps = {
    credential: (request) => {
      const raw = request.headers[CREDENTIAL_HEADER];
      return typeof raw === 'string' ? (JSON.parse(raw) as DashboardCredential) : null;
    },
    findWork: vi.fn(async () => fakeResult),
    ...overrides,
  };
  return deps as TicketWorkRouteDeps & { findWork: ReturnType<typeof vi.fn> };
}

async function call(deps: TicketWorkRouteDeps, path: string, credential: DashboardCredential | null) {
  const headers: Record<string, string> = {};
  if (credential) headers[CREDENTIAL_HEADER] = JSON.stringify(credential);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method: 'GET', headers }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(createTicketWorkRouteLayer(deps)), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

describe('GET /api/tickets/:key/work (PAN-6984)', () => {
  it('returns 200 with the injected findWork result, uppercasing the key first', async () => {
    const deps = fakeDeps();

    const result = await call(deps, '/api/tickets/abc-123/work', operator);

    expect(result.status).toBe(200);
    expect(result.body).toEqual(fakeResult);
    expect(deps.findWork).toHaveBeenCalledWith('ABC-123');
  });

  it('returns 400 for a malformed key and never calls findWork', async () => {
    const deps = fakeDeps();

    for (const key of ['ABC', '123', 'ABC-12a', 'F29698']) {
      const result = await call(deps, `/api/tickets/${key}/work`, operator);
      expect(result).toEqual({ status: 400, body: { error: 'Invalid ticket key' } });
    }
    expect(deps.findWork).not.toHaveBeenCalled();
  });

  it('refuses an isolated agent token with 403 and never calls findWork', async () => {
    const deps = fakeDeps();
    const isolated = token('agent-1', 'agent', 'work');

    const result = await call(deps, '/api/tickets/ABC-123/work', isolated);

    expect(result).toEqual({ status: 403, body: { error: 'an isolated agent cannot search ticket work' } });
    expect(deps.findWork).not.toHaveBeenCalled();
  });

  it('requires read:state, and isolatedAgentFence fences the route for an isolated token while isolation is on', () => {
    expect(requiredScopeFor('GET', '/api/tickets/ABC-123/work')).toBe('read:state');

    const isolated = token('agent-1', 'agent', 'work');
    const fenceDeps: IsolatedFenceDeps = {
      agent: (id) => (id === 'agent-1' ? { issueId: 'ABC-123', parentId: null } : null),
      conversation: () => null,
      isolationEnabled: () => true,
    };
    expect(isolatedAgentFence(isolated, 'GET', '/api/tickets/ABC-123/work', fenceDeps)).toBe(ISOLATED_FENCED);
  });
});

/** PAN-7680: who may check a project now, and what the routes answer. The credential and the services are fakes. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../dashboard-auth.js';

const fakes = vi.hoisted(() => ({ credential: null as unknown, refreshProject: vi.fn(), readProjectFreshness: vi.fn() }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dashboard-auth.js')>(),
  resolveRequestCredential: () => fakes.credential,
}));
vi.mock('../../services/project-refresh.js', () => ({ refreshProject: fakes.refreshProject }));
vi.mock('../../services/project-freshness.js', () => ({ readProjectFreshness: fakes.readProjectFreshness }));

import { requiredScopeFor } from '../../route-scopes.js';
import { projectFreshnessRouteLayer } from '../project-freshness.js';

const PEOPLE = [{ kind: 'root-session' }, { kind: 'device', deviceId: 'd1', scopes: ['approve'] }, { kind: 'phone', tokenId: 'p1', clientId: 'c', phoneKey: 'k', scopes: ['approve'] }] as DashboardCredential[];
const OTHERS = [
  null,
  { kind: 'internal-token' },
  { kind: 'token', tokenId: 't1', scopes: ['approve'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
  { kind: 'token', tokenId: 't2', scopes: ['approve'], agentId: 'conv-lead', agentKind: 'conversation' },
  { kind: 'machine', tokenId: 'm1', environmentId: 'e', scopes: ['approve'], actor: 'operator', access: 'operator' },
  { kind: 'machine', tokenId: 'm2', environmentId: 'e', scopes: ['approve'], actor: 'agent', access: 'operator' },
] as unknown as (DashboardCredential | null)[];

async function call(method: 'GET' | 'POST', path: string, body?: string, origin = 'http://localhost:3011') {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { Origin: origin, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(projectFreshnessRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as unknown };
}
const REFRESH = '/api/registered-projects/refresh';
const ANSWER = { project: { key: 'alpha' }, refreshed: true };

beforeEach(() => {
  fakes.credential = PEOPLE[0];
  fakes.refreshProject.mockReset().mockImplementation(async (key: string) => (key === 'alpha' ? ANSWER : null));
  fakes.readProjectFreshness.mockReset().mockImplementation(async (asOf: number) => ({ asOf, projects: [] }));
});

describe('the refresh route', () => {
  it('refreshes for a dashboard session, a paired device and a paired phone', async () => {
    for (const credential of PEOPLE) {
      fakes.credential = credential;
      expect(await call('POST', REFRESH, '{"key":"alpha"}'), credential.kind).toEqual({ status: 200, body: ANSWER });
    }
  });

  it('answers 403 to an agent, a conversation and a linked machine, and asks nothing', async () => {
    for (const credential of OTHERS) {
      fakes.credential = credential;
      expect(await call('POST', REFRESH, '{"key":"alpha"}'), JSON.stringify(credential)).toEqual({ status: 403, body: { error: 'Only a person can do this' } });
    }
    fakes.credential = PEOPLE[0];
    expect((await call('POST', REFRESH, '{"key":"alpha"}', 'https://evil.example')).status).toBe(403);
    expect(fakes.refreshProject).not.toHaveBeenCalled();
  });

  it('answers 404 for a key that is not registered and 400 without one', async () => {
    expect(await call('POST', REFRESH, '{"key":"gone"}')).toEqual({ status: 404, body: { error: 'Project not found' } });
    expect((await call('POST', REFRESH, 'not json')).status).toBe(400);
  });

  it('asks for the scope approve, and reading for read:state', () => {
    expect(requiredScopeFor('POST', REFRESH)).toBe('approve');
    expect(requiredScopeFor('GET', '/api/registered-projects/freshness')).toBe('read:state');
  });
});

describe('the freshness route', () => {
  it('answers the ages by the clock of the server', async () => {
    const before = Date.now();
    const { status, body } = await call('GET', '/api/registered-projects/freshness');
    expect(status).toBe(200);
    expect((body as { asOf: number }).asOf).toBeGreaterThanOrEqual(before);
  });
});

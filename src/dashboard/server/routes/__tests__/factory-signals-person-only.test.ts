/** PAN-7924: the six customer feedback POSTs answer only a person; real requests through the route layer, a fake service. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PHONE_TOKEN_SCOPES } from '../../../../lib/access-tokens.js';
import { AGENT_TOKEN_SCOPES } from '../../../../lib/mcp/agent-token.js';
import type { DashboardCredential } from '../dashboard-auth.js';

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));

const service = vi.hoisted(() => ({
  importFeedback: vi.fn(), submitManualFeedback: vi.fn(), purgeSource: vi.fn(), splitProposal: vi.fn(), dismissProposal: vi.fn(), proposeIssue: vi.fn(),
}));
vi.mock('../../services/factory-signals.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/factory-signals.js')>(),
  ...service,
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/projects.js')>(),
  getProjectSync: () => ({ name: 'Demo', path: '/demo' }),
}));

const { factorySignalsRouteLayer } = await import('../factory-signals.js');

const ID = '0b0c3c3e-4a5b-4c6d-8e7f-001122334455';
const BASE = '/api/projects/demo/feedback';
const POSTS = [
  [`${BASE}/import`, { sourceId: 's', externalIds: ['a'] }, service.importFeedback],
  [`${BASE}/manual`, { text: 'Too slow', consent: true }, service.submitManualFeedback],
  [`${BASE}/sources/s/purge`, {}, service.purgeSource],
  [`${BASE}/proposals/${ID}/split`, { itemIds: [ID] }, service.splitProposal],
  [`${BASE}/proposals/${ID}/dismiss`, {}, service.dismissProposal],
  [`${BASE}/proposals/${ID}/approve`, {}, service.proposeIssue],
] as const;

const agentTokens = Object.entries(AGENT_TOKEN_SCOPES).map(([role, scopes]): DashboardCredential => ({
  kind: 'token', tokenId: 't', scopes, agentId: `agent-${role}`, agentKind: role === 'conversation' ? 'conversation' : 'agent', role,
} as unknown as DashboardCredential));
const OTHERS = [...agentTokens, { kind: 'internal-token' } as DashboardCredential];
const PEOPLE = [
  { kind: 'root-session' },
  { kind: 'device', deviceId: 'd1', scopes: ['approve'] },
  { kind: 'phone', tokenId: 'p1', scopes: PHONE_TOKEN_SCOPES },
] as unknown as DashboardCredential[];
const nameOf = (credential: DashboardCredential): string => ('role' in credential ? `the agent role ${String(credential.role)}` : credential.kind);

async function post(path: string, body: unknown) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(factorySignalsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(payload.body)) as Record<string, unknown> };
}

beforeEach(() => {
  for (const call of Object.values(service)) call.mockReset().mockResolvedValue({ status: 'ok' });
});

describe('who may write customer feedback', () => {
  it('covers the role that holds approve', () => {
    expect(AGENT_TOKEN_SCOPES.conversation).toContain('approve');
  });

  it.each(OTHERS.map((credential) => [nameOf(credential), credential] as const))('refuses %s and calls no service', async (_name, credential) => {
    auth.credential = credential;
    for (const [path, body, call] of POSTS) {
      expect(await post(path, body), path).toMatchObject({ status: 403, body: { error: 'person-only' } });
      expect(call, path).not.toHaveBeenCalled();
    }
  });

  it.each(PEOPLE.map((credential) => [credential.kind, credential] as const))('passes a %s on to the service', async (_name, credential) => {
    auth.credential = credential;
    for (const [path, body, call] of POSTS) {
      expect(await post(path, body), path).toMatchObject({ status: 200 });
      expect(call, path).toHaveBeenCalledTimes(1);
    }
  });
});

/**
 * PAN-6985: PATCH /api/conversations/:name/issue — the issue-link route.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { DashboardCredential } from '../dashboard-auth.js';

const TEST_HOME = join(tmpdir(), `pan-6985-issue-link-route-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;
process.env.HOME = TEST_HOME;
mkdirSync(TEST_HOME, { recursive: true });

vi.mock('../../services/dashboard-poll-snapshots.js', () => ({
  getConversationLedgerCostsSnapshot: vi.fn(async () => []),
}));
vi.mock('../../../../lib/overdeck/conversation-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversation-liveness.js')>()),
  listLiveConversationSessions: vi.fn(async () => new Set<string>()),
  conversationHarnessAlive: vi.fn(async () => false),
}));

const { createConversationIssueLinkRouteLayer } = await import('../conversation-issue-link.js');
const { createConversation, getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { getEnrichedConversationList } = await import('../../../../lib/overdeck/conversation-list.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');

function decode(response: { body: unknown }): unknown {
  const payload = response.body as { body: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return text ? JSON.parse(text) : null;
}

async function request(path: string, body: unknown, credential: DashboardCredential | null) {
  const layer = createConversationIssueLinkRouteLayer({ credential: () => credential });
  const req = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, {
      method: 'PATCH',
      headers: { Origin: 'http://localhost:3011', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req),
      ),
    ),
  );
}

beforeEach(() => { closeOverdeckDatabase(); });
afterEach(() => { closeOverdeckDatabase(); });
afterAll(() => {
  delete process.env.OVERDECK_HOME;
  delete process.env.HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const operatorCredential: DashboardCredential = { kind: 'root-session' };
const conversationTokenCredential: DashboardCredential = {
  kind: 'token',
  tokenId: 't-conv',
  scopes: ['operate'],
  agentId: 'conv-1',
  agentKind: 'conversation',
  role: 'conversation',
};
const isolatedAgentCredential: DashboardCredential = {
  kind: 'token',
  tokenId: 't-agent',
  scopes: ['operate'],
  agentId: 'agent-pan-1',
  agentKind: 'agent',
  role: 'work',
};

function seed(name: string, extra: Record<string, unknown> = {}) {
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, claudeSessionId: `${name}-session`, harness: 'pi', model: 'glm-5.2', ...extra });
}

describe('PATCH /api/conversations/:name/issue', () => {
  it('a link sets issueId on the listed row; null clears it', async () => {
    seed('conv-route-a');
    const linked = await request('/api/conversations/conv-route-a/issue', { issueId: 'PAN-9' }, operatorCredential);
    expect(linked.status).toBe(200);

    const listed = (await getEnrichedConversationList(500, 0)) as Array<{ name: string; issueId: string | null }>;
    expect(listed.find((c) => c.name === 'conv-route-a')?.issueId).toBe('PAN-9');

    const cleared = await request('/api/conversations/conv-route-a/issue', { issueId: null }, operatorCredential);
    expect(cleared.status).toBe(200);
    const after = (await getEnrichedConversationList(500, 0)) as Array<{ name: string; issueId: string | null }>;
    expect(after.find((c) => c.name === 'conv-route-a')?.issueId).toBeNull();
  });

  it('a vault copy, a lane row and an agent- row answer 409', async () => {
    seed('conv-route-vault');
    getOverdeckDatabase().prepare("UPDATE conversations SET origin = 'vault' WHERE name = 'conv-route-vault'").run();
    expect((await request('/api/conversations/conv-route-vault/issue', { issueId: 'PAN-1' }, operatorCredential)).status).toBe(409);

    seed('conv-route-root');
    seed('conv-route-lane', { parentName: 'conv-route-root', lane: { run: 'r', key: 'b', role: 'builder' } });
    expect((await request('/api/conversations/conv-route-lane/issue', { issueId: 'PAN-1' }, operatorCredential)).status).toBe(409);

    seed('agent-pan-1');
    expect((await request('/api/conversations/agent-pan-1/issue', { issueId: 'PAN-1' }, operatorCredential)).status).toBe(409);
  });

  it('a malformed key answers 400', async () => {
    seed('conv-route-bad');
    const result = await request('/api/conversations/conv-route-bad/issue', { issueId: 'bad key' }, operatorCredential);
    expect(result.status).toBe(400);
    expect(decode(result)).toEqual({ error: 'Invalid ticket key: bad key' });
  });

  it('an isolated agent token answers 403 with code agent-token, and the row is unchanged', async () => {
    seed('conv-route-isolated');
    const result = await request('/api/conversations/conv-route-isolated/issue', { issueId: 'PAN-1' }, isolatedAgentCredential);
    expect(result.status).toBe(403);
    expect(decode(result)).toMatchObject({ code: 'agent-token' });
    expect(getConversationByName('conv-route-isolated')?.issueId).toBeNull();
  });

  it('an operator conversation token is accepted', async () => {
    seed('conv-route-conv-token');
    const result = await request('/api/conversations/conv-route-conv-token/issue', { issueId: 'PAN-2' }, conversationTokenCredential);
    expect(result.status).toBe(200);
  });
});

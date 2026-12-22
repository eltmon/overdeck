/**
 * PAN-6287 WI-2: the memory hook routes, driven through the real HTTP router, must refuse a
 * body whose `session_id` and `sessionId` disagree, and must accept the same id under either
 * key. The internal token keeps today's behaviour (it never runs the agent-token session check).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-6287-hooks-'));
process.env.OVERDECK_HOME = home; // before the dynamic imports: AGENTS_DIR is read at import time
const INTERNAL = 'b2'.repeat(32);

const spies = vi.hoisted(() => ({ inject: vi.fn(), enqueue: vi.fn(), compose: vi.fn(), claim: vi.fn(), register: vi.fn() }));
vi.mock('../../../../lib/memory/injection.js', async (o) => ({ ...(await o<object>()), injectPromptTimeMemory: spies.inject }));
vi.mock('../../../../lib/memory/worker-pool.js', async (o) => ({ ...(await o<object>()), enqueueMemoryPipelineJob: spies.enqueue }));
vi.mock('../../../../lib/memory/poller.js', async (o) => ({ ...(await o<object>()), registerTranscriptForPolling: spies.register }));
vi.mock('../../../../lib/memory/settings.js', async (o) => ({ ...(await o<object>()), areMemoryObservationsEnabled: async () => true }));
vi.mock('../../../../lib/memory/session-briefing.js', async (o) => ({
  ...(await o<object>()), claimSessionBriefing: spies.claim, composeSessionStartBriefing: spies.compose, recordSessionBriefingSize: async () => {},
}));

const { createAccessToken, _resetAccessTokensForTests, _settleAccessTokenWritesForTests } = await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests } = await import('../../../../lib/internal-token.js');
const { sessionFilePath } = await import('../../../../lib/runtimes/storage/claude-code.js');
const { hooksRouteLayer } = await import('../hooks.js');
const { ReadModelService } = await import('../../read-model.js');

const owners: Record<string, string> = { s1: 'agent-pan-1' };
const readModel = Layer.succeed(ReadModelService, { getAgentIdBySessionId: (s: string) => Effect.succeed(owners[s] ?? null) } as never);
const web = HttpRouter.toWebHandler(hooksRouteLayer.pipe(Layer.provideMerge(readModel)) as never, { disableLogger: true });

async function agentToken(agentId: string): Promise<string> {
  const { token } = await createAccessToken({ name: `agent:work:${agentId}`, kind: 'token', scopes: ['tell'], agentId, agentKind: 'agent', role: 'work' });
  return token;
}

async function inject(headers: Record<string, string>, body: Record<string, unknown>) {
  const response = await web.handler(new Request('http://dashboard.test/api/memory/inject', { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
}

async function sessionStart(headers: Record<string, string>, body: Record<string, unknown>) {
  const response = await web.handler(new Request('http://dashboard.test/api/memory/session/start', { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

async function turn(headers: Record<string, string>, body: Record<string, unknown>) {
  const response = await web.handler(new Request('http://dashboard.test/api/memory/turn', { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

beforeEach(() => {
  writeFileSync(join(home, 'internal-token'), INTERNAL, { mode: 0o600 });
  _resetInternalTokenCacheForTests();
  _resetAccessTokensForTests();
  mkdirSync(join(home, 'agents', 'agent-pan-1'), { recursive: true });
  writeFileSync(
    join(home, 'agents', 'agent-pan-1', 'state.json'),
    JSON.stringify({ id: 'agent-pan-1', issueId: 'PAN-1', workspace: '/w/proj1/workspaces/feature-pan-1', role: 'work', model: 'claude', status: 'running', startedAt: new Date().toISOString() }),
  );
  spies.inject.mockReset().mockResolvedValue({ status: 'injected', context: '', decision: {} });
  spies.enqueue.mockReset();
  spies.register.mockReset();
  spies.claim.mockReset().mockResolvedValue(true);
  spies.compose.mockReset().mockResolvedValue({ context: 'b', byteSize: 1 });
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  rmSync(join(home, 'access-tokens.json'), { force: true });
});

afterAll(() => {
  web.dispose();
  _resetInternalTokenCacheForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

describe('/api/memory/inject reads one session id under either key (PAN-6287 WI-2)', () => {
  it("refuses a body whose session_id and sessionId disagree, and never calls the memory injector", async () => {
    const token = await agentToken('agent-pan-1');
    const { status, body } = await inject(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's1', sessionId: 's2', agentId: 'agent-pan-1' },
    );
    expect(status).toBe(403);
    expect(body).toMatchObject({ code: 'not-self' });
    expect(spies.inject).not.toHaveBeenCalled();
  });

  it('accepts the same session id under both keys', async () => {
    const token = await agentToken('agent-pan-1');
    const { status } = await inject(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's1', sessionId: 's1', agentId: 'agent-pan-1' },
    );
    expect(status).toBe(202);
    expect(spies.inject).toHaveBeenCalledTimes(1);
  });

  it('keeps the internal token accepting two different session keys, as today', async () => {
    const { status } = await inject(
      { 'x-overdeck-internal-token': INTERNAL, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's1', sessionId: 's2' },
    );
    expect(status).toBe(202);
  });
});

describe("/api/memory/inject takes its identity from the token's subject (PAN-6287 WI-4)", () => {
  const foreignIdentity = { projectId: 'proj2', workspaceId: 'feature-pan-2', issueId: 'PAN-2', runId: 'agent-pan-2', agentRole: 'work', agentHarness: 'claude-code' };

  it("ignores a foreign body identity and injects under the token's own workspace", async () => {
    const token = await agentToken('agent-pan-1');
    const { status } = await inject(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's1', sessionId: 's1', identity: foreignIdentity },
    );
    expect(status).toBe(202);
    expect(spies.inject).toHaveBeenCalledTimes(1);
    expect(spies.inject.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-1' });
  });

  it("ignores a foreign agent_id claim (not the agentId auth field) and injects under the token's own workspace", async () => {
    const token = await agentToken('agent-pan-1');
    const { status } = await inject(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's1', sessionId: 's1', agent_id: 'agent-pan-2' },
    );
    expect(status).toBe(202);
    expect(spies.inject).toHaveBeenCalledTimes(1);
    expect(spies.inject.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-1' });
  });

  it('returns 202 with an empty context and never calls the injector when the token has no agent state', async () => {
    const token = await agentToken('agent-pan-9'); // no state.json written for this agent
    const { status, body } = await inject(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's9', sessionId: 's9', agentId: 'agent-pan-9' },
    );
    expect(status).toBe(202);
    expect(body).toMatchObject({ ok: true, context: '' });
    expect(spies.inject).not.toHaveBeenCalled();
  });

  it('keeps the internal token honouring a foreign body identity, as today', async () => {
    const { status } = await inject(
      { 'x-overdeck-internal-token': INTERNAL, 'content-type': 'application/json' },
      { prompt: 'hi', session_id: 's1', sessionId: 's1', identity: foreignIdentity },
    );
    expect(status).toBe(202);
    expect(spies.inject).toHaveBeenCalledTimes(1);
    expect(spies.inject.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-2' });
  });
});

describe("/api/memory/session/start takes its identity and transcript path from the token's subject (PAN-6287 WI-5)", () => {
  const foreignIdentity = { projectId: 'proj2', workspaceId: 'feature-pan-2', issueId: 'PAN-2', runId: 'agent-pan-2', agentRole: 'work', agentHarness: 'claude-code' };
  const ownTranscriptPath = sessionFilePath('/w/proj1/workspaces/feature-pan-1', 's1');
  const foreignTranscriptPath = sessionFilePath('/w/proj2/workspaces/feature-pan-2', 's1');

  it("ignores a foreign body identity and composes the briefing for the token's own workspace", async () => {
    const token = await agentToken('agent-pan-1');
    const { status } = await sessionStart(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { session_id: 's1', sessionId: 's1', transcript_path: ownTranscriptPath, identity: foreignIdentity },
    );
    expect(status).toBe(202);
    expect(spies.compose).toHaveBeenCalledTimes(1);
    expect(spies.compose.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-1' });
  });

  it('refuses a transcript path outside the own workspace and never composes a briefing', async () => {
    const token = await agentToken('agent-pan-1');
    const { status, body } = await sessionStart(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { session_id: 's1', sessionId: 's1', transcript_path: foreignTranscriptPath },
    );
    expect(status).toBe(422);
    expect(body).toMatchObject({ ok: false });
    expect(spies.compose).not.toHaveBeenCalled();
  });

  it('keeps the internal token composing the briefing for a foreign body identity, as today', async () => {
    const { status } = await sessionStart(
      { 'x-overdeck-internal-token': INTERNAL, 'content-type': 'application/json' },
      { session_id: 's1', sessionId: 's1', transcript_path: ownTranscriptPath, identity: foreignIdentity },
    );
    expect(status).toBe(202);
    expect(spies.compose).toHaveBeenCalledTimes(1);
    expect(spies.compose.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-2' });
  });
});

describe("/api/memory/turn takes its identity and transcript path from the token's subject (PAN-6287 WI-6)", () => {
  const foreignIdentity = { projectId: 'proj2', workspaceId: 'feature-pan-2', issueId: 'PAN-2', runId: 'agent-pan-2', agentRole: 'work', agentHarness: 'claude-code' };
  const ownTranscriptPath = sessionFilePath('/w/proj1/workspaces/feature-pan-1', 's1');
  const foreignTranscriptPath = sessionFilePath('/w/proj2/workspaces/feature-pan-2', 's1');

  it("ignores a foreign body identity and queues the job under the token's own workspace", async () => {
    const token = await agentToken('agent-pan-1');
    const { status } = await turn(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { session_id: 's1', sessionId: 's1', transcript_path: ownTranscriptPath, identity: foreignIdentity, to_offset: 10 },
    );
    expect(status).toBe(202);
    expect(spies.enqueue).toHaveBeenCalledTimes(1);
    expect(spies.enqueue.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-1' });
  });

  it('refuses a transcript path outside the own workspace and never queues a job', async () => {
    const token = await agentToken('agent-pan-1');
    const { status, body } = await turn(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { session_id: 's1', sessionId: 's1', transcript_path: foreignTranscriptPath, to_offset: 10 },
    );
    expect(status).toBe(422);
    expect(body).toMatchObject({ ok: false });
    expect(spies.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a path-traversal session id with 403 and never queues a job', async () => {
    const token = await agentToken('agent-pan-1');
    const traversalId = '../-w-proj2-workspaces-feature-pan-2/victim';
    const { status } = await turn(
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { session_id: traversalId, sessionId: traversalId, transcript_path: sessionFilePath('/w/proj2/workspaces/feature-pan-2', traversalId), to_offset: 10 },
    );
    expect(status).toBe(403);
    expect(spies.enqueue).not.toHaveBeenCalled();
  });

  it('keeps the internal token queuing the job for a foreign body identity, as today', async () => {
    const { status } = await turn(
      { 'x-overdeck-internal-token': INTERNAL, 'content-type': 'application/json' },
      { session_id: 's1', sessionId: 's1', transcript_path: ownTranscriptPath, identity: foreignIdentity, to_offset: 10 },
    );
    expect(status).toBe(202);
    expect(spies.enqueue).toHaveBeenCalledTimes(1);
    expect(spies.enqueue.mock.calls[0]![0].identity).toMatchObject({ workspaceId: 'feature-pan-2' });
  });
});

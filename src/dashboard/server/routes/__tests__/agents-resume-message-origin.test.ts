/** PAN-7204: the text a resume or restart route delivers is recorded with the request's sender. */
import { tmpdir } from 'node:os';

import { DASHBOARD_RESUME_NOTE } from '@overdeck/contracts';
import { Effect, type Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import type { DashboardCredential } from '../dashboard-auth.js';

const mocks = vi.hoisted(() => ({
  credential: null as unknown,
  agentGone: false,
  resumeAgent: vi.fn(),
  restartAgent: vi.fn(),
}));

const AGENT = {
  id: 'agent-pan-1', issueId: 'PAN-1', workspace: '/w', model: 'claude-sonnet-5', role: 'work', status: 'stopped', startedAt: '2026-12-24T00:00:00.000Z',
};

vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  resolveRequestCredential: () => mocks.credential,
}));
vi.mock('../../../../lib/agents/agent-state-read.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/agent-state-read.js')>()),
  getAgentState: (id: string) => (mocks.agentGone ? null : { ...AGENT, id }),
}));
vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  getAgentState: () => AGENT,
  resumeAgent: mocks.resumeAgent,
  restartAgent: mocks.restartAgent,
}));
vi.mock('../../../../lib/agents/pending-decision-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/pending-decision-gate.js')>()),
  detectPendingOperatorDecision: async () => null,
}));
vi.mock('../../../../lib/work-agent-lifecycle.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/work-agent-lifecycle.js')>()),
  getWorkAgentLifecycleState: async () => ({ agentId: AGENT.id, canResumeSession: true }),
}));
vi.mock('../../services/agent-projection.js', () => ({ saveAgentStateAndEmitEventProgram: () => Effect.void }));
vi.mock('../agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/shared.js')>()),
  appendAgentLifecycleLog: async () => undefined,
  invalidateAgentsCache: () => undefined,
}));

import { restartAgent as restartAgentCore } from '../../../../lib/agents/recovery.js';
import { inferMessageOrigin, runWithMessageOrigin, type MessageOriginInfo } from '../../../../lib/agents/message-origin.js';
import { senderFromEnv } from '../../../../lib/terminal-backends/prompt-guard.js';
import { EventStoreService } from '../../services/domain-services.js';
import { postAgentRestartRoute, postAgentResumeRoute } from '../agents/lifecycle-restart.js';

const OPERATOR = senderFromEnv({}).id;
const REVIEW_AGENT: DashboardCredential = {
  kind: 'token', tokenId: 't', scopes: ['operate'], agentId: 'agent-pan-1-review', agentKind: 'agent', role: 'review',
};
const TEXT = 'Please look at the failing test first.';

/** What `resumeAgent` and `restartAgent` ask for when they deliver: a caller label and no sender. */
let delivered: MessageOriginInfo[];

async function post(route: Layer.Layer<never, never, HttpRouter.HttpRouter>, verb: string, body: unknown): Promise<number> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agents/${AGENT.id}/${verb}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(route), (app) => app.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.provideService(EventStoreService, { appendAsync: () => Effect.succeed(1) } as never),
  ))) as Effect.Effect<HttpServerResponse.HttpServerResponse>);
  return response.status;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.credential = null;
  mocks.agentGone = false;
  delivered = [];
  mocks.resumeAgent.mockImplementation(async () => {
    delivered.push(inferMessageOrigin('resumeAgent:auto-continue', {}));
    return { success: true, messageDelivered: true };
  });
  mocks.restartAgent.mockImplementation(async () => {
    delivered.push(inferMessageOrigin('restartAgent:continue-prompt', {}));
    return { success: true };
  });
});

describe.each([
  ['resume', postAgentResumeRoute, {}, 200],
  ['quick restart', postAgentRestartRoute, { graceful: false }, 200],
  ['graceful restart', postAgentRestartRoute, { graceful: true }, 202],
])('%s of an agent', (name, route, fields, status) => {
  const send = async (message?: string) => {
    const got = await post(route as never, name === 'resume' ? 'resume' : 'restart', { ...fields, message });
    await eventually(() => expect(delivered).toHaveLength(1));
    return got;
  };

  it("stores typed for the operator's message", async () => {
    expect(await send(TEXT)).toBe(status);
    expect(delivered).toEqual([{ origin: 'typed', senderId: OPERATOR }]);
  });

  it('stores the agent that sent the message', async () => {
    mocks.credential = REVIEW_AGENT;
    await send(TEXT);
    expect(delivered).toEqual([{ origin: 'agent', senderId: 'agent-pan-1-review' }]);
  });

  it.each([['the text of a Resume button', DASHBOARD_RESUME_NOTE], ['no message', undefined]])('stores system for %s', async (_name, message) => {
    await send(message);
    expect(delivered).toEqual([{ origin: 'system', senderId: null }]);
  });
});

it('refuses a message whose sender is gone and does not resume the agent', async () => {
  mocks.credential = REVIEW_AGENT;
  mocks.agentGone = true;
  expect(await post(postAgentResumeRoute as never, 'resume', { message: TEXT })).toBe(404);
  expect(mocks.resumeAgent).not.toHaveBeenCalled();
});

it("stores system for the warning before a graceful restart with the operator's message", async () => {
  const warning: MessageOriginInfo[] = [];
  const stopAgent = vi.fn(async () => undefined);
  const decision = { source: 'pane' as const, reason: 'tool_permission' as const, prompt: 'Allow this command?' };
  // A decision after the warning ends the restart before it stops the agent.
  const detect = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(decision);
  await runWithMessageOrigin({ origin: 'typed', senderId: OPERATOR }, () => restartAgentCore(AGENT.id, { graceful: true, message: TEXT }, {
    detectPendingOperatorDecision: detect,
    getAgentStateSync: () => ({ ...AGENT, workspace: tmpdir(), role: 'review' }) as never,
    logAgentLifecycleSync: vi.fn(),
    assertWorkspaceStackHealthyForSpawn: vi.fn(async () => undefined),
    resolveHarness: vi.fn(async () => 'claude-code' as const),
    prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/usr/bin/claude' })) as never,
    sessionExists: vi.fn(async () => true),
    sendGracefulRestartWarning: async () => { warning.push(inferMessageOrigin('graceful-restart-warning', {})); },
    stopAgent,
  }));
  expect(warning).toEqual([{ origin: 'system', senderId: null }]);
  expect(stopAgent).not.toHaveBeenCalled();
});

/**
 * PAN-6231: the message routes run a composer command only for a sender the
 * request's credential permits. These cases drive the real routes behind the
 * real request gate, with the access-token registry and conversation database
 * under a temporary OVERDECK_HOME. Only the command executors and the agent
 * delivery are stubbed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  messageAgent: vi.fn(),
  runCapturedCommand: vi.fn(async (argv: readonly string[]) => ({
    kind: 'captured' as const,
    status: 'completed' as const,
    command: `/pan ${argv.join(' ')}`,
    output: 'captured output',
    truncated: false,
  })),
  runDetachedCommand: vi.fn(async (argv: readonly string[]) => ({
    kind: 'activity' as const,
    status: 'accepted' as const,
    command: `/pan ${argv.join(' ')}`,
    activityId: 'activity-42',
    message: 'Started command. Watch activity activity-42 for progress.',
  })),
  closeDecision: vi.fn(() => false),
  /** A connection the peer rule resolved as owned by an isolated agent. */
  isolatedSocket: {},
  runComposerReload: vi.fn(async () => ({
    kind: 'activity' as const,
    status: 'accepted' as const,
    command: '/pan reload',
    activityId: 'reload-42',
    message: 'Building.',
  })),
}));

vi.mock('../../../../lib/composer-commands/executors.js', () => ({ runCapturedCommand: mocks.runCapturedCommand }));
vi.mock('../../../../lib/composer-commands/detached.js', () => ({ runDetachedCommand: mocks.runDetachedCommand }));
vi.mock('../../../../lib/composer-commands/reload.js', () => ({ runComposerReload: mocks.runComposerReload }));
vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  getAgentState: mocks.getAgentState,
  messageAgent: mocks.messageAgent,
}));
vi.mock('../../../../lib/cloister/operator-decision.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/operator-decision.js')>()),
  closeOpenDecisionOnOperatorMessage: mocks.closeDecision,
}));

vi.mock('../../isolated-peer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../isolated-peer.js')>();
  return {
    ...actual,
    markIsolatedPeer: async (socket: unknown) => socket === mocks.isolatedSocket,
    isSocketMarkedIsolated: (socket: unknown) => socket === mocks.isolatedSocket,
  };
});

const ENV_KEYS = ['OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_TRUSTED_ORIGINS'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const home = mkdtempSync(join(tmpdir(), 'pan-6231-composer-routes-'));
const INTERNAL_TOKEN = 'composer-routes-internal-token-0123456789';
const ORIGIN = 'http://dashboard.test';
process.env.OVERDECK_HOME = home;
process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
process.env.OVERDECK_TRUSTED_ORIGINS = ORIGIN;

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } = await import('../../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../../lib/mcp/agent-token.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
const { remoteRequestGateLayer } = await import('../../remote-request-gate.js');
const { postAgentMessageRoute, postAgentTellRoute } = await import('../agents/messaging.js');
const { conversationsRouteLayer } = await import('../conversations.js');
const { DASHBOARD_DEVICE_COOKIE, _resetDashboardSessionTokenForTests } = await import('../dashboard-auth.js');
const { _resetTrustedOriginsForTests } = await import('../origin-validation.js');

const LAN_PEER = '192.0.2.45';
const AGENT_ID = 'agent-pan-42';
const CONVERSATION = '20261206-6231';
const REFUSED = {
  status: 403,
  json: { error: 'This command needs an operator at the dashboard', code: 'composer-command-refused' },
};
const app = Layer.mergeAll(remoteRequestGateLayer, postAgentMessageRoute, postAgentTellRoute, conversationsRouteLayer);

const ROUTES = [
  `/api/agents/${AGENT_ID}/message`,
  `/api/agents/${AGENT_ID}/tell`,
  `/api/conversations/${CONVERSATION}/message`,
] as const;

async function post(path: string, headers: Record<string, string>, message: string, peer: { address: string; socket?: object } = { address: LAN_PEER }): Promise<{ status: number; json: unknown }> {
  const web = new Request(`http://dashboard.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ message }),
  });
  const request = HttpServerRequest.fromWeb(peer.socket ? Object.assign(web, { socket: peer.socket }) : web).modify({ remoteAddress: Option.some(peer.address) });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; body: { body?: Uint8Array } };
  const text = raw.body.body ? new TextDecoder().decode(raw.body.body) : '';
  return { status: raw.status, json: text ? JSON.parse(text) : null };
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
const internal = (): Record<string, string> => ({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN, origin: ORIGIN });
const deviceCookie = (token: string): Record<string, string> => ({ cookie: `${DASHBOARD_DEVICE_COOKIE}=${token}`, origin: ORIGIN });

function expectNoCommandRan() {
  expect(mocks.runCapturedCommand).not.toHaveBeenCalled();
  expect(mocks.runDetachedCommand).not.toHaveBeenCalled();
  expect(mocks.runComposerReload).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  closeOverdeckDatabase();
  createConversation({ name: CONVERSATION, tmuxSession: `conv-${CONVERSATION}`, cwd: home, harness: 'claude-code' });
  mocks.getAgentState.mockReturnValue({ id: AGENT_ID, issueId: 'PAN-42', workspace: home, harness: 'claude-code' });
  mocks.messageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
});

afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  closeOverdeckDatabase();
  rmSync(join(home, 'access-tokens.json'), { force: true });
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  _resetInternalTokenCacheForTests();
  _resetTrustedOriginsForTests();
  rmSync(home, { recursive: true, force: true });
});

describe('composer commands on the message routes (PAN-6231)', () => {
  describe.each(ROUTES)('POST %s', (path) => {
    it.each(['/pan tell conv-x hi', '/pan start PAN-1', '/pan reload', '/pan status', '/pan', '/handoff make it fast'])(
      'answers 403 to %s from a token with tell and operate, and runs and delivers nothing',
      async (message) => {
        const { token } = await createAccessToken({ name: 'api', scopes: ['read:state', 'tell', 'operate'], kind: 'token' });

        expect(await post(path, bearer(token), message)).toEqual(REFUSED);
        expectNoCommandRan();
        expect(mocks.messageAgent).not.toHaveBeenCalled();
      },
    );

    it.each(['/pan tell conv-x hi', '/pan start PAN-1'])('answers 403 to %s from an agent token', async (message) => {
      createConversation({ name: 'conv-other', tmuxSession: 'conv-other', cwd: home, harness: 'claude-code' });
      const { token } = await createAccessToken({
        name: 'conversation agent',
        scopes: [...AGENT_TOKEN_SCOPES.conversation],
        kind: 'token',
        agentId: 'conv-other',
        agentKind: 'conversation',
        role: 'conversation',
      });

      expect(await post(path, bearer(token), message)).toEqual(REFUSED);
      expectNoCommandRan();
      expect(mocks.messageAgent).not.toHaveBeenCalled();
    });

    it('runs /pan tell and /pan start for a paired device at the dashboard composer', async () => {
      const { token } = await createAccessToken({ name: 'laptop', scopes: ['admin'] });

      const tell = await post(path, deviceCookie(token), '/pan tell conv-x hi');
      const start = await post(path, deviceCookie(token), '/pan start PAN-1');

      expect(tell).toMatchObject({ status: 200, json: { kind: 'captured', command: '/pan tell conv-x hi' } });
      expect(start).toMatchObject({ status: 200, json: { kind: 'activity', command: '/pan start PAN-1' } });
      expect(mocks.runCapturedCommand.mock.calls).toEqual([[['tell', 'conv-x', 'hi']]]);
      expect(mocks.runDetachedCommand.mock.calls).toEqual([[['start', 'PAN-1']]]);
      expect(mocks.messageAgent).not.toHaveBeenCalled();
    });

    it('runs /pan status and /pan reload for the internal token', async () => {
      const status = await post(path, internal(), '/pan status');
      const reload = await post(path, internal(), '/pan reload');

      expect(status).toMatchObject({ status: 200, json: { kind: 'captured', command: '/pan status' } });
      expect(reload).toMatchObject({ status: 200, json: { kind: 'activity', command: '/pan reload' } });
      expect(mocks.runCapturedCommand.mock.calls).toEqual([[['status']]]);
      expect(mocks.runComposerReload.mock.calls).toEqual([[['reload']]]);
    });

    it('holds a device to the scope its command needs', async () => {
      const { token } = await createAccessToken({ name: 'tablet', scopes: ['read:state', 'tell'] });

      const status = await post(path, deviceCookie(token), '/pan status');
      const start = await post(path, deviceCookie(token), '/pan start PAN-1');

      expect(status).toMatchObject({ status: 200, json: { kind: 'captured', command: '/pan status' } });
      expect(start).toEqual(REFUSED);
      expect(mocks.runDetachedCommand).not.toHaveBeenCalled();
    });
  });

  it.each([`/api/agents/${AGENT_ID}/message`, `/api/agents/${AGENT_ID}/tell`])(
    'still delivers ordinary text from a token on POST %s',
    async (path) => {
      const { token } = await createAccessToken({ name: 'api', scopes: ['tell'], kind: 'token' });

      for (const message of ['please continue', '/panel is ordinary text']) {
        expect(await post(path, bearer(token), message)).toEqual({ status: 200, json: { success: true } });
        expect(mocks.messageAgent).toHaveBeenLastCalledWith(AGENT_ID, message, 'dashboard:agent-message', { sender: { id: expect.stringMatching(/^token:/) } });
      }
      expectNoCommandRan();
    },
  );
});

describe('who a message is from (PAN-6286)', () => {
  const REVIEW_ID = 'agent-pan-42-review';
  const DELIVERED = { status: 200, json: { success: true } };

  function writeAgent(id: string, role: string): void {
    mkdirSync(join(home, 'agents', id), { recursive: true });
    writeFileSync(join(home, 'agents', id, 'state.json'), JSON.stringify({
      id, issueId: 'PAN-42', workspace: home, harness: 'claude-code', role, model: 'm', status: 'running', startedAt: '2026-12-22T00:00:00.000Z',
    }));
  }

  async function agentToken(agentId: string, role: 'work' | 'review'): Promise<string> {
    return (await createAccessToken({ name: agentId, scopes: [...AGENT_TOKEN_SCOPES[role]], kind: 'token', agentId, agentKind: 'agent', role })).token;
  }

  beforeEach(() => {
    writeAgent(AGENT_ID, 'work');
    writeAgent(REVIEW_ID, 'review');
  });

  it.each(['message', 'tell'])('POST /%s: the operator is the operator, and answers the open decision', async (verb) => {
    const { token } = await createAccessToken({ name: 'laptop', scopes: ['admin'] });
    for (const headers of [internal(), deviceCookie(token)]) {
      mocks.closeDecision.mockClear();
      expect(await post(`/api/agents/${AGENT_ID}/${verb}`, headers, 'go on')).toEqual(DELIVERED);
      expect(mocks.messageAgent).toHaveBeenLastCalledWith(AGENT_ID, 'go on', 'dashboard:user-message', { sender: { id: expect.stringMatching(/^conv-operator-/) } });
      expect(mocks.closeDecision).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['message', 'tell'])('POST /%s: a review agent, and the agent itself, speak as themselves and answer no decision', async (verb) => {
    for (const [id, role] of [[REVIEW_ID, 'review'], [AGENT_ID, 'work']] as const) {
      expect(await post(`/api/agents/${AGENT_ID}/${verb}`, bearer(await agentToken(id, role)), 'yes, rotate it')).toEqual(DELIVERED);
      expect(mocks.messageAgent).toHaveBeenLastCalledWith(AGENT_ID, 'yes, rotate it', 'dashboard:agent-message', { sender: { id, issue: 'PAN-42', role } });
    }
    expect(mocks.closeDecision).not.toHaveBeenCalled();
  });

  it('takes a local caller with no credential for the operator, but not one an isolated agent owns', async () => {
    const path = `/api/agents/${AGENT_ID}/message`;
    expect(await post(path, { origin: ORIGIN }, 'hi', { address: '127.0.0.1' })).toEqual(DELIVERED);
    expect(mocks.messageAgent.mock.calls[0]?.[3]).toEqual({ sender: { id: expect.stringMatching(/^conv-operator-/) } });

    mocks.messageAgent.mockClear();
    expect((await post(path, { origin: ORIGIN }, 'hi', { address: '127.0.0.1', socket: mocks.isolatedSocket })).status).toBe(401);
    expect(mocks.messageAgent).not.toHaveBeenCalled();
  });

  it('ignores a sender header', async () => {
    const headers = { ...bearer(await agentToken(REVIEW_ID, 'review')), 'x-overdeck-sender': 'conv-operator-1' };
    await post(`/api/agents/${AGENT_ID}/message`, headers, 'hi');
    expect(mocks.messageAgent.mock.calls[0]?.[3]).toEqual({ sender: { id: REVIEW_ID, issue: 'PAN-42', role: 'review' } });
  });

  it.each(ROUTES)('POST %s refuses a token whose conversation is gone, and delivers nothing', async (path) => {
    const { token } = await createAccessToken({ name: 'gone', scopes: [...AGENT_TOKEN_SCOPES.conversation], kind: 'token', agentId: 'gone', agentKind: 'conversation', role: 'conversation' });
    expect(await post(path, bearer(token), 'hi')).toMatchObject({ status: 404, json: { code: 'agent-gone' } });
    expect(mocks.messageAgent).not.toHaveBeenCalled();
  });
});

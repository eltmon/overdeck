import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const agentMocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  messageAgent: vi.fn().mockResolvedValue({ delivered: true, queuedToMail: true }),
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
}));

vi.mock('../../../../lib/composer-commands/executors.js', () => ({
  runCapturedCommand: agentMocks.runCapturedCommand,
}));
vi.mock('../../../../lib/composer-commands/detached.js', () => ({
  runDetachedCommand: agentMocks.runDetachedCommand,
}));
vi.mock('../../../../lib/agents.js', () => ({
  getAgentState: agentMocks.getAgentState,
  messageAgent: agentMocks.messageAgent,
}));

const decisionMocks = vi.hoisted(() => ({
  closeOpenDecisionOnOperatorMessage: vi.fn(() => false),
}));
vi.mock('../../../../lib/cloister/operator-decision.js', () => ({
  closeOpenDecisionOnOperatorMessage: decisionMocks.closeOpenDecisionOnOperatorMessage,
}));

const listConversationSkillStates = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/skill-overrides/conversation-scope.js', () => ({ listConversationSkillStates }));

const noteNewMessage = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/overdeck/long-absence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/long-absence.js')>()),
  noteNewMessage,
}));

import { INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { handleAgentMessage, postAgentMessageRoute, postAgentTellRoute } from '../agents/messaging.js';
import { DASHBOARD_SESSION_COOKIE } from '../dashboard-auth.js';

function decodeJsonResponse(response: { body: unknown }) {
  const payload = response.body as { body: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

/** PAN-6231: the options a route passes for a caller it has authorized. */
const OPERATOR = { sender: { id: `conv-operator-${process.pid}` }, closesDecision: true };
const FROM_OPERATOR = { from: OPERATOR };
const AUTHORIZED = { ...FROM_OPERATOR, authorizeComposerCommand: () => true };

beforeEach(() => {
  vi.clearAllMocks();
  agentMocks.getAgentState.mockReturnValue({
    id: 'agent-pan-42',
    issueId: 'PAN-42',
    workspace: '/tmp/pan-42',
    harness: 'codex',
  });
});

describe('agent message composer routing', () => {
  it('intercepts /pan with the shared structured result and skips messageAgent', async () => {
    const response = await handleAgentMessage('agent-pan-42', '/pan status', undefined, AUTHORIZED);

    expect(response.status).toBe(200);
    expect(decodeJsonResponse(response)).toEqual({
      kind: 'captured',
      status: 'completed',
      command: '/pan status',
      output: 'captured output',
      truncated: false,
    });
    expect(agentMocks.getAgentState).toHaveBeenCalledWith('agent-pan-42');
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  });

  it('answers bare /pan with the command list and skips messageAgent', async () => {
    const response = await handleAgentMessage('agent-pan-42', '/pan', undefined, AUTHORIZED);
    const body = decodeJsonResponse(response);

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      kind: 'captured',
      status: 'completed',
      command: '/pan help',
    });
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
    expect(agentMocks.runCapturedCommand).not.toHaveBeenCalled();
  });

  it('returns shared parser errors without messaging the agent', async () => {
    const response = await handleAgentMessage('agent-pan-42', '/pan bogus', undefined, AUTHORIZED);

    expect(response.status).toBe(404);
    expect(decodeJsonResponse(response)).toMatchObject({
      code: 'unknown-command',
      token: 'bogus',
      expected: '/pan <command>',
    });
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  });

  it('returns 404 without executing a command when the agent target is missing', async () => {
    agentMocks.getAgentState.mockReturnValue(null);

    const response = await handleAgentMessage('missing-agent', '/pan status', undefined, FROM_OPERATOR);

    expect(response.status).toBe(404);
    expect(decodeJsonResponse(response)).toEqual({
      error: 'Agent not found: missing-agent',
      code: 'agent-not-found',
    });
    expect(agentMocks.runCapturedCommand).not.toHaveBeenCalled();
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  });

  it('returns 503 without executing a command when agent resolution fails', async () => {
    agentMocks.getAgentState.mockImplementation(() => { throw new Error('registry unavailable'); });

    const response = await handleAgentMessage('agent-pan-42', '/pan status', undefined, FROM_OPERATOR);

    expect(response.status).toBe(503);
    expect(decodeJsonResponse(response)).toEqual({
      error: 'Failed to resolve agent target: agent-pan-42',
      code: 'agent-resolution-failed',
    });
    expect(agentMocks.runCapturedCommand).not.toHaveBeenCalled();
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  });

  it('returns 503 without executing a command when the agent harness is unresolved', async () => {
    agentMocks.getAgentState.mockReturnValue({
      id: 'agent-pan-42',
      issueId: 'PAN-42',
      workspace: '/tmp/pan-42',
    });

    const response = await handleAgentMessage('agent-pan-42', '/pan status', undefined, FROM_OPERATOR);

    expect(response.status).toBe(503);
    expect(decodeJsonResponse(response)).toEqual({
      error: 'Agent harness could not be resolved: agent-pan-42',
      code: 'agent-harness-unresolved',
    });
    expect(agentMocks.runCapturedCommand).not.toHaveBeenCalled();
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  });

  it('preserves ordinary agent message delivery', async () => {
    const response = await handleAgentMessage('agent-pan-42', 'please continue', undefined, FROM_OPERATOR);

    expect(response.status).toBe(200);
    expect(decodeJsonResponse(response)).toEqual({ success: true });
    expect(agentMocks.getAgentState).not.toHaveBeenCalled();
    expect(agentMocks.messageAgent).toHaveBeenCalledWith(
      'agent-pan-42',
      'please continue',
      'dashboard:user-message',
      { sender: OPERATOR.sender },
    );
  });

  it('answers 409 input-target-not-main when Claude Code input cannot be moved to main (PAN-4268)', async () => {
    const reason = "Could not move keyboard focus into Claude Code's agent selector.";
    agentMocks.messageAgent.mockResolvedValueOnce({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      reason,
      inputTargetRefusal: { reason, inputTarget: { subagent: 'Counter run' } },
    });

    const response = await handleAgentMessage('agent-pan-42', 'please continue', undefined, FROM_OPERATOR);

    expect(response.status).toBe(409);
    expect(decodeJsonResponse(response)).toEqual({
      error: reason,
      code: 'input-target-not-main',
      inputTarget: { subagent: 'Counter run' },
      deliveryUnknown: false,
      retryable: true,
    });
  });
});

describe('agent message composer command authorization (PAN-6231)', () => {
  const REFUSED = {
    error: 'This command needs an operator at the dashboard',
    code: 'composer-command-refused',
  };

  function expectNothingRan() {
    expect(agentMocks.runCapturedCommand).not.toHaveBeenCalled();
    expect(agentMocks.runDetachedCommand).not.toHaveBeenCalled();
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  }

  it.each(['/pan tell conv-x hi', '/pan start PAN-1', '/pan', '/pan bogus', '/handoff make it fast'])(
    'answers 403 to %s from a caller that passes no authorization, and runs and delivers nothing',
    async message => {
      const response = await handleAgentMessage('agent-pan-42', message, undefined, FROM_OPERATOR);

      expect(response.status).toBe(403);
      expect(decodeJsonResponse(response)).toEqual(REFUSED);
      expectNothingRan();
    },
  );

  it.each([
    ['/pan tell conv-x hi', ['tell']],
    ['/pan start PAN-1', ['start']],
  ])('answers 403 to %s when the route\'s decision refuses its manifest path', async (message, path) => {
    const authorizeComposerCommand = vi.fn(() => false);
    const response = await handleAgentMessage('agent-pan-42', message, undefined, { ...FROM_OPERATOR, authorizeComposerCommand });

    expect(response.status).toBe(403);
    expect(decodeJsonResponse(response)).toEqual(REFUSED);
    expect(authorizeComposerCommand).toHaveBeenCalledWith(path);
    expectNothingRan();
  });

  it('runs /pan tell and /pan start for a caller the route has authorized', async () => {
    const tell = await handleAgentMessage('agent-pan-42', '/pan tell conv-x hi', undefined, AUTHORIZED);
    const start = await handleAgentMessage('agent-pan-42', '/pan start PAN-1', undefined, AUTHORIZED);

    expect(tell.status).toBe(200);
    expect(start.status).toBe(200);
    expect(agentMocks.runCapturedCommand).toHaveBeenCalledWith(['tell', 'conv-x', 'hi']);
    expect(agentMocks.runDetachedCommand).toHaveBeenCalledWith(['start', 'PAN-1']);
    expect(agentMocks.messageAgent).not.toHaveBeenCalled();
  });

  it.each(['please continue', '/panel is ordinary text'])(
    'still delivers ordinary text from a caller that passes no authorization: %s',
    async message => {
      const response = await handleAgentMessage('agent-pan-42', message, undefined, FROM_OPERATOR);

      expect(response.status).toBe(200);
      expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-42', message, 'dashboard:user-message', { sender: OPERATOR.sender });
      expect(agentMocks.runCapturedCommand).not.toHaveBeenCalled();
    },
  );
});

describe('handleAgentMessage typed skills (PAN-7868)', () => {
  beforeEach(() => {
    listConversationSkillStates.mockResolvedValue({ skills: [{ name: 'docx', enabled: true, userInvoked: false }] });
  });

  it('sends $name to an agent on Codex and closes the decision with the typed text', async () => {
    await handleAgentMessage('agent-pan-42', '/docx the report', undefined, FROM_OPERATOR);

    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-42', '$docx the report', 'dashboard:user-message', { sender: OPERATOR.sender });
    expect(listConversationSkillStates).toHaveBeenCalledWith({ cwd: '/tmp/pan-42', issueId: 'PAN-42' });
    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).toHaveBeenCalledWith('agent-pan-42', '/docx the report', 'dashboard-message');
  });

  it.each([
    ['is missing', () => null],
    ['has no harness', () => ({ id: 'agent-pan-42', workspace: '/tmp/pan-42' })],
    ['cannot be read', () => { throw new Error('registry unavailable'); }],
  ])('sends the typed text when the agent state %s', async (_case, state) => {
    agentMocks.getAgentState.mockImplementation(state);

    await handleAgentMessage('agent-pan-42', '/docx the report', undefined, FROM_OPERATOR);

    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-42', '/docx the report', 'dashboard:user-message', { sender: OPERATOR.sender });
  });
});

describe('handleAgentMessage steer (PAN-4292)', () => {
  it('asks messageAgent to steer', async () => {
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: true, queuedToMail: true, confirmed: true });

    const response = await handleAgentMessage('agent-pan-42', 'change course', undefined, { ...FROM_OPERATOR, steer: true });

    expect(response.status).toBe(200);
    expect(decodeJsonResponse(response)).toEqual({ success: true });
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-42', 'change course', 'dashboard:user-message', { steer: true, sender: OPERATOR.sender });
  });

  it('answers 422 steer-unsupported when messageAgent refuses the steer', async () => {
    const reason = 'steer is supported for Claude Code only; agent-pan-42 runs Codex. Send it without steer to deliver a normal message.';
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: false, queuedToMail: false, reason });

    const response = await handleAgentMessage('agent-pan-42', 'change course', undefined, { ...FROM_OPERATOR, steer: true });

    expect(response.status).toBe(422);
    expect(decodeJsonResponse(response)).toEqual({
      error: reason,
      code: 'steer-unsupported',
      deliveryUnknown: false,
      retryable: false,
    });
  });

  it('reports steerDegraded when the steer was delivered as a normal submit', async () => {
    agentMocks.messageAgent.mockResolvedValueOnce({
      delivered: true,
      queuedToMail: true,
      confirmed: true,
      reason: 'supervisor predates steer; delivered as a normal submit',
    });

    const response = await handleAgentMessage('agent-pan-42', 'change course', undefined, { ...FROM_OPERATOR, steer: true });

    expect(decodeJsonResponse(response)).toEqual({
      success: true,
      steerDegraded: 'supervisor predates steer; delivered as a normal submit',
    });
  });
});

describe('handleAgentMessage closes an open operator decision (PAN-4383)', () => {
  it('closes the decision with dashboard-message after a delivered message', async () => {
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: true, queuedToMail: false });

    const response = await handleAgentMessage('agent-pan-42', 'Yes, rotate it', undefined, FROM_OPERATOR);

    expect(response.status).toBe(200);
    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).toHaveBeenCalledWith(
      'agent-pan-42',
      'Yes, rotate it',
      'dashboard-message',
    );
  });

  it('does not close the decision when the message was not delivered', async () => {
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: false, queuedToMail: true });

    await handleAgentMessage('agent-pan-42', 'Yes, rotate it', undefined, FROM_OPERATOR);

    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['another agent', { id: 'agent-pan-42-review', issue: 'PAN-42', role: 'review' as const }],
    ['the asking agent itself', { id: 'agent-pan-42', issue: 'PAN-42', role: 'work' as const }],
    ['a conversation', { id: 'conv-helper' }],
  ])('PAN-6286: a delivered message from %s leaves the decision open and is not an operator message', async (_who, sender) => {
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: true, queuedToMail: false });

    const response = await handleAgentMessage('agent-pan-42', 'Yes, rotate it', undefined, { from: { sender, closesDecision: false } });

    expect(response.status).toBe(200);
    expect(agentMocks.messageAgent).toHaveBeenCalledWith('agent-pan-42', 'Yes, rotate it', 'dashboard:agent-message', { sender });
    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).not.toHaveBeenCalled();
  });

  it('PAN-6286: answers 403 sender-refused, not success, when the guard refuses the sender', async () => {
    const reason = 'agent-pan-42-review (role review, PAN-42) may not prompt a worker pane of PAN-42';
    agentMocks.messageAgent.mockResolvedValueOnce({ delivered: false, queuedToMail: false, reason, senderRefusal: reason });

    const response = await handleAgentMessage('agent-pan-42-worker-1', 'change course', undefined, {
      from: { sender: { id: 'agent-pan-42-review', issue: 'PAN-42', role: 'review' }, closesDecision: false },
    });

    expect(response.status).toBe(403);
    expect(decodeJsonResponse(response)).toEqual({ error: reason, code: 'sender-refused', deliveryUnknown: false, retryable: false });
    expect(decisionMocks.closeOpenDecisionOnOperatorMessage).not.toHaveBeenCalled();
  });
});

describe('a message of a person ends the offer of the simple view (PAN-8326)', () => {
  it.each([
    ['/message', postAgentMessageRoute],
    ['/tell', postAgentTellRoute],
  ])('%s counts for a person, not for the internal token', async (door, route) => {
    vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'agents-messaging-internal');
    vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'agents-messaging-session');
    const send = async (headers: Record<string, string>) => {
      const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agents/agent-pan-42${door}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ message: 'Go on' }),
      }));
      const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
        HttpRouter.toHttpEffect(route),
        (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      )));
      return HttpServerResponse.toWeb(response).status;
    };
    expect(await send({ [INTERNAL_TOKEN_HEADER]: 'agents-messaging-internal' })).toBe(200);
    expect(noteNewMessage).not.toHaveBeenCalled();
    expect(await send({ origin: 'http://localhost:3011', cookie: `${DASHBOARD_SESSION_COOKIE}=agents-messaging-session` })).toBe(200);
    expect(noteNewMessage).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });
});

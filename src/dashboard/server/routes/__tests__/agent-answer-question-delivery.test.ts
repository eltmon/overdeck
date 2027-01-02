/**
 * PAN-6149 D-20: answering an AskUserQuestion reports whether the answer reached the agent
 * (`deliveryOk`), so the Linear reply module never says "Sent" for an answer that was not delivered.
 * The field is additive: the status code and the other fields do not change.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deliverAgentMessage: vi.fn(),
  getAgentPendingQuestions: vi.fn(),
}));

vi.mock('../../../../lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
vi.mock('../../../../lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));
vi.mock('../../../../lib/agents/delivery.js', () => ({ deliverAgentMessage: mocks.deliverAgentMessage }));
vi.mock('../../../../lib/agents.js', () => ({
  deliverAgentMessage: mocks.deliverAgentMessage,
  deliverAgentPermissionDecision: vi.fn(),
  getAgentRuntimeState: vi.fn(),
  getAgentState: vi.fn(),
}));
vi.mock('../agents/shared.js', () => ({
  constantTimeTokenEqual: vi.fn(),
  getAgentPendingQuestions: mocks.getAgentPendingQuestions,
  readJsonBody: vi.fn(),
}));

const { handlePostAgentAnswerQuestion } = await import('../agents/permissions.js');
const { givenAnswerSince, resetGivenAnswers } = await import('../../../../lib/given-answers.js');

const agentId = 'agent-eng-42';

beforeEach(() => {
  vi.clearAllMocks();
  resetGivenAnswers();
  mocks.getAgentPendingQuestions.mockResolvedValue([
    {
      toolId: 'tu-1',
      timestamp: '2026-12-14T12:00:00.000Z',
      questions: [{ question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }], multiSelect: false }],
    },
  ]);
});

describe('handlePostAgentAnswerQuestion delivery result (PAN-6149 D-20)', () => {
  it('answers success with deliveryOk false and no status when the delivery failed', async () => {
    mocks.deliverAgentMessage.mockResolvedValue({ ok: false, failure: 'pane gone' });
    const result = await handlePostAgentAnswerQuestion(agentId, { answers: ['Postgres'], toolUseId: 'tu-1' });
    expect(result.status).toBeUndefined();
    expect(result.body).toEqual({ success: true, agentId, delivered: 1, deliveryOk: false, failure: 'pane gone' });
  });

  it('names a reason only when there is one (PAN-8026 D-5)', async () => {
    mocks.deliverAgentMessage.mockResolvedValueOnce({ ok: false });
    const failed = await handlePostAgentAnswerQuestion(agentId, { answers: ['Postgres'], toolUseId: 'tu-1' });
    expect(failed.body).toEqual({ success: true, agentId, delivered: 1, deliveryOk: false });
    mocks.deliverAgentMessage.mockResolvedValueOnce({ ok: true, path: 'tmux' });
    const sent = await handlePostAgentAnswerQuestion(agentId, { answers: ['Postgres'], toolUseId: 'tu-1' });
    expect(sent.body).toEqual({ success: true, agentId, delivered: 1, deliveryOk: true });
  });

  it('answers deliveryOk true when the delivery succeeded', async () => {
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'tmux' });
    const result = await handlePostAgentAnswerQuestion(agentId, { answers: ['Postgres'], toolUseId: 'tu-1' });
    expect(result.status).toBeUndefined();
    expect(result.body).toMatchObject({ success: true, deliveryOk: true });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
  });
});

describe('the note of a given answer (PAN-7905)', () => {
  it('holds the answers under the id of the question that was answered, never the caller\'s', async () => {
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'tmux' });
    await handlePostAgentAnswerQuestion(agentId, { answers: ['Postgres'], toolUseId: 'tu-stale' });
    expect(givenAnswerSince(agentId, 'tu-1', 0)).toEqual({ answers: ['Postgres'] });
    expect(givenAnswerSince(agentId, 'tu-stale', 0)).toBeNull();
  });

  it('is not made when the delivery failed', async () => {
    mocks.deliverAgentMessage.mockResolvedValue({ ok: false, failure: 'pane gone' });
    await handlePostAgentAnswerQuestion(agentId, { answers: ['Postgres'], toolUseId: 'tu-1' });
    expect(givenAnswerSince(agentId, 'tu-1', 0)).toBeNull();
  });
});

it('the agent reads that a teammate answered, and no answer of the operator is noted (PAN-7885)', async () => {
  const { operatorAnsweredBetween, resetOperatorAnswers } = await import('../../../../lib/push/operator-answers.js');
  resetOperatorAnswers();
  mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'tmux' });
  const given = { answers: ['Postgres'], toolUseId: 'tu-1' };
  await handlePostAgentAnswerQuestion(agentId, given, { exactToolUseId: true, answeredBy: 'Teammate mate, approved by the owner of this Overdeck,' });
  expect(mocks.deliverAgentMessage).toHaveBeenLastCalledWith(agentId, 'Teammate mate, approved by the owner of this Overdeck, answered the pending question:\n\nQ: Which DB?\nA: Postgres', 'ask-user-question-answer');
  expect(operatorAnsweredBetween('auq:tu-1', 0, Number.MAX_SAFE_INTEGER)).toBe(false);
  await handlePostAgentAnswerQuestion(agentId, given, { exactToolUseId: true });
  expect(mocks.deliverAgentMessage).toHaveBeenLastCalledWith(agentId, 'Operator answered the pending question:\n\nQ: Which DB?\nA: Postgres', 'ask-user-question-answer');
  expect(operatorAnsweredBetween('auq:tu-1', 0, Number.MAX_SAFE_INTEGER)).toBe(true);
});

it('the agent reads which machine of somebody else answered, also through the door of the operator (PAN-7886)', async () => {
  const { answerQuestionForOperator } = await import('../agents/permissions.js');
  const { operatorAnsweredBetween, resetOperatorAnswers } = await import('../../../../lib/push/operator-answers.js');
  resetOperatorAnswers();
  mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'tmux' });
  const answeredBy = 'Somebody else\'s machine "desk", approved by the owner of this Overdeck,';
  const result = await answerQuestionForOperator(agentId, { answers: ['Postgres'], toolUseId: 'tu-1' }, undefined, { exactToolUseId: true, answeredBy });
  expect(result.body).toMatchObject({ success: true });
  expect(mocks.deliverAgentMessage).toHaveBeenCalledExactlyOnceWith(agentId, `${answeredBy} answered the pending question:\n\nQ: Which DB?\nA: Postgres`, 'ask-user-question-answer');
  expect(operatorAnsweredBetween('auq:tu-1', 0, Number.MAX_SAFE_INTEGER)).toBe(false);
  expect((await answerQuestionForOperator(agentId, { answers: ['x'], toolUseId: 'tu-9' }, undefined, { exactToolUseId: true, answeredBy })).body).toMatchObject({ code: 'decision-closed' });
});

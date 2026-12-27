/**
 * PAN-4383: the open operator decision is derived from the pipeline journal.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

const getAgentStateMock = vi.fn();
const listAgentStatesMock = vi.fn();
vi.mock('../../agents/agent-state-read.js', () => ({
  getAgentState: (id: string) => getAgentStateMock(id),
  listAgentStatesAsync: () => listAgentStatesMock(),
}));

// PAN-6519: decision answers record a delivery fact in an in-memory database.
const factsDb = vi.hoisted(() => ({ current: null as import('../../database/driver.js').SqliteDatabase | null }));
vi.mock('../../overdeck/infra.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../overdeck/infra.js')>(),
  getOverdeckDatabase: () => factsDb.current,
}));
const { openDatabase } = await import('../../database/driver.js');
const { ensureDeliveryFactsTableSync } = await import('../../overdeck/infra.js');

const { appendPipelineEntry, readPipelineJournal } = await import('../pipeline-journal.js');
const {
  OPERATOR_DECISION_TOOL_ID_PREFIX,
  answerOperatorDecision,
  closeOpenDecisionOnOperatorMessage,
  deriveOpenOperatorDecision,
  isOperatorDecisionToolId,
  listOpenOperatorDecisions,
  operatorDecisionAsPendingQuestion,
  readOpenOperatorDecision,
  requestOperatorDecision,
  withdrawOperatorDecision,
} = await import('../operator-decision.js');

let workspace: string;

const ask = (question = 'Rotate the leaked token?') =>
  requestOperatorDecision(workspace, {
    issueId: 'PAN-1',
    agentId: 'agent-pan-1',
    question,
    options: ['Yes', 'No'],
  });

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'operator-decision-'));
  getAgentStateMock.mockReset();
  factsDb.current = openDatabase(':memory:');
  ensureDeliveryFactsTableSync(factsDb.current);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  factsDb.current?.close();
});

describe('deriveOpenOperatorDecision', () => {
  it('returns the requested decision with its questionId, question and options', () => {
    const requested = ask();
    const open = readOpenOperatorDecision(workspace);
    expect(open).toEqual(requested);
    expect(open?.questionId).toMatch(/^od-[0-9a-f]{8}$/);
    expect(open?.question).toBe('Rotate the leaked token?');
    expect(open?.options).toEqual(['Yes', 'No']);
    expect(readPipelineJournal(workspace)[0]).toMatchObject({
      type: 'operator.decision-requested',
      source: 'pan-ask',
      data: { agentId: 'agent-pan-1' },
    });
  });

  it('is closed by an answered entry with the same questionId', () => {
    const decision = ask();
    answerOperatorDecision(workspace, decision, 'Yes', 'dashboard-answer');
    expect(readOpenOperatorDecision(workspace)).toBeNull();
    expect(readPipelineJournal(workspace).at(-1)).toMatchObject({
      type: 'operator.decision-answered',
      source: 'dashboard-answer',
      data: { questionId: decision.questionId, answer: 'Yes', via: 'dashboard-answer' },
    });
  });

  it('is closed by a withdrawn entry with the same questionId', () => {
    withdrawOperatorDecision(workspace, ask());
    expect(readOpenOperatorDecision(workspace)).toBeNull();
  });

  it('is closed by a later verification.started entry', () => {
    ask();
    appendPipelineEntry(workspace, { type: 'verification.started', issueId: 'PAN-1', source: 'pan-done' });
    expect(readOpenOperatorDecision(workspace)).toBeNull();
  });

  it('returns the newer request when two are open', () => {
    const older = ask('first?');
    const newer = ask('second?');
    const open = readOpenOperatorDecision(workspace);
    expect(open?.questionId).toBe(newer.questionId);
    expect(open?.question).toBe('second?');
    // Answering the superseded one leaves the newer one open.
    answerOperatorDecision(workspace, older, 'Yes', 'pan-tell');
    expect(readOpenOperatorDecision(workspace)?.questionId).toBe(newer.questionId);
  });

  it('stays open when the answer names another questionId', () => {
    const decision = ask();
    answerOperatorDecision(workspace, { ...decision, questionId: 'od-other' }, 'Yes', 'pan-tell');
    expect(readOpenOperatorDecision(workspace)?.questionId).toBe(decision.questionId);
  });

  it('ignores requests with malformed data', () => {
    expect(deriveOpenOperatorDecision([
      { at: '2026-09-29T00:00:00Z', type: 'operator.decision-requested', issueId: 'PAN-1', data: { question: 'q', options: ['a'] } },
      { at: '2026-09-29T00:00:01Z', type: 'operator.decision-requested', issueId: 'PAN-1', data: { questionId: 'od-1', question: 'q', options: [1, 2] } },
      { at: '2026-09-29T00:00:02Z', type: 'operator.decision-requested', issueId: 'PAN-1' },
    ])).toBeNull();
  });

  it('truncates a long answer to 2000 characters', () => {
    answerOperatorDecision(workspace, ask(), 'x'.repeat(5000), 'pan-tell');
    expect((readPipelineJournal(workspace).at(-1)?.data?.answer as string).length).toBe(2000);
  });
});

describe('listOpenOperatorDecisions', () => {
  it('lists the open question of the asking agent only, and all of them without an agent', async () => {
    const other = mkdtempSync(join(tmpdir(), 'operator-decision-b-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-12-27T10:00:00Z');
      const first = requestOperatorDecision(other, { issueId: 'PAN-2', agentId: 'agent-pan-2', question: 'B?', options: ['Yes', 'No'] });
      vi.setSystemTime('2026-12-27T10:01:00Z');
      const second = ask('A?');
      const states = [
        { id: 'agent-pan-1', workspace },
        { id: 'agent-pan-1-review', workspace },
        { id: 'agent-pan-2', workspace: other },
      ];
      listAgentStatesMock.mockResolvedValue(states);
      getAgentStateMock.mockImplementation((id: string) => states.find((state) => state.id === id) ?? null);

      expect(await listOpenOperatorDecisions('Agent-PAN-1')).toEqual([second]);
      // The reviewer shares the workspace but did not ask.
      expect(await listOpenOperatorDecisions('agent-pan-1-review')).toEqual([]);
      expect(await listOpenOperatorDecisions()).toEqual([first, second]);
    } finally {
      vi.useRealTimers();
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('operatorDecisionAsPendingQuestion', () => {
  it('maps the decision to a pending AskUserQuestion shape', () => {
    const decision = { ...ask(), context: 'Push protection blocked the branch.' };
    const pending = operatorDecisionAsPendingQuestion(decision);
    expect(pending.toolId).toBe(`${OPERATOR_DECISION_TOOL_ID_PREFIX}${decision.questionId}`);
    expect(isOperatorDecisionToolId(pending.toolId)).toBe(true);
    expect(isOperatorDecisionToolId('toolu_123')).toBe(false);
    expect(pending.timestamp).toBe(decision.askedAt);
    expect(pending.questions).toEqual([{
      question: 'Rotate the leaked token?',
      context: 'Push protection blocked the branch.',
      header: 'Decision',
      multiSelect: false,
      options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }],
    }]);
  });

  it('omits the context key when the decision has no context', () => {
    const pending = operatorDecisionAsPendingQuestion(ask());
    expect(pending.questions[0]).toEqual({
      question: 'Rotate the leaked token?',
      header: 'Decision',
      multiSelect: false,
      options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }],
    });
    expect(pending.questions[0]).not.toHaveProperty('context');
  });
});

describe('closeOpenDecisionOnOperatorMessage', () => {
  it('answers the open decision for the asking agent', () => {
    ask();
    getAgentStateMock.mockReturnValue({ workspace });
    expect(closeOpenDecisionOnOperatorMessage('AGENT-PAN-1', 'go ahead', 'pan-tell')).toBe(true);
    expect(readOpenOperatorDecision(workspace)).toBeNull();
  });

  it('returns false and appends nothing for another agent', () => {
    ask();
    getAgentStateMock.mockReturnValue({ workspace });
    const before = readPipelineJournal(workspace).length;
    expect(closeOpenDecisionOnOperatorMessage('agent-pan-2', 'go ahead', 'pan-tell')).toBe(false);
    expect(readPipelineJournal(workspace)).toHaveLength(before);
  });

  it('returns false when the agent state cannot be read', () => {
    ask();
    getAgentStateMock.mockImplementation(() => { throw new Error('boom'); });
    expect(closeOpenDecisionOnOperatorMessage('agent-pan-1', 'go ahead', 'pan-tell')).toBe(false);
    expect(readOpenOperatorDecision(workspace)).not.toBeNull();
  });
});

describe('decision-answered delivery fact (PAN-6519)', () => {
  it('records one fact per question id when the same decision is answered twice', () => {
    const decision = ask();
    answerOperatorDecision(workspace, decision, 'Yes', 'dashboard-answer');
    answerOperatorDecision(workspace, decision, 'No', 'pan-tell');

    const facts = factsDb.current!.prepare(
      "SELECT issue_id, dedupe_key FROM delivery_facts WHERE kind = 'decision-answered'",
    ).all();
    expect(facts).toEqual([{ issue_id: 'PAN-1', dedupe_key: `decision-answered:PAN-1:${decision.questionId}` }]);
    expect(readPipelineJournal(workspace).filter((entry) => entry.type === 'operator.decision-answered')).toHaveLength(2);
  });

  it('keeps the journal entry data unchanged', () => {
    const decision = ask();
    answerOperatorDecision(workspace, decision, 'Yes', 'dashboard-answer');

    expect(readPipelineJournal(workspace).at(-1)).toMatchObject({
      type: 'operator.decision-answered',
      issueId: 'PAN-1',
      source: 'dashboard-answer',
      data: { questionId: decision.questionId, agentId: 'agent-pan-1', answer: 'Yes', via: 'dashboard-answer' },
    });
  });
});

/**
 * PAN-8132: a conversation has no agent state, and on Herdr no tmux pane leads to its folder. The
 * agent route finds its question in the transcript that the conversation itself names.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'herdr' })),
  resolveSessionFile: vi.fn(),
}));

vi.mock('../../../../lib/agents.js', () => ({
  deliverAgentMessage: mocks.deliverAgentMessage,
  deliverAgentPermissionDecision: vi.fn(),
  getAgentRuntimeState: vi.fn(),
  getAgentState: vi.fn(() => null),
}));
vi.mock('../../../../lib/overdeck/conversations.js', async (original) => ({
  ...await original<object>(),
  getConversationByTmuxSession: (session: string) => (session === 'conv-first' ? { name: 'first', tmuxSession: session } : null),
}));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({ resolveSessionFile: mocks.resolveSessionFile }));
vi.mock('../agents/shared.js', async () => ({
  constantTimeTokenEqual: vi.fn(),
  getAgentPendingQuestions: (await import('../../../../lib/agent-enrichment.js')).getAgentPendingQuestions,
  readJsonBody: vi.fn(),
}));

const { handlePostAgentAnswerQuestion } = await import('../agents/permissions.js');

let folder: string;
const line = (type: string, content: unknown) =>
  JSON.stringify({ type, timestamp: '2026-12-30T22:11:37.000Z', message: { role: type, content } });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'conv-question-'));
  const transcript = join(folder, 'session.jsonl');
  // What Claude Code writes when Overdeck's hook refuses the tool and the agent asks as text.
  writeFileSync(transcript, `${[
    line('assistant', [{ type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }] } }]),
    line('user', [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'PreToolUse:AskUserQuestion hook error: Your question has been surfaced to the operator in the Overdeck dashboard (PAN-1520), where they answer it directly.' }]),
    line('assistant', [{ type: 'text', text: 'Which color?' }]),
  ].join('\n')}\n`);
  mocks.resolveSessionFile.mockResolvedValue(transcript);
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

describe('answer-question for a conversation', () => {
  it('finds the question in the transcript of the conversation and sends the answer', async () => {
    const result = await handlePostAgentAnswerQuestion('conv-first', { answers: ['Blue'], toolUseId: 'toolu_1' });
    expect(result.body).toMatchObject({ success: true, deliveryOk: true });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
      'conv-first', 'Operator answered the pending question:\n\nQ: Which color?\nA: Blue', 'ask-user-question-answer');
  });
});

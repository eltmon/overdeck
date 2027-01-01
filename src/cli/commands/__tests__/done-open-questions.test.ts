/** PAN-8361: `pan done` names the open questions of the agent that is about to end. */
import { describe, expect, it, vi } from 'vitest';

import { DashboardUnreachableError } from '../dashboard-call.js';
import { openQuestionNotice } from '../done-open-questions.js';

const question = (overrides: Record<string, unknown> = {}) => ({
  id: 'q-0000000a', askerKind: 'agent', askerId: 'agent-pan-1', issueId: 'PAN-1', title: 'Which region?', status: 'open', ...overrides,
});
const notice = (questions: unknown, agentId?: string) => openQuestionNotice('PAN-1', {
  call: vi.fn(async () => Response.json({ questions })), env: { OVERDECK_AGENT_ID: agentId },
});

describe('openQuestionNotice', () => {
  it('names each open question of the agent and how to close one', async () => {
    expect(await notice([question()], 'agent-pan-1')).toBe([
      'You have 1 open question to the operator:',
      '  q-0000000a  Which region?',
      'Close a settled one with pan ask resolve <id>. Leave the others open: the answer still reaches the issue after you end.',
    ].join('\n'));
    expect(await notice([question(), question({ id: 'q-0000000b' })], 'agent-pan-1')).toContain('You have 2 open questions to the operator:');
  });

  it('counts the questions of the conversation that runs it, also under its session name', async () => {
    const asked = question({ askerKind: 'conversation', askerId: 'chat', issueId: null });
    expect(await notice([asked], 'chat')).toContain('q-0000000a');
    expect(await notice([asked], 'conv-chat')).toContain('q-0000000a');
  });

  it('counts what an agent asked for this issue when the environment names no agent', async () => {
    expect(await notice([question({ issueId: 'pan-1' })])).toContain('q-0000000a');
  });

  it.each([
    ['is answered', { status: 'sent' }],
    ['is of another agent and issue', { askerId: 'agent-pan-2', issueId: 'PAN-2' }],
    ['is of a conversation about this issue', { askerKind: 'conversation', askerId: 'other' }],
  ])('says nothing about a question that %s', async (_name, overrides) => {
    expect(await notice([question(overrides)], 'agent-pan-1')).toBeNull();
  });

  it.each<[string, () => Promise<Response>]>([
    ['does not answer', async () => { throw new DashboardUnreachableError('refused'); }],
    ['is too slow', async () => { throw new DOMException('timed out', 'TimeoutError'); }],
    ['answers an error', async () => Response.json({ error: 'no' }, { status: 500 })],
    ['sends an unreadable body', async () => new Response('<html>')],
    ['sends no list', async () => Response.json({})],
  ])('says nothing when the dashboard %s', async (_name, call) => {
    expect(await openQuestionNotice('PAN-1', { call, env: {} })).toBeNull();
  });

  it('waits for the dashboard at most 5 seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const call = vi.fn(async (_path: string, _init: { method: string; signal?: AbortSignal }) => Response.json({ questions: [] }));
    await openQuestionNotice('PAN-1', { call, env: {} });
    expect(timeout).toHaveBeenCalledWith(5_000);
    expect(call).toHaveBeenCalledWith('/api/questions', { method: 'GET', signal: timeout.mock.results[0]!.value });
    timeout.mockRestore();
  });
});

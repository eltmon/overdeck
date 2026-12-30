/**
 * PAN-4268: the composer route moves Claude Code's typed input to the main
 * agent before pasting, and refuses with 409 `input-target-not-main` when it
 * cannot confirm the switch.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EnsureMainResult } from '../../agents/input-target.js';

const deliverAgentMessage = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ ok: true, path: 'tmux' })));
const callOrder = vi.hoisted(() => [] as string[]);
const getPendingQuestions = vi.hoisted(() => vi.fn(async (_file: string) => [] as Array<{ toolId: string }>));

vi.mock('../../agent-enrichment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent-enrichment.js')>()),
  getPendingQuestions,
}));

vi.mock('../../agents.js', () => ({
  deliverAgentMessage: vi.fn(async (...args: unknown[]) => {
    callOrder.push('deliver');
    return deliverAgentMessage(...args);
  }),
  injectPiConversationMemory: vi.fn(async (_ctx: unknown, message: string) => message),
}));
vi.mock('../../../dashboard/server/http-helpers.js', () => ({
  jsonResponse: vi.fn((body: unknown, options?: number | { status?: number }) => {
    const status = typeof options === 'number' ? options : options?.status ?? 200;
    return { status, body };
  }),
}));

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-conv-message-input-target-'));
  process.env.OVERDECK_HOME = testHome;
  deliverAgentMessage.mockClear();
  getPendingQuestions.mockReset();
  getPendingQuestions.mockResolvedValue([]);
  callOrder.length = 0;
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

async function send(harness: 'claude-code' | 'codex', ensure: (agentId: string) => Promise<EnsureMainResult>) {
  const { createConversation } = await import('../conversations.js');
  const { handleConversationMessage } = await import('../conversation-message.js');
  createConversation({
    name: `${harness}-conv`,
    tmuxSession: `conv-${harness}`,
    cwd: '/tmp',
    harness,
    status: 'active',
    titleSource: 'manual',
    title: 'Manual',
  });
  return (await handleConversationMessage(`${harness}-conv`, { message: 'hello' }, {
    resolveSessionFile: async () => null,
    generateAiTitle: async () => {},
    ensureMainInputTarget: ensure,
    conversationPendingPermission: async () => null,
  })) as unknown as { status: number; body: Record<string, unknown> };
}

describe('handleConversationMessage input-target check', () => {
  it('answers 409 input-target-not-main and pastes nothing when ensure refuses', async () => {
    const ensure = vi.fn(async (): Promise<EnsureMainResult> => ({
      ok: false,
      reason: "Could not move keyboard focus into Claude Code's agent selector.",
      inputTarget: { subagent: 'Counter run' },
    }));
    const response = await send('claude-code', ensure);
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: "Could not move keyboard focus into Claude Code's agent selector.",
      code: 'input-target-not-main',
      inputTarget: { subagent: 'Counter run' },
      deliveryUnknown: false,
      retryable: true,
    });
    expect(ensure).toHaveBeenCalledWith('conv-claude-code');
    expect(deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('switches before delivering and reports the subagent it switched from', async () => {
    const ensure = vi.fn(async (): Promise<EnsureMainResult> => {
      callOrder.push('ensure');
      return { ok: true, check: 'switched', switchedFromSubagent: 'Counter run' };
    });
    const response = await send('claude-code', ensure);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, inputTarget: 'main', switchedFromSubagent: 'Counter run' });
    expect(deliverAgentMessage).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['ensure', 'deliver']);
  });

  it('never runs the check for a codex conversation', async () => {
    const ensure = vi.fn(async (): Promise<EnsureMainResult> => ({ ok: true, check: 'already-main' }));
    const response = await send('codex', ensure);
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty('inputTarget');
    expect(ensure).not.toHaveBeenCalled();
    expect(deliverAgentMessage).toHaveBeenCalledTimes(1);
  });
});

describe('handleConversationMessage answer notes (PAN-5111)', () => {
  async function answer(body: Record<string, unknown>, sender?: { id: string }) {
    const { createConversation } = await import('../conversations.js');
    const { handleConversationMessage } = await import('../conversation-message.js');
    createConversation({
      name: 'answer-conv',
      tmuxSession: 'conv-answer',
      cwd: '/tmp',
      harness: 'codex',
      status: 'active',
      titleSource: 'manual',
      title: 'Manual',
    });
    return (await handleConversationMessage('answer-conv', { message: 'Use main', ...body }, {
      resolveSessionFile: async () => '/tmp/session.jsonl',
      generateAiTitle: async () => {},
      conversationPendingPermission: async () => null,
      ...(sender ? { sender } : {}),
    })) as unknown as { status: number; body: Record<string, unknown> };
  }

  async function noted(key: string): Promise<boolean> {
    const { operatorAnsweredBetween } = await import('../../push/operator-answers.js');
    return operatorAnsweredBetween(key, 0, Number.MAX_SAFE_INTEGER);
  }

  beforeEach(async () => {
    const { resetOperatorAnswers } = await import('../../push/operator-answers.js');
    const { resetGivenAnswers } = await import('../../given-answers.js');
    resetOperatorAnswers();
    resetGivenAnswers();
  });

  async function givenFor(ref: string): Promise<unknown> {
    const { givenAnswerSince } = await import('../../given-answers.js');
    return givenAnswerSince('answer-conv', ref, 0);
  }

  it('PAN-7905: keeps the answering message for the closed message of a chat ask', async () => {
    getPendingQuestions.mockResolvedValue([{ toolId: 'toolu_live' }]);
    await answer({ answersToolUseId: 'toolu_live' });
    expect(await givenFor('toolu_live')).toEqual({ message: 'Use main' });
    await answer({ answersToolUseId: 'toolu_stale' });
    expect(await givenFor('toolu_stale')).toBeNull();
    deliverAgentMessage.mockResolvedValueOnce({ ok: false, path: 'tmux' });
    getPendingQuestions.mockResolvedValue([{ toolId: 'toolu_next' }]);
    await answer({ answersToolUseId: 'toolu_next' });
    expect(await givenFor('toolu_next')).toBeNull();
  });

  it('notes a pending question after a successful delivery', async () => {
    getPendingQuestions.mockResolvedValue([{ toolId: 'toolu_live' }]);
    const response = await answer({ answersToolUseId: 'toolu_live' });
    expect(response.status).toBe(200);
    expect(getPendingQuestions).toHaveBeenCalledWith('/tmp/session.jsonl');
    expect(await noted('auq:toolu_live')).toBe(true);
  });

  it.each([
    ['the operator', `conv-operator-${process.pid}`, true],
    ['another conversation', 'conv-helper', false],
  ])('PAN-6286: a delivered answer from %s is noted only when it is the operator\'s', async (_who, id, expected) => {
    getPendingQuestions.mockResolvedValue([{ toolId: 'toolu_live' }]);
    const response = await answer({ answersToolUseId: 'toolu_live' }, { id });
    expect(response.status).toBe(200);
    expect(await noted('auq:toolu_live')).toBe(expected);
  });

  it('writes no note for a question that is not pending', async () => {
    getPendingQuestions.mockResolvedValue([{ toolId: 'toolu_live' }]);
    await answer({ answersToolUseId: 'toolu_stale' });
    expect(await noted('auq:toolu_stale')).toBe(false);
  });

  it('writes no note when delivery fails', async () => {
    getPendingQuestions.mockResolvedValue([{ toolId: 'toolu_live' }]);
    deliverAgentMessage.mockResolvedValueOnce({ ok: false, path: 'tmux' });
    const response = await answer({ answersToolUseId: 'toolu_live' });
    expect(response.status).toBe(502);
    expect(await noted('auq:toolu_live')).toBe(false);
  });

  it('checks nothing and notes nothing without the field', async () => {
    await answer({});
    expect(getPendingQuestions).not.toHaveBeenCalled();
  });
});

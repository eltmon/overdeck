/**
 * PAN-6360 trigger 1 (composer send): a conversation still on the old Claude
 * account moves before the message is delivered; a failed move keeps the
 * message in the composer (502 not-delivered) and delivers nothing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StrandedUseOutcome } from '../../claude-account-use.js';

vi.mock('../../agents.js', () => ({
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'tmux' })),
  injectPiConversationMemory: vi.fn(async (_ctx: unknown, message: string) => message),
}));
vi.mock('../../../dashboard/server/http-helpers.js', () => ({
  jsonResponse: vi.fn((body: unknown, options?: number | { status?: number }) => {
    const status = typeof options === 'number' ? options : options?.status ?? 200;
    return { status, body };
  }),
}));

const { controlChannelMock } = vi.hoisted(() => ({ controlChannelMock: vi.fn(async () => undefined) }));
vi.mock('../conversation-delivery.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deliverConversationViaControlChannel: controlChannelMock,
}));

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'pan-conv-message-account-move-'));
  process.env.OVERDECK_HOME = testHome;
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function send(outcome: StrandedUseOutcome) {
  const { createConversation } = await import('../conversations.js');
  const { handleConversationMessage } = await import('../conversation-message.js');
  createConversation({
    name: 'moving-conv',
    tmuxSession: 'conv-moving',
    cwd: '/tmp',
    harness: 'claude-code',
    status: 'active',
    titleSource: 'manual',
    title: 'Manual',
  });
  const order: string[] = [];
  const ensure = vi.fn(async () => {
    order.push('move');
    return outcome;
  });
  const deliver = vi.fn(async () => {
    order.push('deliver');
    return { ok: true, path: 'tmux' as const };
  });
  const ensureMain = vi.fn(async () => {
    order.push('ensure-main');
    return { ok: true as const, inputTarget: 'main' as const };
  });
  const response = (await handleConversationMessage('moving-conv', { message: 'hello again' }, {
    resolveSessionFile: async () => null,
    generateAiTitle: async () => {},
    ensureMainInputTarget: ensureMain,
    conversationPendingPermission: async () => null,
    deliverAgentMessage: deliver,
    ensureOnCurrentClaudeAccount: ensure,
  })) as unknown as { status: number; body: Record<string, unknown> };
  return { response, ensure, deliver, order };
}

describe('handleConversationMessage: PAN-6360 trigger 1 (composer send)', () => {
  it('moves a stranded conversation before any pane work, then delivers the message', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { response, ensure, deliver, order } = await send({ outcome: 'moved' });

    expect(ensure).toHaveBeenCalledWith('conv-moving', 'composer');
    expect(deliver).toHaveBeenCalledWith('conv-moving', 'hello again', 'conversation-message', expect.anything(), { origin: 'system' });
    expect(order).toEqual(['move', 'ensure-main', 'deliver']);
    expect(response.status).toBeLessThan(300);
  });

  it('a failed move answers 502 not-delivered with the move error and delivers nothing', async () => {
    const { response, deliver } = await send({ outcome: 'failed', error: 'Restart failed; see the dashboard log' });

    expect(deliver).not.toHaveBeenCalled();
    expect(response).toEqual({
      status: 502,
      body: {
        error: 'Not delivered: moving this session to the current Claude account failed: Restart failed; see the dashboard log',
        code: 'not-delivered',
        deliveryUnknown: false,
        retryable: true,
      },
    });
  });

  it('a session that is not stranded is delivered exactly as before', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { deliver, order } = await send({ outcome: 'not-stranded' });

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['move', 'ensure-main', 'deliver']);
  });
});

/**
 * PAN-5852 D-17 — one rewind at a time, and no message send while a rewind runs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EnsureMainResult } from '../../agents/input-target.js';
import { isRewinding, tryLockRewind, unlockRewind } from '../../conversations/rewind-lock.js';

vi.mock('../../agents.js', () => ({
  deliverAgentMessage: vi.fn(async () => ({ ok: true, path: 'herdr' })),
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
  testHome = mkdtempSync(join(tmpdir(), 'pan-conv-rewind-lock-'));
  process.env.OVERDECK_HOME = testHome;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  unlockRewind('lock-conv');
  unlockRewind('c1');
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('rewind lock (PAN-5852 D-17)', () => {
  it('admits one rewind per conversation until it unlocks', () => {
    expect(tryLockRewind('c1')).toBe(true);
    expect(isRewinding('c1')).toBe(true);
    expect(tryLockRewind('c1')).toBe(false);
    expect(tryLockRewind('c2')).toBe(true);
    unlockRewind('c2');
    unlockRewind('c1');
    expect(isRewinding('c1')).toBe(false);
    expect(tryLockRewind('c1')).toBe(true);
  });

  it('refuses a message with 409 rewinding while the lock is held, and delivers nothing', async () => {
    const { createConversation } = await import('../conversations.js');
    const { handleConversationMessage } = await import('../conversation-message.js');
    createConversation({ name: 'lock-conv', tmuxSession: 'conv-lock', cwd: testHome, harness: 'claude-code', status: 'active', titleSource: 'manual', title: 'Manual' });
    const deliver = vi.fn(async () => ({ ok: true as const, path: 'herdr' as const }));
    const deps = {
      resolveSessionFile: async () => null,
      generateAiTitle: async () => {},
      conversationPendingPermission: async () => null,
      ensureMainInputTarget: async (): Promise<EnsureMainResult> => ({ ok: true, inputTarget: 'main' }),
      deliverAgentMessage: deliver,
    };
    expect(tryLockRewind('lock-conv')).toBe(true);
    const refused = (await handleConversationMessage('lock-conv', { message: 'hello' }, deps)) as unknown as { status: number; body: unknown };
    expect(refused).toEqual({ status: 409, body: { error: 'Rewinding conversation', code: 'rewinding', retryable: true } });
    expect(deliver).not.toHaveBeenCalled();

    unlockRewind('lock-conv');
    const sent = (await handleConversationMessage('lock-conv', { message: 'hello' }, deps)) as unknown as { status: number };
    expect(sent.status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

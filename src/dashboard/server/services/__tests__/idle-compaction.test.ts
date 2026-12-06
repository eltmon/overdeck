/** PAN-6057 WI-33: the opt-in before-cache-expiry compaction patrol, with fake timers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import type { PlanUsageIdleCompaction } from '../../../../lib/plan-usage/config.js';

const { IDLE_COMPACTION_TICK_MS, _resetIdleCompactionForTests, startIdleCompaction } = await import('../idle-compaction.js');

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function setup(mode: PlanUsageIdleCompaction, usage: { estimatedTokens: number; lastTurnAt: string }, harness = 'claude-code') {
  const sent: string[] = [];
  const recorded: number[] = [];
  const conv = { name: 'big', tmuxSession: 'conv-big', title: 'Big', harness, model: 'claude-opus-5-5' } as unknown as LegacyConversation;
  startIdleCompaction({
    now: () => Date.now(),
    mode: () => mode,
    listConversations: async () => [conv],
    isWorking: () => false,
    contextUsage: async () => usage,
    sendCompact: async (name) => { sent.push(name); return { ok: true }; },
    record: (_conv, tokens) => void recorded.push(tokens),
  });
  return { sent, recorded };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  _resetIdleCompactionForTests();
  vi.useRealTimers();
});

describe('idle compaction patrol (PAN-6057)', () => {
  it('compacts a 250k-token conversation idle for 55 minutes once across two ticks (idle-compaction-patrol.ac1)', async () => {
    const { sent, recorded } = setup('before_cache_expiry', { estimatedTokens: 250_000, lastTurnAt: minutesAgo(55) });
    await vi.advanceTimersByTimeAsync(IDLE_COMPACTION_TICK_MS);
    await vi.advanceTimersByTimeAsync(IDLE_COMPACTION_TICK_MS);
    expect(sent).toEqual(['big']);
    expect(recorded).toEqual([250_000]);
  });

  it('sends nothing in on_return mode (idle-compaction-patrol.ac2)', async () => {
    const { sent } = setup('on_return', { estimatedTokens: 250_000, lastTurnAt: minutesAgo(55) });
    await vi.advanceTimersByTimeAsync(2 * IDLE_COMPACTION_TICK_MS);
    expect(sent).toEqual([]);
  });

  it('skips a conversation idle for 65 minutes (idle-compaction-patrol.ac3)', async () => {
    const { sent } = setup('before_cache_expiry', { estimatedTokens: 250_000, lastTurnAt: minutesAgo(65 - 1) });
    vi.setSystemTime(NOW + 60_000);
    await vi.advanceTimersByTimeAsync(IDLE_COMPACTION_TICK_MS);
    expect(sent).toEqual([]);
  });

  it('skips a conversation under 200k tokens and a non-Claude conversation (idle-compaction-patrol.ac3)', async () => {
    const small = setup('before_cache_expiry', { estimatedTokens: 150_000, lastTurnAt: minutesAgo(55) });
    await vi.advanceTimersByTimeAsync(IDLE_COMPACTION_TICK_MS);
    expect(small.sent).toEqual([]);
    _resetIdleCompactionForTests();
    const codex = setup('before_cache_expiry', { estimatedTokens: 250_000, lastTurnAt: minutesAgo(55) }, 'codex');
    await vi.advanceTimersByTimeAsync(IDLE_COMPACTION_TICK_MS);
    expect(codex.sent).toEqual([]);
  });
});

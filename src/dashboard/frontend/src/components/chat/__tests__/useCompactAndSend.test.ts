/** PAN-6057 WI-32: when the composer offers compact-and-send. */
import { describe, expect, it } from 'vitest';
import type { ContextWindowSnapshot } from '../../../lib/contextWindow';
import { shouldOfferCompactAndSend } from '../useCompactAndSend';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

function usage(usedTokens: number, lastTurnAt: string): ContextWindowSnapshot {
  return { usedTokens, maxTokens: 1_000_000, usedPercentage: usedTokens / 10_000, remainingTokens: 1_000_000 - usedTokens, remainingPercentage: 75, activeBytes: 0, lastTurnAt };
}

const base = { idleCompaction: 'on_return' as const, harness: 'claude-code', isWorking: false, nowMs: NOW };

describe('shouldOfferCompactAndSend (PAN-6057)', () => {
  it('offers for an idle Claude Code conversation at 250k tokens last active 90 minutes ago (compact-send-ui.ac1)', () => {
    expect(shouldOfferCompactAndSend({ ...base, usage: usage(250_000, minutesAgo(90)) })).toBe(true);
  });

  it('does not offer within the cache lifetime or with idle_compaction never (compact-send-ui.ac2)', () => {
    expect(shouldOfferCompactAndSend({ ...base, usage: usage(250_000, minutesAgo(30)) })).toBe(false);
    expect(shouldOfferCompactAndSend({ ...base, idleCompaction: 'never', usage: usage(250_000, minutesAgo(90)) })).toBe(false);
  });

  it('does not offer for a small context, a working conversation or another harness', () => {
    expect(shouldOfferCompactAndSend({ ...base, usage: usage(150_000, minutesAgo(90)) })).toBe(false);
    expect(shouldOfferCompactAndSend({ ...base, isWorking: true, usage: usage(250_000, minutesAgo(90)) })).toBe(false);
    expect(shouldOfferCompactAndSend({ ...base, harness: 'codex', usage: usage(250_000, minutesAgo(90)) })).toBe(false);
  });
});

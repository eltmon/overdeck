/** PAN-6057 WI-25: which model a new conversation starts on. */
import { describe, expect, it } from 'vitest';

import type { PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { resolveNewConversationModel } from '../fallbackModel';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const RESET = '2026-12-08T19:00:00.000Z';

function provider(id: 'claude' | 'codex', window: Partial<PlanUsageWindow>) {
  const key = `${id}:native`;
  return {
    id, name: id, plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: key,
    accounts: [{
      key, provider: id, label: key, email: null, isNative: true, plan: null, status: 'ok' as const, error: null, stale: false,
      source: 'oauth' as const, checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
      windows: [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 10, resetsAt: RESET, windowMinutes: 10080, modelScope: null, limitReached: false, ...window }],
    }],
  };
}

function snapshot(claude: Partial<PlanUsageWindow>, codex: Partial<PlanUsageWindow> = {}): PlanUsageSnapshot {
  return { generatedAt: new Date(NOW).toISOString(), refreshMinutes: 5, claudePolling: true, providers: [provider('claude', claude), provider('codex', codex)] };
}

const FIXTURES: Array<PlanUsageSnapshot | null> = [
  null,
  snapshot({}),
  snapshot({ usedPercent: 85 }),
  snapshot({ limitReached: true, usedPercent: 100 }),
  snapshot({ limitReached: true }, { limitReached: true }),
];

describe('resolveNewConversationModel (PAN-6057)', () => {
  it('never substitutes without a fallback model, even when the default is exhausted (fallback-resolve.ac1)', () => {
    for (const fixture of FIXTURES) {
      expect(resolveNewConversationModel({ defaultModel: 'claude-opus-5-5', harness: 'claude-code', fallbackModel: null, snapshot: fixture, nowMs: NOW }))
        .toEqual({ model: 'claude-opus-5-5', fallbackFrom: null });
    }
  });

  it('starts on the fallback when the default plan is used up and the fallback has room (fallback-resolve.ac2)', () => {
    expect(resolveNewConversationModel({
      defaultModel: 'claude-opus-5-5', harness: 'claude-code', fallbackModel: 'gpt-5.6', snapshot: snapshot({ limitReached: true }), nowMs: NOW,
    })).toEqual({
      model: 'gpt-5.6',
      fallbackFrom: { model: 'claude-opus-5-5', provider: 'claude', resetsAt: RESET, windowLabel: 'Weekly' },
    });
  });

  it('keeps the default when the fallback is used up too, equals the default, or the default has room (fallback-resolve.ac3)', () => {
    const base = { defaultModel: 'claude-opus-5-5', harness: 'claude-code', nowMs: NOW };
    expect(resolveNewConversationModel({ ...base, fallbackModel: 'gpt-5.6', snapshot: snapshot({ limitReached: true }, { limitReached: true }) }).model).toBe('claude-opus-5-5');
    expect(resolveNewConversationModel({ ...base, fallbackModel: 'claude-opus-5-5', snapshot: snapshot({ limitReached: true }) }).fallbackFrom).toBeNull();
    expect(resolveNewConversationModel({ ...base, fallbackModel: 'gpt-5.6', snapshot: snapshot({ usedPercent: 90 }) }).model).toBe('claude-opus-5-5');
  });
});

it('starts on the successor of a fallback model that is no longer offered (PAN-8044)', () => {
  const base = { harness: 'claude-code', snapshot: snapshot({ limitReached: true }), nowMs: NOW };
  expect(resolveNewConversationModel({ ...base, defaultModel: 'claude-opus-5-5', fallbackModel: 'grok-build-0.1' }).model).toBe('grok-4.7');
  // A fallback whose successor is the default itself changes nothing.
  expect(resolveNewConversationModel({ ...base, defaultModel: 'claude-opus-4-7', fallbackModel: 'claude-opus-4-5' }).fallbackFrom).toBeNull();
});

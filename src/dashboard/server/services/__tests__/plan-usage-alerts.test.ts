/** PAN-6057 WI-18: near-limit and exhaustion activity entries from plan-usage snapshots. */
import { describe, expect, it } from 'vitest';

import type { PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { alertPlanUsageSnapshot, type PlanUsageAlertDeps } from '../plan-usage-alerts.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const RESET = '2026-12-08T18:59:59.786Z';

function snapshot(windows: Array<Partial<PlanUsageWindow>>): PlanUsageSnapshot {
  return {
    generatedAt: new Date(NOW).toISOString(),
    refreshMinutes: 5,
    claudePolling: true,
    providers: [{
      id: 'claude', name: 'Claude', plan: 'Max', planLong: null, manageUsageUrl: null, activeAccountKey: 'claude:native',
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: null, isNative: true, plan: 'Max',
        status: 'ok', error: null, stale: false, source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null,
        breakdown: [], routingRank: null,
        windows: windows.map((w) => ({
          id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 0, resetsAt: RESET,
          windowMinutes: 10080, modelScope: null, limitReached: false, ...w,
        } as PlanUsageWindow)),
      }],
    }],
  };
}

/** An in-memory durable store: the first emit of an id is appended, every later one a duplicate. */
function world(notify = true) {
  const seen = new Set<string>();
  const entries: Array<{ id: string; level: string; message: string; desktop?: boolean; outcome: string }> = [];
  const tts: string[] = [];
  const deps: PlanUsageAlertDeps = {
    now: () => NOW,
    config: () => ({ warnPercent: 80, notify }),
    emitOnce: async (options) => {
      const outcome = seen.has(options.id) ? 'duplicate' : 'appended';
      seen.add(options.id);
      entries.push({ id: options.id, level: options.level, message: options.message, desktop: options.desktop, outcome });
      return outcome;
    },
    emitTts: (options) => void tts.push(options.utterance),
  };
  return { deps, entries, tts };
}

describe('alertPlanUsageSnapshot (PAN-6057)', () => {
  it('emits one near-limit entry for a window at 84 % (near-limit-server.ac1)', async () => {
    const { deps, entries, tts } = world();
    await alertPlanUsageSnapshot(snapshot([{ usedPercent: 84 }]), deps);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: 'plan-usage-near:claude:native:weekly:2026-12-08T19:00:00.000Z',
      level: 'warn',
      desktop: true,
      outcome: 'appended',
    });
    expect(entries[0]?.message).toMatch(/^Claude weekly limit at 84% · resets /);
    expect(tts).toEqual(['Claude weekly limit at 84 percent']);
  });

  it('yields a duplicate and no second TTS for the same snapshot (near-limit-server.ac2)', async () => {
    const { deps, entries, tts } = world();
    await alertPlanUsageSnapshot(snapshot([{ usedPercent: 84 }]), deps);
    await alertPlanUsageSnapshot(snapshot([{ usedPercent: 86, resetsAt: '2026-12-08T19:00:01.000Z' }]), deps);
    expect(entries.map((entry) => entry.outcome)).toEqual(['appended', 'duplicate']);
    expect(tts).toHaveLength(1);
  });

  it('emits a new entry for a new reset', async () => {
    const { deps, entries } = world();
    await alertPlanUsageSnapshot(snapshot([{ usedPercent: 84 }]), deps);
    await alertPlanUsageSnapshot(snapshot([{ usedPercent: 84, resetsAt: '2026-12-15T19:00:00.000Z' }]), deps);
    expect(entries.map((entry) => entry.outcome)).toEqual(['appended', 'appended']);
  });

  it('emits an error entry for a used-up window and nothing below the threshold (near-limit-server.ac3)', async () => {
    const { deps, entries } = world();
    await alertPlanUsageSnapshot(snapshot([
      { id: 'session', kind: 'session', label: '5-hour', usedPercent: 100, limitReached: true, resetsAt: '2026-12-05T14:00:00.000Z' },
      { usedPercent: 79 },
    ]), deps);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: 'plan-usage-out:claude:native:session:2026-12-05T14:00:00.000Z', level: 'error' });
    expect(entries[0]?.message).toMatch(/^Claude 5-hour limit reached · resets /);
  });

  it('emits without desktop or TTS when usage.notify is off', async () => {
    const { deps, entries, tts } = world(false);
    await alertPlanUsageSnapshot(snapshot([{ usedPercent: 90 }]), deps);
    expect(entries[0]).toMatchObject({ desktop: false });
    expect(tts).toEqual([]);
  });
});

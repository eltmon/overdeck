/** PAN-6057 WI-21: pre-flight headroom lines. */
import { describe, expect, it, vi } from 'vitest';

import type { PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { cliHeadroomWarnings, fetchSnapshotForCli, headroomWarnings } from '../headroom.js';

const mocks = vi.hoisted(() => ({ resolveRoutedSpawnModel: vi.fn(() => 'claude-opus-5-6') }));
vi.mock('../../agents/recovery.js', () => ({ resolveRoutedSpawnModel: mocks.resolveRoutedSpawnModel }));

function provider(id: 'claude' | 'codex', windows: Array<Partial<PlanUsageWindow>>) {
  const key = `${id}:native`;
  return {
    id, name: id, plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: key,
    accounts: [{
      key, provider: id, label: key, email: null, isNative: true, plan: null, status: 'ok' as const, error: null, stale: false,
      source: 'oauth' as const, checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
      windows: windows.map((w) => ({
        id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 0,
        resetsAt: '2026-12-08T19:00:00.000Z', windowMinutes: 10080, modelScope: null, limitReached: false, ...w,
      })),
    }],
  };
}

function snapshot(...providers: ReturnType<typeof provider>[]): PlanUsageSnapshot {
  return { generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true, providers };
}

describe('headroomWarnings (PAN-6057)', () => {
  it('returns one line per near provider, however many of its models are routed (headroom-lib.ac1)', () => {
    const lines = headroomWarnings(snapshot(provider('claude', [{ usedPercent: 84 }])), ['claude-opus-5-5', 'claude-sonnet-5-5'], 80);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Headroom: Claude weekly limit at 84% \(resets \w{3} \d{1,2}:\d{2} [AP]M\)\. The run starts anyway\.$/);
  });

  it('returns nothing without a snapshot (headroom-lib.ac2)', () => {
    expect(headroomWarnings(null, ['claude-opus-5-5'], 80)).toEqual([]);
  });

  it('skips a provider below the threshold and models without plan-usage data (headroom-lib.ac3)', () => {
    const snap = snapshot(provider('claude', [{ usedPercent: 79 }]), provider('codex', [{ usedPercent: 95 }]));
    expect(headroomWarnings(snap, ['claude-opus-5-5', 'k3'], 80)).toEqual([]);
    expect(headroomWarnings(snap, ['gpt-5.6'], 80)[0]).toMatch(/^Headroom: Codex weekly limit at 95%/);
  });

  it('counts a scoped window only for a model it names', () => {
    const snap = snapshot(provider('claude', [
      { usedPercent: 20 },
      { id: 'scoped:fable', kind: 'scoped', label: 'Weekly · Fable', modelScope: 'Fable', usedPercent: 90 },
    ]));
    expect(headroomWarnings(snap, ['claude-opus-5-5'], 80)).toEqual([]);
    expect(headroomWarnings(snap, ['claude-fable-5-2'], 80)[0]).toContain('Weekly · Fable limit at 90%');
  });
});

describe('fetchSnapshotForCli (PAN-7099)', () => {
  it('returns null and sends no request under Vitest when no fetch is injected', async () => {
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    try {
      await expect(fetchSnapshotForCli()).resolves.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('reads /api/plan-usage through an injected fetch', async () => {
    const snap = snapshot();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(snap)));
    await expect(fetchSnapshotForCli(fetchImpl)).resolves.toEqual(snap);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0]![0])).toMatch(/\/api\/plan-usage$/);
  });
});

describe('cliHeadroomWarnings (PAN-7099)', () => {
  it('resolves no model when there is no snapshot', async () => {
    await expect(cliHeadroomWarnings('swarm', { issueId: 'PAN-1' })).resolves.toEqual([]);
    expect(mocks.resolveRoutedSpawnModel).not.toHaveBeenCalled();
  });
});

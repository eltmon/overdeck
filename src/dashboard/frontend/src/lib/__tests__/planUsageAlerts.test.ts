/** PAN-6057 WI-19: near-limit Needs-you rows from the snapshot. */
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';
import { dismissPlanUsageAlert, planUsageAlertDecisions, readDismissedPlanUsageAlerts } from '../planUsageAlerts';

function snapshot(windows: Array<Partial<PlanUsageWindow>>): PlanUsageSnapshot {
  return {
    generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
    providers: [{
      id: 'claude', name: 'Claude', plan: 'Max', planLong: null, manageUsageUrl: null, activeAccountKey: 'claude:native',
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'x', email: null, isNative: true, plan: 'Max', status: 'ok', error: null, stale: false,
        source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
        windows: windows.map((w) => ({ id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 0, resetsAt: '2026-12-08T19:00:00.000Z', windowMinutes: 10080, modelScope: null, limitReached: false, ...w } as PlanUsageWindow)),
      }],
    }],
  };
}

afterEach(() => localStorage.clear());

describe('planUsageAlertDecisions (PAN-6057)', () => {
  const twoNear = snapshot([
    { id: 'session', kind: 'session', label: '5-hour', usedPercent: 91, resetsAt: '2026-12-05T14:00:00.000Z' },
    { usedPercent: 84 },
  ]);

  it('returns one non-blocking row per window at or above the threshold (near-limit-needs-you.ac1)', () => {
    const rows = planUsageAlertDecisions(twoNear, 80, new Set());
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.blocking === false)).toBe(true);
    expect(rows.map((row) => row.label)).toEqual(['Claude 5-hour at 91%', 'Claude weekly at 84%']);
  });

  it('hides a dismissed row and shows it again for a new reset (near-limit-needs-you.ac2)', () => {
    const [, weekly] = planUsageAlertDecisions(twoNear, 80, new Set());
    dismissPlanUsageAlert(weekly!.id);
    expect(planUsageAlertDecisions(twoNear, 80, readDismissedPlanUsageAlerts()).map((row) => row.label)).toEqual(['Claude 5-hour at 91%']);
    const nextReset = snapshot([{ usedPercent: 84, resetsAt: '2026-12-15T19:00:00.000Z' }]);
    expect(planUsageAlertDecisions(nextReset, 80, readDismissedPlanUsageAlerts()).map((row) => row.label)).toEqual(['Claude weekly at 84%']);
  });

  it('returns nothing below the threshold or without a snapshot', () => {
    expect(planUsageAlertDecisions(snapshot([{ usedPercent: 79 }]), 80, new Set())).toEqual([]);
    expect(planUsageAlertDecisions(null, 80, new Set())).toEqual([]);
  });
});

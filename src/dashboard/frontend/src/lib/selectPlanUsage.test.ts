import { describe, expect, it } from 'vitest';
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { selectPlanUsage, useDashboardStore } from './store';

// PAN-6054: the plan-usage widget reads its snapshot from the read-model store.

describe('selectPlanUsage (PAN-6054)', () => {
  it('returns the store planUsage field', () => {
    const planUsage: PlanUsageSnapshot = {
      generatedAt: '2026-12-05T03:00:00.000Z',
      refreshMinutes: 5,
      claudePolling: true,
      providers: [],
    };
    expect(selectPlanUsage(useDashboardStore.getState())).toBeNull();
    useDashboardStore.setState({ planUsage });
    expect(selectPlanUsage(useDashboardStore.getState())).toBe(planUsage);
    useDashboardStore.setState({ planUsage: null });
  });
});

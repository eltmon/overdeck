import { beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-6057 WI-20: cost alerts reach the activity log.
const mocks = vi.hoisted(() => ({
  checkCostLimits: vi.fn(),
  emitActivityEntryOncePortable: vi.fn(async () => 'appended'),
}));

vi.mock('../cost-monitor.js', () => ({ checkCostLimits: mocks.checkCostLimits, checkDailyTotalCostLimit: () => [] }));
vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntryOncePortable: mocks.emitActivityEntryOncePortable,
}));

import { checkCostAlerts, type HealthHost } from '../service-health.js';
import type { CostAlert } from '../cost-monitor.js';

function host(): HealthHost {
  return { config: { cost_limits: { per_issue_usd: 20 } }, emit: vi.fn(), activeCostAlertKeys: new Set() } as unknown as HealthHost;
}

function alert(level: CostAlert['level']): CostAlert {
  return {
    type: 'per_issue',
    level,
    issueId: 'PAN-1',
    currentCost: level === 'limit_reached' ? 21 : 16,
    limit: 20,
    percentUsed: level === 'limit_reached' ? 105 : 80,
    timestamp: '2026-12-05T12:00:00.000Z',
  };
}

describe('checkCostAlerts activity entries (PAN-6057)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.checkCostLimits.mockReset();
    mocks.emitActivityEntryOncePortable.mockClear();
  });

  it('emits one error entry with a desktop notification for a reached limit (cost-alert.ac1)', () => {
    mocks.checkCostLimits.mockReturnValue([alert('limit_reached')]);
    checkCostAlerts(host(), ['agent-pan-1']);
    expect(mocks.emitActivityEntryOncePortable).toHaveBeenCalledTimes(1);
    expect(mocks.emitActivityEntryOncePortable).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^cost-alert:per_issue:PAN-1:limit_reached:\d{4}-\d{2}-\d{2}$/),
      source: 'cloister',
      level: 'error',
      desktop: true,
      issueId: 'PAN-1',
      message: expect.stringContaining('Cost limit reached: per-issue PAN-1'),
    }));
  });

  it('emits a warn entry without desktop for a warning (cost-alert.ac2)', () => {
    mocks.checkCostLimits.mockReturnValue([alert('warning')]);
    checkCostAlerts(host(), ['agent-pan-1']);
    expect(mocks.emitActivityEntryOncePortable).toHaveBeenCalledWith(expect.objectContaining({
      level: 'warn',
      desktop: false,
      message: expect.stringContaining('Cost at 80% of the per-issue limit for PAN-1'),
    }));
  });

  it('emits nothing for an alert already active (cost-alert.ac3)', () => {
    mocks.checkCostLimits.mockReturnValue([alert('warning')]);
    const h = host();
    checkCostAlerts(h, ['agent-pan-1']);
    checkCostAlerts(h, ['agent-pan-1']);
    expect(mocks.emitActivityEntryOncePortable).toHaveBeenCalledTimes(1);
  });
});

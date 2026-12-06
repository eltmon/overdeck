import { afterEach, describe, expect, it, vi } from 'vitest';

const startPlanUsageService = vi.hoisted(() => vi.fn());
vi.mock('../../../../../src/dashboard/server/services/plan-usage-service.js', () => ({
  PLAN_USAGE_FIXTURE_ENV: 'OVERDECK_PLAN_USAGE_FIXTURE',
  startPlanUsageService,
}));

const { startCliproxyWatchdogForDashboard } = await import('../../../../../src/dashboard/server/routes/cliproxy.js');

afterEach(() => {
  vi.unstubAllEnvs();
  startPlanUsageService.mockReset();
});

describe('startCliproxyWatchdogForDashboard', () => {
  it('does not start the host-only watchdog in a peer dashboard', () => {
    const startWatchdog = vi.fn();

    expect(startCliproxyWatchdogForDashboard(true, startWatchdog)).toBe(false);
    expect(startWatchdog).not.toHaveBeenCalled();
  });

  it('starts the watchdog once in the host dashboard', () => {
    const startWatchdog = vi.fn();

    // A mock routing controller keeps this test off the real CLIProxy.
    expect(startCliproxyWatchdogForDashboard(false, startWatchdog, vi.fn())).toBe(true);
    expect(startWatchdog).toHaveBeenCalledOnce();
  });

  it('peer dashboards start neither the watchdog nor the routing controller', () => {
    const startWatchdog = vi.fn();
    const startRouting = vi.fn();

    expect(startCliproxyWatchdogForDashboard(true, startWatchdog, startRouting)).toBe(false);
    expect(startWatchdog).not.toHaveBeenCalled();
    expect(startRouting).not.toHaveBeenCalled();
  });

  it('host dashboards start the watchdog and the routing controller once each', () => {
    const startWatchdog = vi.fn();
    const startRouting = vi.fn();

    expect(startCliproxyWatchdogForDashboard(false, startWatchdog, startRouting)).toBe(true);
    expect(startWatchdog).toHaveBeenCalledOnce();
    expect(startRouting).toHaveBeenCalledOnce();
  });

  it('defaults the routing starter to the plan-usage service (PAN-6054)', () => {
    vi.stubEnv('OVERDECK_PLAN_USAGE_FIXTURE', '');
    const startWatchdog = vi.fn();

    expect(startCliproxyWatchdogForDashboard(false, startWatchdog)).toBe(true);
    expect(startPlanUsageService).toHaveBeenCalledOnce();

    startPlanUsageService.mockReset();
    expect(startCliproxyWatchdogForDashboard(true, startWatchdog)).toBe(false);
    expect(startPlanUsageService).not.toHaveBeenCalled();
  });

  it('a peer dashboard with a fixture starts only the plan-usage service (PAN-6054, D-17)', () => {
    vi.stubEnv('OVERDECK_PLAN_USAGE_FIXTURE', '/fixtures/plan-usage.json');
    const startWatchdog = vi.fn();

    expect(startCliproxyWatchdogForDashboard(true, startWatchdog)).toBe(false);
    expect(startPlanUsageService).toHaveBeenCalledOnce();
    expect(startWatchdog).not.toHaveBeenCalled();
  });
});

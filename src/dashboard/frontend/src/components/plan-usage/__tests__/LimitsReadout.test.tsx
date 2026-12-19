/** PAN-6057 WI-29: the composer's limits readout. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { PlanUsageAccount, PlanUsageSnapshot } from '@overdeck/contracts';
import { useDashboardStore } from '../../../lib/store';
import { LimitsReadout } from '../LimitsReadout';
import { OPEN_PLAN_USAGE_EVENT } from '../ProviderLimitRows';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';

const settings = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('../../../lib/settingsSection', () => ({ openSettingsSection: settings.open }));

const RESET = new Date(Date.now() + 2 * 3_600_000).toISOString();

function account(key: string, status: PlanUsageAccount['status'] = 'ok'): PlanUsageAccount {
  return {
    key, provider: 'claude', label: key, email: null, isNative: key.endsWith('native'), plan: 'Max', status, error: null, stale: false,
    source: 'oauth', checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
    windows: [
      { id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 40, resetsAt: RESET, windowMinutes: 300, modelScope: null, limitReached: false },
      { id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 20, resetsAt: RESET, windowMinutes: 10080, modelScope: null, limitReached: false },
    ],
  };
}

function seed(accounts: PlanUsageAccount[]) {
  const snapshot: PlanUsageSnapshot = {
    generatedAt: new Date().toISOString(), refreshMinutes: 5, claudePolling: true,
    providers: [{ id: 'claude', name: 'Claude', plan: 'Max', planLong: null, manageUsageUrl: null, activeAccountKey: accounts[0]!.key, accounts }],
  };
  useDashboardStore.setState({ planUsage: snapshot } as Parameters<typeof useDashboardStore.setState>[0]);
}

const context = { usedTokens: 123_000, maxTokens: 400_000, usedPercentage: 30.75, remainingTokens: 277_000, remainingPercentage: 69.25, activeBytes: 0 };

beforeEach(() => localStorage.removeItem(PLAN_USAGE_PREFS_KEY));
afterEach(() => useDashboardStore.setState({ planUsage: null } as Parameters<typeof useDashboardStore.setState>[0]));

describe('LimitsReadout (PAN-6057)', () => {
  it('shows the 5-hour and weekly use of a Claude conversation (composer-readout.ac1)', () => {
    seed([account('claude:native')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={context} />);
    const button = screen.getByTestId('limits-readout');
    expect(button).toHaveTextContent('5h40%');
    expect(button).toHaveTextContent('wk20%');
  });

  it("titles the button with every window's value (readout-collapse-title.ac1)", () => {
    seed([account('claude:native')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={context} />);
    const button = screen.getByTestId('limits-readout');
    expect(button).toHaveAttribute('title', 'Claude plan limits: 5h 40% used · wk 20% used');
    expect(button).toHaveAttribute('aria-label', 'Claude plan limits: 5h 40% used · wk 20% used');
  });

  it('titles the button "not set up" for a not-configured provider (readout-collapse-title.ac2)', () => {
    seed([account('claude:native', 'not_configured')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={null} />);
    const button = screen.getByTestId('limits-readout');
    expect(button).toHaveAttribute('title', 'Claude plan limits: not set up');
    expect(button).toHaveAttribute('aria-label', 'Claude plan limits: not set up');
  });

  it('wraps the visible text in a [data-limits-readout-text] span (readout-collapse-title.ac3)', () => {
    seed([account('claude:native')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={context} />);
    const button = screen.getByTestId('limits-readout');
    const textSpan = button.querySelector('[data-limits-readout-text]');
    expect(textSpan).not.toBeNull();
    expect(textSpan).toHaveTextContent('5h40%');
    expect(textSpan).toHaveTextContent('wk20%');
    expect(button).toHaveAttribute('aria-label', button.getAttribute('title'));
  });

  it('opens a row per window, a pool row with two enabled accounts, and the context (composer-readout.ac2)', () => {
    seed([account('claude:native'), account('claude:pool:work')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={context} />);
    fireEvent.click(screen.getByTestId('limits-readout'));
    expect(screen.getAllByTestId('provider-limit-row')).toHaveLength(2);
    expect(screen.getByTestId('provider-limit-pool')).toHaveTextContent('40%');
    expect(screen.getByTestId('limits-readout-context')).toHaveTextContent('123k / 400k');
  });

  it('offers Set up for a provider that is not configured (composer-readout.ac3)', () => {
    seed([account('claude:native', 'not_configured')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={null} />);
    expect(screen.getByTestId('limits-readout')).toHaveTextContent('Limits');
    fireEvent.click(screen.getByTestId('limits-readout'));
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(settings.open).toHaveBeenCalledWith('usage');
  });

  it('opens the provider drill-in from a row, and hides when the pref is off (composer-readout.ac4)', () => {
    seed([account('claude:native')]);
    const events: unknown[] = [];
    const listener = (event: Event) => void events.push((event as CustomEvent).detail);
    window.addEventListener(OPEN_PLAN_USAGE_EVENT, listener);
    const { unmount } = render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={null} />);
    fireEvent.click(screen.getByTestId('limits-readout'));
    fireEvent.click(screen.getAllByTestId('provider-limit-row')[0]!);
    expect(events).toEqual([{ provider: 'claude' }]);
    window.removeEventListener(OPEN_PLAN_USAGE_EVENT, listener);
    unmount();

    localStorage.setItem(PLAN_USAGE_PREFS_KEY, JSON.stringify({ composerReadout: false }));
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={null} />);
    expect(screen.queryByTestId('limits-readout')).toBeNull();
  });

  it('renders nothing for a model without plan-usage data', () => {
    seed([account('claude:native')]);
    render(<LimitsReadout model="k3" harness="kimi-code" contextUsage={null} />);
    expect(screen.queryByTestId('limits-readout')).toBeNull();
  });

  it('draws the closed CircleGauge icon, not the open-bottomed Gauge (PAN-6223)', () => {
    seed([account('claude:native')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={context} />);
    const button = screen.getByTestId('limits-readout');
    expect(button.querySelector('svg.lucide-circle-gauge')).not.toBeNull();
    expect(button.querySelector('svg.lucide-gauge')).toBeNull();
  });

  it("uses the pickers' 12px text and 4px vertical padding (PAN-6223)", () => {
    seed([account('claude:native')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={context} />);
    const button = screen.getByTestId('limits-readout');
    expect(button.className).toContain('py-1');
    expect(button.className).toContain('text-[12px]');
    expect(button.className).not.toContain('text-[11.5px]');
    expect(button.className).not.toContain('py-0.5');
  });

  it('keeps the Set up button at text-[11.5px] when not configured (PAN-6223)', () => {
    seed([account('claude:native', 'not_configured')]);
    render(<LimitsReadout model="claude-opus-5-5" harness="claude-code" contextUsage={null} />);
    fireEvent.click(screen.getByTestId('limits-readout'));
    const setUp = screen.getByRole('button', { name: 'Set up' });
    expect(setUp.className).toContain('text-[11.5px]');
  });
});

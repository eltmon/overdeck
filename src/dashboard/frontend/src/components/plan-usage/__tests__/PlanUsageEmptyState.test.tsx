import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ openSettingsSection: vi.fn() }));
vi.mock('../../../lib/settingsSection', () => settings);

import { useDashboardStore } from '../../../lib/store';
import { PlanUsageWidget } from '../PlanUsageWidget';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';
import { NOW, account, antigravityProvider, copilotConsentProvider, kimiProvider, provider, snapshot } from './fixtures';

// PAN-6055 WI-20: "Configure usage tracking" when no provider has usage to show.

function nothingToShow() {
  return snapshot([
    provider('claude', [account({ key: 'claude:native', status: 'not_configured', windows: [] })], { activeAccountKey: 'claude:native' }),
    copilotConsentProvider(),
    antigravityProvider(),
  ]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  vi.stubGlobal('ResizeObserver', undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  settings.openSettingsSection.mockReset();
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  useDashboardStore.setState({ planUsage: null });
});

describe('PlanUsageEmptyState', () => {
  it('offers usage tracking setup when no provider has usage to show', () => {
    useDashboardStore.setState({ planUsage: nothingToShow() });
    render(<PlanUsageWidget collapsed={false} />);
    const cta = screen.getByRole('button', { name: 'Configure usage tracking' });
    fireEvent.click(cta);
    const card = screen.getByRole('dialog', { name: 'Agent usage limits' });
    expect(card.textContent).toContain('Agent usage limits');
    expect(card.textContent).toContain('Connect your AI provider accounts to see their usage in real time.');
    fireEvent.click(within(card).getByRole('button', { name: 'Connect an account' }));
    expect(settings.openSettingsSection).toHaveBeenCalledWith('usage');
  });

  it('shows the card on hover', () => {
    useDashboardStore.setState({ planUsage: nothingToShow() });
    render(<PlanUsageWidget collapsed={false} />);
    expect(screen.queryByRole('dialog', { name: 'Agent usage limits' })).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId('plan-usage-empty'));
    expect(screen.getByRole('dialog', { name: 'Agent usage limits' })).toBeTruthy();
  });

  it('Hide stores emptyDismissed and the widget renders nothing', () => {
    useDashboardStore.setState({ planUsage: nothingToShow() });
    const { container } = render(<PlanUsageWidget collapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Configure usage tracking' }));
    fireEvent.click(screen.getByRole('button', { name: /Hide/ }));
    expect(JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY)!).emptyDismissed).toBe(true);
    expect(container.innerHTML).toBe('');
  });

  it('shows chips, not the CTA, when one provider has usage', () => {
    useDashboardStore.setState({ planUsage: snapshot([kimiProvider(), copilotConsentProvider()]) });
    render(<PlanUsageWidget collapsed={false} />);
    expect(screen.getByTestId('plan-usage-chip-kimi')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Configure usage tracking' })).toBeNull();
  });

  it('shows one icon button in the collapsed rail that opens Settings → Usage', () => {
    useDashboardStore.setState({ planUsage: nothingToShow() });
    render(<PlanUsageWidget collapsed />);
    const button = screen.getByTitle('Configure usage tracking');
    fireEvent.click(button);
    expect(settings.openSettingsSection).toHaveBeenCalledWith('usage');
  });
});

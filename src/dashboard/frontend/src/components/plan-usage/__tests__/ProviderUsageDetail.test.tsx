import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { PlanUsageWidget } from '../PlanUsageWidget';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';
import { NOW, account, deepseekProvider, provider, snapshot, win, withQueryClient } from './fixtures';

// PAN-6054 WI-16: the provider drill-in.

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
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  useDashboardStore.setState({ planUsage: null });
});

const CLAUDE = provider('claude', [
  account({
    key: 'claude:native',
    plan: 'Max 20x',
    email: 'dana@overdeck.local',
    windows: [
      win({ id: 'session', usedPercent: 85 }, 234),
      win({ id: 'weekly', usedPercent: 92 }, 3 * 1440),
      win({ id: 'scoped:fable', usedPercent: 70 }, 3 * 1440),
    ],
    credits: { title: 'Usage credits', enabled: true, currency: 'USD', used: 12.34, limit: 50, balance: null, unlimited: false, percent: 24.7 },
    breakdown: [{ key: 'claude_code', label: 'Claude Code', percentOfLimit: 20 }],
  }),
  account({ key: 'claude:pool:work', label: 'work', plan: null, routingRank: 2, windows: [win({ id: 'weekly', usedPercent: 12 })] }),
]);

function openDetail(planUsage = snapshot([CLAUDE])) {
  useDashboardStore.setState({ planUsage });
  render(withQueryClient(<PlanUsageWidget collapsed={false} />));
  fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
  const dialog = screen.getByRole('dialog', { name: 'Usage' });
  fireEvent.click(within(dialog).getByTestId('plan-usage-pop-row-claude'));
  return within(dialog).getByTestId('plan-usage-detail-claude');
}

describe('ProviderUsageDetail (PAN-6054)', () => {
  it('colours bars by health: warning at 85, destructive at 92', () => {
    const detail = openDetail();
    const bar = (id: string) => within(within(detail).getByTestId(`plan-usage-window-${id}`)).getByTestId('plan-usage-health-bar');
    expect(bar('session').className).toContain('bg-warning');
    expect(bar('weekly').className).toContain('bg-destructive');
    expect(bar('scoped:fable').className).toContain('bg-muted-foreground');
  });

  it('shows the countdown and the pace line', () => {
    const detail = openDetail(snapshot([provider('claude', [account({
      key: 'claude:native', windows: [win({ id: 'session', usedPercent: 70 }, 210), win({ id: 'weekly', usedPercent: 10 }, 234)],
    })])]));
    const session = within(detail).getByTestId('plan-usage-window-session');
    expect(session).toHaveTextContent('Ahead of pace');
    expect(session).toHaveTextContent('Even pace: 70% left by now');
    expect(within(detail).getByTestId('plan-usage-window-weekly')).toHaveTextContent('resets in 3h 54m');
  });

  it('shows no email until clicked, then fetches it from the admin-only route', async () => {
    const fetchMock = vi.fn(async (url: string) => (url === '/api/plan-usage/emails'
      ? Response.json({ emails: { 'claude:native': 'dana@overdeck.local' } })
      : Response.json({})));
    vi.stubGlobal('fetch', fetchMock);
    const detail = openDetail();
    const email = within(detail).getByTestId('plan-usage-email');
    expect(email).toHaveTextContent('show email');
    expect(email).not.toHaveTextContent('@');
    fireEvent.click(email);
    await waitFor(() => expect(email).toHaveTextContent('dana@overdeck.local'));
    expect(fetchMock).toHaveBeenCalledWith('/api/plan-usage/emails');
  });

  it('shows credits, the Manage usage link, the breakdown and the accounts', () => {
    const detail = openDetail();
    expect(within(detail).getByTestId('plan-usage-credits')).toHaveTextContent('$12.34 of $50.00');
    expect(within(detail).getByRole('link', { name: /Manage usage in Claude/ })).toHaveAttribute('href', 'https://claude.ai/settings/usage');
    expect(within(detail).getByTestId('plan-usage-breakdown')).toHaveTextContent('Claude Code20% of limit');
    expect(within(detail).getByTestId('plan-usage-account-claude:pool:work')).toHaveTextContent('CLIProxy pool · work.json · routing rank 2');
    expect(within(detail).getByTestId('plan-usage-account-claude:native')).toHaveTextContent('Claude Code sign-in · this machine');
  });

  it('goes back to the provider rows', () => {
    const detail = openDetail();
    fireEvent.click(within(detail).getByRole('button', { name: 'Back to all providers' }));
    expect(screen.queryByTestId('plan-usage-detail-claude')).toBeNull();
    expect(screen.getByTestId('plan-usage-pop-row-claude')).toBeInTheDocument();
  });
});

describe('ProviderUsageDetail S2 (PAN-6055)', () => {
  function drill(planUsage: ReturnType<typeof snapshot>, id: string) {
    useDashboardStore.setState({ planUsage });
    render(withQueryClient(<PlanUsageWidget collapsed={false} />));
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    fireEvent.click(screen.getByTestId(`plan-usage-pop-row-${id}`));
    return screen.getByTestId(`plan-usage-detail-${id}`);
  }

  it('shows the ChatGPT shared usage row with a Manage usage link for Codex', () => {
    const codex = provider('codex', [account({ key: 'codex:native', plan: 'Pro 200', windows: [win({ id: 'session', usedPercent: 20 })] })]);
    const detail = drill(snapshot([codex]), 'codex');
    const shared = within(detail).getByTestId('plan-usage-chatgpt-shared');
    expect(shared.textContent).toContain('ChatGPT shared usage');
    expect(within(shared).getByRole('link', { name: /Manage usage/ }).getAttribute('href')).toBe('https://chatgpt.com/#settings/Usage');
  });

  it('lists prepaid balances per currency', () => {
    const detail = drill(snapshot([deepseekProvider()]), 'deepseek');
    expect(within(detail).getByTestId('plan-usage-balance-CNY').textContent).toContain('¥110.00');
    expect(within(detail).getByTestId('plan-usage-balance-CNY').textContent).toContain('topped up ¥100.00');
    expect(within(detail).getByTestId('plan-usage-balance-USD').textContent).toContain('$4.20');
    expect(within(detail).queryByTestId('plan-usage-chatgpt-shared')).toBeNull();
  });
});

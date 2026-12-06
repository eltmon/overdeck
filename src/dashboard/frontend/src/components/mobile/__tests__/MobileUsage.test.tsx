import { cleanup, render, screen, within } from '@testing-library/react';
import { tightestLimit } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { NOW, account, mixedSnapshot, provider, snapshot } from '../../plan-usage/__tests__/fixtures';
import { MobileUsage } from '../MobileUsage';

// PAN-6058 WI-21: the phone's read-only Usage tab.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useDashboardStore.setState({ planUsage: null });
});

function withCredits() {
  const base = mixedSnapshot();
  return {
    ...base,
    providers: base.providers.map((p) => (p.id !== 'codex' ? p : {
      ...p,
      accounts: p.accounts.map((a) => (a.key !== 'codex:native' ? a : {
        ...a,
        resetCredits: {
          availableCount: 2, nextExpiresAt: new Date(NOW + 2 * 86_400_000).toISOString(), redeemable: true,
          checkedAt: new Date(NOW).toISOString(), options: [],
        },
      })),
    })),
  };
}

describe('MobileUsage (PAN-6058)', () => {
  it('shows loading before the first snapshot', () => {
    render(<MobileUsage />);
    expect(screen.getByText('Loading usage…')).toBeTruthy();
  });

  it('leads with the same tightest limit tightestLimit returns', () => {
    const planUsage = withCredits();
    useDashboardStore.setState({ planUsage });
    render(<MobileUsage />);
    const expected = tightestLimit(planUsage)!;
    const card = screen.getByTestId('mobile-usage-tightest');
    expect(card.textContent).toContain(`${expected.providerName} · ${expected.windowLabel}`);
    expect(card.textContent).toContain(`${Math.round(expected.usedPercent)}%`);
  });

  it('renders no button in the accounts or reset-credit sections', () => {
    useDashboardStore.setState({ planUsage: withCredits() });
    render(<MobileUsage />);
    const codex = screen.getByTestId('mobile-usage-provider-codex');
    expect(within(codex).getByTestId('plan-usage-reset-credits').textContent).toContain('2 rate-limit resets available');
    expect(within(codex).getByTestId('plan-usage-accounts')).toBeTruthy();
    expect(codex.querySelectorAll('button')).toHaveLength(0);
  });

  it('says so when no limit is reported', () => {
    useDashboardStore.setState({ planUsage: snapshot([provider('codex', [account({ key: 'codex:native', windows: [] })])]) });
    render(<MobileUsage />);
    expect(screen.getByTestId('mobile-usage-tightest').textContent).toBe('No limits reported yet.');
    expect(screen.queryByTestId('plan-usage-window-session')).toBeNull();
  });
});

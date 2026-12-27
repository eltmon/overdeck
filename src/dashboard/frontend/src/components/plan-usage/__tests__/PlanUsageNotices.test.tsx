import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ openSettingsSection: vi.fn() }));
vi.mock('../../../lib/settingsSection', () => settings);

import { useDashboardStore } from '../../../lib/store';
import { PlanUsageWidget } from '../PlanUsageWidget';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';
import { NOW, copilotConsentProvider, kimiProvider, mixedSnapshot, snapshot, withQueryClient } from './fixtures';

// PAN-6055 WI-21: the two one-time notices (D-10).

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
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

function show(planUsage: ReturnType<typeof snapshot>, collapsed = false) {
  useDashboardStore.setState({ planUsage });
  return render(withQueryClient(<PlanUsageWidget collapsed={collapsed} />));
}

function storedDismissed(): unknown {
  return JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY) ?? '{}').dismissedNotices;
}

describe('PlanUsageNotices', () => {
  it('shows the consent notice 1.8 s after the widget renders', () => {
    show(snapshot([kimiProvider(), copilotConsentProvider()]));
    act(() => { vi.advanceTimersByTime(1700); });
    expect(screen.queryByTestId('plan-usage-notice-consent')).toBeNull();
    act(() => { vi.advanceTimersByTime(100); });
    const notice = screen.getByTestId('plan-usage-notice-consent');
    expect(notice.textContent).toContain("Show more agents' limits?");
    expect(notice.textContent).toContain('Copilot can show its usage here if you allow it to read its sign-in.');
  });

  it('Got it closes the notice and stores its id; no second notice this load', () => {
    show(snapshot([kimiProvider(), copilotConsentProvider()]));
    act(() => { vi.advanceTimersByTime(1800); });
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByTestId('plan-usage-notice-consent')).toBeNull();
    expect(storedDismissed()).toEqual(['consent']);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.queryByTestId('plan-usage-notice-new-providers')).toBeNull();
  });

  it('Allow… opens Settings → Usage and dismisses; Escape dismisses too', () => {
    show(snapshot([kimiProvider(), copilotConsentProvider()]));
    act(() => { vi.advanceTimersByTime(1800); });
    fireEvent.click(screen.getByRole('button', { name: 'Allow…' }));
    expect(settings.openSettingsSection).toHaveBeenCalledWith('usage-access');
    expect(storedDismissed()).toEqual(['consent']);
    cleanup();
    window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
    show(snapshot([kimiProvider(), copilotConsentProvider()]));
    act(() => { vi.advanceTimersByTime(1800); });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('plan-usage-notice-consent')).toBeNull();
    expect(storedDismissed()).toEqual(['consent']);
  });

  it('announces newly reporting providers once consent is dismissed', () => {
    window.localStorage.setItem(PLAN_USAGE_PREFS_KEY, JSON.stringify({ dismissedNotices: ['consent'] }));
    show(snapshot([...mixedSnapshot().providers, kimiProvider(), copilotConsentProvider()]));
    act(() => { vi.advanceTimersByTime(1800); });
    const notice = screen.getByTestId('plan-usage-notice-new-providers');
    expect(notice.textContent).toContain('More agents report usage');
    expect(notice.textContent).toContain('Kimi Code now show their limits here.');
  });

  it('shows nothing with only Claude and Codex data', () => {
    show(mixedSnapshot());
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows beside the narrow menu too, outside its clipping box (PAN-7480)', () => {
    show(snapshot([kimiProvider(), copilotConsentProvider()]), true);
    act(() => { vi.advanceTimersByTime(1800); });
    const notice = screen.getByTestId('plan-usage-notice-consent');
    expect(screen.getByTestId('plan-usage-widget-rail')).not.toContainElement(notice);
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(storedDismissed()).toEqual(['consent']);
  });
});

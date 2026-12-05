import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ openSettingsSection: vi.fn() }));
vi.mock('../../../lib/settingsSection', () => settings);

import { useDashboardStore } from '../../../lib/store';
import { PlanUsageWidget } from '../PlanUsageWidget';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';
import { NOW, account, mixedSnapshot, provider, snapshot, win } from './fixtures';

// PAN-6054 WI-15: the Usage popover.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  vi.stubGlobal('ResizeObserver', undefined);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  settings.openSettingsSection.mockReset();
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  useDashboardStore.setState({ planUsage: null });
});

function openPopover(planUsage = mixedSnapshot()) {
  useDashboardStore.setState({ planUsage });
  render(<PlanUsageWidget collapsed={false} />);
  const trigger = screen.getByRole('button', { name: 'Usage' });
  fireEvent.click(trigger);
  return { trigger, dialog: screen.getByRole('dialog', { name: 'Usage' }) };
}

describe('PlanUsagePopover (PAN-6054)', () => {
  it('opens from the widget with rows sorted tightest first, and Escape closes it and refocuses the widget', () => {
    const { trigger, dialog } = openPopover();
    const rows = within(dialog).getAllByTestId(/^plan-usage-pop-row-/).map((row) => row.dataset.testid);
    expect(rows).toEqual(['plan-usage-pop-row-codex', 'plan-usage-pop-row-claude']);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Usage' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on an outside click', () => {
    openPopover();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog', { name: 'Usage' })).toBeNull();
  });

  it('flips Used to Left in the popover and the widget at once', () => {
    const { dialog } = openPopover();
    expect(within(dialog).getByTestId('plan-usage-pop-row-claude')).toHaveTextContent('42%');
    fireEvent.click(within(dialog).getByTestId('plan-usage-unit-toggle'));
    expect(within(dialog).getByTestId('plan-usage-pop-row-claude')).toHaveTextContent('58%');
    expect(screen.getByTestId('plan-usage-chip-claude')).toHaveTextContent('58%');
  });

  it('shows pace icons in detailed mode and a Set up button for a provider that is not set up', () => {
    const { dialog } = openPopover(snapshot([
      provider('claude', [account({ key: 'claude:native', windows: [win({ id: 'session', usedPercent: 42 }), win({ id: 'weekly', usedPercent: 18 }, 3 * 1440)] })]),
      provider('codex', [account({ key: 'codex:native', status: 'not_configured', windows: [] })]),
    ]));
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Detailed' }));
    expect(within(dialog).getAllByTestId('plan-usage-pace')).toHaveLength(2);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Set up' }));
    expect(settings.openSettingsSection).toHaveBeenCalledWith('providers');
  });

  it('footer buttons open Settings → Providers and Settings → Usage', () => {
    const { dialog } = openPopover();
    fireEvent.click(within(dialog).getByRole('button', { name: /Manage accounts/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /Usage settings/ }));
    expect(settings.openSettingsSection.mock.calls).toEqual([['providers'], ['usage']]);
  });

  it('footer opens the Usage page on Limits (PAN-6056)', () => {
    const { dialog } = openPopover();
    fireEvent.click(within(dialog).getByRole('button', { name: /Usage details & history/ }));
    expect(`${window.location.pathname}${window.location.search}`).toBe('/usage?metric=limits');
    expect(screen.queryByRole('dialog', { name: 'Usage' })).toBeNull();
    window.history.replaceState(null, '', '/');
  });

  it('closes on a route change', () => {
    openPopover();
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(screen.queryByRole('dialog', { name: 'Usage' })).toBeNull();
  });
});

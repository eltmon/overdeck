import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ openSettingsSection: vi.fn() }));
vi.mock('../../../lib/settingsSection', () => settings);

import { useDashboardStore } from '../../../lib/store';
import { PlanUsageWidget } from '../PlanUsageWidget';
import { PLAN_USAGE_PREFS_KEY } from '../usePlanUsagePrefs';
import { ACCESS_ASK, ANTIGRAVITY_NO_LIMITS, NOW, account, antigravityProvider, copilotConsentProvider, deepseekProvider, kimiProvider, mixedSnapshot, provider, snapshot, win, withQueryClient } from './fixtures';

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
  render(withQueryClient(<PlanUsageWidget collapsed={false} />));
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

// PAN-6058 WI-20: another machine's usage, read-only.
describe('machine selector (PAN-6058)', () => {
  const LINK = { environmentId: 'env-laptop', label: 'laptop', state: 'online' };
  function stubFleet(rows: unknown[]) {
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/machines') return Response.json({ self: { environmentId: 'env-self', label: 'desk' }, links: [LINK], inbound: [] });
      if (path === '/api/plan-usage/machines') return Response.json({ machines: rows });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  const machineCalls = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.filter((call) => call[0] === '/api/plan-usage/machines');

  it('shows no selector without a linked machine', async () => {
    const { dialog } = openPopover();
    await act(async () => {});
    expect(within(dialog).queryByRole('combobox', { name: 'Machine' })).toBeNull();
  });

  it('reads the picked machine once and shows its providers read-only', async () => {
    const remote = snapshot([provider('codex', [
      account({ key: 'codex:native', plan: 'Plus', windows: [win({ id: 'session', usedPercent: 33 })] }),
      account({ key: 'codex:pool:work.json', label: 'work', source: 'pool', windows: [win({ id: 'weekly', usedPercent: 10 })] }),
    ])]);
    const fetchMock = stubFleet([{ environmentId: 'env-laptop', label: 'laptop', self: false, state: 'online', snapshot: remote, error: null }]);
    const { dialog } = openPopover();
    const select = await within(dialog).findByRole('combobox', { name: 'Machine' });
    expect(machineCalls(fetchMock)).toHaveLength(0);
    fireEvent.change(select, { target: { value: 'env-laptop' } });
    const codexRow = await within(dialog).findByTestId('plan-usage-pop-row-codex');
    expect(within(dialog).queryByTestId('plan-usage-pop-row-claude')).toBeNull();
    fireEvent.click(codexRow);
    const accounts = within(dialog).getByTestId('plan-usage-accounts');
    expect(within(accounts).getByTestId('plan-usage-account-codex:pool:work.json')).toBeTruthy();
    expect(accounts.querySelectorAll('button')).toHaveLength(0);
    expect(machineCalls(fetchMock)).toHaveLength(1);
  });

  it('notes that another machine is read-only', async () => {
    stubFleet([{ environmentId: 'env-laptop', label: 'laptop', self: false, state: 'online', snapshot: mixedSnapshot(), error: null }]);
    const { dialog } = openPopover();
    fireEvent.change(await within(dialog).findByRole('combobox', { name: 'Machine' }), { target: { value: 'env-laptop' } });
    expect(within(dialog).getByTestId('plan-usage-remote-note').textContent).toContain('Read only · laptop.');
  });

  it('shows no Allow on another machine\'s consent row and no email reveal in its drill-in (review)', async () => {
    const remote = snapshot([
      provider('codex', [account({ key: 'codex:native', plan: 'Plus', windows: [win({ id: 'session', usedPercent: 33 })] })]),
      copilotConsentProvider(),
    ]);
    const fetchMock = stubFleet([{ environmentId: 'env-laptop', label: 'laptop', self: false, state: 'online', snapshot: remote, error: null }]);
    const { dialog } = openPopover();
    fireEvent.change(await within(dialog).findByRole('combobox', { name: 'Machine' }), { target: { value: 'env-laptop' } });
    const consent = await within(dialog).findByTestId('plan-usage-pop-row-copilot');
    expect(within(consent).queryByRole('button')).toBeNull();
    fireEvent.click(within(dialog).getByTestId('plan-usage-pop-row-codex'));
    expect(within(dialog).queryByTestId('plan-usage-email')).toBeNull();
    expect(within(dialog).getByTestId('plan-usage-account-label').textContent).toBe('Codex sign-in');
    expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith('/api/plan-usage/access') || call[0] === '/api/plan-usage/emails')).toBe(false);
  });

  it('shows the machine error instead of provider rows', async () => {
    stubFleet([{ environmentId: 'env-laptop', label: 'laptop', self: false, state: 'offline', snapshot: null, error: 'Offline' }]);
    const { dialog } = openPopover();
    fireEvent.change(await within(dialog).findByRole('combobox', { name: 'Machine' }), { target: { value: 'env-laptop' } });
    await waitFor(() => expect(within(dialog).getByTestId('plan-usage-remote-message').textContent).toBe('Offline'));
    expect(within(dialog).queryByTestId('plan-usage-pop-row-claude')).toBeNull();
  });
});

describe('PlanUsagePopover S2 providers (PAN-6055)', () => {
  it('asks for usage access with an Allow button that sends the PUT', () => {
    const { dialog } = openPopover(snapshot([kimiProvider(), copilotConsentProvider()]));
    const row = within(dialog).getByTestId('plan-usage-pop-row-copilot');
    expect(row.textContent).toContain(ACCESS_ASK);
    fireEvent.click(within(row).getByRole('button', { name: 'Allow' }));
    expect(fetch).toHaveBeenCalledWith('/api/plan-usage/access/copilot', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ access: 'allowed' }),
    }));
  });

  it('lists an unavailable provider with its reason and Usage settings', () => {
    const { dialog } = openPopover(snapshot([kimiProvider(), antigravityProvider()]));
    const row = within(dialog).getByTestId('plan-usage-pop-row-antigravity');
    expect(row.textContent).toContain(ANTIGRAVITY_NO_LIMITS);
    fireEvent.click(within(row).getByRole('button', { name: 'Usage settings' }));
    expect(settings.openSettingsSection).toHaveBeenCalledWith('usage');
  });

  it('sends a provider whose access is off to Usage settings', () => {
    const off = provider('codex', [account({ key: 'codex:native', status: 'not_configured', error: 'Usage access is off', windows: [] })]);
    const { dialog } = openPopover(snapshot([kimiProvider(), { ...off, activeAccountKey: 'codex:native' }]));
    const row = within(dialog).getByTestId('plan-usage-pop-row-codex');
    expect(row.textContent).toContain('Usage access is off');
    fireEvent.click(within(row).getByRole('button', { name: 'Usage settings' }));
    expect(settings.openSettingsSection).toHaveBeenCalledWith('usage-access');
  });

  it('shows a prepaid account row with its balances', () => {
    const { dialog } = openPopover(snapshot([deepseekProvider()]));
    expect(within(dialog).getByTestId('plan-usage-pop-row-deepseek').textContent).toContain('¥110.00 · $4.20');
  });

  it('shows why Allow failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'admin scope required' }, { status: 403 })));
    const { dialog } = openPopover(snapshot([kimiProvider(), copilotConsentProvider()]));
    const row = within(dialog).getByTestId('plan-usage-pop-row-copilot');
    fireEvent.click(within(row).getByRole('button', { name: 'Allow' }));
    expect(await within(row).findByRole('alert')).toHaveTextContent('admin scope required');
  });
});


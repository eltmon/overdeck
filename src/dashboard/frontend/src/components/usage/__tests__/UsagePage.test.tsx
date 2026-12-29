import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('chart.js', () => {
  class Chart {
    static register() {}
    destroy() {}
  }
  return { Chart, CategoryScale: {}, Filler: {}, LinearScale: {}, LineController: {}, LineElement: {}, PointElement: {}, Tooltip: {} };
});

import { installShortcutListener, registerShortcut, resetShortcutsForTests } from '../../../lib/shortcuts/registry';
import { useDashboardStore } from '../../../lib/store';
import { fleetUsageAnswer, spendAnswer } from './spendFixture';
import { UsagePage } from '../UsagePage';
import { USAGE_PREFS_KEY } from '../useUsageUrlState';

// PAN-6056 WI-16: the Usage page header.

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/fleet/machines')) return Response.json([{ environmentId: 'env-self', label: 'laptop', thisMachine: true, state: 'online' }]);
    if (url.startsWith('/api/usage/spend')) return Response.json(spendAnswer());
    if (url === '/api/fleet/usage') return Response.json(fleetUsageAnswer());
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  resetShortcutsForTests();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(USAGE_PREFS_KEY);
  window.history.replaceState(null, '', '/');
  useDashboardStore.setState({ planUsage: null });
});

function show(path: string) {
  window.history.replaceState(null, '', path);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><UsagePage /></QueryClientProvider>);
}

describe('UsagePage', () => {
  it('hides the period segment in Limits and shows it after switching to Cost', () => {
    show('/usage?metric=limits');
    expect(screen.queryByRole('tablist', { name: 'Period' })).toBeNull();
    expect(screen.getByTestId('usage-limits-view')).toBeTruthy();
    expect(screen.getByTitle('Refresh limits')).toBeTruthy();

    fireEvent.click(within(screen.getByRole('tablist', { name: 'Metric' })).getByRole('tab', { name: 'Cost' }));
    const periods = within(screen.getByRole('tablist', { name: 'Period' })).getAllByRole('tab').map((tab) => tab.textContent);
    expect(periods).toEqual(['Today', 'Past 24h', '7 days', '30 days', '90 days']);
    expect(screen.getByTestId('usage-spend-view')).toBeTruthy();
    expect(window.location.search).toContain('metric=cost');
  });

  it('loads spend for the selected period without polling', async () => {
    show('/usage?metric=tokens&period=7d');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/usage/spend?period=7d'));
    expect(await screen.findByTestId('usage-total')).toBeTruthy();
  });

  it('switches the metric with C, T and L, and leaves G C to the lens chord', () => {
    const uninstall = installShortcutListener();
    const goCommandDeck = vi.fn();
    const offLens = registerShortcut({ id: 'test.lens-command-deck', keys: { mac: 'G C', other: 'G C' }, scope: 'not-editing', label: 'Go to Command Deck', group: 'Navigation', run: goCommandDeck });
    show('/usage?metric=limits');
    const press = (key: string) => fireEvent.keyDown(window, { key, code: `Key${key.toUpperCase()}` });
    press('c');
    expect(window.location.search).toContain('metric=cost');
    press('t');
    expect(window.location.search).toContain('metric=tokens');
    press('l');
    expect(window.location.search).toContain('metric=limits');
    press('g');
    press('c');
    expect(goCommandDeck).toHaveBeenCalledTimes(1);
    expect(window.location.search).toContain('metric=limits');
    offLens();
    uninstall();
  });

  it('Refresh also asks again for the notices about past costs', async () => {
    show('/usage?metric=cost');
    await screen.findByTestId('usage-spend-view');
    const asked = () => fetchMock.mock.calls.filter(([url]) => url === '/api/costs/summary').length;
    await vi.waitFor(() => expect(asked()).toBe(1));
    fireEvent.click(screen.getByTitle('Refresh usage'));
    await vi.waitFor(() => expect(asked()).toBe(2));
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('chart.js', () => {
  class Chart {
    static register() {}
    destroy() {}
  }
  return { Chart, CategoryScale: {}, Filler: {}, LinearScale: {}, LineController: {}, LineElement: {}, PointElement: {}, Tooltip: {} };
});

import type { UsageSpendState } from '../../spendState';
import type { UsageUrlState } from '../../useUsageUrlState';
import { fleetUsageAnswer, spendAnswer } from '../../__tests__/spendFixture';
import { chartTitle } from '../UsageChart';
import { SpendView } from '../SpendView';

// PAN-6056 WI-19: the Cost and Tokens view.

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/costs/summary') return Response.json({ today: { totalCost: 4 }, week: { totalCost: 61 }, month: { totalCost: 525 }, madeUpSince: '2026-12-20T12:00:00.000Z' });
    if (url === '/api/fleet/usage') return Response.json(fleetUsageAnswer());
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function state(over: Partial<UsageUrlState> = {}): UsageSpendState['state'] {
  return { metric: 'cost', period: '30d', hiddenProviders: [], machines: ['self'], breakdown: 'model', focus: null, update: vi.fn(), ...over };
}

function show(props: Partial<UsageSpendState> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SpendView metric="cost" state={state()} data={spendAnswer()} isLoading={false} error={null} onOpenPrices={vi.fn()} {...props} />
    </QueryClientProvider>,
  );
}

describe('SpendView', () => {
  it('shows the total, sessions and the unpriced share in the info tip', async () => {
    show();
    expect(screen.getByText('API-price estimate · past 30 days')).toBeTruthy();
    expect(screen.getByTestId('usage-total').textContent).toContain('525');
    expect(screen.getByTestId('unpriced-tip').getAttribute('title')).toContain('2.1% unpriced');
    expect(await screen.findByText('$61.00', { exact: false })).toBeTruthy();
    expect(screen.getByTestId('usage-made-up-notice').textContent).toContain('were added afterwards');
  });

  it('titles the chart by metric and period', () => {
    expect(chartTitle('tokens', true)).toBe('Hourly processed tokens');
    expect(chartTitle('cost', false)).toBe('Daily cost');
    show({ metric: 'tokens', state: state({ metric: 'tokens', period: '24h' }) });
    expect(screen.getByRole('img', { name: 'Hourly processed tokens' })).toBeTruthy();
    expect(screen.getByText('Processed tokens · past 24 hours')).toBeTruthy();
    expect(screen.queryByTestId('unpriced-tip')).toBeNull();
  });

  it('says today and draws hours for the period today (PAN-7871)', () => {
    show({ state: state({ period: 'today' }), data: spendAnswer({ period: 'today' }) });
    expect(screen.getByText('API-price estimate · today')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Hourly cost' })).toBeTruthy();
  });

  it('draws 42 heatmap cells with the best-day badge and the legend', () => {
    show();
    const heatmap = screen.getByTestId('usage-heatmap');
    expect(heatmap.querySelectorAll('[data-testid="heatmap-cell"]')).toHaveLength(42);
    expect(heatmap.textContent).toContain('Best:');
    expect(heatmap.textContent).toContain('Less');
    expect(heatmap.textContent).toContain('More');
  });

  it('names a machine whose usage is missing', () => {
    show({ data: spendAnswer({ coverage: [
      { environmentId: 'env-a', label: 'desk', status: 'ok' },
      { environmentId: 'env-b', label: 'lab', status: 'offline' },
    ] }) });
    const notice = screen.getByTestId('usage-coverage-notice');
    expect(notice.textContent).toContain('lab (offline)');
    expect(notice.textContent).not.toContain('desk');
  });

  it('says that the cost is a lower bound while cache writes have no recorded duration (PAN-7459)', () => {
    const data = spendAnswer();
    data.totals.unknownCacheWrite = 2_300_000;
    const { unmount } = show({ data });
    expect(screen.getByTestId('usage-low-estimate').textContent).toBe(
      'At least this much: 2.3M cache-write tokens have no recorded duration, so they count at the lower 5-minute price.',
    );
    unmount();
    show();
    expect(screen.queryByTestId('usage-low-estimate')).toBeNull();
  });
});

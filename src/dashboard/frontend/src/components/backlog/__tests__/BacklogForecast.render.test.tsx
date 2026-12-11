import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BacklogForecast, type ForecastNode, type ForecastResponse } from '../BacklogForecast';
import { pickupStatus, type PickupStatus } from '../pickupStatus';

// PAN-6327 WI-10: the forecast cards show the issue view's pickup status.

const STATE = { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' as const };

function card(issue: string, overrides: Partial<ForecastNode> = {}): ForecastNode {
  return { issue, rank: 1, size: 'S', state: STATE, title: `Title ${issue}`, importance: 'high', score: 50, why: 'why', ...overrides };
}

function forecast(overrides: Partial<ForecastResponse> = {}): ForecastResponse {
  return {
    n: 5,
    stats: { total: 3, inFlight: 0, ready: 2, planned: 2, released: 1, objection: 0, pickable: 1, needsPlanning: 1, needsRelease: 1, parked: 0, vetoed: 0, blocksMain: 0 },
    inFlight: [],
    waves: [[card('PAN-1')]],
    lanes: { blocks: [], makespan: 0 },
    cohort: [],
    ...overrides,
  };
}

function renderForecast(data: ForecastResponse, props: Partial<Parameters<typeof BacklogForecast>[0]> = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BacklogForecast {...props} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BacklogForecast', () => {
  it('shows the pickup status badge on a card', async () => {
    const pickable = pickupStatus(STATE, { rank: 1 });
    renderForecast(forecast({ waves: [[card('PAN-1'), card('PAN-2', { state: { ...STATE, blocksMain: true } })]] }), {
      statusOf: (id): PickupStatus | undefined => (id === 'PAN-1' ? pickable : undefined),
    });
    const badge = await screen.findByTestId('backlog-pickup-badge');
    expect(badge).toHaveTextContent('Pickable');
    expect(badge).toHaveAttribute('data-status', 'pickable');
    // No status: only the Blocks main badge.
    expect(screen.getAllByTestId('backlog-pickup-badge')).toHaveLength(1);
    expect(screen.getByTestId('backlog-blocks-main-badge')).toHaveTextContent('Blocks main');
  });

  it('uses the pickup status words in the stat bar', async () => {
    renderForecast(forecast());
    expect(await screen.findByText('Needs plan')).toBeInTheDocument();
    expect(screen.queryByText('Needs planning')).toBeNull();
    expect(screen.getByText('Running now')).toBeInTheDocument();
  });
});

describe('BacklogForecast empty state (PAN-6327)', () => {
  it('says how many issues wait for release when nothing is pickable, and asks the page to show them', async () => {
    const onShowStatus = vi.fn();
    renderForecast(forecast({ waves: [] }), { counts: { needsrelease: 2, needsplan: 3 }, onShowStatus });
    expect(await screen.findByTestId('forecast-empty')).toHaveTextContent('Nothing is pickable. 2 planned issues wait for your release.');
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(onShowStatus).toHaveBeenCalledWith('needsrelease');
  });

  it('says how many ready issues have no plan, in the singular for one', async () => {
    const onShowStatus = vi.fn();
    renderForecast(forecast({ waves: [] }), { counts: { needsrelease: 0, needsplan: 1 }, onShowStatus });
    expect(await screen.findByTestId('forecast-empty')).toHaveTextContent('Nothing is pickable. 1 ready issue has no plan.');
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(onShowStatus).toHaveBeenCalledWith('needsplan');
  });

  it('uses the singular for one planned issue', async () => {
    renderForecast(forecast({ waves: [] }), { counts: { needsrelease: 1, needsplan: 0 } });
    expect(await screen.findByTestId('forecast-empty')).toHaveTextContent('Nothing is pickable. 1 planned issue waits for your release.');
  });

  it('says no issue is marked ready when nothing is ready', async () => {
    const onShowStatus = vi.fn();
    renderForecast(forecast({ waves: [] }), { onShowStatus });
    expect(await screen.findByTestId('forecast-empty')).toHaveTextContent('Nothing is pickable. No issue is marked ready.');
    fireEvent.click(screen.getByRole('button', { name: 'Show the backlog' }));
    expect(onShowStatus).toHaveBeenCalledWith('notready');
  });
});

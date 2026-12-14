/**
 * PAN-6519: the delivery metrics panel in Work → Analytics — states, the
 * cash/plan/unknown split and the contributing-issue links.
 */
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryAttempt, DeliveryMetricsResponse } from '@overdeck/contracts';

import { DeliveryMetricsPanel } from '../DeliveryMetricsPanel';
import { MetricsPage } from '../MetricsPage';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-14T00:00:00.000Z');

function attempt(issueId: string, over: Partial<DeliveryAttempt> = {}): DeliveryAttempt {
  return {
    issueId, projectKey: 'store', workflow: 'hotfix-lane', environment: null, requestedAt: NOW - 20 * DAY,
    firstActivityAt: NOW - 5 * DAY, lastActivityAt: NOW - DAY, mergedAt: null, outcome: 'in-flight', firstVerdict: null,
    reviewRuns: 0, interventions: null, reviewMinutes: null, reopensAfterMerge: null, regressions: null, rollbacks: null,
    cost: { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 },
    ...over,
  };
}

function ready(projectKey: string, attempts: DeliveryAttempt[]): DeliveryMetricsResponse {
  return {
    status: 'ready', projectKey, days: 30, startMs: NOW - 30 * DAY, endMs: NOW, nowMs: NOW,
    captureStartedAt: NOW - 60 * DAY, releaseVerification: false, truncated: false, attempts,
  };
}

const STORE_ATTEMPTS = [
  attempt('STO-12', {
    outcome: 'verified', mergedAt: NOW - 10 * DAY, firstVerdict: 'APPROVED', interventions: 0, reviewMinutes: 4,
    cost: { cashUsd: 3, planUsd: 7, unknownUsd: 2, unpricedEvents: 0 },
  }),
  attempt('STO-13', { outcome: 'cancelled', cost: { cashUsd: 1, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 } }),
];

let routes: Record<string, () => Response | Promise<Response>>;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  const handler = Object.entries(routes).find(([prefix]) => url.startsWith(prefix))?.[1];
  return handler ? handler() : new Response('{}', { status: 200 });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  routes = {};
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function renderPanel(project: string | null, query = '') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, createElement(DeliveryMetricsPanel, { project, query })));
}

describe('DeliveryMetricsPanel', () => {
  it('shows cash, plan and unknown cost apart and never one sum', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    const cost = await screen.findByTestId('delivery-metrics-cost');
    expect(within(cost).getByTestId('delivery-cost-cash')).toHaveTextContent('Cash (API key): $4');
    expect(within(cost).getByTestId('delivery-cost-plan')).toHaveTextContent('Plan (estimate): $7');
    expect(within(cost).getByTestId('delivery-cost-unknown')).toHaveTextContent('Unknown account: $2');
    expect(cost).not.toHaveTextContent('$13');
    expect(screen.getByTestId('delivery-cost-per-verified')).toHaveTextContent('Per verified outcome: cash $4');
    expect(fetchMock).toHaveBeenCalledWith('/api/projects/store/delivery-metrics?days=30');
  });

  it('links each contributing issue to the drawer over Analytics with the project kept', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    const [row] = await screen.findAllByTestId('delivery-metrics-group');
    fireEvent.click(within(row).getByRole('button', { name: 'Show issues' }));
    const link = within(screen.getByTestId('delivery-metrics-issues')).getByRole('link', { name: 'STO-12' });
    expect(link).toHaveAttribute('href', '/work/analytics?project=store&issue=STO-12');
    fireEvent.click(link);
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/analytics?project=store&issue=STO-12');
  });

  it('filters attempts by the Work search before folding', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store', 'sto-13');
    expect(await screen.findByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts1');
    expect(screen.getByTestId('delivery-cost-per-verified')).toHaveTextContent('No verified outcomes yet');
  });

  it('reads every registered project when none is selected', async () => {
    routes['/api/registered-projects'] = () => json([{ key: 'store', name: 'Store' }, { key: 'myn', name: 'MYN' }]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    routes['/api/projects/myn/delivery-metrics'] = () => json(ready('myn', [attempt('MIN-1', { projectKey: 'myn' })]));
    renderPanel(null);
    expect(await screen.findByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts3');
    expect(screen.getAllByTestId('delivery-metrics-group').map((row) => row.firstChild?.textContent)).toEqual(['myn', 'store']);
  });

  it('shows loading, empty, denied, error and unavailable states', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => new Promise<Response>(() => {});
    renderPanel('store');
    expect(screen.getByTestId('delivery-metrics-loading')).toBeInTheDocument();
    cleanup();

    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', []));
    renderPanel('store');
    expect(await screen.findByTestId('delivery-metrics-empty')).toHaveTextContent('No delivery activity in the last 30 days');
    cleanup();

    routes['/api/projects/store/delivery-metrics'] = () => json({ error: 'forbidden' }, 403);
    renderPanel('store');
    expect(await screen.findByTestId('delivery-metrics-denied')).toHaveTextContent('You do not have access to cost data');
    cleanup();

    routes['/api/projects/store/delivery-metrics'] = () => json({ error: 'delivery-metrics-unavailable' }, 500);
    renderPanel('store');
    expect(await screen.findByTestId('delivery-metrics-error')).toBeInTheDocument();
    cleanup();

    routes['/api/projects/store/delivery-metrics'] = () => json({ status: 'unavailable', projectKey: 'store', reason: 'unsupported-layout' });
    renderPanel('store');
    expect(await screen.findByTestId('delivery-metrics-unavailable')).toHaveTextContent('Delivery metrics need a single-repository project.');
  });

  it('asks again for the chosen window', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    await screen.findByTestId('delivery-metrics-totals');
    fireEvent.change(screen.getByTestId('delivery-metrics-window'), { target: { value: '90' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects/store/delivery-metrics?days=90'));
  });
});

describe('MetricsPage with delivery metrics', () => {
  it('keeps the existing cards and adds the delivery panel', async () => {
    routes['/api/metrics/summary'] = () => json({
      today: { totalCost: 1, agentCount: 2, activeCount: 1, stuckCount: 0, warningCount: 0 },
      topSpenders: { agents: [], issues: [] },
    });
    routes['/api/metrics/costs'] = () => json({ dailyTotal: 1, topAgents: [], topIssues: [] });
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement(MetricsPage, { project: 'store', query: '' })));
    expect(screen.getByRole('heading', { name: 'Metrics Dashboard' })).toBeInTheDocument();
    expect(await screen.findByTestId('delivery-metrics-totals')).toBeInTheDocument();
    expect(screen.getByText('Historical Trends')).toBeInTheDocument();
  });
});

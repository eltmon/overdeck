/**
 * PAN-6519: the delivery metrics panel in Work → Analytics — states, the
 * cash/plan/unknown split and the contributing-issue links.
 */
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryAttempt, DeliveryMetricsResponse } from '@overdeck/contracts';

import { BUILTIN_WORKFLOW_IDS as SERVER_BUILTIN_WORKFLOW_IDS } from '../../../../../lib/xbrief/factory-recipes';
import { BUILTIN_WORKFLOW_IDS, DeliveryMetricsPanel, anonymizeDeliveryAggregates } from '../DeliveryMetricsPanel';
import { deriveDeliveryMetrics } from '../factory-metrics';
import { useDashboardStore } from '../../lib/store';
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
    captureStartedAt: NOW - 60 * DAY, releaseVerification: false, truncated: false, unavailableSources: [], attempts,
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

  it('links each contributing issue to the drawer over the current Analytics view', async () => {
    window.history.replaceState(null, '', '/work/analytics?project=store&q=tab');
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    const [row] = await screen.findAllByTestId('delivery-metrics-group');
    fireEvent.click(within(row).getByRole('button', { name: 'Show issues' }));
    const link = within(screen.getByTestId('delivery-metrics-issues')).getByRole('link', { name: 'STO-12' });
    expect(link).toHaveAttribute('href', '/work/analytics?project=store&q=tab&issue=STO-12');
    fireEvent.click(link);
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/analytics?project=store&q=tab&issue=STO-12');
  });

  it('lists the issues with their titles', async () => {
    useDashboardStore.setState({ issuesRaw: [{ id: 'x', identifier: 'STO-12', title: 'Restore the last tab' }] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    const names: Array<string | null> = [];
    for (const row of await screen.findAllByTestId('delivery-metrics-group')) {
      fireEvent.click(within(row).getByRole('button', { name: 'Show issues' }));
    }
    for (const list of screen.getAllByTestId('delivery-metrics-issues')) {
      names.push(...within(list).getAllByRole('link').map((link) => [...link.children].map((part) => part.textContent).join(' ')));
    }
    expect(names.sort()).toEqual(['STO-12 Restore the last tab', 'STO-13']);
    useDashboardStore.setState({ issuesRaw: [] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('a project group links to its Home', async () => {
    routes['/api/registered-projects'] = () => json([{ key: 'store', name: 'The Store' }]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    fireEvent.change(await screen.findByTestId('delivery-metrics-group-by'), { target: { value: 'project' } });
    expect(await screen.findByRole('link', { name: 'The Store' })).toHaveAttribute('href', '/command-deck/store');
    fireEvent.change(screen.getByTestId('delivery-metrics-group-by'), { target: { value: 'cohort' } });
    expect(screen.getByRole('columnheader', { name: /^Cohort/ })).toHaveTextContent('Weeks begin on Monday, UTC.');
  });

  it('filters attempts by the Work search before folding', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store', 'sto-13');
    expect(await screen.findByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts1');
    expect(screen.getByTestId('delivery-cost-per-verified')).toHaveTextContent('No verified outcomes yet');
  });

  it('shows only the timelines of the searched issue (PAN-7338)', async () => {
    const steps = { reviewer: 0, model: 60_000, tool: 0, gateRunning: 0, gateWaiting: 0, ciRunning: 0, runnerWait: 0, reviewWait: 0, still: 0 };
    const merged = (prNumber: number) => [{ prNumber, way: 'pipeline' as const, startedAt: NOW - DAY, workStartedAt: null, openedAt: NOW - 2, mergedAt: NOW - 1, gateMs: 0, steps }];
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', [
      attempt('STO-12', { timelines: merged(1) }), attempt('STO-13', { timelines: merged(2) }),
    ]));
    renderPanel('store', 'sto-13');
    const weeks = await screen.findByTestId('delivery-steps-weeks');
    expect(within(weeks).getAllByRole('columnheader')[1]).toHaveTextContent('1 pull request');
    const [row, ...others] = screen.getAllByTestId('delivery-steps-pr');
    expect(row).toHaveTextContent('STO-13#2');
    expect(others).toEqual([]);
  });

  it('reads every registered project when none is selected', async () => {
    routes['/api/registered-projects'] = () => json([{ key: 'store', name: 'Store' }, { key: 'myn', name: 'MYN' }]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    routes['/api/projects/myn/delivery-metrics'] = () => json(ready('myn', [attempt('MIN-1', { projectKey: 'myn' })]));
    renderPanel(null);
    expect(await screen.findByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts3');
    expect(screen.getAllByTestId('delivery-metrics-group').map((row) => row.firstChild?.textContent)).toEqual(['MYN', 'Store']);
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

  it('groups by workflow for one project and by project for all, until a dimension is chosen', async () => {
    routes['/api/registered-projects'] = () => json([{ key: 'store', name: 'Store' }]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (project: string | null) => createElement(QueryClientProvider, { client }, createElement(DeliveryMetricsPanel, { project, query: '' }));
    const { rerender } = render(view('store'));
    await screen.findByTestId('delivery-metrics-totals');
    expect(screen.getByTestId('delivery-metrics-group-by')).toHaveValue('workflow');
    rerender(view(null));
    expect(screen.getByTestId('delivery-metrics-group-by')).toHaveValue('project');
    fireEvent.change(screen.getByTestId('delivery-metrics-group-by'), { target: { value: 'cohort' } });
    rerender(view('store'));
    expect(screen.getByTestId('delivery-metrics-group-by')).toHaveValue('cohort');
  });

  it('shows the projects that answered when another fails, and keeps export off', async () => {
    routes['/api/registered-projects'] = () => json([{ key: 'store', name: 'Store' }, { key: 'myn', name: 'MYN' }, { key: 'poly', name: 'Poly' }]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    routes['/api/projects/myn/delivery-metrics'] = () => json({ error: 'delivery-metrics-unavailable' }, 500);
    routes['/api/projects/poly/delivery-metrics'] = () => json({ status: 'unavailable', projectKey: 'poly', reason: 'unsupported-layout' });
    renderPanel(null);
    expect(await screen.findByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts2');
    const coverage = screen.getByTestId('delivery-metrics-coverage');
    expect(coverage).toHaveTextContent('1 project could not be read');
    expect(coverage).toHaveTextContent('1 project needs a single-repository layout');
    expect(screen.getByTestId('delivery-metrics-export')).toBeDisabled();
  });

  it('names an unread source on the coverage line', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json({ ...ready('store', STORE_ATTEMPTS), unavailableSources: ['merges'] });
    renderPanel('store');
    expect(await screen.findByTestId('delivery-metrics-coverage')).toHaveTextContent('merge history unavailable');
  });

  it('keeps all projects on screen when a later read of the registry fails (PAN-7369)', async () => {
    routes['/api/registered-projects'] = () => json([{ key: 'store', name: 'Store' }]);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement(DeliveryMetricsPanel, { project: null, query: '' })));
    await screen.findByTestId('delivery-metrics-totals');

    routes['/api/registered-projects'] = () => json({ error: 'down' }, 500);
    await act(async () => {
      await client.refetchQueries({ queryKey: ['registered-projects'] });
      await new Promise((resolve) => setTimeout(resolve, 0)); // the query tells its readers in the next task
    });
    expect(client.getQueryState(['registered-projects'])?.status).toBe('error');
    expect(screen.getByTestId('delivery-metrics-totals')).toBeInTheDocument();
    expect(screen.queryByTestId('delivery-metrics-error')).not.toBeInTheDocument();
  });

  it('ignores a registry error once a project is selected', async () => {
    routes['/api/registered-projects'] = () => json({ error: 'down' }, 500);
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (project: string | null) => createElement(QueryClientProvider, { client }, createElement(DeliveryMetricsPanel, { project, query: '' }));
    const { rerender } = render(view(null));
    expect(await screen.findByTestId('delivery-metrics-error')).toBeInTheDocument();
    rerender(view('store'));
    expect(await screen.findByTestId('delivery-metrics-totals')).toBeInTheDocument();
    expect(screen.getByTestId('delivery-metrics-export')).toBeEnabled();
  });

  it('says approval is unknown for merges from before capture, never "without approval"', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', [attempt('STO-20', { outcome: 'merged-review-unknown', mergedAt: NOW - 9 * DAY })]));
    renderPanel('store');
    expect(await screen.findByTestId('delivery-tile-verified')).toHaveTextContent('0 merged without a recorded approval · 1 approval unknown');
  });

  it('shows review minutes as unknown when none were recorded', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', [attempt('STO-13', { outcome: 'cancelled' })]));
    renderPanel('store');
    expect(await screen.findByTestId('delivery-tile-review-minutes')).toHaveTextContent('Review minutesUnknown');
  });

  it('asks again for the chosen window', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    renderPanel('store');
    await screen.findByTestId('delivery-metrics-totals');
    fireEvent.change(screen.getByTestId('delivery-metrics-window'), { target: { value: '90' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects/store/delivery-metrics?days=90'));
  });
});

describe('DeliveryMetricsPanel: the age of the numbers (PAN-7371)', () => {
  const STORE = '/api/projects/store/delivery-metrics';
  const kept = (over: object, attempts = STORE_ATTEMPTS) => ({ ...ready('store', attempts), ...over });
  const building = (projectKey = 'store'): DeliveryMetricsResponse => ({ status: 'building', projectKey });
  const time = (at: number) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  /** Let `ms` go by, then let the answers reach the panel: React Query's 0 ms timers, set during a tick, fire 1 ms later. */
  const pass = async (ms: number) => {
    for (const wait of [ms, 1, 1, 1, 1]) await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
  };
  const asked = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith(STORE)).length;

  /** Answers one after the other; the last one stays. */
  function answers(...bodies: Array<() => Response>) {
    routes[STORE] = () => (bodies.length > 1 ? bodies.shift()! : bodies[0]!)();
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('says that the numbers are being worked out, then shows them, and asks no more', async () => {
    answers(() => json(building()), () => json(building()), () => json(kept({ refreshing: false })));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-building')).toHaveTextContent('Working out the delivery metrics for the first time.');
    expect(screen.getByTestId('delivery-metrics-export')).toBeDisabled();
    await pass(1_500);
    expect(screen.getByTestId('delivery-metrics-building')).toBeInTheDocument();
    await pass(1_500);
    expect(screen.getByTestId('delivery-metrics-totals')).toBeInTheDocument();
    expect(screen.queryByTestId('delivery-metrics-building')).toBeNull();
    expect(asked()).toBe(3);
    await pass(60_000);
    expect(asked()).toBe(3);
  });

  it('shows the kept numbers with their time while they are updated', async () => {
    answers(() => json(kept({ refreshing: true, refreshFailed: true })), () => json(kept({ refreshing: false, refreshFailed: false, nowMs: NOW + DAY })));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts2');
    const line = screen.getByRole('status');
    expect(line).toBe(screen.getByTestId('delivery-metrics-refreshing'));
    expect(line).toHaveTextContent(`Updating. These numbers are from ${time(NOW)}.`);
    expect(screen.queryByTestId('delivery-metrics-stale')).toBeNull();
    await pass(1_500);
    expect(screen.queryByTestId('delivery-metrics-refreshing')).toBeNull();
    expect(asked()).toBe(2);
  });

  it('says when the numbers could not be updated, and asks no more', async () => {
    answers(() => json(kept({ refreshing: false, refreshFailed: true })));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts2');
    expect(screen.getByTestId('delivery-metrics-stale')).toHaveTextContent(`Could not be updated. These numbers are from ${time(NOW)}.`);
    expect(screen.queryByTestId('delivery-metrics-refreshing')).toBeNull();
    await pass(60_000);
    expect(asked()).toBe(1);
  });

  it('keeps the numbers when asking again fails', async () => {
    answers(() => json(kept({ refreshing: true })), () => json({ error: 'down' }, 502));
    renderPanel('store');
    await pass(0);
    await pass(1_500);
    expect(screen.getByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts2');
    expect(screen.getByTestId('delivery-metrics-stale')).toBeInTheDocument();
    expect(screen.queryByTestId('delivery-metrics-refreshing')).toBeNull();
    await pass(60_000);
    expect(asked()).toBe(2);
  });

  it('shows the error when the first numbers could not be worked out', async () => {
    answers(() => json(building()), () => json({ error: 'delivery-metrics-unavailable' }, 500));
    renderPanel('store');
    await pass(0);
    await pass(1_500);
    expect(screen.getByTestId('delivery-metrics-error')).toBeInTheDocument();
    expect(screen.queryByTestId('delivery-metrics-building')).toBeNull();
    await pass(60_000);
    expect(asked()).toBe(2);
  });

  it('shows the projects that are ready, names the ones still being worked out and keeps export off', async () => {
    routes['/api/registered-projects'] = () => json(['store', 'myn', 'krux'].map((key) => ({ key, name: key })));
    routes[STORE] = () => json(kept({}));
    routes['/api/projects/myn/delivery-metrics'] = () => json(building('myn'));
    routes['/api/projects/krux/delivery-metrics'] = () => json({ ...ready('krux', []), nowMs: NOW - DAY });
    renderPanel(null);
    await pass(0);
    expect(screen.getByTestId('delivery-tile-attempts')).toHaveTextContent('Attempts2');
    expect(screen.getByTestId('delivery-metrics-coverage')).toHaveTextContent('1 project is still being worked out');
    expect(screen.getByTestId('delivery-metrics-export')).toBeDisabled();
    routes['/api/projects/krux/delivery-metrics'] = () => json(building('krux'));
    cleanup();
    renderPanel(null);
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-coverage')).toHaveTextContent('2 projects are still being worked out');
  });

  it('never says "no activity" while a project is still being worked out', async () => {
    routes['/api/registered-projects'] = () => json(['store', 'myn'].map((key) => ({ key, name: key })));
    routes[STORE] = () => json(kept({ refreshing: true }, []));
    routes['/api/projects/myn/delivery-metrics'] = () => json(building('myn'));
    renderPanel(null);
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-building')).toBeInTheDocument();
    expect(screen.queryByTestId('delivery-metrics-empty')).toBeNull();
  });

  it('gives the oldest time of several projects', async () => {
    routes['/api/registered-projects'] = () => json(['store', 'myn'].map((key) => ({ key, name: key })));
    routes[STORE] = () => json(kept({ refreshing: true }));
    routes['/api/projects/myn/delivery-metrics'] = () => json({ ...ready('myn', []), nowMs: NOW - 2 * DAY });
    renderPanel(null);
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-refreshing')).toHaveTextContent(time(NOW - 2 * DAY));
  });

  it('counts the merged pull requests still being measured, with and without measured ones', async () => {
    const steps = { reviewer: 0, model: 60_000, tool: 0, gateRunning: 0, gateWaiting: 0, ciRunning: 0, runnerWait: 0, reviewWait: 0, still: 0 };
    const timelines = [{ prNumber: 1, way: 'pipeline' as const, startedAt: NOW - DAY, workStartedAt: null, openedAt: NOW - 2, mergedAt: NOW - 1, gateMs: 0, steps }];
    answers(() => json(kept({ timelinesPending: 3 })));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-steps-pending')).toHaveTextContent('3 merged pull requests are still being measured.');
    expect(screen.getByTestId('delivery-steps')).toHaveTextContent('No merged pull request has been measured yet.');
    cleanup();

    answers(() => json(kept({ timelinesPending: 1 }, [attempt('STO-12', { timelines })])));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-steps-pending')).toHaveTextContent('1 merged pull request is still being measured.');
    expect(screen.getByTestId('delivery-steps-weeks')).toBeInTheDocument();
  });

  it('counts the merged pull requests still being measured when there is no activity', async () => {
    answers(() => json(kept({ timelinesPending: 2 }, [])));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-empty')).toHaveTextContent('No delivery activity in the last 30 days.');
    expect(screen.getByTestId('delivery-steps-pending')).toHaveTextContent('2 merged pull requests are still being measured.');
    expect(screen.queryByTestId('delivery-steps')).toBeNull();
    cleanup();

    answers(() => json(kept({ timelinesPending: 0 }, [])));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-empty')).toHaveTextContent('No delivery activity in the last 30 days.');
    expect(screen.queryByTestId('delivery-steps-pending')).toBeNull();
  });

  it('renders an answer without the new fields as before', async () => {
    answers(() => json(ready('store', STORE_ATTEMPTS)));
    renderPanel('store');
    await pass(0);
    expect(screen.getByTestId('delivery-metrics-totals')).toBeInTheDocument();
    for (const id of ['building', 'refreshing', 'stale']) expect(screen.queryByTestId(`delivery-metrics-${id}`)).toBeNull();
    expect(screen.queryByTestId('delivery-steps-pending')).toBeNull();
    expect(screen.getByTestId('delivery-metrics-export')).toBeEnabled();
    await pass(60_000);
    expect(asked()).toBe(1);
  });
});

describe('MetricsPage with delivery metrics', () => {
  it('shows the cards, the context by role and the delivery panel', async () => {
    routes['/api/agent-directory'] = () => json({ generatedAt: 'x', windowHours: 0, scope: 'live', entries: [] });
    routes['/api/metrics/costs'] = () => json({ dailyTotal: 1, dayStart: new Date(NOW).toISOString(), timeZone: 'UTC', topAgents: [], topIssues: [] });
    routes['/api/metrics/role-context'] = () => json({ generatedAt: 'x', roles: [], advisor: [] });
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(createElement(QueryClientProvider, { client }, createElement(MetricsPage, { project: 'store', query: '' })));
    expect(screen.getByRole('heading', { name: 'Analytics' })).toBeInTheDocument();
    expect(await screen.findByTestId('delivery-metrics-totals')).toBeInTheDocument();
    expect(screen.getByText('No requests with a recorded context yet.')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/coming soon/i);
  });
});

describe('anonymized delivery export', () => {
  const foldWindow = { startMs: NOW - 30 * DAY, endMs: NOW, nowMs: NOW };

  it('replaces project keys, custom workflows and issue ids', () => {
    const metrics = deriveDeliveryMetrics(
      [...STORE_ATTEMPTS, attempt('STO-14', { workflow: 'fix', environment: 'prod-eu' })],
      foldWindow,
    );
    const text = JSON.stringify(anonymizeDeliveryAggregates(metrics, 'workflow'));
    for (const secret of ['store', 'hotfix-lane', 'STO-12', 'STO-13', 'prod-eu']) expect(text).not.toContain(secret);
    expect(text).toContain('project-1');
    expect(text).toContain('custom-1');
    expect(text).toContain('environment-1');
    expect(text).toContain('"group":"fix"');
    expect(text).toContain('"group":"not-deployed"');
  });

  it('exports the counts and USD totals the panel shows', async () => {
    routes['/api/projects/store/delivery-metrics'] = () => json(ready('store', STORE_ATTEMPTS));
    const created: Blob[] = [];
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      created.push(blob as Blob);
      return 'blob:delivery';
    });
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderPanel('store');
    await screen.findByTestId('delivery-metrics-totals');
    fireEvent.click(screen.getByTestId('delivery-metrics-export'));
    expect(click).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:delivery');
    const exported = JSON.parse(await created[0].text()) as ReturnType<typeof anonymizeDeliveryAggregates>;
    expect(screen.getByTestId('delivery-tile-attempts')).toHaveTextContent(`Attempts${exported.totals.attempts}`);
    expect(screen.getByTestId('delivery-tile-verified')).toHaveTextContent(`Verified${exported.totals.verified}`);
    expect(screen.getByTestId('delivery-tile-failed')).toHaveTextContent(`Failed${exported.totals.failed}`);
    expect(screen.getByTestId('delivery-cost-cash')).toHaveTextContent('$' + String(exported.totals.cost.cashUsd));
    expect(screen.getByTestId('delivery-cost-plan')).toHaveTextContent('$' + String(exported.totals.cost.planUsd));
    expect(exported.groups.project).toEqual([expect.objectContaining({ group: 'project-1', attempts: 2, verified: 1 })]);
    expect(exported.coverage).toEqual({ projectsIncluded: 1, projectsUnavailable: 0 });
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    click.mockRestore();
  });

  it('holds no timeline, issue id or pull request number (PAN-7338)', () => {
    const steps = { reviewer: 1, model: 2, tool: 3, gateRunning: 4, gateWaiting: 5, ciRunning: 6, runnerWait: 7, reviewWait: 8, still: 9 };
    const timelines = [{ prNumber: 987654, way: 'pipeline' as const, startedAt: NOW - 2 * DAY, workStartedAt: null, openedAt: NOW - DAY, mergedAt: NOW, gateMs: 9, steps }];
    const metrics = deriveDeliveryMetrics([attempt('STO-12', { timelines })], foldWindow);
    const text = JSON.stringify(anonymizeDeliveryAggregates(metrics, 'project'));
    for (const secret of ['timelines', 'prNumber', '987654', 'STO-12']) expect(text).not.toContain(secret);
  });

  it('keeps the built-in workflow ids equal to the server list', () => {
    expect([...BUILTIN_WORKFLOW_IDS]).toEqual([...SERVER_BUILTIN_WORKFLOW_IDS]);
  });
});

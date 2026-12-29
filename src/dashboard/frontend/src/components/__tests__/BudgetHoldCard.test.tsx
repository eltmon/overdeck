/**
 * PAN-6517 D-19: the budget hold card. Settled and in-flight spend show on
 * separate lines; Resume needs a reason; it posts the D-13 body and then says
 * to start the issue again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import { BudgetHoldCard } from '../BudgetHoldCard';
import type { BudgetHoldRow } from '../../lib/budgetHolds';
import type { Decision } from '../../lib/useDecisions';

function decisionFor(hold: BudgetHoldRow): Decision {
  return { id: `budget-hold:${hold.id}`, source: 'agent', label: hold.issueId, kinds: ['budgetHold'], since: hold.createdAt, blocking: true, budgetHold: hold };
}

const SPEND: BudgetHoldRow = {
  id: 'h1', issueId: 'DEMO-1', projectKey: 'demo', scope: 'book', scopeKey: 'book:demo:b1', reason: 'spend-exhausted',
  detail: { metric: 'usd', settled: 8, inFlight: 2, limit: 10, estimate: 2 }, createdAt: '2026-12-14T12:00:00.000Z',
};

function renderCard(hold: BudgetHoldRow) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  return render(<QueryClientProvider client={client}><BudgetHoldCard decision={decisionFor(hold)} /></QueryClientProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BudgetHoldCard', () => {
  it('shows the reason and settled and in-flight spend on separate lines', () => {
    renderCard(SPEND);
    expect(screen.getByTestId('budget-hold-reason').textContent).toBe('Paused: spent $8.00 plus $2.00 in flight of $10.00.');
    expect(screen.getByTestId('budget-hold-settled').textContent).toBe('Spent $8.00');
    expect(screen.getByTestId('budget-hold-in-flight').textContent).toBe('In flight $2.00');
    expect(screen.getByText('DEMO-1 · book budget')).toBeTruthy();
  });

  it('prefills the dollars that bring the scope back under its limit and needs a reason', async () => {
    renderCard(SPEND);
    expect((screen.getByTestId('budget-hold-amount') as HTMLInputElement).value).toBe('2');
    const resume = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    await userEvent.type(screen.getByTestId('budget-hold-reason-input'), 'room for a retry');
    expect(resume.disabled).toBe(false);
  });

  it('posts the resume body and then says to start the issue again', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ resolved: ['h1'], grants: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderCard(SPEND);
    const amount = screen.getByTestId('budget-hold-amount');
    await userEvent.clear(amount);
    await userEvent.type(amount, '5');
    await userEvent.type(screen.getByTestId('budget-hold-reason-input'), 'more budget');
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Resumed. Start the issue again to continue.'));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/budgets/holds/h1/resume');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ add: { usd: 5 }, reason: 'more budget' });
  });

  it.each([
    ['review', 'the review (5 reviewers)', 'Resumed. Overdeck starts the review again by itself.'],
    ['worker', 'worker agent-demo-1-worker-1', 'Resumed. Start the worker again.'],
  ])('names what a refused %s needs, prefills the shortfall and says what follows (PAN-7866)', async (launchRole, launch, after) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ resolved: ['h3'], grants: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderCard({ ...SPEND, id: 'h3', scope: 'run', scopeKey: 'run:DEMO-1', reason: 'reservation-short', detail: { metric: 'usd', settled: 44, inFlight: 2, limit: 50, estimate: 10, launch, launchRole } });
    expect(screen.getByTestId('budget-hold-reason').textContent).toBe(`Cannot start ${launch}: $6.00 short (needs $10.00, $4.00 of $50.00 is free).`);
    expect((screen.getByTestId('budget-hold-amount') as HTMLInputElement).value).toBe('6');
    await userEvent.type(screen.getByTestId('budget-hold-reason-input'), 'room for it');
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(after));
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ add: { usd: 6 }, reason: 'room for it' });
  });

  it('asks a pricing hold to allow the unpriced model instead of a number', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ resolved: ['h2'], grants: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderCard({ ...SPEND, id: 'h2', scope: 'run', scopeKey: 'run:DEMO-1', reason: 'pricing-unknown', detail: { model: 'mystery' } });
    expect(screen.queryByTestId('budget-hold-amount')).toBeNull();
    await userEvent.type(screen.getByTestId('budget-hold-reason-input'), 'priced elsewhere');
    const resume = screen.getByRole('button', { name: 'Resume' }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    await userEvent.click(screen.getByTestId('budget-hold-allow-unpriced'));
    await userEvent.click(resume);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ allowUnpriced: true, reason: 'priced elsewhere' });
  });

  it('shows the server error and keeps the form', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Budget hold h1 is already resolved' }), { status: 409 })));
    renderCard(SPEND);
    await userEvent.type(screen.getByTestId('budget-hold-reason-input'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Budget hold h1 is already resolved'));
    expect(screen.queryByRole('status')).toBeNull();
  });
});

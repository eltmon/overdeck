import type { BudgetReservationRow } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BudgetReservationsSection } from '../BudgetReservationsSection';

// PAN-7866: reserved and recorded amounts of workers and specialists.

const ROW: BudgetReservationRow = {
  id: 'l1', agentId: 'agent-demo-1-worker-1', issueId: 'DEMO-1', role: 'worker', estimateUsd: 5, recordedUsd: 1.2, heldUsd: 3.8,
  status: 'open', settleReason: null, agentState: 'running', checkpoint: 'not-due', checkpointAt: null, deadlineAt: null,
  reservedAt: '2026-12-14T12:00:00.000Z', settledAt: null,
};

function show(answer: () => Response) {
  const fetchMock = vi.fn(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><BudgetReservationsSection /></QueryClientProvider>);
  return { fetchMock, client };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BudgetReservationsSection', () => {
  it('shows reserved and recorded amounts, the agent state and what became of each reservation', async () => {
    show(() => Response.json({ holds: [], reservations: [
      ROW,
      { ...ROW, id: 'l2', checkpoint: 'requested', checkpointAt: '2026-12-14T13:00:00.000Z' },
      { ...ROW, id: 'l3', checkpoint: 'undelivered' },
      { ...ROW, id: 'l4', status: 'settled', settleReason: 'died', agentState: 'stopped', recordedUsd: 2 },
      { ...ROW, id: 'l5', agentState: 'unknown', checkpoint: 'reported' },
    ] }));
    const text = async (id: string) => (await screen.findByTestId(`budget-reservation-${id}`)).textContent;
    expect(await text('l1')).toBe('agent-demo-1-worker-1DEMO-1workerRunning—$5.00$1.20');
    expect(await text('l2')).toContain('Checkpoint requested Dec 14');
    expect(await text('l3')).toContain('Checkpoint request not delivered');
    expect(await text('l4')).toBe('agent-demo-1-worker-1DEMO-1workerStoppedSettled: agent stopped$5.00$2.00');
    expect(await text('l5')).toContain('State unknownCheckpoint reported');
    expect(screen.getByText('Reserved')).toBeTruthy();
    expect(screen.getByText('Recorded')).toBeTruthy();
  });

  it.each([
    ['without reservations', () => Response.json({ holds: [], reservations: [] })],
    ['when the read is refused', () => Response.json({ error: 'no' }, { status: 403 })],
    ['for a server that answers no reservations', () => Response.json({ holds: [] })],
  ])('is absent %s', async (_when, answer) => {
    const { fetchMock, client } = show(answer);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByTestId('usage-budget-reservations')).toBeNull();
  });
});

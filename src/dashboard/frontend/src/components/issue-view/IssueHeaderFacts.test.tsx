import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DerivedIssueState } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { IssueCostChip, IssueStateBadge } from './IssueHeaderFacts';

function seedDerived(state: DerivedIssueState['state'] | null, extra: Partial<DerivedIssueState> = {}) {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: state ? { 'PAN-1': { issueId: 'PAN-1', state, ...extra } as DerivedIssueState } : {},
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

function renderCost() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <IssueCostChip issueId="PAN-1" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  seedDerived(null);
});

describe('IssueStateBadge', () => {
  it.each([
    ['working', 'Working', 'badge-bg-info'],
    ['merged', 'Merged', 'badge-bg-success'],
  ] as const)('IssueStateBadge shows the derived state with its tone class (%s)', (state, label, toneClass) => {
    // PAN-7130: "working" needs a live agent to read as "Working".
    seedDerived(state, state === 'working' ? { agentLive: true } : {});
    render(<IssueStateBadge issueId="PAN-1" agents={[]} />);
    const badge = screen.getByTestId('drawer-state-badge');
    expect(badge).toHaveTextContent(label);
    expect(badge).toHaveClass(toneClass);
  });

  it('IssueStateBadge shows Planning while a plan agent is live', () => {
    seedDerived('planned');
    render(<IssueStateBadge issueId="PAN-1" agents={[{ id: 'planning-pan-1', role: 'plan', status: 'running' }]} />);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Planning');
  });

  it('IssueStateBadge renders nothing without a state or a tracker status', () => {
    const { container } = render(<IssueStateBadge issueId="PAN-1" agents={[]} />);
    expect(container.innerHTML).toBe('');
  });

  // PAN-7130 (correctness regression): "working" with no live agent is unmerged
  // commits, never "Working" — and a running work agent in the agents prop
  // (not yet reflected in the store's derived state) still reads "Working".
  it('shows Unmerged commits for "working" with no live agent', () => {
    seedDerived('working');
    render(<IssueStateBadge issueId="PAN-1" agents={[]} />);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Unmerged commits');
  });

  it('shows Working for "working" with a running work agent, even before the derived state catches up', () => {
    seedDerived('working');
    render(<IssueStateBadge issueId="PAN-1" agents={[{ id: 'agent-pan-1', role: 'work', status: 'running' }]} />);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Working');
  });

  // PAN-7108 (WI-14, issue-page-both-facts.ac1/ac4): the tracker's own status,
  // beside the Merged badge, plain text — never a second badge.
  it('ac1: shows the Merged badge and the tracker status text when derived.ticket is set', () => {
    seedDerived('merged', { ticket: { tracker: 'jira', status: 'QA', closedOut: false } });
    render(<IssueStateBadge issueId="PAN-1" agents={[]} />);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Merged');
    const ticketStatus = screen.getByTestId('ticket-status');
    expect(ticketStatus).toHaveTextContent('QA in Jira');
    expect(ticketStatus).toHaveAttribute('title', "The tracker owns this ticket's status. Overdeck does not change it.");
  });

  it('ac4: renders no ticket-status text without derived.ticket', () => {
    seedDerived('merged');
    render(<IssueStateBadge issueId="PAN-1" agents={[]} />);
    expect(screen.queryByTestId('ticket-status')).toBeNull();
  });
});

describe('IssueCostChip', () => {
  it('IssueCostChip formats the resolved total', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ totalCost: 12, resolvedTotalCost: 18.9, totalTokens: 0, sessions: [], byModel: {} })));
    renderCost();
    expect(await screen.findByTestId('drawer-cost')).toHaveTextContent('$18.90');
  });

  // PAN-6057 issue-daily-limit.ac3
  it('IssueCostChip appends today against the per-issue limit in the warning tone at the threshold', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      totalCost: 40, resolvedTotalCost: 40, totalTokens: 0, sessions: [], byModel: {},
      dailyLimit: { limitUsd: 25, spentTodayUsd: 21, alertThreshold: 0.8 },
    })));
    renderCost();
    const today = await screen.findByTestId('drawer-cost-today');
    expect(today).toHaveTextContent('today $21.00 of $25.00');
    expect(today).toHaveClass('text-warning-foreground');
  });

  it('IssueCostChip keeps the plain tone below the threshold and shows only the total without a limit (issue-daily-limit.ac2)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      totalCost: 40, resolvedTotalCost: 40, totalTokens: 0, sessions: [], byModel: {},
      dailyLimit: { limitUsd: 25, spentTodayUsd: 5, alertThreshold: 0.8 },
    })));
    const first = renderCost();
    expect(await screen.findByTestId('drawer-cost-today')).not.toHaveClass('text-warning-foreground');
    first.unmount();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ totalCost: 40, resolvedTotalCost: 40, totalTokens: 0, sessions: [], byModel: {}, dailyLimit: null })));
    renderCost();
    expect(await screen.findByTestId('drawer-cost')).toHaveTextContent('$40.00');
    expect(screen.queryByTestId('drawer-cost-today')).toBeNull();
  });

  it('IssueCostChip renders nothing at zero', async () => {
    const fetchMock = vi.fn(async () => Response.json({ totalCost: 0, totalTokens: 0, sessions: [], byModel: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = renderCost();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DerivedIssueState } from '@overdeck/contracts';
import type { SessionAgent } from '../../lib/agentConversation';
import type { Conversation } from '../CommandDeck/conversation-types';
import type { ProjectFeature } from '../CommandDeck/ProjectTree/feature-types';
import { useDashboardStore } from '../../lib/store';
import { usePublishSentAnswer, type SentAnswer } from '../../lib/sentAnswerStore';
import { IssueCostChip, IssueStateBadge } from './IssueHeaderFacts';

function seedDerived(state: DerivedIssueState['state'] | null, extra: Partial<DerivedIssueState> = {}) {
  useDashboardStore.setState({
    derivedIssueStateByIssueId: state ? { 'PAN-1': { issueId: 'PAN-1', state, ...extra } as DerivedIssueState } : {},
  } as Parameters<typeof useDashboardStore.setState>[0]);
}

/** The page's own data: the project list with its agents read, and the conversation list. */
function renderBadge(agents: readonly SessionAgent[] = [], { features = [], conversations = [] }: { features?: Array<Partial<ProjectFeature>>; conversations?: Array<Partial<Conversation>> } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], [{ key: 'alpha', name: 'alpha', path: '/p/alpha', features }]);
  client.setQueryData(['session-trees', 'alpha'], []);
  client.setQueryData(['conversations'], conversations);
  return render(<QueryClientProvider client={client}><IssueStateBadge issueId="PAN-1" agents={agents} /></QueryClientProvider>);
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
  useDashboardStore.setState({ bootstrapComplete: false });
});

describe('IssueStateBadge', () => {
  it.each([
    ['working', 'Building', 'badge-bg-info'],
    ['merged', 'Merged', 'badge-bg-success'],
  ] as const)('IssueStateBadge shows the derived state with its tone class (%s)', (state, label, toneClass) => {
    seedDerived(state);
    renderBadge();
    const badge = screen.getByTestId('drawer-state-badge');
    expect(badge).toHaveTextContent(label);
    expect(badge).toHaveClass(toneClass);
  });

  it('has the words of the rows and the time in the state, (PAN-7616)', () => {
    const since = (minutes: number) => ({ times: { spans: [{ step: 'tests' as const, from: Date.now() - minutes * 60_000 - 5_000 }], usual: { tests: 5 * 60_000 } } });
    const pr = { url: 'u', number: 8, reviewState: 'approved', checks: 'pending', mergeable: true, approvedAtHead: true, checksLeft: 2 } as const;
    seedDerived('in-review', { pr, ...since(12) });
    renderBadge();
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Approved, 2 tests left 12m');
    expect(screen.getByTestId('issue-state-time').className).toContain('--thread-strong-weight');
  });

  it('IssueStateBadge shows Planning while a plan agent is live', () => {
    seedDerived('planned');
    renderBadge([{ id: 'planning-pan-1', role: 'plan', status: 'running' }]);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Planning');
  });

  it('says that the issue stays on this computer, and why it cannot be merged yet (PAN-8021)', () => {
    const review = { head: 'a'.repeat(40), reviewState: 'approved', checks: 'green', mergeable: false, merged: false } as const;
    seedDerived('in-review', { staysLocal: true, localReview: { ...review, blockedBy: 'The branch conflicts with main.' } });
    const { unmount } = renderBadge();
    expect(screen.getByTestId('stays-local')).toHaveTextContent('Stays on this computer · The branch conflicts with main.');
    unmount();
    seedDerived('ready', { staysLocal: true, localReview: { ...review, mergeable: true } });
    const ready = renderBadge();
    expect(screen.getByTestId('stays-local').textContent).toBe('Stays on this computer');
    ready.unmount();
    seedDerived('ready');
    renderBadge();
    expect(screen.queryByTestId('stays-local')).toBeNull();
  });

  it('says that the answer is on its way and was sent, not "Needs you", until a band no longer says so (PAN-8027)', () => {
    const Band = ({ answer }: { answer: SentAnswer | null }) => { usePublishSentAnswer('pan-1', answer); return null; };
    seedDerived('working', { attention: 'needs-you' });
    renderBadge();
    const badge = () => screen.getByTestId('drawer-state-badge');
    expect(badge()).toHaveTextContent(/^Needs you/);

    const page = render(<Band answer="sending" />);
    expect(badge()).toHaveTextContent(/^Sending your answer$/);
    expect(badge()).toHaveClass('badge-bg-muted');
    page.rerender(<Band answer="sent" />);
    expect(badge()).toHaveTextContent(/^Answer sent$/);

    // The drawer closes over the full page of the same issue: the page still says that the answer was sent.
    render(<Band answer="sent" />).unmount();
    expect(badge()).toHaveTextContent(/^Answer sent$/);

    // Another question waits, or the new state arrived: the word of the state is back.
    page.rerender(<Band answer={null} />);
    expect(badge()).toHaveTextContent(/^Needs you/);
  });

  it('IssueStateBadge renders nothing without a state or a tracker status', () => {
    const { container } = renderBadge();
    expect(container.innerHTML).toBe('');
  });

  // PAN-8028: the word is the state; a fact that it does not say stands beside it.
  it('notes unmerged commits beside Building while no agent is live, also one that the derived state does not know of', () => {
    seedDerived('working');
    renderBadge();
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Building$/);
    expect(screen.getByTestId('issue-state-note')).toHaveTextContent('Unmerged commits');
    cleanup();
    renderBadge([{ id: 'agent-pan-1', role: 'work', status: 'running' }]);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Building$/);
    expect(screen.queryByTestId('issue-state-note')).toBeNull();
  });

  it('keeps the word of a planned issue whose accepted start has no agent, with a muted note', () => {
    seedDerived('planned', { workStart: { status: 'not-started', at: '' } });
    renderBadge();
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Planned, not started$/);
    expect(screen.getByTestId('issue-state-note')).toHaveTextContent('Work agent not started');
    expect(screen.getByTestId('issue-state-note')).toHaveClass('text-muted-foreground');
  });

  it('says Needs you for a question, with the state as its hover text', () => {
    seedDerived('in-review', { attention: 'needs-you' });
    renderBadge();
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Needs you$/);
    expect(screen.getByTestId('drawer-state-badge')).toHaveAttribute('title', 'In review');
  });

  it('says Closed from the tracker alone', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['command-deck-projects'], []);
    client.setQueryData(['conversations'], []);
    render(<QueryClientProvider client={client}><IssueStateBadge issueId="PAN-1" agents={[]} trackerStatus="Done" /></QueryClientProvider>);
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent(/^Closed$/);
  });

  describe('who builds the issue (PAN-7562)', () => {
    const TITLE = 'Say which conversation builds an issue';
    const conversation = (over: Partial<Conversation> = {}): Partial<Conversation> => ({
      id: 41, name: '20261224-41cb', title: TITLE, status: 'active', sessionAlive: true, isWorking: true, issueId: 'PAN-9',
      workedIssues: [{ issueId: 'PAN-1', at: '2026-12-27T08:00:00.000Z', by: 'commits' }], ...over,
    });
    const started = { issueId: 'PAN-1', resourceDetails: { branchAheadOfMain: true } as ProjectFeature['resourceDetails'] };
    const badge = () => screen.getByTestId('drawer-state-badge');

    it.each([
      ['builds it', {}, 'Building', 'building'],
      ['is idle', { isWorking: false }, 'Waiting', 'waiting'],
      ['went on to another issue', { workedIssues: [{ issueId: 'PAN-2', at: '2026-12-27T09:00:00.000Z', by: 'commits' }, { issueId: 'PAN-1', at: '2026-12-27T08:00:00.000Z', by: 'commits' }] }, 'Waiting', 'waiting'],
    ] as const)('names the conversation that %s, cut, with its full title on hover and a link', (_name, over, word, key) => {
      seedDerived('working');
      renderBadge([], { features: [started], conversations: [conversation(over as Partial<Conversation>)] });
      expect(badge()).toHaveTextContent(`${word}: Say which conversation buil…`);
      expect(badge()).toHaveAttribute('data-state', key);
      const link = screen.getByRole('link');
      expect(link).toHaveAttribute('href', '/conv/41');
      expect(link).toHaveAttribute('title', TITLE);
    });

    it('names the conversation without a known state, but only after the first snapshot of the store (PAN-7582)', () => {
      renderBadge([], { features: [started], conversations: [conversation({ title: 'Fix login' })] });
      expect(screen.queryByTestId('drawer-state-badge')).toBeNull();
      act(() => useDashboardStore.setState({ bootstrapComplete: true }));
      expect(badge()).toHaveTextContent('Building: Fix login');
      expect(screen.getByRole('link')).toHaveAttribute('href', '/conv/41');
    });

    it('says since when nobody works on it, without a note of unmerged commits', () => {
      seedDerived('working', { branch: { name: 'feature/pan-1', aheadOfMain: 2, pushed: true, committedAt: '2020-03-05T12:00:00.000' } });
      renderBadge([], { features: [started] });
      expect(badge()).toHaveTextContent('Stalled: no agent since Mar 5, 2020');
      expect(screen.queryByTestId('issue-state-note')).toBeNull();
    });

    it('names only a builder for an issue that is not in the project list', () => {
      seedDerived('working', { branch: { name: 'feature/pan-1', aheadOfMain: 2, pushed: true, committedAt: '2020-03-05T12:00:00.000' } });
      renderBadge([], { conversations: [conversation({ title: 'Fix login' })] });
      expect(badge()).toHaveTextContent('Building: Fix login');
      cleanup();
      renderBadge();
      expect(badge()).toHaveTextContent(/^Building$/);
    });

    it.each([
      ['an agent of its own', 'working', { agentLive: true }, 'Building'],
      ['a review', 'in-review', {}, 'In review'],
      ['an approval', 'ready', {}, 'Approved, waits for the merge'],
      ['a merge', 'merged', {}, 'Merged'],
    ] as const)('keeps the badge of an issue with %s', (_name, state, extra, label) => {
      seedDerived(state, extra);
      renderBadge([], { features: [started], conversations: [conversation()] });
      // Nobody knows the time in the state here, so it is left out.
      expect(badge().textContent).toBe(label);
      expect(screen.queryByRole('link')).toBeNull();
    });

    it('says what the rows say while the project list does not have the running work agent yet (PAN-8028)', () => {
      seedDerived('working');
      renderBadge([{ id: 'agent-pan-1', role: 'work', status: 'running' }], { features: [started], conversations: [conversation({ title: 'Fix login' })] });
      expect(badge().textContent).toBe('Building: Fix login');
    });
  });

  // PAN-7108 (WI-14, issue-page-both-facts.ac1/ac4): the tracker's own status,
  // beside the Merged badge, plain text — never a second badge.
  it('ac1: shows the Merged badge and the tracker status text when derived.ticket is set', () => {
    seedDerived('merged', { ticket: { tracker: 'jira', status: 'QA', closedOut: false } });
    renderBadge();
    expect(screen.getByTestId('drawer-state-badge')).toHaveTextContent('Merged');
    const ticketStatus = screen.getByTestId('ticket-status');
    expect(ticketStatus).toHaveTextContent('QA in Jira');
    expect(ticketStatus).toHaveAttribute('title', "The tracker owns this ticket's status. Overdeck does not change it.");
  });

  it('ac4: renders no ticket-status text without derived.ticket', () => {
    seedDerived('merged');
    renderBadge();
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

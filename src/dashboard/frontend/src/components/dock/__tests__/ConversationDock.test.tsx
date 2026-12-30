/**
 * PAN-5541 WI-7: useLiveDockItems's needsYouIds folds in every pending agent
 * request's issue id, alongside the existing pending-input subjects.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const usePendingInputSubjectsMock = vi.fn(() => [] as unknown[]);
const usePendingAgentRequestDecisionsMock = vi.fn(() => ({ decisions: [] as unknown[], isFetched: true }));
vi.mock('../../../lib/useDecisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/useDecisions')>()),
  usePendingInputSubjects: () => usePendingInputSubjectsMock(),
  usePendingAgentRequestDecisions: () => usePendingAgentRequestDecisionsMock(),
}));

vi.mock('../../drawer/DrawerAgentSession', () => ({ DrawerAgentSession: () => null, pickDefaultDrawerAgent: () => null }));

import { ConversationDock, useLiveDockItems } from '../ConversationDock';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useConvoDock } from '../../../lib/convoDock';
import { useDashboardStore } from '../../../lib/store';

/** The dock reads questions from the cache only, so nothing is fetched here. */
function renderDockItems(questions: unknown[] = []) {
  const client = new QueryClient();
  client.setQueryData(['agent-questions'], { questions, endedIds: [] });
  return renderHook(() => useLiveDockItems(), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

function reset() {
  useConvoDock.setState({ items: [], expanded: false });
  useDashboardStore.setState({ agentsById: {}, issuesRaw: [] } as Parameters<typeof useDashboardStore.setState>[0]);
  usePendingInputSubjectsMock.mockReturnValue([]);
  usePendingAgentRequestDecisionsMock.mockReturnValue({ decisions: [], isFetched: true });
}

describe('useLiveDockItems needsYouIds (PAN-5541)', () => {
  it('contains the pending agent request\'s issue id, lowercased (AC1)', () => {
    reset();
    usePendingAgentRequestDecisionsMock.mockReturnValue({
      decisions: [{
        id: 'req-1',
        source: 'agent',
        label: 'agent-pan-7 · PAN-7',
        kinds: ['secretRequest'],
        since: '',
        blocking: true,
        agentRequest: { id: 'req-1', kind: 'secret', name: 'K', prompt: 'p', agentId: 'agent-pan-7', agentKind: 'agent', issueId: 'PAN-7', expiresAt: '' },
      }],
      isFetched: true,
    });

    const { result } = renderDockItems();
    expect(result.current.needsYouIds.has('pan-7')).toBe(true);
  });

  it('is unchanged when no agent request is pending (AC2)', () => {
    reset();
    const { result } = renderDockItems();
    expect(result.current.needsYouIds).toEqual(new Set());
  });

  it('contains the issue a question names (PAN-7201)', () => {
    reset();
    const { result } = renderDockItems([{ id: 'q-1', issueId: null, title: 'Close PAN-9?', status: 'open' }]);
    expect(result.current.needsYouIds).toEqual(new Set(['pan-9']));
  });
});

describe('the issue line of a panel (PAN-8027)', () => {
  it('opens the drawer, for a docked issue and for a pending conversation', () => {
    reset();
    const unregister = registerDrawerHost();
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'Docked' }, { id: 'PAN-2', identifier: 'PAN-2', title: 'Asked' }],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useConvoDock.setState({ items: [{ issueId: 'PAN-1' }] } as Parameters<typeof useConvoDock.setState>[0]);
    usePendingInputSubjectsMock.mockReturnValue([{ agentId: 'conv-2', issueId: 'PAN-2', pendingAskUserQuestion: {} }]);
    const client = new QueryClient();
    client.setQueryData(['agent-questions'], { questions: [], endedIds: [] });
    render(<QueryClientProvider client={client}><ConversationDock /></QueryClientProvider>);

    for (const [issueId, name] of [['PAN-1', 'PAN-1 · Docked'], ['PAN-2', 'PAN-2 · Asked']] as const) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(useDashboardStore.getState().drawer.issueId).toBe(issueId);
    }
    act(() => useDashboardStore.getState().closeIssue());
    unregister();
    reset();
  });
});

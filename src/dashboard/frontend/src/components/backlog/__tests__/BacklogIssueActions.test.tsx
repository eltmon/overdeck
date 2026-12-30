import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../DialogProvider';
import { usePlanDialog } from '../../../lib/planDialogStore';
import { useDashboardStore } from '../../../lib/store';
import type { Issue } from '../../../types';
import { BacklogIssueActions } from '../BacklogIssueActions';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-pan-1',
    identifier: 'PAN-1',
    title: 'Test issue',
    status: 'Todo',
    priority: 2,
    labels: [],
    url: 'https://example.test/PAN-1',
    createdAt: '2026-05-23T00:00:00.000Z',
    updatedAt: '2026-05-23T00:00:00.000Z',
    project: { id: 'pan', name: 'Overdeck', color: '#fff' },
    ...overrides,
  } as Issue;
}

function renderPanel(issueId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <BacklogIssueActions issueId={issueId} />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

function mockFetch(record?: (input: RequestInfo | URL, init?: RequestInit) => void) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    record?.(input, init);
    if (url.includes('/api/orders')) return Response.json({ books: [] });
    if (url.includes('/api/dashboard/session')) return Response.json({ csrfToken: 'test-csrf-token' });
    if (url.includes('/planning-state')) return Response.json({ hasPlan: false, hasTasks: false, tasksCount: 0, planningComplete: false });
    if (url.includes('/api/workspaces/')) return Response.json({ exists: false, issueId: 'PAN-1' });
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
    return Response.json({ success: true });
  });
}

afterEach(() => {
  cleanup();
  usePlanDialog.setState({ planDialogIssue: null });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('BacklogIssueActions', () => {
  it('renders an enabled "Plan and start…" button for an unplanned issue with no agent, and clicking it opens the plan window', async () => {
    vi.stubGlobal('fetch', mockFetch());
    useDashboardStore.setState({
      issuesRaw: [issue({ hasPlan: false, hasTasks: false })],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPanel('PAN-1');

    const planButton = screen.getByTestId('issue-action-plan');
    expect(planButton).toBeEnabled();

    fireEvent.click(planButton);
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
  });

  it('sends one POST /api/agents with the issue when Start work is clicked on a planned issue', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', mockFetch((input, init) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    }));
    useDashboardStore.setState({
      issuesRaw: [issue({ hasPlan: true, hasTasks: true })],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPanel('PAN-1');

    fireEvent.click(screen.getByTestId('issue-action-startAgent'));

    await waitFor(() => {
      const call = calls.find((c) => c.url.includes('/api/agents') && !c.url.includes('/api/agents/'));
      expect(call?.body).toEqual({ issueId: 'PAN-1' });
    });
  });

  it('renders the missing-issue fallback and no inline body when the issue is absent from issuesRaw', () => {
    vi.stubGlobal('fetch', mockFetch());
    useDashboardStore.setState({
      issuesRaw: [],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPanel('PAN-999');

    expect(screen.getByTestId('backlog-issue-actions-missing')).toHaveTextContent(
      "PAN-999 is not in the dashboard's issue list, so its actions are unavailable here.",
    );
    expect(screen.queryByTestId('issue-action-inline-body')).not.toBeInTheDocument();
  });
});

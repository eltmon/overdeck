import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../components/DialogProvider';
import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { BacklogSequencerPage } from '../BacklogSequencerPage';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const unplannedNode = {
  issueId: 'PAN-10',
  title: 'Unplanned issue',
  rank: 1,
  size: 'S',
  importance: 'high',
  score: 10,
  condition: 'ok',
  dependsOn: [],
  why: 'First row',
  gate: 'auto',
  planning: 'unplanned',
  inPipeline: false,
};

const plannedNode = {
  issueId: 'PAN-20',
  title: 'Planned issue',
  rank: 2,
  size: 'M',
  importance: 'medium',
  score: 20,
  condition: 'ok',
  dependsOn: [],
  why: 'Second row',
  gate: 'auto',
  planning: 'planned',
  inPipeline: false,
};

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-x',
    identifier: 'PAN-10',
    title: 'Test issue',
    status: 'Todo',
    priority: 2,
    labels: [],
    url: 'https://example.test',
    createdAt: '2026-05-23T00:00:00.000Z',
    updatedAt: '2026-05-23T00:00:00.000Z',
    project: { id: 'pan', name: 'Overdeck', color: '#fff' },
    ...overrides,
  } as Issue;
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <BacklogSequencerPage />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

function mockFetch(record?: (input: RequestInfo | URL, init?: RequestInit) => void) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    record?.(input, init);
    if (url === '/api/backlog/sequence') return Response.json({ nodes: [unplannedNode, plannedNode], edges: [] });
    if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
    if (url === '/api/orders') return Response.json({ books: [] });
    if (url.includes('/api/dashboard/session')) return Response.json({ csrfToken: 'test-csrf-token' });
    if (url.includes('/planning-state')) return Response.json({ hasPlan: false, hasTasks: false, tasksCount: 0, planningComplete: false });
    if (url.includes('/api/workspaces/')) return Response.json({ exists: false });
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
    return Response.json({ success: true });
  });
}

function rowFor(issueId: string) {
  const row = document.querySelector(`tr[data-issue-id="${issueId}"]`);
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('BacklogSequencerPage right-click row actions', () => {
  it('opens a menu for the unplanned row with the backlog section and an enabled Plan action', async () => {
    vi.stubGlobal('fetch', mockFetch());
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-10', hasPlan: false, hasTasks: false })],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findByText('PAN-10');

    fireEvent.contextMenu(rowFor('PAN-10'));

    const menu = await screen.findByRole('menu');
    expect(menu).toHaveAttribute('data-section', 'BacklogRowContextMenu (backlog row right-click)');
    expect(screen.getByTestId('issue-action-plan')).toBeEnabled();
  });

  it('sends POST /api/agents with issueId and projectId when selecting Start work for a planned row', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', mockFetch((input, init) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    }));
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-10', hasPlan: false, hasTasks: false }),
        issue({ identifier: 'PAN-20', hasPlan: true, hasTasks: true }),
      ],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findByText('PAN-20');

    fireEvent.contextMenu(rowFor('PAN-20'));
    await screen.findByRole('menu');
    fireEvent.click(screen.getByTestId('issue-action-startAgent'));

    await waitFor(() => {
      const call = calls.find((c) => c.url.includes('/api/agents') && !c.url.includes('/api/agents/'));
      expect(call?.body).toEqual({ issueId: 'PAN-20', projectId: 'pan' });
    });
  });

  it('re-targets the menu to the second row on a second right-click', async () => {
    vi.stubGlobal('fetch', mockFetch());
    useDashboardStore.setState({
      issuesRaw: [
        issue({ identifier: 'PAN-10', hasPlan: false, hasTasks: false }),
        issue({ identifier: 'PAN-20', hasPlan: true, hasTasks: true }),
      ],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findByText('PAN-10');

    fireEvent.contextMenu(rowFor('PAN-10'));
    await screen.findByRole('menu');
    expect(screen.queryByTestId('issue-action-startAgent')).not.toBeInTheDocument();

    fireEvent.contextMenu(rowFor('PAN-20'));
    await waitFor(() => expect(screen.getByTestId('issue-action-startAgent')).toBeInTheDocument());
  });

  it('renders every row with a data-issue-id and mounts exactly one row context menu', async () => {
    vi.stubGlobal('fetch', mockFetch());
    useDashboardStore.setState({
      issuesRaw: [issue({ identifier: 'PAN-10', hasPlan: false, hasTasks: false })],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);

    const { container } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findByText('PAN-10');

    expect(container.querySelectorAll('tr[data-issue-id]')).toHaveLength(2);

    fireEvent.contextMenu(rowFor('PAN-10'));
    await screen.findByRole('menu');
    expect(screen.getAllByRole('menu')).toHaveLength(1);
  });
});

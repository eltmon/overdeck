/**
 * PAN-6979 W3: the ticket rows of the left column's Workspaces section, in
 * All-projects and one-project mode, from the approved design (navigation A).
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { WorkspacesSection } from './WorkspacesSection';
import { groupTicketWorkspaces, ticketCountsText, ticketWorkspaceSummary } from './ticketWorkspaces';
import type { WorkspaceRegistryRow } from './workspaceRows';

function ticket(id: string, overrides: Partial<WorkspaceRegistryRow> = {}): WorkspaceRegistryRow {
  return {
    id,
    projectId: 'checkout-service',
    kind: 'issue',
    origin: 'pipeline',
    name: `feature-${id}`,
    issueId: id.toUpperCase(),
    isFavorite: false,
    isArchived: false,
    title: null,
    lastAccessedAt: 0,
    ...overrides,
  };
}

const SPAN = ['checkout-service', 'storefront-web'];

const THREE_PROJECTS: WorkspaceRegistryRow[] = [
  ticket('acme-1482', {
    title: 'Apple Pay at checkout',
    lastAccessedAt: 300,
    memberProjects: ['checkout-service', 'storefront-web', 'platform-terraform'],
    pipeline: { state: 'in-review', landedCount: 1, requiredCount: 3, pr: { checks: 'red', reviewState: 'review-requested', mergeable: false, merged: false } },
  }),
  ticket('acme-1490', { projectId: 'ledger-jobs', title: 'Retry failed refund webhooks', lastAccessedAt: 200, memberProjects: ['ledger-jobs', 'checkout-service'], pipeline: { state: 'working', landedCount: 0, requiredCount: 2, agentLive: true } }),
  ticket('acme-1468', { projectId: 'billing-ui', gathered: true, memberProjects: ['billing-ui'], title: 'Round tax per line item', lastAccessedAt: 100, pipeline: { state: 'in-review', pr: { checks: 'pending', reviewState: 'review-requested', mergeable: null, merged: false } } }),
];

let onSelectWorkspace: ReturnType<typeof vi.fn>;
let onOpenAllWorkspaces: ReturnType<typeof vi.fn>;

function renderSection(rows: WorkspaceRegistryRow[], selectedProject: string | null = null, selectedWorkspaceId: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], [
    { key: 'checkout-service', name: 'checkout-service', path: '/repos/checkout-service' },
    { key: 'ledger-jobs', name: 'ledger-jobs', path: '/repos/ledger-jobs' },
    { key: 'billing-ui', name: 'billing-ui', path: '/repos/billing-ui' },
  ]);
  client.setQueryData(['workspace-registry'], rows);
  return render(
    <QueryClientProvider client={client}>
      <WorkspacesSection selectedProject={selectedProject} selectedWorkspaceId={selectedWorkspaceId} onSelectWorkspace={onSelectWorkspace} onNewWorkspace={vi.fn()} onOpenAllWorkspaces={onOpenAllWorkspaces} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  onSelectWorkspace = vi.fn();
  onOpenAllWorkspaces = vi.fn();
  useDashboardStore.setState({ issuesRaw: [], derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ticketIds = () => screen.queryAllByTestId(/^sidebar-ticket-workspace-/).map((row) => row.getAttribute('data-testid'));

describe('Workspaces section ticket rows (PAN-6979 W3)', () => {
  it('with no project lists the tickets of all three projects, newest first, with counts and one signal each', () => {
    renderSection(THREE_PROJECTS);
    expect(ticketIds()).toEqual(['sidebar-ticket-workspace-acme-1482', 'sidebar-ticket-workspace-acme-1490', 'sidebar-ticket-workspace-acme-1468']);
    expect(screen.getByTestId('sidebar-ticket-workspace-acme-1482')).toHaveTextContent('3 repos · 1 of 3 merged');
    expect(screen.getByTestId('sidebar-ticket-signal-acme-1482')).toHaveTextContent('Checks failing');
    expect(screen.getByTestId('sidebar-ticket-signal-acme-1490')).toHaveTextContent('Agent working');
    expect(screen.getByTestId('sidebar-ticket-signal-acme-1468')).toHaveTextContent('Checks running');
    expect(screen.getByTestId('sidebar-all-workspaces')).toHaveTextContent('All workspaces · 3 active');
    expect(screen.queryByTestId('sidebar-workspaces-caption')).toBeNull();
  });

  it('in one-project mode lists only the tickets that include that project, under its caption', () => {
    renderSection(THREE_PROJECTS, 'checkout-service');
    expect(screen.getByTestId('sidebar-workspaces-caption')).toHaveTextContent('Workspaces that include checkout-service');
    expect(ticketIds()).toEqual(['sidebar-ticket-workspace-acme-1482', 'sidebar-ticket-workspace-acme-1490']);
  });

  it('opens the ticket workspace page on click and on Enter, and the list page from the foot link', async () => {
    renderSection(THREE_PROJECTS);
    fireEvent.click(screen.getByTestId('sidebar-ticket-workspace-acme-1490'));
    expect(onSelectWorkspace).toHaveBeenLastCalledWith('acme-1490');
    screen.getByTestId('sidebar-ticket-workspace-acme-1468').focus();
    await userEvent.keyboard('{Enter}');
    expect(onSelectWorkspace).toHaveBeenLastCalledWith('acme-1468');
    fireEvent.click(screen.getByTestId('sidebar-all-workspaces'));
    expect(onOpenAllWorkspaces).toHaveBeenCalledTimes(1);
  });

  it('shows at most four active rows and the newest finished one under Finished', () => {
    const rows = [
      ...['a', 'b', 'c', 'd', 'e'].map((id, index) => ticket(`pan-${id}`, { memberProjects: SPAN, lastAccessedAt: 100 - index, pipeline: { state: 'working' } })),
      ticket('pan-done', { memberProjects: SPAN, lastAccessedAt: 50, pipeline: { state: 'merged', landedCount: 3, requiredCount: 3 } }),
      ticket('pan-done-old', { memberProjects: SPAN, lastAccessedAt: 10, pipeline: { state: 'closed' } }),
      ticket('pan-archived', { memberProjects: SPAN, isArchived: true, pipeline: { state: 'working' } }),
    ];
    renderSection(rows);
    expect(ticketIds()).toEqual(['pan-a', 'pan-b', 'pan-c', 'pan-d', 'pan-done'].map((id) => `sidebar-ticket-workspace-${id}`));
    expect(screen.getByText('Finished')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-ticket-signal-pan-done')).toHaveTextContent('Merged');
    expect(screen.getByTestId('sidebar-all-workspaces')).toHaveTextContent('All workspaces · 5 active');
  });

  it('marks the open workspace row as current', () => {
    renderSection(THREE_PROJECTS, null, 'acme-1490');
    expect(screen.getByTestId('sidebar-ticket-workspace-acme-1490')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('sidebar-ticket-workspace-acme-1482')).not.toHaveAttribute('aria-current');
  });

  it.each([null, '__all-projects__', 'checkout-service'])('renders nothing when only ordinary issues exist (project %s, PAN-7144)', (project) => {
    const { container } = renderSection([
      ticket('pan-1', { pipeline: { state: 'working' } }),
      ticket('pan-2', { memberProjects: ['checkout-service'] }), // a one-project membership record
      ticket('pan-3', { isArchived: true }),
      ticket('main', { kind: 'main', issueId: null, origin: 'operator' }),
    ], project);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ticketWorkspaces rules (PAN-6979 W3)', () => {
  it('counts a non-spanning issue as one repo, merged when its PR merged', () => {
    const summary = ticketWorkspaceSummary(ticket('pan-1', { pipeline: { state: 'merged', pr: { checks: 'green', reviewState: 'approved', mergeable: null, merged: true } } }));
    expect(summary).toMatchObject({ repoCount: 1, mergedCount: 1, finished: true, signal: { tone: 'success', text: 'Merged' } });
    expect(ticketCountsText(summary)).toBe('1 repo');
  });

  it('says Closed, not Merged, for a ticket closed before every PR merged', () => {
    expect(ticketWorkspaceSummary(ticket('pan-3', { pipeline: { state: 'closed' } }))).toMatchObject({ finished: true, signal: { tone: 'muted', text: 'Closed' } });
    expect(ticketWorkspaceSummary(ticket('pan-4', { pipeline: { state: 'closed', landedCount: 1, requiredCount: 3 } }))).toMatchObject({ finished: true, mergedCount: 1, signal: { tone: 'muted', text: 'Closed' } });
    expect(ticketWorkspaceSummary(ticket('pan-5', { pipeline: { state: 'closed', landedCount: 3, requiredCount: 3 } })).signal).toEqual({ tone: 'success', text: 'Merged' });
  });

  it('puts a spanning issue with every member landed in Finished', () => {
    const rows = [ticket('pan-2', { memberProjects: SPAN, pipeline: { state: 'in-review', landedCount: 2, requiredCount: 2 } })];
    expect(groupTicketWorkspaces(rows).finished.map((row) => row.id)).toEqual(['pan-2']);
  });
});

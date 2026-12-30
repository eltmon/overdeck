/**
 * PAN-6979 W3: the ticket rows of the left column's Workspaces section, in
 * All-projects and one-project mode, from the approved design (navigation A).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLeftLists } from '../../lib/leftLists';
import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { conversation, summary } from '../epics/__tests__/epicFixtures';
import { useEpicOpened } from '../epics/epicOpened';
import { WorkspacesSection } from './WorkspacesSection';
import type { DerivedIssueState, EpicSummary } from '@overdeck/contracts';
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

interface EpicOptions { epics?: EpicSummary[]; selectedEpicKey?: string | null; conversations?: ReturnType<typeof conversation>[] }

function renderSection(rows: WorkspaceRegistryRow[], selectedProject: string | null = null, selectedWorkspaceId: string | null = null, { epics = [], selectedEpicKey = null, conversations = [] }: EpicOptions = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], [
    { key: 'checkout-service', name: 'checkout-service', path: '/repos/checkout-service' },
    { key: 'ledger-jobs', name: 'ledger-jobs', path: '/repos/ledger-jobs' },
    { key: 'billing-ui', name: 'billing-ui', path: '/repos/billing-ui' },
  ]);
  client.setQueryData(['workspace-registry'], rows);
  client.setQueryData(['epics'], epics);
  client.setQueryData(['conversations'], conversations);
  const section = (workspace: string | null, epic: string | null) => (
    <QueryClientProvider client={client}>
      <WorkspacesSection selectedProject={selectedProject} selectedWorkspaceId={workspace} selectedEpicKey={epic} onSelectWorkspace={onSelectWorkspace} onNewWorkspace={vi.fn()} onOpenAllWorkspaces={onOpenAllWorkspaces} />
    </QueryClientProvider>
  );
  const view = render(section(selectedWorkspaceId, selectedEpicKey));
  return { ...view, show: (workspace: string | null, epic: string | null) => view.rerender(section(workspace, epic)) };
}

beforeEach(() => {
  onSelectWorkspace = vi.fn();
  onOpenAllWorkspaces = vi.fn();
  useEpicOpened.setState({ openedAt: {} });
  // In one project the section is a closed line until it is opened (PAN-7480).
  useLeftLists.setState({ workspacesOpen: true });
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
    expect(screen.getByTestId('sidebar-ticket-signal-acme-1482')).toHaveTextContent(/^In review$/);
    expect(screen.getByTestId('sidebar-ticket-signal-acme-1490')).toHaveTextContent(/^Building$/);
    expect(screen.getByTestId('sidebar-ticket-signal-acme-1468')).toHaveTextContent(/^In review$/);
    expect(screen.getByTestId('sidebar-all-workspaces')).toHaveTextContent('All workspaces · 3 active');
    expect(screen.queryByTestId('sidebar-workspaces-caption')).toBeNull();
  });

  it.each<[string, WorkspaceRegistryRow['pipeline'], DerivedIssueState | null, string]>([
    ['the store has its state', { state: 'working' }, { issueId: 'PAN-1', state: 'in-review' }, 'In review'],
    ['only the row has a state', { state: 'planned' }, null, 'Planned, not started'],
    ['only the row knows of the question', { state: 'working', attention: 'needs-you' }, null, 'Needs you'],
    ['no tracker answered', { state: 'backlog', trackerUnknown: true }, { issueId: 'PAN-1', state: 'backlog' }, 'Status unknown'],
    ['nothing is known', undefined, null, 'Status unknown'],
    ['it is closed', { state: 'closed' }, null, 'Closed'],
  ])('a row shows the word of the table when %s (PAN-8028)', (_name, pipeline, derived, word) => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: derived ? { 'PAN-1': derived } : {} } as Parameters<typeof useDashboardStore.setState>[0]);
    renderSection([ticket('pan-1', { memberProjects: SPAN, pipeline })]);
    expect(screen.getByTestId('sidebar-ticket-signal-pan-1').textContent).toBe(word);
  });

  it('a ticket with an open question says so, and the folded section keeps its dot (PAN-8028)', () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', attention: 'needs-you' } } } as Parameters<typeof useDashboardStore.setState>[0]);
    renderSection([ticket('pan-1', { memberProjects: SPAN, pipeline: { state: 'working', attention: 'needs-you' } })], 'checkout-service');
    expect(screen.getByTestId('sidebar-ticket-signal-pan-1').textContent).toBe('Needs you');
    expect(screen.getByTestId('sidebar-workspaces-toggle-dot')).toHaveClass('bg-state-needs-you');
  });

  it('in one-project mode lists only the tickets that include that project, under its caption', () => {
    renderSection(THREE_PROJECTS, 'checkout-service');
    expect(screen.getByTestId('sidebar-workspaces-caption')).toHaveTextContent('Workspaces that include checkout-service');
    expect(ticketIds()).toEqual(['sidebar-ticket-workspace-acme-1482', 'sidebar-ticket-workspace-acme-1490']);
  });

  it('opens the drawer on click and on Enter, the folder from the small button, and the list page from the foot link', async () => {
    const unregister = registerDrawerHost();
    const drawer = () => useDashboardStore.getState().drawer.issueId;
    renderSection(THREE_PROJECTS);
    fireEvent.click(screen.getByTestId('sidebar-ticket-workspace-acme-1490'));
    expect(drawer()).toBe('ACME-1490');
    screen.getByTestId('sidebar-ticket-workspace-acme-1468').focus();
    await userEvent.keyboard('{Enter}');
    expect(drawer()).toBe('ACME-1468');
    act(() => useDashboardStore.getState().closeIssue());
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    // No registered project owns ACME here, so the folder is a tab of the drawer (PAN-8030).
    fireEvent.click(screen.getByRole('button', { name: 'Open the folder of ACME-1490' }));
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'ACME-1490', tab: 'folder' });
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    act(() => useDashboardStore.getState().closeIssue());
    unregister();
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

describe('an epic in the Workspaces section (PAN-7139)', () => {
  const work = (count: number) => Array.from({ length: count }, (_, index) =>
    ticket(`f-${index + 1}`, { memberProjects: SPAN, lastAccessedAt: 100 - index, pipeline: { state: 'in-review' } }));
  const epic = (over: Partial<EpicSummary> = {}): EpicSummary => {
    const base = summary('FERRY-200', { title: 'Group bookings', ticketKeys: ['F-1', 'F-2', 'F-3', 'F-4', 'F-5', 'F-6'], ...over });
    return base.needed && !over.needed ? { ...base, needed: { total: 5, byState: { ...base.needed.byState, finished: 1 } } } : base;
  };
  const chevron = () => screen.getByRole('button', { name: 'Show tickets of FERRY-200' });

  it('is one closed row with its progress and signal, and its tickets are not in the list', () => {
    renderSection([...work(2), ticket('z-1', { memberProjects: SPAN })], null, null, { epics: [epic({ signal: { name: 'needs-you', count: 2 } })] });
    expect(screen.getByTestId('sidebar-epic-row-FERRY-200')).toHaveTextContent('FERRY-200Group bookingsEpic · 1 of 5 finished2 wait for you');
    expect(chevron()).toHaveAttribute('aria-expanded', 'false');
    expect(ticketIds()).toEqual(['sidebar-ticket-workspace-z-1']);
    expect(screen.getByTestId('sidebar-all-workspaces')).toHaveTextContent('All workspaces · 3 active');
    fireEvent.click(screen.getByTestId('sidebar-epic-row-FERRY-200'));
    expect(window.location.pathname).toBe('/epics/FERRY-200');
    window.history.replaceState(null, '', '/');
  });

  it('is open with four tickets while its page is on screen, and "2 more" opens the page', () => {
    renderSection(work(6), null, null, { epics: [epic()], selectedEpicKey: 'FERRY-200' });
    expect(chevron()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('sidebar-epic-row-FERRY-200')).toHaveAttribute('aria-current', 'page');
    expect(ticketIds()).toEqual(['f-1', 'f-2', 'f-3', 'f-4'].map((id) => `sidebar-ticket-workspace-${id}`));
    fireEvent.click(screen.getByRole('button', { name: '2 more' }));
    expect(window.location.pathname).toBe('/epics/FERRY-200');
    window.history.replaceState(null, '', '/');
  });

  it('is open while the page of one of its tickets is on screen, and that ticket keeps a place', () => {
    renderSection(work(6), null, 'f-6', { epics: [epic()] });
    expect(ticketIds()).toEqual(['f-1', 'f-2', 'f-3', 'f-6'].map((id) => `sidebar-ticket-workspace-${id}`));
    expect(screen.getByTestId('sidebar-ticket-workspace-f-6')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('sidebar-epic-row-FERRY-200')).not.toHaveAttribute('aria-current');
  });

  it('follows the chevron until the operator goes to the epic or leaves it', () => {
    const { show } = renderSection(work(2), null, null, { epics: [epic()] });
    fireEvent.click(chevron());
    expect(ticketIds()).toHaveLength(2);
    show(null, 'FERRY-200');
    fireEvent.click(chevron());
    expect(ticketIds()).toHaveLength(0);
    show(null, null);
    expect(chevron()).toHaveAttribute('aria-expanded', 'false');
    show('f-1', null);
    expect(chevron()).toHaveAttribute('aria-expanded', 'true');
  });

  it('says that it was not read yet, with the title of the issue list, and has no chevron without tickets', () => {
    useDashboardStore.setState({ issuesRaw: [{ id: 'FERRY-200', identifier: 'FERRY-200', title: 'From the list' }] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderSection([], null, null, { epics: [epic({ title: null, needed: null, signal: null, ticketKeys: null, readAt: null })] });
    expect(screen.getByTestId('sidebar-epic-row-FERRY-200')).toHaveTextContent('FERRY-200From the listEpicNot read yet');
    expect(screen.queryByRole('button', { name: /^Show tickets/ })).toBeNull();
  });

  it('counts a conversation with a question, as its page does', () => {
    renderSection([], null, null, { epics: [epic({ signal: { name: 'needs-you', count: 1 } })], conversations: [conversation('c', { issueId: 'F-2', pendingInputCount: 1 })] });
    expect(screen.getByTestId('sidebar-epic-signal-FERRY-200')).toHaveTextContent('2 wait for you');
  });

  it('counts as one of the four rows; a finished epic is under Finished and its active tickets are in the list', () => {
    const epics = ['E-1', 'E-2', 'E-3', 'E-4'].map((key, index) => summary(key, { ticketKeys: index === 3 ? ['F-1'] : [], finished: index === 3 }));
    renderSection(work(3), null, null, { epics });
    expect(ticketIds()).toEqual(['f-1', 'f-2', 'f-3'].map((id) => `sidebar-ticket-workspace-${id}`));
    expect(screen.getAllByTestId(/^sidebar-epic-row-/).map((row) => row.dataset.testid)).toEqual(['sidebar-epic-row-E-1', 'sidebar-epic-row-E-4']);
    expect(screen.getByText('Finished', { selector: 'div' }).nextElementSibling).toBe(screen.getByTestId('sidebar-epic-E-4'));
  });

  it('is left out of a project that none of its tickets includes', () => {
    renderSection(work(2), 'billing-ui', null, { epics: [epic()] });
    expect(screen.queryByTestId('sidebar-workspaces')).toBeNull();
    cleanup();
    renderSection(work(2), 'checkout-service', null, { epics: [epic()] });
    expect(screen.getByTestId('sidebar-epic-FERRY-200')).toBeInTheDocument();
  });
});

describe('ticketWorkspaces rules (PAN-6979 W3)', () => {
  it('counts a non-spanning issue as one repo, merged when its PR merged', () => {
    const summary = ticketWorkspaceSummary(ticket('pan-1', { pipeline: { state: 'merged', pr: { checks: 'green', reviewState: 'approved', mergeable: null, merged: true } } }));
    expect(summary).toMatchObject({ repoCount: 1, mergedCount: 1, finished: true, signal: { tone: 'success' } });
    expect(ticketCountsText(summary)).toBe('1 repo');
  });

  it('is green only when every PR of a finished ticket merged', () => {
    expect(ticketWorkspaceSummary(ticket('pan-3', { pipeline: { state: 'closed' } }))).toMatchObject({ finished: true, signal: { tone: 'muted' } });
    expect(ticketWorkspaceSummary(ticket('pan-4', { pipeline: { state: 'closed', landedCount: 1, requiredCount: 3 } }))).toMatchObject({ finished: true, mergedCount: 1, signal: { tone: 'muted' } });
    expect(ticketWorkspaceSummary(ticket('pan-5', { pipeline: { state: 'closed', landedCount: 3, requiredCount: 3 } })).signal).toEqual({ tone: 'success' });
  });

  it('puts a spanning issue with every member landed in Finished', () => {
    const rows = [ticket('pan-2', { memberProjects: SPAN, pipeline: { state: 'in-review', landedCount: 2, requiredCount: 2 } })];
    expect(groupTicketWorkspaces(rows).finished.map((row) => row.id)).toEqual(['pan-2']);
  });
});

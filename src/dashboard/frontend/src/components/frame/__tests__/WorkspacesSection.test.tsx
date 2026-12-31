/**
 * PAN-5293 WI-14: the project-scoped Workspaces section. Replaces
 * Sidebar.workspaces.test.tsx, Sidebar.workspacePullRequest.test.tsx and the
 * <Sidebar> cases of workspace-rail-filter.test.tsx.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspacesSection } from '../WorkspacesSection';
import { DeckNavigationProvider } from '../deck/deckNavigation';
import type { WorkspaceRegistryRow } from '../workspaceRows';
import { reloadLeftLists, useLeftLists } from '../../../lib/leftLists';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import type { Issue } from '../../../types';

function ws(overrides: Partial<WorkspaceRegistryRow> & { id: string }): WorkspaceRegistryRow {
  const kind = overrides.kind ?? 'scratch';
  return {
    projectId: 'overdeck',
    kind,
    origin: kind === 'issue' ? 'pipeline' : 'operator',
    name: overrides.id,
    issueId: null,
    isFavorite: false,
    isArchived: false,
    title: null,
    lastAccessedAt: 0,
    ...overrides,
  };
}

let onSelectWorkspace: ReturnType<typeof vi.fn>;
let onNewWorkspace: ReturnType<typeof vi.fn>;
let openInDeck: ReturnType<typeof vi.fn>;

function renderSection(workspaces: WorkspaceRegistryRow[], selectedProject: string | null = 'Overdeck', page: { selectedWorkspaceId?: string; selectedIssueId?: string; selectedEpicKey?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], [
    { key: 'overdeck', name: 'Overdeck', path: '/repo', issuePrefixes: ['PAN'] },
    { key: 'krux', name: 'Krux', path: '/krux' },
  ]);
  client.setQueryData(['workspace-registry'], workspaces);
  return render(
    <QueryClientProvider client={client}>
      <DeckNavigationProvider value={{ openInDeck, selectProject: vi.fn() }}>
        <WorkspacesSection selectedProject={selectedProject} onSelectWorkspace={onSelectWorkspace} onNewWorkspace={onNewWorkspace} {...page} />
      </DeckNavigationProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  reloadLeftLists();
  useLeftLists.setState({ workspacesOpen: true });
  onSelectWorkspace = vi.fn();
  onNewWorkspace = vi.fn();
  openInDeck = vi.fn();
  useDashboardStore.setState({ issuesRaw: [], derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rowIds = () => screen.getAllByTestId(/^sidebar-workspace-(?!pr-|memory-phase-|s-archived)/).map((r) => r.getAttribute('data-testid'));

describe('Workspaces as one line of the Issues pane (PAN-7480 D-11)', () => {
  const close = () => useLeftLists.setState({ workspacesOpen: false });
  const ticket = (id: string, attention?: string) => ws({
    id, kind: 'issue', name: id, issueId: 'PAN-9', memberProjects: ['overdeck', 'krux'], pipeline: { state: 'working', agentLive: true, ...(attention ? { attention } : {}) } as WorkspaceRegistryRow['pipeline'],
  });

  it('is open, with the current row, while the full page of one of its tickets is on screen (PAN-8030)', () => {
    close();
    renderSection([ticket('ws-t')], 'Overdeck', { selectedIssueId: 'pan-9' });
    expect(screen.getByTestId('sidebar-ticket-workspace-ws-t')).toHaveAttribute('aria-current', 'page');
    cleanup();
    renderSection([ticket('ws-t')], 'Overdeck', { selectedIssueId: 'PAN-90' });
    expect(screen.queryByTestId('sidebar-ticket-workspace-ws-t')).toBeNull();
  });

  it('is closed at first, with its count, and opens and closes from its line, remembered', () => {
    close();
    renderSection([ws({ id: 'ws-a' }), ticket('ws-t'), ws({ id: 'ws-old', isArchived: true })]);
    const line = screen.getByRole('button', { name: 'Workspaces, 2' });
    expect(line).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('sidebar-workspace-ws-a')).toBeNull();
    expect(screen.queryByTestId('sidebar-new-workspace')).toBeNull();
    fireEvent.click(line);
    expect(screen.getByTestId('sidebar-workspace-ws-a')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-new-workspace')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-workspaces-archived-toggle')).toBeInTheDocument();
    cleanup();
    reloadLeftLists();
    renderSection([ws({ id: 'ws-a' })]);
    expect(screen.getByTestId('sidebar-workspaces-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows an amber dot when a ticket in it needs a person', () => {
    close();
    renderSection([ticket('ws-t', 'needs-you')]);
    expect(screen.getByTestId('sidebar-workspaces-toggle-dot')).toHaveClass('bg-state-needs-you');
    expect(screen.getByTestId('sidebar-workspaces-toggle')).toHaveAccessibleName('Workspaces, 1, needs you');
    cleanup();
    renderSection([ticket('ws-t')]);
    expect(screen.queryByTestId('sidebar-workspaces-toggle-dot')).toBeNull();
  });

  it.each([null, '__all-projects__'])('is open, as a heading, with no single project (%s)', (selectedProject) => {
    close();
    renderSection([ticket('ws-t')], selectedProject);
    expect(screen.getByRole('heading', { name: 'Workspaces 1' })).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-ticket-workspace-ws-t')).toBeInTheDocument();
  });

  it('is open while the page of one of its workspaces is on screen, and only then', () => {
    close();
    renderSection([ticket('ws-t')], 'Overdeck', { selectedWorkspaceId: 'ws-t' });
    expect(screen.getByTestId('sidebar-ticket-workspace-ws-t')).toHaveAttribute('aria-current', 'page');
    cleanup();
    renderSection([ticket('ws-t')], 'Overdeck', { selectedWorkspaceId: 'ws-elsewhere', selectedEpicKey: 'PAN-77' });
    expect(screen.queryByTestId('sidebar-ticket-workspace-ws-t')).toBeNull();
  });
});

describe('WorkspacesSection (PAN-5293 F-D9)', () => {
  it('lists only the selected project rows, favorites first then by recency', () => {
    renderSection([
      ws({ id: 'ws-old', lastAccessedAt: 100 }),
      ws({ id: 'ws-fav', isFavorite: true, lastAccessedAt: 50 }),
      ws({ id: 'ws-new', lastAccessedAt: 200 }),
      ws({ id: 'ws-krux', projectId: 'krux', lastAccessedAt: 300 }),
    ]);
    expect(rowIds()).toEqual(['sidebar-workspace-ws-fav', 'sidebar-workspace-ws-new', 'sidebar-workspace-ws-old']);
  });

  it('keeps operator and favorited rows, drops unfavorited pipeline rows and main checkouts, and names a favorited main row after the project', () => {
    renderSection([
      ws({ id: 'ws-scratch' }),
      ws({ id: 'ws-pipeline', kind: 'issue', issueId: 'PAN-1' }),
      ws({ id: 'ws-main', kind: 'main', name: 'main' }),
      ws({ id: 'ws-main-fav', kind: 'main', name: 'main', isFavorite: true }),
    ]);
    expect(rowIds()).toEqual(['sidebar-workspace-ws-main-fav', 'sidebar-workspace-ws-scratch']);
    expect(screen.getByTestId('sidebar-workspace-ws-main-fav')).toHaveTextContent('Overdeck');
  });

  it('renders an issue row as a ticket row with its key, tracker title and signal, and a scratch row with nothing (PAN-6979)', () => {
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PAN-9001', identifier: 'PAN-9001', title: 'Apple Pay at checkout', status: 'In Progress', priority: 4, labels: [], url: '', createdAt: '', updatedAt: '' } as Issue],
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    renderSection([
      ws({ id: 'ws-issue', kind: 'issue', name: 'feature-pan-9001', issueId: 'PAN-9001', memberProjects: ['overdeck', 'krux'], pipeline: { state: 'working', agentLive: true } }),
      ws({ id: 'ws-scratch', name: 'scratch-notes' }),
    ]);
    const ticket = screen.getByTestId('sidebar-ticket-workspace-ws-issue');
    expect(ticket).toHaveTextContent('PAN-9001');
    expect(ticket).toHaveTextContent('Apple Pay at checkout');
    expect(ticket).toHaveTextContent('2 repos');
    expect(screen.getByTestId('sidebar-ticket-signal-ws-issue')).toHaveTextContent('Building');
    expect(screen.getByTestId('sidebar-workspace-ws-scratch').textContent).toBe('scratch-notes');
  });

  it('shows the memory phase on a scratch row and never on an issue row', () => {
    renderSection([
      ws({ id: 'ws-scratch', memoryPhase: 'Drafting' }),
      ws({ id: 'ws-issue', kind: 'issue', issueId: 'PAN-2', isFavorite: true, memoryPhase: 'Ignored' }),
    ]);
    expect(screen.getByTestId('sidebar-workspace-memory-phase-ws-scratch')).toHaveTextContent('Drafting');
    expect(screen.queryByTestId('sidebar-workspace-memory-phase-ws-issue')).toBeNull();
  });

  it('shows the state beside the dot and opens the drawer of the ticket on click (PAN-8027)', () => {
    const unregister = registerDrawerHost();
    renderSection([
      ws({ id: 'ws-pan-9', kind: 'issue', name: 'feature-pan-9', issueId: 'PAN-9', gathered: true, pipeline: { state: 'in-review', pr: { checks: 'green', reviewState: 'approved', mergeable: true, merged: false } } }),
      ws({ id: 'ws-pan-1', kind: 'issue', name: 'feature-pan-1', issueId: 'PAN-1', gathered: true, pipeline: { state: 'in-review', pr: { checks: 'red', reviewState: 'approved', mergeable: true, merged: false } } }),
    ]);
    expect(screen.getByTestId('sidebar-ticket-signal-ws-pan-9')).toHaveTextContent('In review');
    expect(screen.getByTestId('sidebar-ticket-signal-ws-pan-1')).toHaveTextContent('In review');
    expect(screen.getByTestId('sidebar-ticket-workspace-ws-pan-9')).toHaveAttribute('href', '/issues/PAN-9');
    fireEvent.click(screen.getByTestId('sidebar-ticket-workspace-ws-pan-9'));
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-9');
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    act(() => useDashboardStore.getState().closeIssue());
    unregister();
  });

  it('collapses archived rows behind an Archived count that expands on click', () => {
    renderSection([
      ws({ id: 'ws-active' }),
      ws({ id: 'ws-archived-1', isArchived: true }),
      ws({ id: 'ws-archived-2', isArchived: true, kind: 'issue', issueId: 'PAN-5', gathered: true }),
      ws({ id: 'ws-archived-ordinary', isArchived: true, kind: 'issue', issueId: 'PAN-6' }),
    ]);
    expect(screen.queryByTestId('sidebar-workspace-ws-archived-1')).not.toBeInTheDocument();
    const toggle = screen.getByTestId('sidebar-workspaces-archived-toggle');
    expect(toggle).toHaveTextContent('2');
    fireEvent.click(toggle);
    expect(screen.getByTestId('sidebar-workspace-ws-archived-1')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-workspace-ws-archived-2')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-workspace-ws-archived-ordinary')).toBeNull(); // PAN-7144

    // PAN-8027: an archived ticket opens its drawer, a workspace without an issue its view.
    const unregister = registerDrawerHost();
    expect(screen.getByTestId('sidebar-workspace-ws-archived-2')).toHaveAttribute('href', '/issues/PAN-5');
    expect(screen.getByTestId('sidebar-workspace-ws-archived-1').tagName).toBe('BUTTON');
    fireEvent.click(screen.getByTestId('sidebar-workspace-ws-archived-2'));
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-5');
    act(() => useDashboardStore.getState().closeIssue());
    unregister();
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open the folder of PAN-5' }));
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'Overdeck', issueId: 'PAN-5', tab: 'folder' });
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('sidebar-workspace-ws-archived-1'));
    expect(onSelectWorkspace).toHaveBeenLastCalledWith('ws-archived-1');
  });

  it('renders nothing when the project has no workspace rows (PAN-7144)', () => {
    const { container } = renderSection([ws({ id: 'ws-krux', projectId: 'krux' })]);
    expect(container).toBeEmptyDOMElement();
  });

  it('with only operator rows shows no ticket caption and no All workspaces line (PAN-7144)', () => {
    renderSection([ws({ id: 'ws-scratch' }), ws({ id: 'ws-issue', kind: 'issue', issueId: 'PAN-3' })]);
    expect(rowIds()).toEqual(['sidebar-workspace-ws-scratch']);
    expect(screen.queryByTestId('sidebar-workspaces-caption')).toBeNull();
    expect(screen.queryByTestId('sidebar-all-workspaces')).toBeNull();
  });

  it('+ creates a workspace in the project; a row click selects that workspace', () => {
    renderSection([ws({ id: 'ws-scratch' })]);
    fireEvent.click(screen.getByTestId('sidebar-new-workspace'));
    expect(onNewWorkspace).toHaveBeenCalledWith('overdeck');
    fireEvent.click(screen.getByTestId('sidebar-workspace-ws-scratch'));
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-scratch');
  });
});

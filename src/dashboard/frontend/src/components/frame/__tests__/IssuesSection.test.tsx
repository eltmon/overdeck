/**
 * PAN-5293 WI-13: the left column's Issues section (PAN-7480 WI-4: the Issues pane).
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionNode } from '@overdeck/contracts';
import { IssuesSection } from '../IssuesSection';
import { chooseLeftList, reloadLeftLists, revealLeftList, useLeftLists } from '../../../lib/leftLists';
import { ALL_PROJECTS_KEY } from '../../../lib/deckKeys';
import { useDashboardStore } from '../../../lib/store';
import { usePlannedBacklogVisibility } from '../../../hooks/usePlannedBacklogVisibility';
import { useCommandDeckSelection } from '../../../lib/commandDeckSelection';
import { useStartIssueDialogStore } from '../../Stage/HomePane/startIssueDialogStore';
import type { ProjectData } from '../../CommandDeck/projectsData';

const handleSelectFeature = vi.fn();
vi.mock('../deck/useIssueSessionActions', () => ({
  useIssueSessionActions: () => new Proxy({}, { get: (_t, key) => (key === 'handleSelectFeature' ? handleSelectFeature : vi.fn()) }),
}));
vi.mock('../../CommandDeck/ProjectMembershipBoundary', () => ({
  ProjectMembershipBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../CommandDeck/ProjectTree/FeatureItem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../CommandDeck/ProjectTree/FeatureItem')>();
  return {
    ...actual,
    FeatureItem: ({ feature, onSelect }: { feature: { issueId: string }; onSelect: () => void }) => (
      <button data-component="feature-item" data-issue-id={feature.issueId} data-testid={`issue-${feature.issueId}`} onClick={onSelect}>{feature.issueId}</button>
    ),
  };
});

const session = (status: string): SessionNode => ({
  type: 'work', sessionId: `s-${status}`, model: 'm', startedAt: '2026-11-15T00:00:00Z', duration: 1, status, presence: 'active',
} as SessionNode);
const feature = (issueId: string, extra: Partial<ProjectData['features'][number]> = {}) =>
  ({ issueId, title: issueId, ...extra }) as ProjectData['features'][number];

const project: ProjectData = {
  key: 'alpha',
  name: 'alpha',
  path: '/p/alpha',
  features: [
    feature('ALP-1', { sessions: [session('running')] }),
    feature('ALP-2', { sessions: [session('failed')] }),
    feature('ALP-3', { specOnlyPlanned: true }),
  ],
};

function renderSection({ projects = [project], registered = [{ key: 'alpha', name: 'alpha', path: '/p/alpha' }], selectedProject = 'alpha' as string | null, costsHeld = true } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], projects);
  client.setQueryData(['session-trees', 'alpha'], []);
  client.setQueryData(['registered-projects'], registered);
  client.setQueryData(['conversations'], []);
  if (costsHeld) client.setQueryData(['costs-by-issue'], []);
  client.setQueryData(['workspace-registry'], []);
  return render(
    <QueryClientProvider client={client}>
      <IssuesSection selectedProject={selectedProject} onSelectWorkspace={vi.fn()} onNewWorkspace={vi.fn()} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  reloadLeftLists();
  chooseLeftList('alpha', 'issues');
  handleSelectFeature.mockClear();
  usePlannedBacklogVisibility.setState({ showPlannedBacklog: true });
  useCommandDeckSelection.setState({ selectedFeature: null, selectedConversation: null });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the costs (PAN-7515)', () => {
  const costReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).startsWith('/api/costs/by-issue')).length;

  it.each([null, ALL_PROJECTS_KEY])('asks for no costs without a project (%s)', async (selectedProject) => {
    renderSection({ selectedProject, costsHeld: false });
    await act(async () => {});
    expect(costReads()).toBe(0);
  });

  it('asks for them with a project', async () => {
    renderSection({ costsHeld: false });
    await act(async () => {});
    expect(costReads()).toBe(1);
  });
});

describe('a link to an issue (PAN-7480 D-6)', () => {
  const scrolled: Array<string | null> = [];
  beforeEach(() => {
    scrolled.length = 0;
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement, options) {
      expect(options).toEqual({ block: 'nearest' });
      scrolled.push(this.getAttribute('data-issue-id'));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
  });

  it('scrolls to its row once, and a selection without a link does not', () => {
    useCommandDeckSelection.setState({ selectedFeature: 'ALP-2' });
    renderSection();
    expect(scrolled).toEqual([]);
    act(() => revealLeftList('alpha', 'issues', 'alp-2'));
    expect(scrolled).toEqual(['ALP-2']);
    act(() => useCommandDeckSelection.setState({ selectedFeature: 'ALP-1' }));
    expect(scrolled).toEqual(['ALP-2']);
  });

  it('a link to an issue without a row does not scroll to another issue later', () => {
    useCommandDeckSelection.setState({ selectedFeature: 'ALP-99' });
    renderSection();
    act(() => revealLeftList('alpha', 'issues', 'ALP-99'));
    act(() => useCommandDeckSelection.setState({ selectedFeature: 'ALP-2' }));
    expect(scrolled).toEqual([]);
  });

  it('opens the merged ones when the issue is one of them', () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'ALP-2': { issueId: 'ALP-2', state: 'merged' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    useCommandDeckSelection.setState({ selectedFeature: 'ALP-2' });
    revealLeftList('alpha', 'issues', 'ALP-2');
    renderSection();
    expect(useLeftLists.getState()).toMatchObject({ mergedOpen: true, pendingIssueRow: null });
    expect(scrolled).toEqual(['ALP-2']);
  });
});

describe('IssuesSection (PAN-5293 F-D17)', () => {
  it.each([null, '__all-projects__'])('with no single project shows one sentence and Workspaces, not an issue tree (%s)', (selectedProject) => {
    renderSection({ selectedProject });
    expect(screen.getByText('Pick a project to see its issues')).toBeInTheDocument();
    expect(screen.queryByTestId('issues-controls')).not.toBeInTheDocument();
  });

  it('has one control row outside the rows that scroll: three filters, + and the filter menu', () => {
    renderSection();
    const controls = screen.getByTestId('issues-controls');
    expect(within(controls).getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label')))
      .toEqual(['Open', 'Needs you', 'Working', 'Start or create an issue', 'Filter issues']);
    const scroller = screen.getByTestId('left-column-lower');
    expect(scroller).not.toContainElement(controls);
    expect(scroller).toContainElement(screen.getByTestId('issue-ALP-1'));
    expect(scroller.children).toHaveLength(1);
    expect(screen.queryByLabelText(/New conversation in/)).not.toBeInTheDocument();
  });

  it('keeps the chosen filter per project, also after a reload', () => {
    const view = renderSection();
    fireEvent.click(screen.getByTestId('issues-show-working'));
    expect(screen.getByTestId('issues-show-working')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('issue-ALP-1')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-ALP-3')).not.toBeInTheDocument();
    view.unmount();
    reloadLeftLists();
    renderSection();
    expect(screen.getByTestId('issues-show-working')).toHaveAttribute('aria-pressed', 'true');
  });

  it.each([['with issues', [project]], ['without issues', []]])('the + opens Start an issue for the project %s (PAN-6887)', (_name, projects) => {
    renderSection({ projects });
    expect(screen.queryByText('No issues for this project') !== null).toBe(projects.length === 0);
    fireEvent.click(screen.getByRole('button', { name: 'Start or create an issue' }));
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, projectKey: 'alpha', chooseProject: undefined });
    useStartIssueDialogStore.getState().close();
  });

  it('says that the list is loading, and shows the known issues when it has some (PAN-7251)', () => {
    const { unmount } = renderSection({ projects: [{ ...project, features: [], scan: 'waiting' }] });
    expect(screen.getByText(/^Loading issues\./)).toBeInTheDocument();
    expect(screen.queryByText('No open issues')).toBeNull();
    unmount();

    const failed = renderSection({ projects: [{ ...project, features: [], scan: 'failed' }] });
    expect(screen.getByText(/could not be read/)).toBeInTheDocument();
    failed.unmount();

    const some = renderSection({ projects: [{ ...project, scan: 'waiting' }] });
    expect(screen.getByTestId('issue-ALP-1')).toBeInTheDocument();
    expect(screen.queryByTestId('issues-kept')).toBeNull();
    some.unmount();

    renderSection({ projects: [{ ...project, scan: 'waiting', keptAt: new Date(new Date().setHours(6, 12, 0, 0)).toISOString() }] });
    expect(screen.getByTestId('issues-kept')).toHaveTextContent(/^as of 06:12$/);
    expect(screen.getByTestId('issues-kept')).toHaveAttribute('title', 'as of 06:12, being checked');
    expect(screen.getByTestId('left-column-lower')).not.toContainElement(screen.getByTestId('issues-kept'));
  });

  it('shows no + for a project that is not registered', () => {
    renderSection({ registered: [] });
    expect(screen.queryByTestId('left-issues-new')).not.toBeInTheDocument();
  });

  it('filters to failed sessions and hides spec-only planned issues', () => {
    renderSection();
    fireEvent.click(screen.getByTestId('issues-filter'));
    expect(screen.getByRole('group', { name: 'Agents' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Failed' }));
    expect(screen.getByTestId('issues-filter')).toHaveAccessibleName('Filter issues, now Agents: Failed');
    expect(screen.getByTestId('issues-filter-dot')).toBeInTheDocument();
    expect(screen.getByTestId('issue-ALP-2')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-ALP-1')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('issues-filter'));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'All' }));
    expect(screen.queryByTestId('issues-filter-dot')).not.toBeInTheDocument();
    expect(screen.getByTestId('issue-ALP-3')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('issues-filter'));
    fireEvent.click(screen.getByTestId('planned-backlog-toggle'));
    expect(screen.queryByTestId('issue-ALP-3')).not.toBeInTheDocument();
  });

  it('sorts from the same menu, and names the order (PAN-7616)', () => {
    renderSection();
    fireEvent.click(screen.getByTestId('issues-filter'));
    expect(screen.getByRole('menuitemradio', { name: 'Project order' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Open the longest' }));
    expect(screen.getByTestId('issues-filter')).toHaveAccessibleName('Filter issues, now Sort: Open the longest');
    expect(screen.getByTestId('issues-filter-dot')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes its menu when the other tab comes to the front', () => {
    chooseLeftList('alpha', 'issues');
    renderSection();
    fireEvent.click(screen.getByTestId('issues-filter'));
    act(() => chooseLeftList('alpha', 'conversations'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('selecting an issue calls handleSelectFeature with its id', () => {
    renderSection();
    fireEvent.click(screen.getByTestId('issue-ALP-1'));
    expect(handleSelectFeature).toHaveBeenCalledWith('ALP-1');
  });
});

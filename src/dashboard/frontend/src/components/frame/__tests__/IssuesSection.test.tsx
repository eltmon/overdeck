/**
 * PAN-5293 WI-13: the left column's Issues section (ProjectNode frame variant).
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionNode } from '@overdeck/contracts';
import { IssuesSection } from '../IssuesSection';
import { reloadLeftLists, revealLeftList, useLeftLists } from '../../../lib/leftLists';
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
vi.mock('../../CommandDeck/ProjectCiChip', () => ({ ProjectCiChip: () => <span data-testid="ci-chip" /> }));
vi.mock('../../CommandDeck/ProjectDeployChip', () => ({ ProjectDeployChip: () => <span data-testid="deploy-chip" /> }));
vi.mock('../../CommandDeck/ProjectTree/ProjectIdentityChip', () => ({ ProjectIdentityChip: () => <span data-testid="identity-chip" /> }));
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

function renderSection({ projects = [project], registered = [{ key: 'alpha', name: 'alpha', path: '/p/alpha' }], selectedProject = 'alpha' as string | null } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], projects);
  client.setQueryData(['session-trees', 'alpha'], []);
  client.setQueryData(['registered-projects'], registered);
  client.setQueryData(['conversations'], []);
  client.setQueryData(['costs-by-issue'], []);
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
  handleSelectFeature.mockClear();
  usePlannedBacklogVisibility.setState({ showPlannedBacklog: true });
  useCommandDeckSelection.setState({ selectedFeature: null, selectedConversation: null });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
    act(() => revealLeftList('alpha', 'issues'));
    expect(scrolled).toEqual(['ALP-2']);
    act(() => useCommandDeckSelection.setState({ selectedFeature: 'ALP-1' }));
    expect(scrolled).toEqual(['ALP-2']);
  });

  it('opens the merged ones when the issue is one of them', () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'ALP-2': { issueId: 'ALP-2', state: 'merged' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    useCommandDeckSelection.setState({ selectedFeature: 'ALP-2' });
    revealLeftList('alpha', 'issues');
    renderSection();
    expect(useLeftLists.getState()).toMatchObject({ mergedOpen: true, revealIssueRow: false });
    expect(scrolled).toEqual(['ALP-2']);
  });
});

describe('IssuesSection (PAN-5293 F-D17)', () => {
  it.each([null, '__all-projects__'])('with no single project shows one sentence and Workspaces, not an issue tree (%s)', (selectedProject) => {
    renderSection({ selectedProject });
    expect(screen.getByText('Pick a project to see its issues')).toBeInTheDocument();
    expect(screen.queryByTestId('issues-section-toggle')).not.toBeInTheDocument();
  });

  it('shows the Issues header with the count and the project chips, and no new-conversation icon', () => {
    renderSection();
    const header = screen.getByTestId('issues-section-toggle').parentElement!;
    expect(within(header).getByText('Issues')).toBeInTheDocument();
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent('3');
    expect(within(header).getByTestId('ci-chip')).toBeInTheDocument();
    expect(within(header).getByTestId('deploy-chip')).toBeInTheDocument();
    expect(within(header).getByTestId('identity-chip')).toBeInTheDocument();
    expect(screen.queryByLabelText(/New conversation in/)).not.toBeInTheDocument();
  });

  it.each([['with issues', [project]], ['without issues', []]])('the + opens Start an issue for the project %s (PAN-6887)', (_name, projects) => {
    renderSection({ projects });
    expect(screen.queryByText('No issues for this project') !== null).toBe(projects.length === 0);
    fireEvent.click(screen.getByRole('button', { name: 'Start or create an issue' }));
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, projectKey: 'alpha', chooseProject: undefined });
    useStartIssueDialogStore.getState().close();
  });

  it('shows no zero for a project that is not scanned yet, and its known issues when it has some (PAN-7251)', () => {
    const { unmount } = renderSection({ projects: [{ ...project, features: [], scan: 'waiting' }] });
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent(/^–$/);
    expect(screen.getByText(/^Loading issues\./)).toBeInTheDocument();
    expect(screen.queryByText('(no active features)')).toBeNull();
    unmount();

    const failed = renderSection({ projects: [{ ...project, features: [], scan: 'failed' }] });
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent(/^–$/);
    expect(screen.getByText(/could not be read/)).toBeInTheDocument();
    failed.unmount();

    const some = renderSection({ projects: [{ ...project, scan: 'waiting' }] });
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent('3');
    expect(screen.queryByTestId('issues-kept')).toBeNull();
    some.unmount();

    renderSection({ projects: [{ ...project, scan: 'waiting', keptAt: new Date(new Date().setHours(6, 12, 0, 0)).toISOString() }] });
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent('3');
    expect(screen.getByTestId('issues-kept')).toHaveTextContent(/^· 06:12$/);
    expect(screen.getByTestId('issues-kept')).toHaveAttribute('title', 'as of 06:12, being checked');
  });

  it('shows no + for a project that is not registered', () => {
    renderSection({ registered: [] });
    expect(screen.queryByTestId('left-issues-new')).not.toBeInTheDocument();
  });

  it('filters to failed sessions and hides spec-only planned issues', () => {
    renderSection();
    fireEvent.click(screen.getByTestId('issues-filter'));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Failed' }));
    expect(screen.getByTestId('issues-filter')).toHaveTextContent('Filter: Failed');
    expect(screen.getByTestId('issue-ALP-2')).toBeInTheDocument();
    expect(screen.queryByTestId('issue-ALP-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent('1');

    fireEvent.click(screen.getByTestId('issues-filter'));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'All' }));
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent('3');
    fireEvent.click(screen.getByTestId('issues-filter'));
    fireEvent.click(screen.getByTestId('planned-backlog-toggle'));
    expect(screen.queryByTestId('issue-ALP-3')).not.toBeInTheDocument();
    expect(screen.getByTestId('issues-section-count')).toHaveTextContent('2');
  });

  it('selecting an issue calls handleSelectFeature with its id', () => {
    renderSection();
    fireEvent.click(screen.getByTestId('issue-ALP-1'));
    expect(handleSelectFeature).toHaveBeenCalledWith('ALP-1');
  });

  it('collapses the section and remembers it', () => {
    const first = renderSection();
    fireEvent.click(screen.getByTestId('issues-section-toggle'));
    expect(screen.queryByTestId('issue-ALP-1')).not.toBeInTheDocument();
    first.unmount();
    renderSection();
    expect(screen.getByTestId('issues-section-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the eyebrow, count and filter whole and puts the chips in a shrinkable container (PAN-5370)', () => {
    renderSection();
    const toggle = screen.getByTestId('issues-section-toggle');
    expect(toggle).toHaveClass('shrink-0');
    expect(toggle).not.toHaveClass('min-w-0');

    const chips = screen.getByTestId('issues-header-chips');
    expect(chips).toContainElement(screen.getByTestId('ci-chip'));
    expect(chips).toContainElement(screen.getByTestId('deploy-chip'));
    expect(chips).toContainElement(screen.getByTestId('identity-chip'));
    expect(chips).not.toContainElement(screen.getByTestId('issues-section-toggle'));
    expect(chips).not.toContainElement(screen.getByTestId('issues-filter'));

    const filter = screen.getByTestId('issues-filter');
    expect(filter).toHaveClass('whitespace-nowrap');
    expect(filter.parentElement!.parentElement).toHaveClass('shrink-0');
  });
});

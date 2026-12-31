import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { bucketFeaturePhase, ProjectOverview } from '../ProjectOverview';
import type { PipelineIssuePhase } from '../../../lib/pipeline-state';
import { useDashboardStore } from '../../../lib/store';
import type { Conversation } from '../conversation-types';
import type { ProjectFeature } from '../ProjectTree/ProjectNode';
import type { DerivedIssueState } from '../../../types';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';

// PAN-6397: like the real menu (useIssueActions), the mock keeps its dialog
// flag in local state set from an item's onSelect, and renders the dialog
// outside the menu, so a test can check the dialog outlives the menu.
vi.mock('../../backlog/BacklogRowContextMenu', async () => {
  const { useState } = await import('react');
  const { ContextMenuContent, ContextMenuItem } = await import('../../shared/ContextMenu');
  return {
    BacklogRowContextMenu: ({ issueId }: { issueId: string }) => {
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <>
          <ContextMenuContent>
            <ContextMenuItem onSelect={() => setDialogOpen(true)}>Message agent</ContextMenuItem>
          </ContextMenuContent>
          {dialogOpen && <div data-testid="mock-issue-dialog">dialog for {issueId}</div>}
        </>
      );
    },
  };
});

let fetchControl: ReturnType<typeof installStrictFetchMock>;
/** The page's conversation list; null while it has not answered, until `answerConversations`. */
let conversations: Array<Partial<Conversation>> | null = [];
let answerConversations: () => void = () => {};

// ProjectOverview now fetches recent spend via react-query (PAN-1597), so every
// render must sit under a QueryClientProvider. Shadow render() with a wrapper so
// existing call sites (and their rerender()) work unchanged.
function render(ui: Parameters<typeof rtlRender>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // PAN-7562: until the conversation list has answered, no row reads Stalled.
  if (conversations) client.setQueryData(['conversations'], conversations);
  return {
    ...rtlRender(ui, {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    }),
    queryClient: client,
  };
}

function makeFeature(overrides: Partial<ProjectFeature> = {}): ProjectFeature {
  return {
    issueId: 'PAN-1044',
    title: 'Project overview panel',
    projectName: 'overdeck',
    branch: 'feature/pan-1044',
    status: 'open',
    stateLabel: 'Todo',
    agentStatus: null,
    hasPlanning: false,
    hasPrd: false,
    hasState: false,
    isShadow: false,
    sessions: [],
    ...overrides,
  };
}

function derived(overrides: Partial<DerivedIssueState> & Pick<DerivedIssueState, 'state'>): DerivedIssueState {
  return { issueId: 'PAN-1044', ...overrides };
}

function expectPhase(
  expected: PipelineIssuePhase,
  featureOverrides: Partial<ProjectFeature>,
  state?: Partial<DerivedIssueState> & Pick<DerivedIssueState, 'state'>,
) {
  expect(
    bucketFeaturePhase(makeFeature(featureOverrides), state ? derived(state) : undefined),
  ).toBe(expected);
}

function rowFor(issueId: string): HTMLElement {
  const row = screen
    .getAllByTestId('pipeline-row')
    .find((element) => element.getAttribute('data-issue-id') === issueId);
  expect(row).toBeTruthy();
  return row!;
}

describe('bucketFeaturePhase', () => {
  beforeEach(() => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
  });

  it('maps every derived state onto its lane', () => {
    expectPhase('todo', {}, { state: 'backlog' });
    expectPhase('todo', {}, { state: 'parked' });
    expectPhase('plan', {}, { state: 'planned' });
    expectPhase('work', {}, { state: 'working' });
    expectPhase('review', {}, { state: 'in-review' });
    expectPhase('review', {}, { state: 'changes-requested' });
    expectPhase('ship', {}, { state: 'ready' });
    expectPhase('ship', {}, { state: 'merged' });
    expectPhase('ship', {}, { state: 'closed' });
  });

  it('ignores the tracker label once the issue has a derived state', () => {
    expectPhase('work', { stateLabel: 'Done' }, { state: 'working' });
  });

  it('falls back to the tracker state when nothing is derived yet', () => {
    expectPhase('work', { agentStatus: 'running' });
    expectPhase('work', {
      agentStatus: 'stopped',
      sessions: [{ type: 'work', presence: 'active' }] as ProjectFeature['sessions'],
    });
    expectPhase('ship', { stateLabel: 'Merged — Close-Out Pending' });
    expectPhase('review', { stateLabel: 'In Review' });
    expectPhase('plan', { hasPlanning: true });
    expectPhase('todo', { agentStatus: 'stopped' });
    expectPhase('todo', {});
  });
});

// PAN-6515: the acceptance read decides whether "Acceptance in Work" shows; off unless a test turns it on.
let acceptanceEnabled = false;
// PAN-6522: the enabled-projects read decides whether "Feedback in Work" shows; empty unless a test fills it.
let feedbackProjects: Array<{ projectKey: string; name: string }> = [];
// PAN-6397: the sequence answer; a test replaces it for the pending, error and no-sequence states.
const PICKABLE_STATE = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto' as const,
};
function seqNode(issueId: string, rank: number, title: string, state: Partial<typeof PICKABLE_STATE> = {}) {
  return {
    issueId, title, rank, size: 'S', importance: 'medium', score: 0, condition: '', dependsOn: [], why: '',
    gate: 'auto', planning: '', inPipeline: false, state: { ...PICKABLE_STATE, ...state },
  };
}
let sequenceAnswer: () => Response | Promise<Response> = () => Response.json({ nodes: [], edges: [] });
let ordersAnswer: () => Response = () => Response.json({ books: [] });

describe('ProjectOverview', () => {
  beforeEach(() => {
    acceptanceEnabled = false;
    feedbackProjects = [];
    ordersAnswer = () => Response.json({ books: [] });
    sequenceAnswer = () => Response.json({
      nodes: [seqNode('PAN-50', 1, 'Zone reader backlog'), seqNode('PAN-51', 2, 'Phone reconnect', { released: false })],
      edges: [],
    });
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/conversations') {
        return conversations ? Response.json(conversations) : new Promise<Response>((resolve) => { answerConversations = () => resolve(Response.json([])); });
      }
      if (method === 'GET' && (url.startsWith('/api/issues/resource-allocated') || url === '/api/registered-projects')) return Response.json([]);
      if (method === 'GET' && url === '/api/projects/feedback-enabled') {
        return Response.json({ projects: feedbackProjects });
      }
      if (method === 'GET' && url === '/api/projects/overdeck/acceptance') {
        return Response.json({ projectKey: 'overdeck', enabled: acceptanceEnabled, issues: {} });
      }
      if (method === 'GET' && url === '/api/costs/summary?project=PAN') {
        return Response.json({ totalCost: 0 });
      }
      if (method === 'GET' && url === '/api/projects/overdeck/auto-merge-default') {
        return Response.json({ autoMerge: false });
      }
      // PAN-1696: the settings panel also reads the per-project merge-train
      // override and the aggregate endpoints behind its summary line.
      if (method === 'GET' && url === '/api/projects/overdeck/merge-train') {
        return Response.json({ value: null, effective: true });
      }
      if (method === 'GET' && url.startsWith('/api/merge-train/board')) {
        return Response.json({ masterEnabled: true, projects: [] });
      }
      if (method === 'GET' && url === '/api/merge-train/merge-backend') {
        return Response.json({ available: true, mode: 'gh-cli', detail: 'ok' });
      }
      if (method === 'GET' && url === '/api/projects/overdeck/swarm-policy') {
        return Response.json({});
      }
      if (method === 'GET' && url === '/api/projects/overdeck/version-sync') {
        return Response.json({ config: null, lastOutcome: null });
      }
      // PAN-6397: the backlog area reads the shared sequence and order-book queries.
      if (method === 'GET' && (url === '/api/backlog/sequence' || url.startsWith('/api/backlog/sequence?'))) return sequenceAnswer();
      if (method === 'GET' && url === '/api/orders') return ordersAnswer();
      return undefined;
    });
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
  });

  afterEach(async () => {
    cleanup();
    await fetchControl.assertNoUnexpectedRequests();
    vi.unstubAllGlobals();
  });

  // PAN-5294 §5a, PAN-6397 FR-17: the panel is "Pipeline" with the lane
  // counts; the project name and rename pencil live in the Home header.
  it('labels the panel "Pipeline" with the lane counts', () => {
    render(
      <ProjectOverview
        projectName="Overdeck"
        projectKey="overdeck"
        features={[
          makeFeature({ issueId: 'PAN-1', agentStatus: 'running' }),
          makeFeature({ issueId: 'PAN-2', stateLabel: 'In Review' }),
          makeFeature({ issueId: 'PAN-3' }),
        ]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    const panel = screen.getByRole('region', { name: 'Pipeline' });
    expect(within(panel).getByRole('heading', { name: 'Pipeline' })).toBeInTheDocument();
    expect(screen.getByTestId('pipeline-summary')).toHaveTextContent('1 building · 1 in review');
    expect(screen.queryByRole('heading', { name: 'Overdeck' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename Overdeck' })).not.toBeInTheDocument();
  });

  it('renders Building, In review and Ready to merge lanes whose counts follow feature state', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({ issueId: 'PAN-1', state: 'working' }),
        'PAN-2': derived({ issueId: 'PAN-2', state: 'working' }),
        'PAN-3': derived({ issueId: 'PAN-3', state: 'in-review' }),
        'PAN-4': derived({ issueId: 'PAN-4', state: 'ready' }),
      },
    });
    const features = ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'].map(issueId => makeFeature({ issueId }));
    const { rerender } = render(
      <ProjectOverview
        projectName="overdeck"
        features={features}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
        needsYouIssueIds={new Set(['PAN-3'])}
      />,
    );

    expect(screen.getByTestId('pipeline-summary')).toHaveTextContent('2 building · 1 in review · 1 ready to merge');
    expect(screen.getByRole('region', { name: 'Building lane' })).toHaveTextContent('Building · 2');
    expect(screen.getByRole('region', { name: 'In review lane' })).toHaveTextContent('In review · 1');
    expect(screen.getByRole('region', { name: 'Ready to merge lane' })).toHaveTextContent('Ready to merge · 1');
    expect(rowFor('PAN-3').querySelector('[data-cell="status"]')).toHaveAttribute('data-tone', 'need');
    expect(rowFor('PAN-1').querySelector('[data-cell="status"]')).not.toHaveAttribute('data-tone', 'need');

    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({ issueId: 'PAN-1', state: 'in-review' }),
        'PAN-2': derived({ issueId: 'PAN-2', state: 'in-review' }),
        'PAN-3': derived({ issueId: 'PAN-3', state: 'ready' }),
        'PAN-4': derived({ issueId: 'PAN-4', state: 'merged' }),
      },
    });
    rerender(
      <ProjectOverview projectName="overdeck" features={features} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
    );

    expect(screen.getByTestId('pipeline-summary')).toHaveTextContent('2 in review · 1 ready to merge');
    expect(screen.queryByRole('region', { name: 'Building lane' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'In review lane' })).toHaveTextContent('In review · 2');
    expect(screen.getByRole('region', { name: 'Ready to merge lane' })).toHaveTextContent('Ready to merge · 1');
  });

  it('shows the Stalled lane only when a stalled issue exists', () => {
    const fresh = makeFeature({ issueId: 'PAN-1', agentStatus: 'running' });
    const stalled = makeFeature({
      issueId: 'PAN-2',
      stateLabel: 'In Progress',
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2020-01-01T00:00:00Z' },
    });
    const { rerender } = render(
      <ProjectOverview projectName="overdeck" features={[fresh]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
    );
    expect(screen.queryByRole('region', { name: 'Stalled lane' })).not.toBeInTheDocument();

    rerender(
      <ProjectOverview projectName="overdeck" features={[fresh, stalled]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
    );
    const lane = screen.getByRole('region', { name: 'Stalled lane' });
    expect(lane).toHaveTextContent('Stalled · 1');
    expect(lane).toHaveTextContent('PAN-2');
    expect(rowFor('PAN-2')).toHaveAttribute('data-lane', 'stalled');
    expect(screen.getByRole('region', { name: 'Building lane' })).not.toHaveTextContent('PAN-2');
  });

  describe('the conversation that builds an issue (PAN-7562)', () => {
    afterEach(() => { conversations = []; });
    const old = { taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2020-01-01T00:00:00Z' } };
    const show = () => {
      const onOpenIssue = vi.fn();
      useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-2': derived({ issueId: 'PAN-2', state: 'working' }) } });
      render(<ProjectOverview projectName="overdeck" features={[makeFeature({ issueId: 'PAN-2', ...old })]} issueCosts={{}} onOpenIssue={onOpenIssue} issuePrefixes={['PAN']} />);
      return onOpenIssue;
    };

    it('is named in the Building lane, with a link that does not open the issue', () => {
      conversations = [{ id: 41, name: '20261224-41cb', title: 'Fix login', status: 'active', sessionAlive: true, isWorking: true, issueId: 'PAN-9',
        workedIssues: [{ issueId: 'PAN-2', at: '2026-12-27T08:00:00.000Z', by: 'commits' }] }];
      const onOpenIssue = show();
      expect(rowFor('PAN-2')).toHaveAttribute('data-lane', 'building');
      expect(rowFor('PAN-2')).toHaveTextContent('Building: Fix login');
      expect(rowFor('PAN-2')).toHaveAttribute('title', expect.stringMatching(/^Fix login is building it\.\nLast active /));
      const link = within(rowFor('PAN-2')).getByRole('link', { name: 'Fix login' });
      expect(link).toHaveAttribute('href', '/conv/41');
      link.addEventListener('click', (event) => event.preventDefault());
      fireEvent.click(link);
      expect(onOpenIssue).not.toHaveBeenCalled();
    });

    it('leaves no row Stalled until the conversation list has answered', async () => {
      conversations = null;
      show();
      expect(rowFor('PAN-2')).toHaveAttribute('data-lane', 'building');
      expect(screen.getByRole('region', { name: 'Pipeline' }).textContent).not.toMatch(/stalled|no agent/i);
      answerConversations();
      await waitFor(() => expect(rowFor('PAN-2')).toHaveAttribute('data-lane', 'stalled'));
    });
  });

  it('parent-row-words.ac5: counts a quiet epic in the title and renders a pipeline-row for it', () => {
    const building = makeFeature({ issueId: 'PAN-1', agentStatus: 'running' });
    const stalled = makeFeature({
      issueId: 'PAN-2',
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2020-01-01T00:00:00Z' },
    });
    const quietEpic = makeFeature({
      issueId: 'PAN-3',
      epic: { childTotal: 2, childDone: 1 },
      resourceDetails: { branchAheadOfMain: true } as ProjectFeature['resourceDetails'],
    });

    render(
      <ProjectOverview
        projectName="overdeck"
        features={[building, stalled, quietEpic]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    // PAN-6977: exact text, because toHaveTextContent with a string also matches the plural.
    expect(screen.getByTestId('pipeline-summary').textContent).toBe('1 building · 1 stalled · 1 parent ticket');
    expect(screen.getByRole('button', { name: 'Open in Work' })).toHaveClass('shrink-0', 'whitespace-nowrap');
    expect(screen.getByRole('button', { name: 'Open in Work' }).parentElement).toHaveClass('ml-auto', 'flex-wrap');
    expect(screen.getAllByTestId('pipeline-row')).toHaveLength(3);
    expect(rowFor('PAN-3')).toHaveAttribute('data-lane', 'parents');
  });

  it('omits todo, queued-for-pickup and merged issues from every lane', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({ issueId: 'PAN-1', state: 'backlog' }),
        'PAN-2': derived({ issueId: 'PAN-2', state: 'merged' }),
        'PAN-3': derived({ issueId: 'PAN-3', state: 'closed' }),
      },
    });
    render(
      <ProjectOverview
        projectName="overdeck"
        features={['PAN-1', 'PAN-2', 'PAN-3'].map(issueId => makeFeature({ issueId }))}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    expect(screen.queryAllByTestId('pipeline-row')).toHaveLength(0);
    expect(screen.getByTestId('pipeline-summary')).toHaveTextContent('nothing in flight');
  });

  it('renders no lane bar and the empty line for a project with no listed issues', () => {
    render(
      <ProjectOverview projectName="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
    );

    expect(screen.getByTestId('pipeline-section')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-phase-group]')).toHaveLength(0);
    expect(screen.getByTestId('pipeline-empty')).toHaveTextContent(
      'No issues in flight. Start an issue and it shows here as it is built, reviewed and merged.',
    );
  });

  it('renders only the non-empty lanes', () => {
    render(
      <ProjectOverview
        projectName="overdeck"
        features={[makeFeature({ issueId: 'PAN-1', agentStatus: 'running' }), makeFeature({ issueId: 'PAN-2', agentStatus: 'running' })]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    const lanes = document.querySelectorAll('[data-phase-group]');
    expect(lanes).toHaveLength(1);
    expect(lanes[0]).toHaveAttribute('data-phase-group', 'building');
    expect(lanes[0]).toHaveTextContent('Building · 2');
    expect(screen.queryByRole('region', { name: 'In review lane' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Ready to merge lane' })).not.toBeInTheDocument();
  });

  it('attaches inReviewRef to the In review lane', () => {
    const inReviewRef = { current: null as HTMLDivElement | null };
    render(
      <ProjectOverview
        projectName="overdeck"
        features={[makeFeature({ issueId: 'PAN-1', stateLabel: 'In Review' })]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
        inReviewRef={inReviewRef}
      />,
    );

    expect(inReviewRef.current).toBe(screen.getByRole('region', { name: 'In review lane' }));
  });

  // PAN-5294 G-D8: full-width rows — id, full title, stage tag, who, time open; no
  // avatar, cost or session columns (per-issue spend moved to the tooltip).
  it('renders pipeline rows with issue id, full title, stage tag, who and the time open', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({ issueId: 'PAN-1', state: 'working' }),
        'PAN-2': derived({
          issueId: 'PAN-2',
          state: 'in-review',
          pr: { url: 'https://example.com/pr/5127', number: 5127, reviewState: 'approved', checks: 'green', mergeable: true },
        }),
      },
      issuesRaw: [{ id: '1', identifier: 'PAN-1', title: '', status: '', priority: 0, labels: [], url: '', createdAt: '2026-11-13T09:00:00Z', updatedAt: '2026-11-15T11:59:00Z' }],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    try {
      render(
        <ProjectOverview
          projectName="overdeck"
          features={[
            makeFeature({
              issueId: 'PAN-1',
              title: 'First issue with a long full title',
              taskTotals: { total: 7, closed: 4, inProgress: 1, lastUpdated: '2026-11-15T11:00:00Z' },
              sessions: [{
                type: 'work',
                presence: 'active',
                model: 'claude-sonnet-4-6',
                startedAt: '2026-11-15T10:00:00Z',
              }] as ProjectFeature['sessions'],
            }),
            makeFeature({ issueId: 'PAN-2', title: 'Second issue' }),
          ]}
          issueCosts={{ 'PAN-1': 1.25 }}
          onOpenIssue={() => {}} issuePrefixes={['PAN']}
        />,
      );

      const row1 = rowFor('PAN-1');
      expect(row1).toHaveAttribute('data-lane', 'building');
      expect(within(row1).getByText('PAN-1')).toBeInTheDocument();
      expect(within(row1).getByText('First issue with a long full title')).toBeInTheDocument();
      expect(within(row1).getByText('Building')).toBeInTheDocument();
      expect(row1.querySelector('[data-cell="status"]')).toHaveTextContent('Building: sonnet-4-6 · 4 of 7 items');
      expect(row1.querySelector('[data-cell="age"]')).toHaveTextContent(/^2d 3h$/);
      expect(row1.getAttribute('title')).toMatch(/spent \$1\.25\nLast active 1h ago$/);
      expect(row1).not.toHaveTextContent('$1.25');
      expect(row1).not.toHaveTextContent('sessions');

      const row2 = rowFor('PAN-2');
      expect(row2).toHaveAttribute('data-lane', 'review');
      expect(within(row2).getByText('In review')).toBeInTheDocument();
      expect(row2.querySelector('[data-cell="status"]')).toHaveTextContent('In review: PR #5127 · checks green');
      expect(row2.querySelector('[data-cell="age"]')).toBeEmptyDOMElement();
      expect(row2.getAttribute('title')).toMatch(/\nNo recorded activity$/);
      expect(row2.getAttribute('title')).not.toContain('spent');
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls onOpenIssue when a pipeline row is clicked', () => {
    const onOpenIssue = vi.fn();
    const feature = makeFeature({ issueId: 'PAN-1', title: 'Click me', agentStatus: 'running' });
    render(
      <ProjectOverview
        projectName="overdeck"
        features={[feature]}
        issueCosts={{}}
        onOpenIssue={onOpenIssue}
        issuePrefixes={['PAN']}
      />,
    );

    fireEvent.click(rowFor('PAN-1'));
    expect(onOpenIssue).toHaveBeenCalledTimes(1);
    expect(onOpenIssue).toHaveBeenCalledWith('PAN-1');
  });

  // PAN-5294 G-D6: needs-you issues stay in their lane, in the needs-you tone;
  // the Needs you panel (not the pipeline) lists them.
  it('gives an issue named by needsYouIssueIds the needs-you tone inside its lane', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({ issueId: 'PAN-1', state: 'in-review' }),
        'PAN-2': derived({ issueId: 'PAN-2', state: 'ready' }),
      },
    });

    render(
      <ProjectOverview
        projectName="overdeck"
        features={[
          makeFeature({ issueId: 'PAN-1', title: 'Reviewing' }),
          makeFeature({ issueId: 'PAN-2', title: 'Ready' }),
        ]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
        needsYouIssueIds={new Set(['PAN-2'])}
      />,
    );

    expect(screen.queryByRole('region', { name: /needs you/i })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Ready to merge lane' })).toHaveTextContent('PAN-2');
    expect(rowFor('PAN-2')).toHaveAttribute('data-needs-you', 'true');
    expect(rowFor('PAN-2').querySelector('[data-cell="status"]')).toHaveAttribute('data-tone', 'need');
    expect(within(rowFor('PAN-2')).getByText('Approved, waits for the merge')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'In review lane' })).toHaveTextContent('PAN-1');
    expect(rowFor('PAN-1')).toHaveAttribute('data-needs-you', 'false');
  });

  it('leaves a planned issue without an agent out of Building (PAN-7280)', () => {
    render(
      <ProjectOverview
        projectName="overdeck"
        features={[
          makeFeature({ issueId: 'PAN-1', title: 'In progress', agentStatus: 'running', hasPlanning: true, hasPrd: true, hasState: true }),
          makeFeature({
            issueId: 'PAN-2',
            title: 'Plan approval pending',
            status: 'open',
            stateLabel: 'Todo',
            agentStatus: null,
            hasPlanning: true,
            hasPrd: true,
            hasState: false,
            pipelineBucket: 'planned_backlog',
          }),
        ]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
        needsYouIssueIds={new Set()}
      />,
    );

    const building = screen.getByRole('region', { name: 'Building lane' });
    expect(building).toHaveTextContent('PAN-1');
    expect(building).not.toHaveTextContent('PAN-2');
    expect(screen.getByTestId('pipeline-summary')).toHaveTextContent('1 building');
  });

  it('does not treat an active planning session as waiting on you', () => {
    render(
      <ProjectOverview
        projectName="overdeck"
        features={[
          makeFeature({
            issueId: 'PAN-1',
            title: 'Planning',
            status: 'open',
            stateLabel: 'Todo',
            agentStatus: null,
            hasPlanning: true,
            hasPrd: true,
            hasState: false,
            sessions: [{ type: 'planning', presence: 'active', model: 'claude-sonnet-4-6' }] as ProjectFeature['sessions'],
          }),
        ]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    const row = rowFor('PAN-1');
    expect(row).toHaveAttribute('data-needs-you', 'false');
    expect(row).not.toHaveTextContent('Needs you');
    expect(row).toHaveTextContent('Planning');
  });

  // PAN-5294 G-D6/G-D8: the blocked tag is the row's one signal; the stuck
  // reason stays one hover away in the row tooltip.
  it('shows a blocked row in its red tone, and the stuck reason in the row tooltip', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'red', mergeable: true },
        }),
        'PAN-2': derived({ issueId: 'PAN-2', state: 'working', attention: 'api-error' }),
        'PAN-3': derived({ issueId: 'PAN-3', state: 'working', attention: 'stuck' }),
      },
    });

    render(
      <ProjectOverview
        projectName="overdeck"
        features={[
          makeFeature({ issueId: 'PAN-1', title: 'Blocked review' }),
          makeFeature({ issueId: 'PAN-2', title: 'Dispatch failed' }),
          makeFeature({ issueId: 'PAN-3', title: 'No progress' }),
        ]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    for (const id of ['PAN-1', 'PAN-2', 'PAN-3']) expect(rowFor(id).querySelector('[data-cell="status"]')).toHaveAttribute('data-tone', 'stuck');
    expect(rowFor('PAN-1').getAttribute('title')).toBe('Checks failing on the pull request\nNo recorded activity');
    // PAN-8028: the reason follows the word, without a hover.
    expect(rowFor('PAN-2').querySelector('[data-cell="status"]')).toHaveTextContent('Building: the agent cannot go on');
    expect(rowFor('PAN-3').querySelector('[data-cell="status"]')).toHaveTextContent('Building: the agent got stuck');
    expect(rowFor('PAN-2').getAttribute('title')).toBe('Provider errors — the agent cannot make a call\nNo recorded activity');
  });

  // PAN-5294 G-D14: per-PR CI problems show in the row's who cell and tag.
  it('shows PR #n · checks failing for a review row with red checks', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': derived({
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'red', mergeable: true },
        }),
      },
    });

    render(
      <ProjectOverview
        projectName="overdeck"
        features={[makeFeature({ issueId: 'PAN-1', title: 'CI red' })]}
        issueCosts={{}}
        onOpenIssue={() => {}} issuePrefixes={['PAN']}
      />,
    );

    expect(rowFor('PAN-1').querySelector('[data-cell="status"]')).toHaveTextContent('In review, a test failed: PR #1 · checks failing');
    expect(rowFor('PAN-1').querySelector('[data-cell="status"]')).toHaveAttribute('data-tone', 'stuck');
    expect(screen.queryByRole('region', { name: 'Current CI health' })).not.toBeInTheDocument();
  });

  it('Open in Work opens Work\'s Board filtered to the project (PAN-6510)', () => {
    window.history.replaceState(null, '', '/command-deck/overdeck');
    const onPopState = vi.fn();
    window.addEventListener('popstate', onPopState);
    try {
      render(
        <ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
      );

      expect(screen.queryByRole('button', { name: 'Open the board' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Open in Work' }));

      expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?project=overdeck');
      expect(window.history.state).toEqual({ tab: 'kanban' });
      expect(onPopState).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('popstate', onPopState);
    }
  });

  it('PAN-6519: Delivery metrics opens Work Analytics filtered to the project', () => {
    window.history.replaceState(null, '', '/command-deck/overdeck');
    const onPopState = vi.fn();
    window.addEventListener('popstate', onPopState);
    try {
      render(
        <ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
      );
      fireEvent.click(screen.getByTestId('project-overview-delivery-metrics'));
      expect(`${window.location.pathname}${window.location.search}`).toBe('/work/analytics?project=overdeck');
      expect(window.history.state).toEqual({ tab: 'metrics' });
      expect(onPopState).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('popstate', onPopState);
    }
  });

  it('PAN-6515: Acceptance in Work opens Work, Merge with the part of the open pull requests (PAN-8037)', async () => {
    acceptanceEnabled = true;
    window.history.replaceState(null, '', '/command-deck/overdeck');
    const onPopState = vi.fn();
    window.addEventListener('popstate', onPopState);
    try {
      render(
        <ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
      );
      fireEvent.click(await screen.findByTestId('project-overview-acceptance'));
      expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/work/merge?project=overdeck#not-ready');
      expect(window.history.state).toEqual({ tab: 'awaiting-merge' });
      expect(onPopState).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('popstate', onPopState);
    }
  });

  it('PAN-6515: no Acceptance in Work button for a project without opt-in', async () => {
    render(
      <ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
    );
    await waitFor(() => expect(fetchControl.fetchMock.mock.calls.some(([input]) => String(input) === '/api/projects/overdeck/acceptance')).toBe(true));
    await fetchControl.assertNoUnexpectedRequests();
    expect(screen.queryByTestId('project-overview-acceptance')).toBeNull();
  });

  it('PAN-6522: Feedback in Work opens Work Feedback for an enabled project', async () => {
    feedbackProjects = [{ projectKey: 'overdeck', name: 'Overdeck' }];
    window.history.replaceState(null, '', '/command-deck/overdeck');
    const onPopState = vi.fn();
    window.addEventListener('popstate', onPopState);
    try {
      render(
        <ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
      );
      fireEvent.click(await screen.findByTestId('project-overview-feedback'));
      expect(`${window.location.pathname}${window.location.search}`).toBe('/work/feedback?project=overdeck');
      expect(window.history.state).toEqual({ tab: 'feedback' });
      expect(onPopState).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('popstate', onPopState);
    }
  });

  it('PAN-6522: no Feedback in Work button for a project not in the enabled list', async () => {
    feedbackProjects = [{ projectKey: 'other', name: 'Other' }];
    render(
      <ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />,
    );
    await waitFor(() => expect(fetchControl.fetchMock.mock.calls.some(([input]) => String(input) === '/api/projects/feedback-enabled')).toBe(true));
    await fetchControl.assertNoUnexpectedRequests();
    expect(screen.queryByTestId('project-overview-feedback')).toBeNull();
  });

  describe('the Pipeline card (PAN-6397)', () => {
    const lanes = () => [
      makeFeature({ issueId: 'PAN-1', title: 'Zone lock building', agentStatus: 'running' }),
      makeFeature({ issueId: 'PAN-2', title: 'Another build', agentStatus: 'running' }),
    ];

    it('the filter hides non-matching lane and backlog rows', async () => {
      render(<ProjectOverview projectName="overdeck" features={lanes()} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      await screen.findAllByTestId('backlog-row');
      fireEvent.change(screen.getByLabelText('Filter issues by id or title'), { target: { value: 'zone' } });
      expect(screen.getAllByTestId('pipeline-row').map((r) => r.getAttribute('data-issue-id'))).toEqual(['PAN-1']);
      expect(screen.getAllByTestId('backlog-row').map((r) => r.getAttribute('data-issue-id'))).toEqual(['PAN-50']);
      expect(screen.getByRole('region', { name: 'Building lane' })).toHaveTextContent('Building · 1');
    });

    it('a header click sorts, drops the group headers and shows Back to pickup order', async () => {
      render(<ProjectOverview projectName="overdeck" features={lanes()} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      await screen.findAllByTestId('backlog-row');
      expect(screen.getAllByTestId('backlog-group').length).toBeGreaterThan(0);
      fireEvent.click(screen.getByTestId('issue-sort-title'));
      expect(screen.queryAllByTestId('backlog-group')).toHaveLength(0);
      expect(screen.getAllByTestId('backlog-row').map((r) => r.getAttribute('data-issue-id'))).toEqual(['PAN-51', 'PAN-50']);
      expect(screen.getAllByTestId('pipeline-row').map((r) => r.getAttribute('data-issue-id'))).toEqual(['PAN-2', 'PAN-1']);
      fireEvent.click(screen.getByText('Back to pickup order'));
      expect(screen.getAllByTestId('backlog-group').length).toBeGreaterThan(0);
      expect(screen.queryByText('Back to pickup order')).toBeNull();
    });

    it('a backlog row click calls onOpenIssue with its id', async () => {
      const onOpenIssue = vi.fn();
      render(<ProjectOverview projectName="overdeck" features={[]} issueCosts={{}} onOpenIssue={onOpenIssue} issuePrefixes={['PAN']} />);
      const rows = await screen.findAllByTestId('backlog-row');
      fireEvent.click(rows[0]!);
      expect(onOpenIssue).toHaveBeenCalledWith('PAN-50');
    });

    it('says Loading the backlog… and never No backlog sequence while the sequence is pending', async () => {
      let answer!: (response: Response) => void;
      sequenceAnswer = () => new Promise<Response>((resolve) => { answer = resolve; });
      render(<ProjectOverview projectName="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      expect(screen.getByTestId('backlog-loading')).toHaveTextContent('Loading the backlog…');
      await waitFor(() => expect(answer).toBeDefined());
      expect(screen.queryByText('No backlog sequence for this project yet.')).toBeNull();
      answer(Response.json({ nodes: [], edges: [] }));
      expect(await screen.findByText('No backlog sequence for this project yet.')).toBeInTheDocument();
    });

    it('says No backlog sequence, with a Backlog page button for that project, for a project without nodes', async () => {
      const pushState = vi.spyOn(window.history, 'pushState');
      // The prefix guard leaves no node of this project in the sequence the server returns.
      render(<ProjectOverview projectName="overdeck" projectKey="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['KRUX']} />);
      expect(await screen.findByText('No backlog sequence for this project yet.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Backlog page' }));
      expect(pushState).toHaveBeenCalledWith({ tab: 'backlog' }, '', '/backlog?project=overdeck');
      expect(fetchControl.fetchMock.mock.calls.some(([input]) => String(input) === '/api/backlog/sequence?project=overdeck')).toBe(true);
      pushState.mockRestore();
      window.history.replaceState(null, '', '/');
    });

    it('says the backlog could not be read, with Retry, on HTTP 500', async () => {
      sequenceAnswer = () => new Response('{}', { status: 500 });
      render(<ProjectOverview projectName="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      expect(await screen.findByText('The backlog could not be read.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('renders no merge train line for an idle project, and the header reads the lane counts', async () => {
      render(<ProjectOverview projectName="overdeck" projectKey="overdeck" features={lanes()} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      await waitFor(() => expect(fetchControl.fetchMock.mock.calls.some(([input]) => String(input).startsWith('/api/merge-train/board'))).toBe(true));
      await screen.findAllByTestId('backlog-row');
      expect(screen.getByTestId('pipeline-section').querySelector('#merge-train')).toBeNull();
      expect(screen.getByTestId('pipeline-summary')).toHaveTextContent('2 building');
    });

    it('a lane row menu item opens its dialog after the menu closes', async () => {
      render(<ProjectOverview projectName="overdeck" features={lanes()} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      await screen.findAllByTestId('backlog-row');
      fireEvent.contextMenu(rowFor('PAN-2'));
      expect(rowFor('PAN-2')).toHaveAttribute('data-menu-open', 'true');
      fireEvent.click(screen.getByRole('menuitem', { name: 'Message agent' }));
      expect(screen.queryByRole('menuitem', { name: 'Message agent' })).toBeNull();
      expect(screen.getByTestId('mock-issue-dialog')).toHaveTextContent('dialog for PAN-2');
      expect(rowFor('PAN-2')).toHaveAttribute('data-menu-open', 'false');
    });

    it('with an empty pipeline and a typed filter the empty line keeps Start an issue', async () => {
      const onStartIssue = vi.fn();
      render(<ProjectOverview projectName="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} onStartIssue={onStartIssue} />);
      await screen.findAllByTestId('backlog-row');
      fireEvent.change(screen.getByLabelText('Filter issues by id or title'), { target: { value: 'zone' } });
      expect(screen.getByTestId('pipeline-empty')).toHaveTextContent('No issues in flight.');
      fireEvent.click(screen.getByTestId('pipeline-start-issue'));
      expect(onStartIssue).toHaveBeenCalled();
    });

    it('an order-book read failure shows the backlog error, not wrong statuses', async () => {
      ordersAnswer = () => new Response('{}', { status: 500 });
      render(<ProjectOverview projectName="overdeck" features={[]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} />);
      expect(await screen.findByText('The backlog could not be read.')).toBeInTheDocument();
      expect(screen.queryByTestId('backlog-row')).toBeNull();
    });

    it('with agentsPending no row text contains stalled or no agent', async () => {
      const stalled = makeFeature({
        issueId: 'PAN-3',
        stateLabel: 'In Progress',
        state: 'working',
        resourceDetails: { branchAheadOfMain: true } as ProjectFeature['resourceDetails'],
      });
      render(<ProjectOverview projectName="overdeck" features={[stalled]} issueCosts={{}} onOpenIssue={() => {}} issuePrefixes={['PAN']} agentsPending />);
      const row = rowFor('PAN-3');
      expect(row.textContent).not.toMatch(/stalled|no agent/i);
      expect(row).toHaveTextContent('Building: reading agent state');
      expect(screen.queryByRole('region', { name: 'Stalled lane' })).toBeNull();
      await screen.findAllByTestId('backlog-row');
    });
  });
});

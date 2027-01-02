import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CommandDeck } from './index';
import { TestDeckNavigationProvider, type DeckTarget } from '../frame/deck/deckNavigation';
import { useNewConversationDefaults } from '../frame/deck/newConversationDefaults';
import { ConversationsSection } from '../frame/ConversationsSection';
import { IssuesSection } from '../frame/IssuesSection';
import { useCommandDeckSelection } from '../../lib/commandDeckSelection';
import { registerDrawerHost } from '../../lib/openIssue';
import { usePanesStore } from '../../lib/panesStore';
import { usePlannedBacklogVisibility } from '../../hooks/usePlannedBacklogVisibility';

vi.mock('./styles/command-deck.module.css', () => ({
  default: {
    missionControl: 'missionControl',
    layout: 'layout',
    sidebar: 'sidebar',
    sidebarHeader: 'sidebarHeader',
    sidebarHeaderRow: 'sidebarHeaderRow',
    sidebarTitle: 'sidebarTitle',
    sidebarHeaderGroup: 'sidebarHeaderGroup',
    segmentControl: 'segmentControl',
    segmentButton: 'segmentButton',
    segmentButtonActive: 'segmentButtonActive',
    segmentCount: 'segmentCount',
    treeFilterRow: 'treeFilterRow',
    treeFilterButton: 'treeFilterButton',
    treeFilterButtonActive: 'treeFilterButtonActive',
    projectTree: 'projectTree',
    resizeHandle: 'resizeHandle',
    content: 'content',
    contentEmpty: 'contentEmpty',
    unknownProject: 'unknownProject',
    unknownProjectList: 'unknownProjectList',
    unknownProjectRetry: 'unknownProjectRetry',
    unknownProjectBack: 'unknownProjectBack',
    featureHeader: 'featureHeader',
    featureTitle: 'featureTitle',
    featureId: 'featureId',
    badge: 'badge',
    conversationAddBtn: 'conversationAddBtn',
    skeletonList: 'skeletonList',
    skeletonItem: 'skeletonItem',
    emptyProject: 'emptyProject',
    membershipStatus: 'membershipStatus',
    membershipError: 'membershipError',
    membershipErrorContent: 'membershipErrorContent',
    membershipErrorDetail: 'membershipErrorDetail',
    membershipErrorRetry: 'membershipErrorRetry',
    sidebarFooter: 'sidebarFooter',
    versionLabel: 'versionLabel',
  },
}));

vi.mock('../DetailPanelLayout', () => ({
  DetailPanelLayout: (props: any) => (
    <div data-testid="detail-panel" data-issue={props.issueId} />
  ),
}));

vi.mock('./SessionView/IssueHeader', () => ({
  IssueHeader: (props: any) => (
    <div data-testid="issue-header" data-issue={props.issueId} data-title={props.title} />
  ),
}));

interface RegisteredProjectFixture {
  key: string;
  name?: string;
  path: string;
}

const defaultRegisteredProjects: RegisteredProjectFixture[] = [
  { key: 'test-key', name: 'test-project', path: '/path/to/test-project' },
  { key: 'other-project', name: 'Other Project', path: '/path/to/other-project' },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let latestStageProps: any;
let resourceProjectsResponse: unknown;
let registeredProjectsResponse: unknown | Promise<unknown> = defaultRegisteredProjects;
let registeredProjectsRequestError: Error | null = null;
let pipelineMembershipResponse: { ok: boolean; body: unknown } = {
  ok: true,
  body: [],
};
let conversationListOverride: Promise<unknown> | undefined;
let priorityConversation: unknown;
let conversationCreateResponse: { ok: boolean; body: unknown } = {
  ok: true,
  body: { id: 3, name: 'created-conv', title: 'Agent' },
};

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock('../Stage', () => ({
  Stage: (props: any) => {
    latestStageProps = props;
    return <div data-testid="stage" data-deck={props.deckKey} />;
  },
}));

// CommandDeck calls useConfirm() at render; the test doesn't mount a DialogProvider,
// so stub the hook to a no-op confirm (returns true) to keep the deck renderable.
vi.mock('../DialogProvider', () => ({
  useConfirm: () => async () => true,
}));

vi.mock('../sessionFeed/SessionFeedSidebar', () => ({
  // PAN-1591: the merged Awareness rail passes the project's issues via
  // `projectIssueIds` (scopeSwitcher mode); keep `issueIds` as a fallback.
  SessionFeedSidebar: (props: any) => (
    <div
      data-testid="activity-feed"
      data-issues={(props.projectIssueIds ?? props.issueIds ?? []).join(',')}
      data-conversations={props.projectConversationIds ? [...props.projectConversationIds].join(',') : 'none'}
    />
  ),
}));

vi.mock('./ZoneBActionStrip', () => ({
  ZoneBActionStrip: () => <div data-testid="zone-b-action-strip" />,
}));

vi.mock('./SessionView/SessionPanel', () => ({
  SessionPanel: (props: any) => (
    <div data-testid="session-panel" data-session={props.session.sessionId} data-issue={props.issueId} />
  ),
}));

vi.mock('./ProjectTree/ProjectNode', () => ({
  ProjectNode: (props: any) => {
    // Simulate tab switch to projects when rendered
    return (
      <div
        data-testid="project-node"
        data-selected={props.selectedProject === props.name ? 'true' : 'false'}
      >
        <button data-testid={`project-${props.name}`} onClick={() => props.onSelectProject?.(props.name)}>
          {props.name}
        </button>
        {props.features.map((f: any) => (
          <div key={f.issueId}>
            <button
              data-testid={`feature-${f.issueId}`}
              onClick={() => props.onSelectFeature?.(f.issueId)}
            >
              {f.issueId}
            </button>
            <button data-testid={`full-page-${f.issueId}`} onClick={() => props.onOpenIssueTab?.(f.issueId)}>Full page</button>
            {f.sessions?.map((s: any) => (
              <button
                key={s.sessionId}
                data-testid={`session-${s.sessionId}`}
                onClick={() => props.onSelectSession?.(f.issueId, s.sessionId)}
              >
                {s.sessionId}
              </button>
            ))}
          </div>
        ))}
      </div>
    );
  },
  ProjectFeature: {},
}));

vi.mock('./ConversationList', () => ({
  ConversationList: (props: any) => (
    <div data-testid="conversation-list">
      <button data-testid="conv-test" onClick={() => props.onSelectConversation?.('test-conv')}>
        test-conv
      </button>
      <button data-testid="conv-unscoped" onClick={() => props.onSelectConversation?.('unscoped-conv')}>
        unscoped-conv
      </button>
    </div>
  ),
}));

vi.mock('./ProjectOverview', () => ({
  ProjectOverview: (props: any) => (
    <div
      data-testid="project-overview"
      data-project={props.projectName}
      data-features={props.features.map((feature: any) => feature.issueId).join(',')}
      data-cost={props.issueCosts['PAN-821']}
      data-model-cost={props.issueCostDetails['PAN-821']?.byModel?.['claude-sonnet-4-6']?.cost}
      data-stage-cost={props.issueCostDetails['PAN-821']?.byStage?.implementation?.cost}
    />
  ),
}));

vi.mock('./FeatureMetadata/BadgeBar', () => ({
  BadgeBar: (props: any) => <div data-testid="badge-bar" data-issue={props.issueId} />,
}));

vi.mock('./DeaconStatus', () => ({
  DeaconStatus: () => <div data-testid="deacon-status" />,
}));

vi.mock('../chat/ConversationPanel', () => ({
  ConversationPanel: () => <div data-testid="conversation-panel" />,
}));

vi.mock('../chat/ModelPicker', () => ({
  ModelPicker: ({ value, onChange }: any) => (
    <select data-testid="model-picker" value={value} onChange={(e) => onChange?.(e.target.value)}>
      <option value="claude-sonnet">claude-sonnet</option>
    </select>
  ),
  loadStoredModel: () => 'claude-sonnet',
  saveStoredModel: () => {},
  loadStoredHarness: () => 'claude-code',
  saveStoredHarness: () => {},
  onKnownModelsSync: () => () => {},
  MODEL_EFFORT_SUPPORT: {},
}));

const { mockOpenIssue } = vi.hoisted(() => ({ mockOpenIssue: vi.fn() }));
vi.mock('../../lib/store', () => ({
  // PAN-6057: quick create reads the plan-usage snapshot through getState for the fallback model.
  useDashboardStore: Object.assign(vi.fn(() => []), { getState: () => ({ planUsage: null, openIssue: mockOpenIssue }) }),
  selectPlanUsage: vi.fn(() => null),
  selectAgents: vi.fn(() => []),
  selectIssues: vi.fn(() => []),
  selectDashboardLifecycle: vi.fn(() => ({ active: false })),
}));

// ProjectFactsLine.test covers what it shows; here only the key it gets (PAN-7480).
vi.mock('../frame/ProjectFactsLine', () => ({
  ProjectFactsLine: (props: any) => <div data-testid="project-facts" data-project-key={props.projectKey} />,
}));

vi.mock('../../lib/wsTransport', () => ({
  getTransport: () => ({
    subscribe: () => () => {},
  }),
}));

vi.mock('../TasksDialog', () => ({
  TasksDialog: () => <div data-testid="tasks-dialog" />,
}));

// Mock lucide-react icons
vi.mock('lucide-react', async () => {
  const actual = await vi.importActual('lucide-react');
  return {
    ...actual,
    Compass: () => <svg data-testid="compass-icon" />,
    Plus: () => <svg data-testid="plus-icon" />,
  };
});

// Mirrors App's openInDeck for the deck tests: a conversation target writes
// the conversation route through onConvIdChange.
function deckNavigationLike(props?: Partial<React.ComponentProps<typeof CommandDeck>>) {
  return {
    openInDeck: (target: DeckTarget) => {
      if ('conversationRouteKey' in target) props?.onConvIdChange?.(target.conversationRouteKey);
    },
  };
}

function renderCommandDeck(
  props?: Partial<React.ComponentProps<typeof CommandDeck>>,
  queryClient: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {

  const path = props?.convId ? `/conv/${props.convId}`
    : props?.cockpitIssue ? `/command-deck/${props.cockpitIssue.project}/${props.cockpitIssue.issue}`
    : '/command-deck';
  window.history.replaceState(null, '', path);
  // Provide minimal fetch mocks for the hooks
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        return {
          ok: conversationCreateResponse.ok,
          json: async () => conversationCreateResponse.body,
        };
      }
      if (url === '/api/issues/resource-allocated?scan=1&kept=1') {
        return {
          ok: true,
          json: async () => resourceProjectsResponse ?? [
            {
              issueId: 'PAN-821',
              title: 'Test Feature',
              projectName: 'test-project',
              branch: 'feature/pan-821',
              status: 'running',
              stateLabel: 'In Progress',
              agentStatus: 'active',
              hasPlanning: true,
              hasPrd: true,
              hasState: true,
              isShadow: false,
              resourceSources: [],
              resourceDetails: {
                hasWorkspace: false,
                localBranchCount: 0,
                remoteBranchCount: 0,
                tmuxSessionCount: 0,
                prs: [],
                hasXbrief: false,
                hasTasks: false,
                dockerContainerCount: 0,
                conversations: [],
              },
            },
          ],
        };
      }
      if (url === '/api/registered-projects') {
        if (registeredProjectsRequestError) throw registeredProjectsRequestError;
        return {
          ok: true,
          json: async () => registeredProjectsResponse,
        };
      }
      if (url.startsWith('/api/pipeline/membership?project=')) {
        return {
          ok: pipelineMembershipResponse.ok,
          json: async () => pipelineMembershipResponse.body,
        };
      }
      if (url === '/api/conversations/2669') return { ok: true, json: async () => priorityConversation };
      if (url === '/api/conversations') {
        if (conversationListOverride) return { ok: true, json: () => conversationListOverride };
        return {
          ok: true,
          json: async () => [
            {
              id: 1,
              name: 'test-conv',
              cwd: '/path/to/test-project',
            },
            {
              // Unscoped: cwd is not under any registered project path.
              id: 2,
              name: 'unscoped-conv',
              cwd: '/tmp/scratch',
            },
          ],
        };
      }
      if (url === '/api/costs/by-issue') {
        return {
          ok: true,
          json: async () => ({
            issues: [
              {
                issueId: 'PAN-821',
                totalCost: 12.34,
                byModel: { 'claude-sonnet-4-6': { cost: 7.89, tokens: 1234 } },
                byStage: { implementation: { cost: 4.45, tokens: 567 } },
              },
            ],
          }),
        };
      }
      if (url === '/api/version') {
        return { ok: true, json: async () => ({ version: '0.8.0' }) };
      }
      if (url.startsWith('/api/session-trees')) {
        return {
          ok: true,
          json: async () => ({
            trees: [
              {
                projectKey: 'test-project',
                features: [
                  {
                    issueId: 'PAN-821',
                    sessions: [
                      {
                        type: 'work',
                        sessionId: 'agent-pan-821',
                        tmuxSession: 'agent-pan-821',
                        model: 'claude-sonnet-4-6',
                        startedAt: new Date().toISOString(),
                        duration: 120,
                        status: 'running',
                        presence: 'active',
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        };
      }
      if (url.startsWith('/api/command-deck/activity/')) {
        return {
          ok: true,
          json: async () => ({
            issueId: 'PAN-821',
            sections: [],
            resolvedTotalCost: 5.1,
          }),
        };
      }
      if (url.startsWith('/api/command-deck/planning/')) {
        return {
          ok: true,
          json: async () => ({
            transcripts: [],
            discussions: [],
            notes: [],
          }),
        };
      }
      if (url.startsWith('/api/projects/')) {
        return {
          ok: true,
          json: async () => ({
            projectKey: 'test-project',
            features: [
              {
                issueId: 'PAN-821',
                sessions: [
                  {
                    type: 'work',
                    sessionId: 'agent-pan-821',
                    tmuxSession: 'agent-pan-821',
                    model: 'claude-sonnet-4-6',
                    startedAt: new Date().toISOString(),
                    duration: 120,
                    status: 'running',
                    presence: 'active',
                  },
                ],
              },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    }),
  );

  return render(
    <QueryClientProvider client={queryClient}>
      <TestDeckNavigationProvider navigation={deckNavigationLike(props)}>
        {/* PAN-5293: the deck's lists live in the left column now; render its
            sections beside the deck so row clicks still reach the deck. */}
        {props?.selectedProject && (
          <>
            <ConversationsSection selectedProject={props.selectedProject} />
            <IssuesSection selectedProject={props.selectedProject} />
          </>
        )}
        <CommandDeck {...props} />
      </TestDeckNavigationProvider>
    </QueryClientProvider>,
  );
}

describe('CommandDeck — project-scoped deck (PAN-1561)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    latestStageProps = undefined;
    conversationListOverride = undefined;
    priorityConversation = undefined;
    resourceProjectsResponse = undefined;
    registeredProjectsResponse = defaultRegisteredProjects;
    registeredProjectsRequestError = null;
    pipelineMembershipResponse = {
      ok: true,
      body: [],
    };
    conversationCreateResponse = {
      ok: true,
      body: { id: 3, name: 'created-conv', title: 'Agent' },
    };
    useCommandDeckSelection.getState().clearAll();
    useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null });
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
    usePlannedBacklogVisibility.setState({ showPlannedBacklog: true });
    localStorage.clear();
  });

  const panes = (deck: string) => usePanesStore.getState().panesByWorkspace[deck] ?? [];

  it('shows an empty state until a project is selected', async () => {
    renderCommandDeck();
    // With no project selected there is no tree to render — the deck shows its
    // empty state and column 2 prompts for a project.
    expect(await screen.findByText(/select a project to open its deck/i)).toBeInTheDocument();
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-node')).not.toBeInTheDocument();
  });

  it('mounts the project deck, and no Awareness rail (PAN-5293 F-D22)', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findAllByTestId('project-node');

    const stage = screen.getByTestId('stage');
    expect(stage).toHaveAttribute('data-deck', 'test-project');
    // The feed moved to the Feed tab on /activity (ActivityFeedTab.test).
    expect(screen.queryByTestId('activity-feed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show Awareness rail' })).not.toBeInTheDocument();
  });

  it('keeps the issue rail rendered while selected-project membership is unavailable', async () => {
    resourceProjectsResponse = [];
    pipelineMembershipResponse = {
      ok: false,
      body: { error: 'Pipeline membership snapshot failed to load' },
    };
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(await screen.findByTestId('project-node')).toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Pipeline membership determines which issues appear here. It could not be loaded for test-project, so this issue list may be incomplete.',
    );
    expect(alert).toHaveTextContent('Pipeline membership snapshot failed to load');
    expect(fetch).toHaveBeenCalledWith('/api/pipeline/membership?project=test-key', expect.anything());

    pipelineMembershipResponse = { ok: true, body: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry membership' }));

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByTestId('project-node')).toBeInTheDocument();
  });

  it('toggles spec-only planned issues across the tree, count, and project home', async () => {
    resourceProjectsResponse = [
      {
        issueId: 'PAN-821',
        title: 'Active feature',
        projectName: 'test-project',
        branch: 'feature/pan-821',
        status: 'running',
        stateLabel: 'In Progress',
        agentStatus: 'active',
        hasPlanning: true,
        hasPrd: true,
        hasState: true,
        isShadow: false,
      },
      {
        issueId: 'PAN-2822',
        title: 'Spec-only planned feature',
        projectName: 'test-project',
        branch: 'feature/pan-2822',
        status: 'idle',
        stateLabel: 'Planned',
        agentStatus: null,
        hasPlanning: true,
        hasPrd: true,
        hasState: false,
        isShadow: false,
        specOnlyPlanned: true,
      },
    ];
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(await screen.findByTestId('feature-PAN-821')).toBeInTheDocument();
    expect(screen.getByTestId('feature-PAN-2822')).toBeInTheDocument();

    // PAN-5293: the Planned toggle and the count live in the left column's
    // Issues header (IssuesSection.test); here the shared store drives both
    // the tree and the project home.
    const toggle = () => act(() => usePlannedBacklogVisibility.getState().toggleShowPlannedBacklog());
    const initialHomeFeatures = latestStageProps.renderHome({}).props.features.map((feature: any) => feature.issueId);
    expect(initialHomeFeatures).toHaveLength(2);
    expect(initialHomeFeatures).toEqual(expect.arrayContaining(['PAN-821', 'PAN-2822']));

    toggle();

    await waitFor(() => expect(screen.queryByTestId('feature-PAN-2822')).not.toBeInTheDocument());
    expect(screen.getByTestId('feature-PAN-821')).toBeInTheDocument();
    expect(latestStageProps.renderHome({}).props.features.map((feature: any) => feature.issueId)).toEqual([
      'PAN-821',
    ]);

    toggle();

    expect(await screen.findByTestId('feature-PAN-2822')).toBeInTheDocument();
    expect(latestStageProps.renderHome({}).props.features).toHaveLength(2);
  });

  it('passes the immutable registration key to the line with the project facts', async () => {
    renderCommandDeck({ selectedProject: 'Other Project' });

    expect(await screen.findByTestId('project-facts')).toHaveAttribute(
      'data-project-key',
      'other-project',
    );
  });

  it.each([
    [undefined, 'Projects'],
    ['test-key', 'Project test-project'],
    ['missing-project', 'Project missing-project'],
    ['__all-projects__', 'All projects'],
    ['__no-project__', 'No project'],
  ])('has one main heading that names the project %s (PAN-8432)', async (selectedProject, name) => {
    renderCommandDeck({ selectedProject });
    expect(await screen.findByRole('heading', { level: 1, name })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('renders an unknown-project state instead of a deck for an unregistered slug', async () => {
    renderCommandDeck({ selectedProject: 'missing-project' });

    expect(await screen.findByRole('heading', { name: 'Unknown project' })).toBeInTheDocument();
    expect(screen.getByText('missing-project')).toBeInTheDocument();
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();
  });

  it('rejects a resource-derived project that is not registered', async () => {
    registeredProjectsResponse = [defaultRegisteredProjects[1]!];
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(await screen.findByRole('heading', { name: 'Unknown project' })).toBeInTheDocument();
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();
  });

  it('accepts a selected project that matches a registered key', async () => {
    renderCommandDeck({ selectedProject: 'test-key' });

    expect(await screen.findByTestId('stage')).toHaveAttribute('data-deck', 'test-key');
    expect(screen.queryByRole('heading', { name: 'Unknown project' })).not.toBeInTheDocument();
  });

  it('accepts a selected project that matches a registered name', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(await screen.findByTestId('stage')).toHaveAttribute('data-deck', 'test-project');
    expect(screen.queryByRole('heading', { name: 'Unknown project' })).not.toBeInTheDocument();
  });

  it('does not mount the project deck while resource projects are unresolved', async () => {
    const pendingProjects = deferred<unknown[]>();
    resourceProjectsResponse = pendingProjects.promise;
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(screen.getByRole('status')).toHaveTextContent('Loading project…');
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();

    await act(async () => {
      pendingProjects.resolve([]);
      await pendingProjects.promise;
    });
    expect(await screen.findByTestId('stage')).toHaveAttribute('data-deck', 'test-project');
  });

  it('does not flash the unknown-project state while registered projects are unresolved', async () => {
    const pendingProjects = deferred<RegisteredProjectFixture[]>();
    registeredProjectsResponse = pendingProjects.promise;
    renderCommandDeck({ selectedProject: 'missing-project' });

    expect(screen.getByRole('status')).toHaveTextContent('Loading project…');
    expect(screen.queryByRole('heading', { name: 'Unknown project' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();

    await act(async () => {
      pendingProjects.resolve(defaultRegisteredProjects);
      await pendingProjects.promise;
    });
    expect(await screen.findByRole('heading', { name: 'Unknown project' })).toBeInTheDocument();
  });

  it('shows a retryable error when registered projects cannot be loaded', async () => {
    registeredProjectsRequestError = new Error('Project registry unavailable');
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load projects');
    expect(screen.queryByRole('heading', { name: 'Unknown project' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('activity-feed')).not.toBeInTheDocument();

    registeredProjectsRequestError = null;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('stage')).toHaveAttribute('data-deck', 'test-project');
  });

  it('keeps the Stage when the project poll fails after the projects were loaded (PAN-7369)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderCommandDeck({ selectedProject: 'test-project' }, queryClient);
    const stage = await screen.findByTestId('stage');

    registeredProjectsRequestError = new Error('Failed to fetch');
    await act(async () => { await queryClient.refetchQueries({ queryKey: ['command-deck-projects'] }); });
    expect(queryClient.getQueryState(['registered-projects'])?.status).toBe('error');

    // The same element: nothing was unmounted, so tabs and unsaved text are still there.
    expect(screen.getByTestId('stage')).toBe(stage);
    expect(screen.queryByText('Couldn’t load projects')).not.toBeInTheDocument();
  });

  it('still names an unknown project after a failed poll (PAN-7369)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderCommandDeck({ selectedProject: 'missing-project' }, queryClient);
    await screen.findByRole('heading', { name: 'Unknown project' });

    registeredProjectsRequestError = new Error('Failed to fetch');
    await act(async () => { await queryClient.refetchQueries({ queryKey: ['command-deck-projects'] }); });
    expect(queryClient.getQueryState(['registered-projects'])?.status).toBe('error');
    expect(screen.getByRole('heading', { name: 'Unknown project' })).toBeInTheDocument();
  });

  it('treats a malformed registered-project response as a load failure', async () => {
    registeredProjectsResponse = { projects: defaultRegisteredProjects };
    renderCommandDeck({ selectedProject: 'test-project' });

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load projects');
    expect(screen.queryByRole('heading', { name: 'Unknown project' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('stage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('activity-feed')).not.toBeInTheDocument();
  });

  it('navigates from the unknown-project state to a registered project or the deck root', async () => {
    const onSelectProject = vi.fn();
    renderCommandDeck({ selectedProject: 'missing-project', onSelectProject });
    await screen.findByRole('heading', { name: 'Unknown project' });

    fireEvent.click(screen.getByRole('button', { name: 'test-project' }));
    expect(onSelectProject).toHaveBeenCalledWith('test-project');

    fireEvent.click(screen.getByRole('button', { name: 'Back to Command Deck' }));
    expect(onSelectProject).toHaveBeenCalledWith(null);
  });

  it('auto-selects the only project with features when none is selected', async () => {
    const onSelectProject = vi.fn();
    renderCommandDeck({ onSelectProject });

    await waitFor(() => expect(onSelectProject).toHaveBeenCalledWith('test-project'));
  });

  it('does not auto-select a project while a conversation deep-link is pending', async () => {
    // Auto-select goes through onSelectProject's default path, which clears the
    // conversation route — it must yield to a pending /conv deep-link (convId).
    const onSelectProject = vi.fn();
    renderCommandDeck({ convId: '1', onSelectProject });

    // The deep-link effect itself selects the conversation's project with
    // { updateUrl: false }; only the bare auto-select call must be absent.
    await waitFor(() =>
      expect(onSelectProject).toHaveBeenCalledWith(expect.anything(), { updateUrl: false }),
    );
    expect(onSelectProject).not.toHaveBeenCalledWith('test-project');
  });

  it.each(['pending', 'failed'])('opens a direct conversation while the sidebar list is %s', async (state) => {
    const list = deferred<unknown>();
    conversationListOverride = state === 'pending' ? list.promise : Promise.reject(new Error('list unavailable'));
    priorityConversation = {
      id: 2669, name: 'direct-conv', title: 'Direct history', cwd: '/path/to/test-project',
      isFavorite: true, pendingInput: { type: 'question' }, archived: true,
    };
    const onSelectProject = vi.fn();
    renderCommandDeck({ convId: '2669', onSelectProject });
    await waitFor(() => expect(panes('test-project')).toEqual(expect.arrayContaining([
      expect.objectContaining({ paneType: 'agent', conversationId: 'direct-conv' }),
    ])));
    expect(onSelectProject).toHaveBeenCalledWith('test-project', { updateUrl: false });
    expect(fetch).toHaveBeenCalledWith('/api/conversations/2669', expect.anything());
  });

  it('ignores a delayed deep-link result after navigation to a saved Browser pane', async () => {
    const pendingProjects = deferred<unknown>();
    registeredProjectsResponse = pendingProjects.promise;
    const onSelectProject = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderCommandDeck({ selectedProject: 'test-project', convId: '1', onSelectProject }, queryClient);
    await waitFor(() => expect(queryClient.getQueryData(['conversations'])).toBeTruthy());
    usePanesStore.getState().ensureHome('test-project');
    const browser = usePanesStore.getState().addPane('test-project', { paneType: 'browser', label: 'Browser' });
    const path = '/command-deck/test-project';
    window.history.replaceState({ overdeckDeck: { version: 1, deckKey: 'test-project', paneId: browser, path } }, '', path);
    await act(async () => { pendingProjects.resolve(defaultRegisteredProjects); });
    await screen.findByTestId('stage');
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(usePanesStore.getState().activePaneByWorkspace['test-project']).toBe(browser);
    expect(window.location.pathname).toBe(path);
  });

  it('returns the created conversation name and opens its agent pane', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findByTestId('stage');

    let result: unknown;
    await act(async () => {
      result = await latestStageProps.onCreateConversation('claude-code');
    });

    expect(result).toEqual({ name: 'created-conv' });
    expect(panes('test-project')).toEqual(expect.arrayContaining([
      expect.objectContaining({ paneType: 'agent', conversationId: 'created-conv' }),
    ]));
  });

  it('creates with the model set on newConversationDefaults (PAN-5293 F-D12)', async () => {
    useNewConversationDefaults.getState().setModel('m2');
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findByTestId('stage');

    await act(async () => {
      await latestStageProps.onCreateConversation('claude-code');
    });

    const post = vi.mocked(fetch).mock.calls.find(([url, init]) => url === '/api/conversations' && init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ model: 'm2', harness: 'claude-code', projectKey: 'test-project' });
  });

  it("sends Home's first message with the default harness, not as the harness (PAN-6899)", async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findByTestId('stage');

    await act(async () => {
      await latestStageProps.renderHome({}).props.onNewConversation('overdeck', 'Fix the login');
    });

    const posts = vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/conversations' && init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]![1]?.body))).toMatchObject({
      projectKey: 'overdeck', message: 'Fix the login', harness: useNewConversationDefaults.getState().harness,
    });
  });

  it('renders no sticky context checkboxes and no column of its own (PAN-4486, PAN-5293)', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findByTestId('stage');
    expect(screen.queryByRole('checkbox', { name: 'No context' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Skip CLAUDE.md' })).toBeNull();
    // The New conversation split button, its pickers and the heading moved to the left column.
    expect(screen.queryByRole('button', { name: /^New conversation options/ })).toBeNull();
    expect(screen.queryByText('Command Deck')).toBeNull();
    expect(document.querySelector('.resizeHandle')).toBeNull();
    expect(screen.getByTestId('stage').closest('.content')).not.toBeNull();
  });

  it('returns the server error while preserving the existing error signals', async () => {
    conversationCreateResponse = {
      ok: false,
      body: { error: 'Unknown project: overdeck' },
    };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findByTestId('stage');

    let result: unknown;
    await act(async () => {
      result = await latestStageProps.onCreateConversation('claude-code');
    });

    expect(result).toEqual({ error: 'Unknown project: overdeck' });
    expect(toast.error).toHaveBeenCalledWith('Unknown project: overdeck');
    expect(consoleError).toHaveBeenCalledWith(
      '[CommandDeck] Failed to create conversation:',
      expect.objectContaining({ message: 'Unknown project: overdeck' }),
    );
    consoleError.mockRestore();
  });

  it('opens the drawer over the deck when a tree issue is clicked (PAN-8027)', async () => {
    const unregister = registerDrawerHost();
    try {
      renderCommandDeck({ selectedProject: 'test-project' });
      await screen.findAllByTestId('project-node');
      fireEvent.click(screen.getByTestId('conv-test'));
      const before = panes('test-project');

      fireEvent.click(screen.getByTestId('feature-PAN-821'));
      expect(mockOpenIssue).toHaveBeenCalledWith('PAN-821', undefined, undefined, undefined);
      expect(panes('test-project')).toEqual(before);
      expect(useCommandDeckSelection.getState().selectedConversation).toBe('test-conv');
    } finally {
      unregister();
    }
  });

  it('opens an issue tab in the deck with "Full page"', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findAllByTestId('project-node');

    fireEvent.click(screen.getByTestId('full-page-PAN-821'));
    expect(panes('test-project').some(p => p.paneType === 'issue' && p.issueId === 'PAN-821')).toBe(true);
  });

  it('opens the pane of a session when it is selected', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findAllByTestId('project-node');

    fireEvent.click(await screen.findByTestId('session-agent-pan-821'));
    expect(panes('test-project').some(p => p.paneType === 'agent' && p.agentId === 'agent-pan-821')).toBe(true);
  });

  it('opens an agent tab in the deck when a conversation is selected', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findAllByTestId('project-node');

    fireEvent.click(screen.getByTestId('conv-test'));
    expect(panes('test-project').some(p => p.paneType === 'agent' && p.conversationId === 'test-conv')).toBe(true);
  });

  it('re-syncs the /conv URL when an already-selected conversation is clicked again', async () => {
    // Repro: open a conversation (URL → /conv/1), navigate to another page so the
    // URL leaves /conv (convId prop is null) while the deck keeps the conversation
    // selected, then click that same row again. Because `selectedConversation`
    // does not change value, the state→URL sync effect never re-runs — so the
    // click handler itself must drive onConvIdChange or the URL stays on
    // /command-deck/<project>.
    const onConvIdChange = vi.fn();
    renderCommandDeck({ selectedProject: 'test-project', convId: null, onConvIdChange });
    await screen.findAllByTestId('project-node');

    // First click selects + opens the conversation and writes /conv/1. Retry
    // until the conversations query has settled so the id lookup resolves.
    await waitFor(() => {
      fireEvent.click(screen.getByTestId('conv-test'));
      expect(onConvIdChange).toHaveBeenCalledWith('1');
    });

    // The conversation is now selected but convId is still null (URL moved away).
    // Re-clicking the same row must restore /conv/1 even though state is unchanged.
    onConvIdChange.mockClear();
    fireEvent.click(screen.getByTestId('conv-test'));
    await waitFor(() => expect(onConvIdChange).toHaveBeenCalledWith('1'));
  });

  it('records the tree issue as the store selection and clears the conversation (PAN-5293 F-D1)', async () => {
    renderCommandDeck({ selectedProject: 'test-project' });
    await screen.findAllByTestId('project-node');

    fireEvent.click(screen.getByTestId('conv-test'));
    expect(useCommandDeckSelection.getState().selectedConversation).toBe('test-conv');

    fireEvent.click(screen.getByTestId('full-page-PAN-821'));
    expect(useCommandDeckSelection.getState().selectedFeature).toBe('PAN-821');
    expect(useCommandDeckSelection.getState().selectedConversation).toBeNull();
  });

  it('keeps a /conv deep-link selection under StrictMode with a warm cache (PAN-5293 F-D1)', async () => {
    // StrictMode runs the unmount cleanup once between two effect passes. The
    // deep-link effect must still leave the conversation selected.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const warm = renderCommandDeck({ selectedProject: 'test-project', convId: null }, queryClient);
    await screen.findAllByTestId('project-node');
    await waitFor(() => expect(queryClient.getQueryData(['conversations'])).toBeTruthy());
    warm.unmount();
    window.history.replaceState(null, '', '/conv/1');

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TestDeckNavigationProvider><CommandDeck selectedProject="test-project" convId="1" /></TestDeckNavigationProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await screen.findByTestId('stage');
    await waitFor(() => expect(useCommandDeckSelection.getState().selectedConversation).toBe('test-conv'));
    expect(panes('test-project').filter((p) => p.paneType === 'agent' && p.conversationId === 'test-conv')).toHaveLength(1);
  });

  it('replaces a cockpit project alias with the canonical deck key', async () => {
    const onSelectProject = vi.fn();
    const push = vi.spyOn(history, 'pushState');
    renderCommandDeck({ selectedProject: 'test-project', cockpitIssue: { project: 'test-key', issue: 'PAN-821' }, onSelectProject });
    await waitFor(() => expect(location.pathname).toBe('/command-deck/test-project/PAN-821'));
    expect(onSelectProject).toHaveBeenCalledWith('test-project', { updateUrl: false });
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });

  it('keeps a cockpit deep-link selection under StrictMode with a warm cache (PAN-5293 F-D1)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const warm = renderCommandDeck({ selectedProject: 'test-project' }, queryClient);
    await screen.findAllByTestId('project-node');
    await waitFor(() => expect(queryClient.getQueryData(['conversations'])).toBeTruthy());
    warm.unmount();
    window.history.replaceState(null, '', '/command-deck/test-project/PAN-821');

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TestDeckNavigationProvider><CommandDeck selectedProject="test-project" cockpitIssue={{ project: 'test-project', issue: 'PAN-821' }} /></TestDeckNavigationProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await screen.findByTestId('stage');
    await waitFor(() => expect(useCommandDeckSelection.getState().selectedFeature).toBe('PAN-821'));
    expect(panes('test-project').filter((p) => p.paneType === 'issue' && p.issueId === 'PAN-821')).toHaveLength(1);
  });

  it('does not rewrite the URL on remount after a conversation was selected (PAN-5293 F-D1)', async () => {
    // The selection lives in a store that outlives the deck. Without the
    // unmount cleanup, the remounted deck's URL-sync effect (prevSelectedRef
    // starts null) would see the leftover conversation in the cached list and
    // write /conv/1. Both mounts share one QueryClient, as the app does.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onConvIdChange = vi.fn();
    const first = renderCommandDeck({ selectedProject: 'test-project', convId: null, onConvIdChange }, queryClient);
    await screen.findAllByTestId('project-node');
    await waitFor(() => {
      fireEvent.click(screen.getByTestId('conv-test'));
      expect(onConvIdChange).toHaveBeenCalledWith('1');
    });

    first.unmount();
    expect(useCommandDeckSelection.getState().selectedConversation).toBeNull();
    expect(useCommandDeckSelection.getState().selectedFeature).toBeNull();

    onConvIdChange.mockClear();
    renderCommandDeck({ selectedProject: 'test-project', convId: null, onConvIdChange }, queryClient);
    await screen.findAllByTestId('project-node');
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(onConvIdChange).not.toHaveBeenCalled();
  });
});

describe('CommandDeck — /conv deep links in the All projects deck (PAN-5343 H-D12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    latestStageProps = undefined;
    conversationListOverride = undefined;
    priorityConversation = undefined;
    resourceProjectsResponse = undefined;
    registeredProjectsResponse = defaultRegisteredProjects;
    registeredProjectsRequestError = null;
    pipelineMembershipResponse = { ok: true, body: [] };
    useCommandDeckSelection.getState().clearAll();
    useCommandDeckSelection.setState({ selectedConversation: null, selectedFeature: null });
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
    localStorage.clear();
  });

  const panes = (deck: string) => usePanesStore.getState().panesByWorkspace[deck] ?? [];

  it('opens the conversation in the All deck without switching projects', async () => {
    const onSelectProject = vi.fn();
    renderCommandDeck({ selectedProject: '__all-projects__', convId: '1', onSelectProject });

    await waitFor(() => expect(panes('__all-projects__')).toEqual([
      expect.objectContaining({ paneType: 'agent', conversationId: 'test-conv' }),
    ]));
    const pane = panes('__all-projects__')[0]!;
    expect(usePanesStore.getState().activePaneByWorkspace['__all-projects__']).toBe(pane.paneId);
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(panes('test-project')).toEqual([]);
    expect(latestStageProps?.deckKey).toBe('__all-projects__');
    expect(latestStageProps?.terminalCwd).toBeUndefined();
  });

  it('applies ?view=terminal to the shown pane', async () => {
    renderCommandDeck({ selectedProject: '__all-projects__', convId: '1', conversationViewMode: 'terminal' });
    await waitFor(() => expect(panes('__all-projects__')).toEqual([
      expect.objectContaining({ conversationId: 'test-conv', viewMode: 'terminal' }),
    ]));
  });

  it('still switches to the conversation\'s project from a project deck', async () => {
    const onSelectProject = vi.fn();
    renderCommandDeck({ selectedProject: 'Other Project', convId: '1', onSelectProject });
    await waitFor(() => expect(onSelectProject).toHaveBeenCalledWith('test-project', { updateUrl: false }));
    expect(panes('__all-projects__')).toEqual([]);
  });
});

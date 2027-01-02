import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DialogProvider } from './components/DialogProvider';
import App, {
  buildConversationUrl,
  getCommandDeckProjectRouteFromPath,
  getConversationRouteState,
  getConversationViewModeFromSearch,
  getConvIdFromPath,
  getSessionKeyFromSearch,
  parseConversationViewModes,
  serializeConversationViewModes,
} from './App';
import { usePanesStore } from './lib/panesStore';
import { readDeckHistoryEntry } from './lib/deckHistory';
import type { ConversationPaletteOpenRequest } from './components/CommandPalette';
import { useDashboardStore } from './lib/store';
import { useConnectionState } from './lib/connectionState';
import { MissingTrackerKeysBanner } from './App/AppHealthHosts';
import { takeJiraSetup } from './lib/jiraSetup';

const {
  mockDashboardState,
  mockOpenIssue,
  mockOpenIssueFromRoute,
  mockRefreshDashboardState,
  mockToastError,
  mockToastInfo,
  mockToastSuccess,
} = vi.hoisted(() => {
  const mockOpenIssue = vi.fn();
  const mockOpenIssueFromRoute = vi.fn();

  return {
    mockOpenIssue,
    mockOpenIssueFromRoute,
    mockDashboardState: {
      agents: [],
      agentsById: {},
      backendPanesById: {},
      derivedIssueStateByIssueId: {},
      issuesRaw: [{ identifier: 'PAN-123', url: 'https://example.com/issues/PAN-123' }],
      dashboardLifecycle: { active: false },
      channelPermissionRequestsById: {},
      agentsWithPendingAskUserQuestion: [],
      agentsWithPendingProposedPlan: [],
      drawer: { issueId: null, tab: 'overview' },
      tasksViewerIssueId: null,
      prdViewerIssueId: null,
      xbriefViewerIssueId: null,
      closeTasksViewer: vi.fn(),
      closePrdViewer: vi.fn(),
      closeXbriefViewer: vi.fn(),
      openIssue: mockOpenIssue,
      openIssueFromRoute: mockOpenIssueFromRoute,
      syncDrawerFromUrl: vi.fn(),
    },
    mockRefreshDashboardState: vi.fn().mockResolvedValue(undefined),
    mockToastError: vi.fn(),
    mockToastInfo: vi.fn(),
    mockToastSuccess: vi.fn(),
  };
})

vi.mock('./components/KanbanBoard', () => ({
  KanbanBoard: ({ onSelectIssue }: { onSelectIssue?: (issueId: string | null) => void }) => (
    <button onClick={() => onSelectIssue?.('PAN-123')}>Open issue</button>
  ),
}));
vi.mock('./components/Agents/FleetAgentsView', () => ({ FleetAgentsView: () => <div data-testid="agents-page" /> }));
vi.mock('./components/HealthDashboard', () => ({ HealthDashboard: () => null }));
vi.mock('./components/SkillsList', () => ({ SkillsList: () => null }));
vi.mock('./components/ActivityPanel', () => ({
  ActivityPanel: ({ selectedProjectKey }: { selectedProjectKey?: string | null }) => (
    <div data-testid="activity-panel">{selectedProjectKey ?? ''}</div>
  ),
}));
vi.mock('./components/ChannelPermissionDialog', () => ({
  ChannelPermissionDialog: ({ request, isOpen, onAllow, onDeny }: {
    request: { requestId: string; toolName: string } | null;
    isOpen: boolean;
    onAllow: () => void;
    onDeny: () => void;
  }) => isOpen && request ? (
    <div>
      <div data-testid="channel-permission-request">{request.requestId}:{request.toolName}</div>
      <button onClick={onAllow}>Allow channel permission</button>
      <button onClick={onDeny}>Deny channel permission</button>
    </div>
  ) : null,
}));
vi.mock('./components/EventRouter', () => ({ EventRouter: () => null }));
vi.mock('./components/MetricsSummaryRow', () => ({ MetricsSummaryRow: () => null }));
vi.mock('./components/MetricsPage', () => ({ MetricsPage: () => <div data-testid="analytics-page" /> }));
vi.mock('./components/Settings/SettingsPage', () => ({ SettingsPage: () => null }));
vi.mock('./components/sessionFeed/SessionFeedSidebar', () => ({
  SessionFeedSidebar: ({ onClose }: { onClose: () => void }) => (
    <aside data-testid="session-feed-sidebar">
      <button onClick={onClose}>Close activity feed</button>
    </aside>
  ),
}));
vi.mock('./components/frame/deck/useProjectScope', () => ({
  useProjectScope: () => ({ projectIssueIds: [], projectConvIdSet: new Set<number>() }),
}));
vi.mock('./components/CommandPalette', () => ({
  CommandPalette: ({ isOpen, onNavigate, onOpenConversationHit }: { isOpen: boolean; onNavigate: (tab: string, id: string) => void; onOpenConversationHit: (hit: ConversationPaletteOpenRequest) => void }) => (isOpen ? <div data-testid="command-palette">
    <button onClick={() => onNavigate('issues', 'PAN-123')}>Search result</button>
    <button onClick={() => onOpenConversationHit({ sessionId: 'palette-A', conversationId: 'palette-A', projectId: '', projectKey: 'alpha', byteOffset: null, label: 'A' })}>Open palette A</button>
    <button onClick={() => onOpenConversationHit({ sessionId: 'rollout-x', conversationId: 'rollout-x', projectId: '', projectKey: 'alpha', byteOffset: null, label: 'X', unregisteredSession: { harness: 'codex' } })}>Open palette session</button>
  </div> : null),
}));
vi.mock('./components/ResourcesPanel', () => ({ ResourcesPanel: () => null }));
vi.mock('./components/GodView', () => ({ GodViewPage: () => <div data-testid="god-view-page" /> }));
vi.mock('./components/context/ContextPage', () => ({ ContextPage: () => <div data-testid="context-page" /> }));
// PAN-5293: the left column opens things through the deck navigation door.
vi.mock('./components/frame/LeftColumn', async () => {
  const { useDeckNavigation } = await vi.importActual<typeof import('./components/frame/deck/deckNavigation')>('./components/frame/deck/deckNavigation');
  return {
    LeftColumn: () => {
      const navigation = useDeckNavigation();
      return (
        <button onClick={() => navigation.openInDeck({ projectKey: 'overdeck', conversationRouteKey: '42' })}>
          Left column conversation
        </button>
      );
    },
  };
});
vi.mock('./components/BootstrapGate', () => ({ BootstrapGate: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('./components/skeletons/KanbanSkeleton', () => ({ KanbanSkeleton: () => null }));
vi.mock('./components/skeletons/AgentsSkeleton', () => ({ AgentsSkeleton: () => null }));
vi.mock('./components/skeletons/GodViewSkeleton', () => ({ GodViewSkeleton: () => null }));
vi.mock('./components/skeletons/PipelineSkeleton', () => ({ PipelineSkeleton: () => null }));
vi.mock('./components/StandaloneTerminal', () => ({ StandaloneTerminal: () => null }));
vi.mock('./hooks/useCodexAutoRetry', () => ({ useCodexAutoRetry: () => null }));
vi.mock('./components/SystemHealthPill', () => ({ SystemHealthPill: () => null, HealthSection: () => null }));
vi.mock('./App/topbar/AgentsMenu', () => ({ AgentsMenu: () => null }));
vi.mock('./components/flywheel/NeedsYouIndicator', () => ({ NeedsYouIndicator: () => null }));
// PAN-6404: the pane-window inbox reads the needs-you list (decisions, flywheel, pending input); it has its own tests.
vi.mock('./components/Stage/paneWindows/PaneWindowInbox', () => ({ PaneWindowInbox: () => null }));
// PAN-5609: its hook binds directly to useDashboardStore.subscribe, which this
// file's store mock does not implement — irrelevant to routing, so mock it out
// like the other topbar chips above.
vi.mock('./components/conversation-search-indexing/ConversationSearchIndexingIndicator', () => ({ ConversationSearchIndexingIndicator: () => null }));
// lucide-react icons are lightweight SVG components that render fine in jsdom,
// so we don't mock them — the enumerated mock used to drift every time the app
// bar gained an icon (PAN-1593 added Search/Snowflake/SlidersHorizontal).
vi.mock('./components/upgrade-announcement/UpgradeAnnouncement', () => ({ UpgradeAnnouncement: () => null }));
vi.mock('sonner', () => ({
  Toaster: () => null,
  toast: {
    error: mockToastError,
    info: mockToastInfo,
    success: mockToastSuccess,
  },
}));
vi.mock('./lib/store', () => ({
  useDashboardStore: Object.assign(
    vi.fn((selector?: unknown) => {
      if (typeof selector === 'function') {
        return selector(mockDashboardState);
      }
      return [];
    }),
    { setState: vi.fn(), getState: () => mockDashboardState },
  ),
  selectAgents: (state: { agents: unknown[] }) => state.agents,
  selectChannelPermissionRequests: (state: { channelPermissionRequestsById?: Record<string, unknown> }) =>
    Object.values(state.channelPermissionRequestsById ?? {}),
  selectPendingInputSubjects: () => [],
  selectIssues: (state: { issuesRaw: unknown[] }) => state.issuesRaw,
  selectDashboardLifecycle: (state: { dashboardLifecycle: { active: boolean } }) => state.dashboardLifecycle,
  selectPendingInputSubjects: () => [],
  selectAgentsWithPendingAskUserQuestion: (state: { agentsWithPendingAskUserQuestion?: unknown[] }) =>
    state.agentsWithPendingAskUserQuestion ?? [],
  selectAgentsWithPendingProposedPlan: (state: { agentsById?: Record<string, unknown> }) =>
    Object.values(state.agentsById ?? {}).filter((a) => (a as { pendingProposedPlan?: unknown }).pendingProposedPlan != null),
  selectPendingInputSubjects: () => [],
  selectMemoryObservations: () => () => [],
  selectRestartGate: (state: { restartGate?: unknown }) => state.restartGate ?? null,
  selectGitHubQuota: (state: { githubQuota?: unknown }) => state.githubQuota ?? null,
}));
vi.mock('./lib/refresh-dashboard-state', () => ({
  refreshDashboardState: mockRefreshDashboardState,
}));
vi.mock('./components/CommandDeck', () => ({
  CommandDeck: ({ conversationViewMode, onConversationViewModeChange, selectedProject, onSelectProject, convId }: {
    conversationViewMode?: 'conversation' | 'terminal';
    onConversationViewModeChange?: (mode: 'conversation' | 'terminal') => void;
    selectedProject?: string | null;
    onSelectProject?: (project: string | null) => void;
    convId?: string | null;
  }) => (
    <div>
      <div data-testid="view-mode">{conversationViewMode}</div>
      <div data-testid="selected-project">{selectedProject ?? ''}</div>
      <div data-testid="conv-id">{convId ?? ''}</div>
      <button onClick={() => onConversationViewModeChange?.('terminal')}>Terminal</button>
      <button onClick={() => onConversationViewModeChange?.('conversation')}>Conversation</button>
      <button onClick={() => onSelectProject?.('overdeck')}>Select overdeck</button>
    </div>
  ),
}));
// PAN-6510: WorkView counts the Needs-you items its filter hides; the store mock has no plan usage.
vi.mock('./lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/selectors/needsYou')>()),
  useNeedsYouItems: () => [],
}));
vi.mock('./components/Pipeline/PipelineView', () => ({
  PipelineView: () => <div data-testid="pipeline-view" />,
}));
vi.mock('./pages/HomePage', () => ({
  HomePage: () => <div data-testid="home-page" />,
}));
vi.mock('./components/drawer/IssueDrawer', () => ({
  IssueDrawer: () => null,
}));

function renderApp() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <App />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockDashboardState.agents = []
  mockDashboardState.agentsById = {}
  mockDashboardState.issuesRaw = [{ identifier: 'PAN-123', url: 'https://example.com/issues/PAN-123' }]
  mockDashboardState.dashboardLifecycle = { active: false }
  mockDashboardState.channelPermissionRequestsById = {}
  mockDashboardState.agentsWithPendingAskUserQuestion = []
  mockDashboardState.agentsWithPendingProposedPlan = []
  mockDashboardState.drawer = { issueId: null, tab: 'overview' }
  mockDashboardState.tasksViewerIssueId = null
  mockDashboardState.prdViewerIssueId = null
  mockDashboardState.xbriefViewerIssueId = null
  mockDashboardState.openIssue = mockOpenIssue
  mockDashboardState.openIssueFromRoute = mockOpenIssueFromRoute
  mockDashboardState.syncDrawerFromUrl.mockClear()
  mockOpenIssue.mockClear()
  mockOpenIssueFromRoute.mockClear()
  mockRefreshDashboardState.mockClear()
  mockToastError.mockClear()
  mockToastInfo.mockClear()
  mockToastSuccess.mockClear()
  useDashboardStore.setState.mockClear()
  window.localStorage.removeItem('overdeck.ui.sessionFeedSidebarOpen')
  window.localStorage.removeItem('overdeck:last-tab')
  window.localStorage.removeItem('overdeck.ui.lastProjectKey')
})

describe('conversation route helpers', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('parses terminal view from the URL search string', () => {
    expect(getConversationViewModeFromSearch('?view=terminal')).toBe('terminal');
    expect(getConversationViewModeFromSearch('?view=garbage')).toBe('conversation');
    expect(getConversationViewModeFromSearch('')).toBe('conversation');
  });

  it('extracts conversation route keys from conversation paths only', () => {
    expect(getConvIdFromPath('/conv/123')).toBe('123');
    expect(getConvIdFromPath('/conv/20260523-1234')).toBe('20260523-1234');
    expect(getConvIdFromPath('/command-deck')).toBeNull();
  });

  it('extracts sessions page selection keys from search params', () => {
    expect(getSessionKeyFromSearch('?session=discovered:4123')).toBe('discovered:4123');
    expect(getSessionKeyFromSearch('?session=managed-archived:87')).toBe('managed-archived:87');
    expect(getSessionKeyFromSearch('?session=managed-archived:not-a-number')).toBeNull();
    expect(getSessionKeyFromSearch('?session=other:87')).toBeNull();
  });

  it('extracts command deck project routes without swallowing issue cockpit routes', () => {
    expect(getCommandDeckProjectRouteFromPath('/command-deck/overdeck')).toBe('overdeck');
    expect(getCommandDeckProjectRouteFromPath('/command-deck/overdeck%20cli')).toBe('overdeck cli');
    expect(getCommandDeckProjectRouteFromPath('/command-deck/overdeck/PAN-1')).toBeNull();
    expect(getCommandDeckProjectRouteFromPath('/command-deck')).toBeNull();
  });

  it('serializes and parses per-conversation terminal view memory', () => {
    expect(serializeConversationViewModes({ '161': 'terminal', '200': 'conversation', '99': 'terminal' }))
      .toBe('99:terminal,161:terminal');
    expect(parseConversationViewModes('?views=99:terminal,161:terminal')).toEqual({
      '99': 'terminal',
      '161': 'terminal',
    });
  });

  it('builds per-conversation URLs with remembered view state', () => {
    expect(buildConversationUrl('123', 'terminal')).toBe('/conv/123?view=terminal&views=123%3Aterminal');
    expect(buildConversationUrl('123', 'conversation', { '123': 'terminal', '161': 'terminal' }))
      .toBe('/conv/123?views=161%3Aterminal');
    expect(buildConversationUrl(null, 'terminal')).toBe('/command-deck');
  });

  it('reads combined conversation route state from the current URL', () => {
    window.history.replaceState(null, '', '/conv/55?view=terminal&views=55:terminal,161:terminal');
    expect(getConversationRouteState()).toEqual({
      tab: 'command-deck',
      convId: '55',
      viewMode: 'terminal',
      viewModes: {
        '55': 'terminal',
        '161': 'terminal',
      },
    });
  });

  it('maps the Order Book and restored Flywheel URLs to their tabs (PAN-3964)', () => {
    window.history.replaceState(null, '', '/backlog/orders');
    expect(getConversationRouteState()).toMatchObject({ tab: 'orders', convId: null });
    // PAN-8038: the old address still names the tab before it is rewritten.
    window.history.replaceState(null, '', '/orders');
    expect(getConversationRouteState()).toMatchObject({ tab: 'orders', convId: null });

    window.history.replaceState(null, '', '/flywheel');
    expect(getConversationRouteState()).toMatchObject({ tab: 'flywheel', convId: null });
  });

  it('resolves Home as the default route, Pipeline as /pipeline, Board as /board, and Context as /context', () => {
    window.history.replaceState(null, '', '/');
    expect(getConversationRouteState().tab).toBe('home');

    window.history.replaceState(null, '', '/pipeline');
    expect(getConversationRouteState().tab).toBe('pipeline');

    window.history.replaceState(null, '', '/board');
    expect(getConversationRouteState().tab).toBe('kanban');

    window.history.replaceState(null, '', '/context');
    expect(getConversationRouteState().tab).toBe('context');

    window.history.replaceState(null, '', '/unknown');
    expect(getConversationRouteState().tab).toBe('home');
  });

});

describe('Jira sites in the tracker banner (PAN-6924)', () => {
  const BAD = 'https://bad.atlassian.net';
  const GOOD = 'https://good.atlassian.net';
  const jira = (state: string, site: string | null = BAD, repair: string | null = null) => ({ site, address: site && `${site}/jira`, state, message: `the ${state} message`, repair });
  const tab = { closed: false, opener: {}, location: { href: '' }, close: vi.fn() };
  let configured: unknown[] = [];
  let others: unknown[] = [];
  const onOpenSettings = vi.fn();

  beforeEach(() => {
    others = [];
    sessionStorage.clear();
    onOpenSettings.mockClear();
    takeJiraSetup();
    vi.stubGlobal('open', vi.fn(() => tab));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ primary: 'linear', configured }), { status: 200 })));
  });

  function renderBanner(...sites: unknown[]): QueryClient {
    configured = [{ type: 'jira', name: 'Jira', hasKey: false, envVar: 'JIRA_API_TOKEN', isPrimary: false, jiraSites: sites }, ...others];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MissingTrackerKeysBanner onOpenSettings={onOpenSettings} /></QueryClientProvider>);
    return client;
  }

  it('names only the failing site and closes when the site is connected again', async () => {
    const client = renderBanner(jira('needs_reconnect', BAD, 'sign_in'), jira('connected', GOOD));
    expect(await screen.findByText('bad.atlassian.net:')).toBeInTheDocument();
    expect(screen.queryByText(/good\.atlassian\.net/)).toBeNull();
    expect(screen.queryByText(/JIRA_API_TOKEN/)).toBeNull();

    configured = [{ type: 'jira', name: 'Jira', hasKey: true, envVar: 'JIRA_API_TOKEN', isPrimary: false, jiraSites: [jira('connected'), jira('connected', GOOD)] }];
    await act(() => client.refetchQueries({ queryKey: ['tracker-status'] }));
    await waitFor(() => expect(screen.queryByText('bad.atlassian.net:')).toBeNull());
  });

  it.each([
    ['missing', 'sign_in', 'Connect Jira'],
    ['needs_reconnect', 'sign_in', 'Reconnect Jira'],
    ['disconnected', 'sign_in', 'Reconnect Jira'],
    ['missing', 'token', 'Add an API token'],
    ['needs_reconnect', 'token', 'Add an API token'],
    ['signed_out', 'account', 'Sign in'],
  ])('leads from %s with repair %s to the Jira box by %s (PAN-8217)', async (state, repair, label) => {
    // The tab must exist before the page changes: a browser opens it only inside the click.
    onOpenSettings.mockImplementationOnce(() => expect(window.open).toHaveBeenCalledTimes(repair === 'sign_in' ? 1 : 0));
    renderBanner(jira(state, BAD, repair));
    fireEvent.click(await screen.findByRole('button', { name: label }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(window.open).toHaveBeenCalledTimes(repair === 'sign_in' ? 1 : 0);
    expect(sessionStorage.getItem('overdeck.settingsSection')).toBe('tracker-keys-connect-jira');
    const request = takeJiraSetup();
    expect(request).toMatchObject({ step: repair, site: `${BAD}/jira` });
    expect(request?.tab === null).toBe(repair !== 'sign_in');
    expect(takeJiraSetup()).toBeNull();
  });

  it('explains what no button can help with, in the words of the server where it knows more', async () => {
    renderBanner(jira('no_permission'), jira('unavailable', GOOD), jira('missing', 'https://off.atlassian.net', 'token'));
    expect(await screen.findByText(/no permission here\. Ask a Jira administrator/)).toBeInTheDocument();
    expect(screen.getByText(/the unavailable message\./)).toBeInTheDocument();
    expect(screen.getByText(/the missing message\./)).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Add an API token', '✕']);
  });

  it('calls projects without a site Jira', async () => {
    renderBanner(jira('missing', null, 'token'));
    expect(await screen.findByText('Jira:')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add an API token' }));
    expect(takeJiraSetup()).toEqual({ step: 'token', site: null, tab: null });
  });

  it('gives each other tracker without a key its own button, and names no variable', async () => {
    others = [['linear', 'Linear'], ['github', 'GitHub'], ['gitlab', 'GitLab'], ['rally', 'Rally']]
      .map(([type, name]) => ({ type, name, hasKey: false, envVar: `${name}_VARIABLE`, isPrimary: type === 'linear' }));
    renderBanner(jira('token'));
    for (const [index, type] of ['linear', 'github', 'gitlab', 'rally'].entries()) {
      const button = (await screen.findAllByRole('button', { name: 'Add the key' }))[index]!;
      expect(button.parentElement).toHaveTextContent(`${(others[index] as { name: string }).name} has no API key. Add the key`);
      fireEvent.click(button);
      expect(sessionStorage.getItem('overdeck.settingsSection')).toBe(`tracker-keys-${type}`);
    }
    expect(onOpenSettings).toHaveBeenCalledTimes(4);
    expect(screen.queryByText(/_VARIABLE/)).toBeNull();
  });
});

describe('App conversation view routing', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/conv/77');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }));
  });

  it('defaults missing view state to conversation mode', async () => {
    renderApp();
    expect(await screen.findByTestId('view-mode')).toHaveTextContent('conversation');
  });

  it('reopens an inactive terminal pane from the palette with one conversation visit', async () => {
    const store = usePanesStore.getState();
    store.ensureHome('alpha');
    const home = usePanesStore.getState().panesByWorkspace.alpha.find(pane => pane.paneType === 'home')!;
    const a = store.addPane('alpha', { paneType: 'agent', conversationId: 'palette-A', label: 'A', viewMode: 'terminal' });
    store.setActivePane('alpha', home.paneId);
    history.replaceState(null, '', '/command-deck/alpha');
    renderApp();
    const before = { path: location.pathname, state: history.state };
    const push = vi.spyOn(history, 'pushState');
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(await screen.findByText('Open palette A'));
    await waitFor(() => expect(location.pathname).toBe('/conv/palette-A'));
    expect(push).toHaveBeenCalledTimes(1);
    expect(readDeckHistoryEntry()).toMatchObject({ paneId: a, viewMode: 'conversation' });
    act(() => {
      history.replaceState(before.state, '', before.path);
      window.dispatchEvent(new PopStateEvent('popstate', { state: before.state }));
    });
    expect(usePanesStore.getState().activePaneByWorkspace.alpha).toBe(home.paneId);
    push.mockRestore();
  });

  it('marks the pane of a hit that no conversation row owns, so a reload can show it (PAN-2649)', async () => {
    usePanesStore.getState().ensureHome('alpha');
    history.replaceState(null, '', '/command-deck/alpha');
    renderApp();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(await screen.findByText('Open palette session'));
    await waitFor(() => expect(usePanesStore.getState().panesByWorkspace.alpha)
      .toContainEqual(expect.objectContaining({ conversationId: 'rollout-x', unregisteredSession: { harness: 'codex' } })));
  });

  it('restores terminal view from the URL on initial render', async () => {
    window.history.replaceState(null, '', '/conv/77?view=terminal');
    renderApp();
    expect(await screen.findByTestId('view-mode')).toHaveTextContent('terminal');
  });

  it('does not strip terminal view from a direct deep link on initial render', async () => {
    window.history.replaceState(null, '', '/conv/77?view=terminal');
    renderApp();
    expect(window.location.pathname).toBe('/conv/77');
    expect(window.location.search).toBe('?view=terminal');
    expect(await screen.findByTestId('view-mode')).toHaveTextContent('terminal');
  });

  it('updates the current conversation URL when the view mode changes', async () => {
    renderApp();
    fireEvent.click(await screen.findByText('Terminal'));
    expect(window.location.pathname).toBe('/conv/77');
    expect(window.location.search).toBe('?view=terminal&views=77%3Aterminal');

    fireEvent.click(screen.getByText('Conversation'));
    expect(window.location.pathname).toBe('/conv/77');
    expect(window.location.search).toBe('');
  });

  it('restores a remembered terminal view when returning to a conversation', async () => {
    window.history.replaceState(null, '', '/conv/161?views=77:terminal,161:terminal');
    renderApp();

    expect(await screen.findByTestId('view-mode')).toHaveTextContent('terminal');
    expect(window.location.search).toBe('?views=77:terminal,161:terminal');
  });
});

describe('App primary routing', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }));
  });

  it('renders HomePage at /', () => {
    window.history.replaceState(null, '', '/');
    renderApp();
    expect(screen.getByTestId('home-page')).toBeInTheDocument();
  });

  // PAN-8315: the server wrote the attribute for the first paint; the test's fetch names no view.
  it('holds the frame back while Home is simple, and only there', async () => {
    document.documentElement.dataset.homeView = 'simple';
    window.localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'true');
    try {
      window.history.replaceState(null, '', '/');
      const home = renderApp();
      expect(screen.getByTestId('home-page')).toBeInTheDocument();
      expect(screen.queryByTestId('topbar')).toBeNull();
      expect(screen.queryByText('Left column conversation')).toBeNull();
      expect(screen.queryByTestId('session-feed-sidebar')).toBeNull();
      fireEvent.keyDown(document.body, { key: 'k', code: 'KeyK', ctrlKey: true });
      expect(screen.queryByTestId('command-palette')).toBeNull();
      home.unmount();

      window.history.replaceState(null, '', '/pipeline');
      renderApp();
      expect(await screen.findByTestId('pipeline-view')).toBeInTheDocument();
      expect(screen.getByTestId('topbar')).toBeInTheDocument();
    } finally {
      delete document.documentElement.dataset.homeView;
    }
  });

  it('renders PipelineView at /pipeline', async () => {
    window.history.replaceState(null, '', '/pipeline');
    renderApp();
    expect(await screen.findByTestId('pipeline-view')).toBeInTheDocument();
  });

  it('restores the selected project from a command deck project URL', async () => {
    window.history.replaceState(null, '', '/command-deck/overdeck');
    renderApp();
    expect(await screen.findByTestId('selected-project')).toHaveTextContent('overdeck');
  });

  it('keeps route views mounted and visible while the server is unreachable', async () => {
    window.history.replaceState(null, '', '/command-deck/overdeck');
    renderApp();
    expect(await screen.findByTestId('selected-project')).toHaveTextContent('overdeck');

    act(() => {
      useConnectionState.setState({ hasSnapshot: true, serverReachable: false });
    });

    // Degraded mode never hides or unmounts the route view (PAN-4279).
    expect(screen.getByTestId('selected-project')).toBeVisible();
    expect(screen.getByTestId('selected-project')).toHaveTextContent('overdeck');
    expect(document.querySelector('[data-component="first-load-screen"]')).toBeNull();

    act(() => {
      useConnectionState.setState({ serverReachable: true });
    });
    expect(screen.getByTestId('selected-project')).toHaveTextContent('overdeck');
  });

  it('updates the URL when a command deck project is selected', async () => {
    window.history.replaceState(null, '', '/command-deck');
    renderApp();

    fireEvent.click(await screen.findByText('Select overdeck'));

    expect(window.location.pathname).toBe('/command-deck/overdeck');
    expect(screen.getByTestId('selected-project')).toHaveTextContent('overdeck');
  });

  it('the top-bar brand navigates Home (PAN-5293 F-D14)', () => {
    window.history.replaceState(null, '', '/pipeline');
    renderApp();
    fireEvent.click(screen.getByTestId('topbar-brand'));
    expect(window.location.pathname).toBe('/');
    expect(screen.getByTestId('home-page')).toBeInTheDocument();
  });

  it('opens a left-column conversation in the deck from another route (PAN-5293 FR-3)', async () => {
    window.history.replaceState(null, '', '/flywheel');
    renderApp();
    expect(screen.queryByTestId('conv-id')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Left column conversation'));

    expect(window.location.pathname).toBe('/conv/42');
    expect((await screen.findByTestId('conv-id')).textContent).toBe('42');
    expect(screen.getByTestId('selected-project')).toHaveTextContent('overdeck');
  });

  it('clears a stale conversation route when a command deck project is selected', async () => {
    // Regression: with a conversation route lingering in App state, remounting
    // CommandDeck re-applied it (its applied-marker ref dies with the component)
    // and flipped the deck back to the old conversation's project while the URL
    // kept the newly picked one.
    window.history.replaceState(null, '', '/conv/55');
    renderApp();
    expect((await screen.findByTestId('conv-id')).textContent).toBe('55');

    fireEvent.click(screen.getByText('Select overdeck'));

    expect(window.location.pathname).toBe('/command-deck/overdeck');
    expect(screen.getByTestId('selected-project')).toHaveTextContent('overdeck');
    expect(screen.getByTestId('conv-id').textContent).toBe('');
  });

  it('marks the parent surface when the drawer is open', () => {
    mockDashboardState.drawer = { issueId: 'PAN-123', tab: 'overview' };
    window.history.replaceState(null, '', '/');
    renderApp();
    expect(screen.getByRole('main')).toHaveAttribute('data-drawer-open', 'true');
  });

  it('renders Board at /board', async () => {
    window.history.replaceState(null, '', '/board');
    renderApp();
    expect(await screen.findByText('Open issue')).toBeInTheDocument();
  });

  it('renders ContextPage at /context', async () => {
    window.history.replaceState(null, '', '/context');
    renderApp();
    expect(await screen.findByTestId('context-page')).toBeInTheDocument();
  });

  describe('the address of an issue (PAN-8027)', () => {
    const PROJECTS = [{ key: 'od', name: 'overdeck', path: '/p', issuePrefixes: ['PAN'] }];
    /** Answers the project list only when the returned function is called. */
    function holdProjects() {
      let answer = () => {};
      const held = new Promise<void>((resolve) => { answer = resolve; });
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/registered-projects') { await held; return new Response(JSON.stringify(PROJECTS), { status: 200 }); }
        if (url === '/api/tracker-status') return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
        return new Response(JSON.stringify([]), { status: 200 });
      }));
      return () => act(async () => { answer(); await held; });
    }
    const address = () => window.location.pathname + window.location.search;
    beforeEach(() => usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} }));

    it('opens the project tab when the project list arrives after the first render, and adds no history entry', async () => {
      const answer = holdProjects();
      window.history.replaceState(null, '', '/issues/PAN-1234');
      const push = vi.spyOn(window.history, 'pushState');
      renderApp();
      await act(async () => {});
      expect(address()).toBe('/issues/PAN-1234');
      expect(mockOpenIssueFromRoute).not.toHaveBeenCalled();

      await answer();
      await waitFor(() => expect(address()).toBe('/command-deck/overdeck/PAN-1234'));
      expect(await screen.findByTestId('selected-project')).toHaveTextContent('overdeck');
      expect(readDeckHistoryEntry()).toMatchObject({ deckKey: 'overdeck' });
      expect(push).not.toHaveBeenCalled();
      expect(mockOpenIssueFromRoute).not.toHaveBeenCalled();
      push.mockRestore();
    });

    it('shows only the line at the first render, and opens the drawer once when the list never answers (PAN-8168)', async () => {
      holdProjects();
      const line = () => screen.queryByText('Opening PAN-1234…');
      vi.useFakeTimers();
      try {
        window.history.replaceState(null, '', '/issues/PAN-1234');
        renderApp();
        expect(line()).toHaveAttribute('role', 'status');
        expect(line()).toHaveFocus();
        expect(screen.queryByTestId('pipeline-view')).toBeNull();

        await act(async () => { await vi.advanceTimersByTimeAsync(4_900); });
        expect(mockOpenIssueFromRoute).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        expect(mockOpenIssueFromRoute).toHaveBeenCalledExactlyOnceWith('PAN-1234', '/', '/issues/PAN-1234');
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
        expect(mockOpenIssueFromRoute).toHaveBeenCalledOnce();
        expect(line()).toBeNull();
        expect(screen.getByTestId('home-page')).toBeInTheDocument();
        expect(address()).toBe('/issues/PAN-1234');
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['', '?tab=terminal&agent=agent-pan-1234', '?tab=files'])('opens the full page for the address with "%s", and adds no history entry', async (search) => {
      const answer = holdProjects();
      const push = vi.spyOn(window.history, 'pushState');
      window.history.replaceState(null, '', `/issues/PAN-1234${search}`);
      renderApp();
      await answer();
      await waitFor(() => expect(address()).toBe(`/command-deck/overdeck/PAN-1234${search}`));
      expect(await screen.findByTestId('selected-project')).toHaveTextContent('overdeck');
      expect(push).not.toHaveBeenCalled();
      push.mockRestore();
    });

    it('goes from Home forward to the full page, and back to Home', async () => {
      await holdProjects()();
      const goTo = (path: string) => act(() => {
        window.history.replaceState(null, '', path);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      window.history.replaceState(null, '', '/');
      renderApp();
      expect(await screen.findByTestId('home-page')).toBeInTheDocument();
      goTo('/issues/PAN-1234');
      await waitFor(() => expect(address()).toBe('/command-deck/overdeck/PAN-1234'));
      expect(await screen.findByTestId('selected-project')).toHaveTextContent('overdeck');
      expect(screen.queryByTestId('home-page')).toBeNull();
      goTo('/');
      expect(await screen.findByTestId('home-page')).toBeInTheDocument();
      expect(screen.queryByTestId('selected-project')).toBeNull();
    });

    it('leaves a page alone that the person opened while the list was read', async () => {
      const answer = holdProjects();
      window.history.replaceState(null, '', '/issues/PAN-1234');
      renderApp();
      act(() => {
        window.history.pushState(null, '', '/context');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await answer();
      expect(await screen.findByTestId('context-page')).toBeInTheDocument();
      expect(address()).toBe('/context');
    });

    it.each([[null, 'home-page'], ['pipeline', 'pipeline-view']])('with ?issue= too is a page under an open drawer: the last surface (%s), else Home', async (last, surface) => {
      await holdProjects()();
      if (last) window.localStorage.setItem('overdeck:last-tab', last);
      window.history.replaceState(null, '', '/issues/PAN-999?issue=PAN-999&agent=agent-pan-999');
      renderApp();
      expect(await screen.findByTestId(surface)).toBeInTheDocument();
      expect(address()).toBe('/issues/PAN-999?issue=PAN-999&agent=agent-pan-999');
      expect(mockDashboardState.syncDrawerFromUrl).toHaveBeenCalled();
      expect(mockOpenIssueFromRoute).not.toHaveBeenCalled();
    });
  });

  it.each([[null, '/', 'home-page'], ['pipeline', '/work/list', 'pipeline-view']])('opens the drawer over the last surface (%s), else Home, for an issue without a project, without rewriting the URL', async (last, path, surface) => {
    if (last) window.localStorage.setItem('overdeck:last-tab', last);
    window.history.replaceState(null, '', '/issues/PAN-1234');
    renderApp();

    expect(window.location.pathname).toBe('/issues/PAN-1234');
    expect(window.location.search).toBe('');
    await waitFor(() => expect(mockOpenIssueFromRoute).toHaveBeenCalledWith('PAN-1234', path, '/issues/PAN-1234'));
    expect(await screen.findByTestId(surface)).toBeInTheDocument();
  });

  it('opens a search result in the drawer and stays on the page (PAN-8027)', async () => {
    window.history.replaceState(null, '', '/context');
    renderApp();
    fireEvent.keyDown(window, { key: '/' });
    fireEvent.click(await screen.findByText('Search result'));

    expect(mockOpenIssue).toHaveBeenCalledWith('PAN-123');
    expect(window.location.pathname).toBe('/context');
    expect(screen.getByTestId('context-page')).toBeInTheDocument();
  });

  it('PAN-6444: syncs the drawer from ?issue= on initial load', () => {
    window.history.replaceState(null, '', '/?issue=PAN-1');
    renderApp();

    expect(mockDashboardState.syncDrawerFromUrl).toHaveBeenCalled();
  });

  it('defaults /issues/:id to Home when no last tab is stored', async () => {
    window.history.replaceState(null, '', '/issues/PAN-1234');
    renderApp();

    expect(await screen.findByTestId('home-page')).toBeInTheDocument();
  });

  it('restores the last surface on /issues/:id', async () => {
    window.localStorage.setItem('overdeck:last-tab', 'kanban');
    window.history.replaceState(null, '', '/issues/PAN-1234');
    renderApp();

    expect(await screen.findByText('Open issue')).toBeInTheDocument();
  });

  it('opens the drawer of a ticket of no project over All workspaces after its old workspace address (PAN-8029)', async () => {
    window.localStorage.setItem('overdeck:last-tab', 'workspace');
    window.history.replaceState(null, '', '/issues/ABC-123?tab=repositories');
    renderApp();

    await waitFor(() => expect(mockOpenIssueFromRoute).toHaveBeenCalledWith('ABC-123', '/workspaces', '/issues/ABC-123'));
    expect(window.localStorage.getItem('overdeck:last-tab')).toBe('workspaces');
  });

  it('handles browser back/forward to /issues/:id', async () => {
    window.history.replaceState(null, '', '/pipeline');
    renderApp();
    useDashboardStore.setState.mockClear();

    window.history.pushState(null, '', '/issues/PAN-999');
    window.dispatchEvent(new PopStateEvent('popstate'));

    expect(window.location.pathname).toBe('/issues/PAN-999');
    await waitFor(() => expect(mockOpenIssueFromRoute).toHaveBeenCalledWith('PAN-999', '/work/list', '/issues/PAN-999'));
  });

  // PAN-8474: no setting hides a view, so neither a failed read nor an old value sends anybody to Home.
  describe.each([
    ['the settings request fails', () => Response.json({ error: 'down' }, { status: 500 })],
    ['an old config has experimentalFeatures: false', () => Response.json({ experimental: { experimentalFeatures: false } })],
  ])('when %s', (_case, settings) => {
    it.each([
      ['/agents', 'agents-page'],
      ['/god-view', 'god-view-page'],
      ['/work/analytics?project=a&q=x', 'analytics-page'],
    ])('%s opens its view and not Home', async (path, testId) => {
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
        String(input) === '/api/settings' ? settings() : answer(input, init))));
      window.history.replaceState(null, '', path);
      renderApp();
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
      await act(async () => {});
      expect(screen.queryByTestId('home-page')).not.toBeInTheDocument();
      expect(`${window.location.pathname}${window.location.search}`).toBe(path);
    });
  });
});

describe('App activity feed column (PAN-6612)', () => {
  // The feed starts open where the page keeps 480 px beside the 402 px left side (PAN-7480).
  const windowWidth = window.innerWidth;
  afterEach(() => { window.innerWidth = windowWidth; });
  beforeEach(() => {
    window.innerWidth = 1440;
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }));
  });

  it.each(['/command-deck', '/flywheel', '/work/list', '/god-view'])('shows the History control and feed on %s', (path) => {
    window.history.replaceState(null, '', path);
    renderApp();
    expect(screen.getByRole('button', { name: 'Toggle activity feed' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('right-column')).toBeInTheDocument();
  });

  it('starts closed in drawer mode with no saved preference (PAN-6648)', () => {
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 899px)', media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    }) as unknown as MediaQueryList);
    try {
      renderApp();
      expect(screen.getByRole('button', { name: 'Toggle activity feed' })).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByTestId('right-column')).toBeNull();
      expect(screen.queryByTestId('right-column-overlay')).toBeNull();
      expect(localStorage.getItem('overdeck.ui.sessionFeedSidebarOpen')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('a saved true still opens the drawer below 900 px (PAN-6648)', () => {
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 899px)', media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    }) as unknown as MediaQueryList);
    try {
      localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'true');
      renderApp();
      expect(screen.getByRole('button', { name: 'Toggle activity feed' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('right-column-overlay')).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['true', 'false'])('restores saved %s, then persists toggle and close across remount', (saved) => {
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', saved);
    const first = renderApp();
    expect(!!screen.queryByTestId('right-column')).toBe(saved === 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle activity feed' }));
    expect(localStorage.getItem('overdeck.ui.sessionFeedSidebarOpen')).toBe(String(saved !== 'true'));
    first.unmount();
    const second = renderApp();
    expect(!!screen.queryByTestId('right-column')).toBe(saved !== 'true');
    if (saved === 'true') {
      fireEvent.click(screen.getByRole('button', { name: 'Toggle activity feed' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Close activity feed' }));
    expect(localStorage.getItem('overdeck.ui.sessionFeedSidebarOpen')).toBe('false');
    second.unmount();
  });

  it('toggles with ] outside editing and leaves typed text alone', () => {
    renderApp();
    const toggle = screen.getByRole('button', { name: 'Toggle activity feed' });
    fireEvent.keyDown(document, { key: ']' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const monaco = document.createElement('div');
    monaco.className = 'monaco-editor';
    const terminal = document.createElement('div');
    terminal.className = 'xterm';
    for (const element of [document.createElement('input'), document.createElement('textarea'), editable, monaco, terminal]) {
      document.body.appendChild(element);
      element.focus();
      fireEvent.keyDown(element, { key: ']' });
      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      element.remove();
    }
  });

  it('does not toggle while the palette or search is open', async () => {
    renderApp();
    const toggle = screen.getByRole('button', { name: 'Toggle activity feed' });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(await screen.findByTestId('command-palette')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: ']' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    fireEvent.keyDown(document, { key: '/' });
    fireEvent.keyDown(document, { key: ']' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  it('guards the frame open preference write', () => {
    renderApp();
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
    expect(() => fireEvent.click(screen.getByRole('button', { name: 'Toggle activity feed' }))).not.toThrow();
    expect(screen.queryByTestId('right-column')).toBeNull();
    storage.mockRestore();
  });

  it('reaches the feed through /activity', async () => {
    window.history.replaceState(null, '', '/activity');

    renderApp();

    expect(await screen.findByTestId('activity-panel')).toBeInTheDocument();
  });
});

describe('App remembers the last project (PAN-5335 WI-5)', () => {
  function stubFetch(registeredProjects: Array<{ key: string; name: string; path: string }>) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      }
      if (url === '/api/registered-projects') {
        return new Response(JSON.stringify(registeredProjects), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }));
  }

  it('restores a stored project on a fresh load of /activity', async () => {
    window.localStorage.setItem('overdeck.ui.lastProjectKey', 'overdeck');
    window.history.replaceState(null, '', '/activity');
    stubFetch([{ key: 'overdeck', name: 'overdeck', path: '/p' }]);

    renderApp();

    await waitFor(() => expect(screen.getByTestId('activity-panel')).toHaveTextContent('overdeck'));
  });

  it('drops an unknown stored project once the registered-projects query resolves', async () => {
    window.localStorage.setItem('overdeck.ui.lastProjectKey', 'gone');
    window.history.replaceState(null, '', '/activity');
    stubFetch([{ key: 'overdeck', name: 'overdeck', path: '/p' }]);

    renderApp();

    await waitFor(() => expect(screen.getByTestId('activity-panel')).toHaveTextContent(''));
    expect(window.localStorage.getItem('overdeck.ui.lastProjectKey')).toBeNull();
  });

  it('stores the project key when one is picked through the deck', async () => {
    window.history.replaceState(null, '', '/command-deck');
    stubFetch([]);

    renderApp();
    fireEvent.click(await screen.findByText('Select overdeck'));

    expect(window.localStorage.getItem('overdeck.ui.lastProjectKey')).toBe('overdeck');
  });

  // Review finding (PAN-5335): validation checks the storage-derived key, not
  // whatever is selected when the query resolves — an operator pick made in
  // the meantime must not be clobbered.
  it('keeps an operator pick made before the registered-projects query resolves', async () => {
    window.localStorage.setItem('overdeck.ui.lastProjectKey', 'gone');
    window.history.replaceState(null, '', '/flywheel');
    let resolveRegistered!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      if (url === '/api/tracker-status') return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      if (url === '/api/registered-projects') return new Promise<Response>((resolve) => { resolveRegistered = resolve; });
      return new Response(JSON.stringify([]), { status: 200 });
    }));

    renderApp();
    fireEvent.click(screen.getByText('Left column conversation'));
    expect(await screen.findByTestId('selected-project')).toHaveTextContent('overdeck');

    await act(async () => {
      resolveRegistered(new Response(JSON.stringify([{ key: 'overdeck', name: 'overdeck', path: '/p' }]), { status: 200 }));
    });

    expect(screen.getByTestId('selected-project')).toHaveTextContent('overdeck');
  });

  // Review finding (PAN-5335): a registered-projects query error must not
  // leave the validation pending forever, nor clear a stored selection it
  // never got to check.
  it('leaves a stored selection in place when the registered-projects query errors', async () => {
    window.localStorage.setItem('overdeck.ui.lastProjectKey', 'overdeck');
    window.history.replaceState(null, '', '/activity');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      if (url === '/api/tracker-status') return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      if (url === '/api/registered-projects') return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      return new Response(JSON.stringify([]), { status: 200 });
    }));

    renderApp();

    await waitFor(() => expect(screen.getByTestId('activity-panel')).toHaveTextContent('overdeck'));
    expect(window.localStorage.getItem('overdeck.ui.lastProjectKey')).toBe('overdeck');
  });
});

describe('App kanban issue details', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/board');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }));
  });

  it('opens the issue drawer from kanban selection', async () => {
    renderApp();

    fireEvent.click(await screen.findByText('Open issue'));

    expect(mockOpenIssue).toHaveBeenCalledWith('PAN-123');
  });
});

describe('App channel permission requests', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    mockDashboardState.agents = [{ id: 'agent-987', issueId: 'PAN-987' }]
    mockDashboardState.channelPermissionRequestsById = {
      'perm-123': {
        requestId: 'perm-123',
        agentId: 'agent-987',
        issueId: 'PAN-987',
        toolName: 'Bash',
        description: 'Run npm test',
        inputPreview: '{"command":"npm test"}',
        createdAt: '2026-05-07T18:30:00.000Z',
      },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 })
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 })
      }
      if (url === '/api/agents/agent-987/permissions/perm-123/respond') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }))
  })

  it('submits allow decisions for pending channel permission requests', async () => {
    renderApp()

    expect(screen.getByTestId('channel-permission-request')).toHaveTextContent('perm-123:Bash')
    fireEvent.click(screen.getByText('Allow channel permission'))

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/api/agents/agent-987/permissions/perm-123/respond',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ behavior: 'allow' }),
        }),
      )
    })
    expect(screen.queryByTestId('channel-permission-request')).toBeNull()
    expect(mockRefreshDashboardState).toHaveBeenCalledTimes(1)
    expect(mockToastSuccess).toHaveBeenCalledWith('Allowed agent-987 to continue')
  })

  it('submits deny decisions for pending channel permission requests', async () => {
    renderApp()

    fireEvent.click(screen.getByText('Deny channel permission'))

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/api/agents/agent-987/permissions/perm-123/respond',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ behavior: 'deny' }),
        }),
      )
    })
    expect(mockToastSuccess).toHaveBeenCalledWith('Denied permission request for agent-987')
  })
})

describe('App global lens chord shortcuts', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/version') {
        return new Response(JSON.stringify({ version: '0.5.0' }), { status: 200 });
      }
      if (url === '/api/tracker-status') {
        return new Response(JSON.stringify({ primary: 'github', configured: [] }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }));
  });

  it('navigates to Pipeline with g p', () => {
    renderApp();
    fireEvent.keyDown(document, { key: 'g' });
    fireEvent.keyDown(document, { key: 'p' });
    expect(window.location.pathname).toBe('/work/list');
  });

  // PAN-6510 (D-5): moving between work tabs keeps project, q and the issue drawer.
  it('carries the shared Work parameters from List to Board with g b', () => {
    window.history.replaceState(null, '', '/work/list?project=a&q=x&phase=ship&issue=PAN-1');
    renderApp();
    fireEvent.keyDown(document, { key: 'g' });
    fireEvent.keyDown(document, { key: 'b' });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?project=a&q=x&issue=PAN-1&phase=review');
  });

  it('navigates to Board with g b', () => {
    renderApp();
    fireEvent.keyDown(document, { key: 'g' });
    fireEvent.keyDown(document, { key: 'b' });
    expect(window.location.pathname).toBe('/work/board');
  });

  it('navigates to Agents with g a', () => {
    renderApp();
    fireEvent.keyDown(document, { key: 'g' });
    fireEvent.keyDown(document, { key: 'a' });
    expect(window.location.pathname).toBe('/agents');
  });

  it('navigates to Command Deck with g c', () => {
    renderApp();
    fireEvent.keyDown(document, { key: 'g' });
    fireEvent.keyDown(document, { key: 'c' });
    expect(window.location.pathname).toBe('/command-deck');
  });

  it('does not trigger the chord when focus is inside an input', () => {
    renderApp();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'g' });
    fireEvent.keyDown(input, { key: 'p' });
    expect(window.location.pathname).toBe('/');
    document.body.removeChild(input);
  });

  it('toggles the command palette with Ctrl+K on Linux (PAN-5287)', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    try {
      renderApp();
      expect(screen.queryByTestId('command-palette')).toBeNull();
      fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
      expect(await screen.findByTestId('command-palette')).toBeTruthy();
      fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
      expect(screen.queryByTestId('command-palette')).toBeNull();
    } finally {
      platform.mockRestore();
    }
  });

  it('opens the keyboard shortcuts sheet with ? (PAN-5287)', async () => {
    renderApp();
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    fireEvent.keyDown(document, { key: '?', shiftKey: true });
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy();
  });

  it('leaves ? to God View on the god-view tab (PAN-5287 S-D8)', () => {
    window.history.replaceState(null, '', '/god-view');
    renderApp();
    fireEvent.keyDown(document, { key: '?', shiftKey: true });
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
  });

  it('cancels the chord on an unbound second key', () => {
    renderApp();
    fireEvent.keyDown(document, { key: 'g' });
    fireEvent.keyDown(document, { key: 'q' });
    expect(window.location.pathname).toBe('/');
    fireEvent.keyDown(document, { key: 'p' });
    expect(window.location.pathname).toBe('/');
  });
});

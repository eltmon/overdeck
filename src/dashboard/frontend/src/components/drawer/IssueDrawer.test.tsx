import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WS_METHODS, type DashboardSnapshot } from '@overdeck/contracts';

const wsTransportMock = vi.hoisted(() => ({
  subscribe: vi.fn(() => vi.fn()),
  request: vi.fn(),
  getAvailableEditors: vi.fn(),
  shellOpenInEditor: vi.fn(),
  dashboardMutationJsonHeaders: vi.fn(async () => ({
    'Content-Type': 'application/json',
    'x-overdeck-csrf-token': 'test-csrf',
  })),
}));

vi.mock('../../lib/wsTransport', () => ({
  getTransport: () => wsTransportMock,
  dashboardMutationJsonHeaders: wsTransportMock.dashboardMutationJsonHeaders,
}));

import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { IssueDrawer } from './IssueDrawer';
import { resetDrawerIssueSubscriptionForTest } from './useDrawerData';
import { DENSITY_SECTIONS } from '../issue-view/densitySections';

const issue: Issue = {
  id: 'PAN-1',
  identifier: 'PAN-1',
  title: 'Drawer issue',
  status: 'Todo',
  priority: 3,
  labels: [],
  url: 'https://example.com/PAN-1',
  createdAt: '2026-05-18T00:00:00.000Z',
  updatedAt: '2026-05-18T00:00:00.000Z',
};

type TestBead = {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt?: string;
  closedAt?: string;
  labels?: string[];
  blockedBy?: string[];
};

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/** The sections `/api/command-deck/activity/<issue>` answers: the server's view of the current review run (PAN-5939). */
let activitySections: unknown[] = [];
const activitySection = (type: 'review' | 'reviewer', role: string | undefined, status: 'running' | 'completed') => ({
  type,
  ...(role ? { role } : {}),
  sessionId: role ? `agent-pan-1-review-${role}` : 'agent-pan-1-review',
  model: 'sonnet-5',
  startedAt: '2026-05-18T00:00:00.000Z',
  duration: null,
  status,
});

function mockFetch(workspaceOverride?: Record<string, unknown>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/command-deck/activity/')) return Response.json({ sections: activitySections });
    if (url.includes('/api/issues/') && url.endsWith('/costs')) return Response.json({ sessions: [] });
    const currentIssue = useDashboardStore.getState().issuesRaw.find((candidate) => candidate.identifier === 'PAN-1');
    if (url.endsWith('/artifacts')) return Response.json({ artifacts: [] });
    if (url.endsWith('/plan')) return Response.json(null);
    if (url.includes('/api/backlog/issue-state')) return Response.json({
      issueId: 'PAN-1',
      state: {
        ready: false,
        planned: currentIssue?.hasPlan ?? false,
        parked: false,
        vetoed: false,
        blocksMain: false,
        inPipeline: false,
        released: false,
        objection: false,
        gate: 'auto',
      },
      gate: 'auto',
      planning: 'auto',
      inSequence: false,
    });
    if (url.includes('/planning-state')) return Response.json({
      hasPlan: currentIssue?.hasPlan ?? false,
      hasTasks: currentIssue?.hasTasks ?? false,
      tasksCount: currentIssue?.hasTasks ? 1 : 0,
      planningComplete: currentIssue?.planningComplete ?? currentIssue?.hasPlan ?? false,
    });
    if (url.includes('/api/workspaces/')) return Response.json({
      exists: true,
      issueId: 'PAN-1',
      hasDocker: true,
      path: currentIssue?.workspacePath ?? '/tmp/pan-1',
      ...workspaceOverride,
    });
    if (url.includes('/api/issues/') && url.endsWith('/tasks')) {
      return Response.json({ issueId: 'PAN-1', workspacePath: '/tmp/pan-1', tasks: [] });
    }
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
    if (url === '/api/agent-requests') return Response.json({ requests: [] });
    return Response.json({ success: true });
  });
}

function drawerUi(queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <IssueDrawer />
      </DialogProvider>
    </QueryClientProvider>
  );
}

function renderDrawer(tasks: TestBead[] = []) {
  const queryClient = createQueryClient();
  if (tasks.length > 0) {
    // The tab-band badge reads a live `/api/issues/:id/tasks` query (shared
    // with TasksPanel via the same ['tasks', issueId] key), not an
    // `issue.tasks` store field the server never populates — pre-seed the
    // cache so the badge is correct on the very first synchronous render.
    // TasksPanel's TaskItem reads task.labels unconditionally, so default it
    // for this shared cache entry.
    const fullTasks = tasks.map((task) => ({ labels: [], blockedBy: [], ...task }));
    queryClient.setQueryData(['tasks', 'PAN-1'], { issueId: 'PAN-1', workspacePath: '/tmp/pan-1', tasks: fullTasks });
  }
  return { queryClient, ...render(drawerUi(queryClient)) };
}

function drawerActionBar() {
  return screen.getByTestId('drawer-action-bar');
}

function drawerIssueActionIds() {
  const ids = Array.from(drawerActionBar().querySelectorAll('button[data-testid^="issue-action-"]'))
    .filter((button) => !['issue-action-overflow-button', 'issue-action-explain-toggle'].includes(button.getAttribute('data-testid') ?? ''))
    .filter((button) => !(button as HTMLButtonElement).disabled)
    .map((button) => button.getAttribute('data-testid'));
  // Primaries render in the strip AND in the menu's phase/group sections — the
  // snapshot records each action once.
  return [...new Set(ids)];
}

describe('IssueDrawer', () => {
  beforeEach(() => {
    vi.useRealTimers();
    resetDrawerIssueSubscriptionForTest();
    vi.restoreAllMocks();
    activitySections = [];
    vi.stubGlobal('fetch', mockFetch());
    wsTransportMock.subscribe.mockReset();
    wsTransportMock.subscribe.mockReturnValue(vi.fn());
    wsTransportMock.getAvailableEditors.mockReset();
    wsTransportMock.getAvailableEditors.mockResolvedValue({ editors: [] });
    wsTransportMock.shellOpenInEditor.mockReset();
    wsTransportMock.shellOpenInEditor.mockResolvedValue({ success: true });
    wsTransportMock.request.mockReset();
    wsTransportMock.request.mockImplementation((connect: (client: Record<string, unknown>) => unknown) => connect({
      [WS_METHODS.getAvailableEditors]: wsTransportMock.getAvailableEditors,
      [WS_METHODS.shellOpenInEditor]: wsTransportMock.shellOpenInEditor,
    }));
    localStorage.clear();
    window.history.replaceState(null, '', '/');
    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [issue],
      agentsById: {},
      derivedIssueStateByIssueId: {},
      backendPanesById: {},
      recentActivity: [],
      detailedActivity: [],
    } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens from issue URL params on mount', async () => {
    window.history.replaceState(null, '', '/?issue=PAN-1&tab=activity');

    renderDrawer();

    expect(await screen.findByTestId('issue-drawer')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Issue PAN-1' })).toBeInTheDocument();
    expect(screen.getByText('Drawer issue')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-tab-activity')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('drawer-tab-panel-activity')).toBeInTheDocument();
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'activity' });
  });

  it('renders drawer tabs with active underline count chips and URL sync', () => {
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer([
      { id: 'done', title: 'Done bead', status: 'closed', createdAt: '2026-05-18T00:00:00.000Z', closedAt: '2026-05-18T00:01:00.000Z' },
      { id: 'open', title: 'Open bead', status: 'open', createdAt: '2026-05-18T00:00:00.000Z' },
    ]);

    expect(screen.getByTestId('drawer-tabs')).toHaveClass('px-[12px]');
    expect(screen.getByTestId('drawer-tab-overview')).toHaveClass('h-[34px]', 'text-[13px]', 'font-medium', 'text-foreground');
    expect(within(screen.getByTestId('drawer-tab-overview')).getByTestId('drawer-tab-active-underline')).toHaveClass('left-[10px]', 'right-[10px]', 'h-[2px]', 'bg-primary');
    expect(screen.getByTestId('drawer-tab-plan')).toHaveClass('text-muted-foreground', 'hover:text-foreground');
    expect(within(screen.getByTestId('drawer-tab-tasks')).getByTestId('drawer-tab-tasks-count')).toHaveTextContent('1/2');
    expect(screen.getByTestId('drawer-tab-tasks-count')).toHaveClass('font-mono-ui', 'text-[10.5px]', 'px-[4px]', 'rounded-[4px]');
    expect(screen.getByTestId('drawer-tab-tasks-count')).not.toHaveClass('rounded-full');
    expect(screen.getByTestId('drawer-tab-session')).toHaveTextContent('Conversation');
    expect(screen.getByTestId('drawer-tab-overview')).toHaveTextContent('Details');
    expect(screen.getByTestId('drawer-tab-plan')).toHaveTextContent('Plan');
    expect(screen.getByTestId('drawer-tab-changes')).toHaveTextContent('Changes');
    expect(
      within(screen.getByTestId('drawer-tabs')).getAllByRole('tab').map((button) => button.getAttribute('data-testid')),
    ).toEqual([
      'drawer-tab-session',
      'drawer-tab-tasks',
      'drawer-tab-plan',
      'drawer-tab-changes',
      'drawer-tab-activity',
      'drawer-tab-discussion',
      'drawer-tab-skills',
      'drawer-tab-overview',
    ]);

    fireEvent.click(screen.getByTestId('drawer-tab-changes'));

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'files' });
    expect(window.location.search).toBe('?issue=PAN-1&tab=files');
    expect(screen.getByTestId('drawer-tab-panel-files')).toBeInTheDocument();
  });

  it('renders the artifacts tab with artifact cards and quick actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const firstArtifact = {
      artifact: {
        artifactId: 'artifact-1',
        slug: 'slugone1',
        issueId: 'PAN-1',
        workspaceId: 'workspace-pan-1',
        agentRole: 'work',
        agentHarness: 'claude-code',
        runId: 'run-1',
        sessionId: 'session-1',
        filePath: '/tmp/pan-1/comparison.html',
        currentHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        lastPublishedHash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        createdAt: '2026-05-18T00:00:00.000Z',
        updatedAt: '2026-05-18T00:10:00.000Z',
        publishedAt: '2026-05-18T00:10:00.000Z',
        title: 'Comparison Matrix',
        description: 'Options side by side',
      },
      status: 'pending_changes',
      pendingChanges: true,
      urls: {
        wrapperUrl: 'https://overdeck.localhost/s/slugone1',
        rawUrl: 'https://artifacts.overdeck.localhost/a/slugone1',
      },
      thumbnailUrl: '/api/artifacts/slugone1/thumbnail',
    };
    const secondArtifact = {
      artifact: {
        ...firstArtifact.artifact,
        artifactId: 'artifact-2',
        slug: 'slugtwo2',
        agentRole: 'review',
        agentHarness: 'pi',
        filePath: '/tmp/pan-1/review.html',
        title: 'Review Timeline',
        publishedAt: '2026-05-18T00:05:00.000Z',
        unsharedAt: '2026-05-18T00:20:00.000Z',
      },
      status: 'unshared',
      pendingChanges: false,
      urls: {
        wrapperUrl: 'https://overdeck.localhost/s/slugtwo2',
        rawUrl: 'https://artifacts.overdeck.localhost/a/slugtwo2',
      },
    };

    const fetchMock = vi.spyOn(window, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/workspaces/PAN-1/artifacts') {
        return Response.json({ artifacts: [firstArtifact, secondArtifact] });
      }
      if (url === '/api/artifacts/slugone1/unshare' && init?.method === 'POST') {
        return Response.json({
          artifact: { ...firstArtifact.artifact, unsharedAt: '2026-05-18T00:25:00.000Z' },
          unshared: true,
        });
      }
      return Response.json({ success: true });
    });

    useDashboardStore.getState().openIssue('PAN-1', 'artifacts');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-changes')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByTestId('drawer-tab-panel-artifacts')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/PAN-1/artifacts');

    const firstCard = await screen.findByTestId('drawer-artifact-card-slugone1');
    const secondCard = await screen.findByTestId('drawer-artifact-card-slugtwo2');

    expect(within(firstCard).getByText('Comparison Matrix')).toBeInTheDocument();
    expect(within(firstCard).getByText('Made by work via claude-code for PAN-1')).toBeInTheDocument();
    expect(within(firstCard).getByText('workspace-pan-1')).toBeInTheDocument();
    expect(within(firstCard).getByTestId('artifact-badge-pending')).toHaveTextContent('Pending Changes');
    expect(within(secondCard).getByText('Made by review via pi for PAN-1')).toBeInTheDocument();
    expect(within(secondCard).getByTestId('artifact-badge-unshared')).toHaveTextContent('Unshared');

    expect(within(firstCard).getByRole('link', { name: 'Open Wrapper' })).toHaveAttribute(
      'href',
      'https://overdeck.localhost/s/slugone1',
    );

    fireEvent.click(within(firstCard).getByRole('button', { name: 'Copy Link' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://overdeck.localhost/s/slugone1'));
    expect(within(firstCard).getByRole('button', { name: 'Copied' })).toBeInTheDocument();

    fireEvent.click(within(firstCard).getByRole('button', { name: 'Unshare' }));
    await waitFor(() => {
      expect(within(firstCard).getByTestId('artifact-badge-unshared')).toHaveTextContent('Unshared');
    });
  });

  it('renders artifact loading, empty, and error states', async () => {
    let resolveArtifacts: (response: Response) => void = () => undefined;
    vi.spyOn(window, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/workspaces/PAN-1/artifacts') {
        return new Promise<Response>((resolve) => { resolveArtifacts = resolve; });
      }
      if (url === '/api/agent-requests') return Promise.resolve(Response.json({ requests: [] }));
      return Promise.resolve(Response.json({ success: true }));
    });
    useDashboardStore.getState().openIssue('PAN-1', 'artifacts');

    const { queryClient, rerender } = renderDrawer();

    expect(screen.getByText('Loading artifacts…')).toBeInTheDocument();
    resolveArtifacts(Response.json({ artifacts: [] }));
    expect(await screen.findByText('No artifacts published for this issue yet.')).toBeInTheDocument();

    vi.spyOn(window, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/workspaces/PAN-1/artifacts') {
        return Promise.resolve(new Response('nope', { status: 500 }));
      }
      if (url === '/api/agent-requests') return Promise.resolve(Response.json({ requests: [] }));
      return Promise.resolve(Response.json({ success: true }));
    });

    // `clear()` drops the query without telling the mounted observer, so it
    // never refetched; `resetQueries` resets it and refetches the active one.
    await act(async () => {
      await queryClient.resetQueries({ queryKey: ['drawer-artifacts', 'PAN-1'] });
    });
    rerender(drawerUi(queryClient));

    expect(await screen.findByText('Failed to load artifacts')).toBeInTheDocument();
  });

  it('subscribes to issue-filtered drawer events and applies them to the store', () => {
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    expect(wsTransportMock.subscribe).toHaveBeenCalledTimes(1);
    const [connect, listener] = wsTransportMock.subscribe.mock.calls[0]!;
    const subscribeIssueEvents = vi.fn(() => ({}));

    connect({ [WS_METHODS.subscribeIssueEvents]: subscribeIssueEvents });
    listener({
      type: 'activity.updated',
      sequence: 2,
      timestamp: '2026-05-18T00:00:00.000Z',
      payload: { events: [{ id: 'activity-1', issueId: 'PAN-1', message: 'Scoped update' }] },
    });

    expect(subscribeIssueEvents).toHaveBeenCalledWith({ issueId: 'PAN-1' });
    expect(useDashboardStore.getState().recentActivity).toEqual([{ id: 'activity-1', issueId: 'PAN-1', message: 'Scoped update' }]);
  });

  it('renders the open-in picker for an existing drawer workspace', async () => {
    const fetchMock = vi.spyOn(window, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/backlog/issue-state')) return Response.json({
        issueId: 'PAN-1',
        state: {
          ready: false,
          planned: false,
          parked: false,
          vetoed: false,
          blocksMain: false,
          inPipeline: false,
          released: false,
          objection: false,
          gate: 'auto',
        },
        gate: 'auto',
        planning: 'auto',
        inSequence: false,
      });
      return Response.json({
        exists: true,
        issueId: 'PAN-1',
        path: '/tmp/pan-workspace',
      });
    });
    wsTransportMock.getAvailableEditors.mockResolvedValue({ editors: ['cursor', 'vscode'] });
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    const section = await screen.findByTestId('drawer-workspace-section');
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/PAN-1');
    expect(within(section).getByText('/tmp/pan-workspace')).toHaveAttribute('title', '/tmp/pan-workspace');
    expect(await within(section).findByText('Cursor')).toBeInTheDocument();

    fireEvent.click(within(section).getByLabelText('Choose editor'));
    fireEvent.click(await screen.findByText('VS Code'));

    await waitFor(() => {
      expect(wsTransportMock.shellOpenInEditor).toHaveBeenCalledWith({
        cwd: '/tmp/pan-workspace',
        editor: 'vscode',
      });
    });
    expect(localStorage.getItem('overdeck:last-editor')).toBe('vscode');
  });

  it('hides the drawer open-in picker when no workspace exists', async () => {
    const fetchMock = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      exists: false,
      issueId: 'PAN-1',
    }), { status: 200 }));
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/PAN-1'));
    expect(screen.queryByTestId('drawer-workspace-section')).toBeNull();
    expect(wsTransportMock.getAvailableEditors).not.toHaveBeenCalled();
  });

  it('renders the workspace branch when the workspace route reports one (PAN-3362)', async () => {
    // The route falls back to a persisted agent branch when there's no real
    // .git checkout to shell against (e.g. the FIX-1 UAT fixture) — this
    // asserts the drawer actually surfaces whatever branch it reports.
    vi.stubGlobal('fetch', mockFetch({
      path: '/tmp/pan-workspace',
      git: { branch: 'feature/pan-1', uncommittedFiles: 0, latestCommit: '' },
    }));
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    const branch = await screen.findByTestId('drawer-workspace-branch');
    expect(branch).toHaveTextContent('feature/pan-1');
  });

  it('omits the workspace branch line when the workspace route reports none', async () => {
    vi.stubGlobal('fetch', mockFetch({ path: '/tmp/pan-workspace' }));
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    await screen.findByTestId('drawer-workspace-section');
    expect(screen.queryByTestId('drawer-workspace-branch')).toBeNull();
  });

  it('tears down the drawer issue subscription on close and reuses quick same-issue reopens', async () => {
    vi.useFakeTimers();
    const unsubscribe = vi.fn();
    wsTransportMock.subscribe.mockReturnValue(unsubscribe);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    const first = renderDrawer();

    first.unmount();
    await vi.advanceTimersByTimeAsync(999);
    expect(unsubscribe).not.toHaveBeenCalled();

    const second = renderDrawer();

    expect(wsTransportMock.subscribe).toHaveBeenCalledTimes(1);
    second.unmount();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('scrolls to active agent section when URL hash targets it', async () => {
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    window.history.replaceState(null, '', '/?issue=PAN-1&tab=overview#active-agent');

    try {
      renderDrawer();

      await waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
      });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('closes from the X button and removes drawer URL params', async () => {
    useDashboardStore.getState().openIssue('PAN-1', 'plan');

    renderDrawer();
    fireEvent.click(screen.getByRole('button', { name: 'Close issue drawer' }));

    await waitFor(() => {
      expect(screen.queryByTestId('issue-drawer')).toBeNull();
    });
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' });
    expect(window.location.search).toBe('');
  });

  it('closes from scrim click and Escape without changing scroll state', async () => {
    const scroller = document.createElement('div');
    scroller.scrollTop = 120;
    document.body.appendChild(scroller);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    const { queryClient, rerender } = renderDrawer();
    fireEvent.click(screen.getByTestId('issue-drawer-scrim'));

    await waitFor(() => {
      expect(screen.queryByTestId('issue-drawer')).toBeNull();
    });
    expect(scroller.scrollTop).toBe(120);

    useDashboardStore.getState().openIssue('PAN-1', 'overview');
    rerender(drawerUi(queryClient));
    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByTestId('issue-drawer')).toBeNull();
    });
    expect(scroller.scrollTop).toBe(120);
    scroller.remove();
  });

  it('stays open when an Escape keydown was already handled (defaultPrevented)', () => {
    useDashboardStore.getState().openIssue('PAN-1', 'overview');
    renderDrawer();

    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
    expect(screen.getByTestId('issue-drawer')).toBeTruthy();
  });

  it('keeps the drawer aside free of transform utilities at rest (PAN-6321)', () => {
    useDashboardStore.getState().openIssue('PAN-1', 'overview');
    renderDrawer();

    const aside = screen.getByTestId('issue-drawer');
    expect(aside.className).not.toMatch(/(^|\s)(scale|translate|rotate|skew)-|(^|\s)transform(\s|$)/);
    expect(aside.className).toMatch(/(^|\s)relative(\s|$)/);
    expect(aside.className).toMatch(/(^|\s)isolate(\s|$)/);
  });

  it('renders most-recent-first activity rail items with phase dots and scroll reset', async () => {
    useDashboardStore.setState({
      recentActivity: [
        { id: 'old', timestamp: '2026-05-18T00:00:00.000Z', source: 'work', level: 'info', message: 'Work started', issueId: 'PAN-1' },
        { id: 'new', timestamp: '2026-05-18T00:05:00.000Z', source: 'ship', level: 'success', message: 'Merged branch', issueId: 'PAN-1' },
        { id: 'other', timestamp: '2026-05-18T00:10:00.000Z', source: 'review', level: 'info', message: 'Other issue', issueId: 'PAN-2' },
      ],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    const { queryClient, rerender } = renderDrawer();
    const rail = screen.getByTestId('drawer-activity-rail');
    const scrollArea = screen.getByTestId('drawer-activity-rail-scroll');

    // PAN-5244: the rail is the compact Live activity list in Details.
    expect(rail).toHaveClass('w-full');
    expect(within(rail).getByText('Merged branch')).toBeInTheDocument();
    expect(within(rail).getByText('Work started')).toBeInTheDocument();
    expect(within(rail).queryByText('Other issue')).not.toBeInTheDocument();
    expect(within(rail).getByText('Merged branch').compareDocumentPosition(within(rail).getByText('Work started'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(within(rail).getByTestId('drawer-activity-dot-done')).toHaveClass('bg-success');
    expect(within(rail).getByTestId('drawer-activity-dot-work')).toHaveClass('bg-primary');

    scrollArea.scrollTop = 120;
    useDashboardStore.setState({
      recentActivity: [
        { id: 'latest', timestamp: '2026-05-18T00:06:00.000Z', source: 'review', level: 'info', message: 'Review updated', issueId: 'PAN-1' },
        ...useDashboardStore.getState().recentActivity,
      ],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    rerender(drawerUi(queryClient));

    await waitFor(() => expect(scrollArea.scrollTop).toBe(0));
    expect(within(rail).getByTestId('drawer-activity-dot-review')).toHaveClass('bg-signal-review');
  });

  it('matches activity rail agent events through store agent issue ownership', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1-review-security': {
          id: 'agent-pan-1-review-security',
          issueId: 'PAN-1',
          role: 'review',
          status: 'running',
          runtime: 'claude-code',
          model: 'claude-opus-4-7',
          startedAt: '2026-05-18T00:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
        'agent-pan-2-review-security': {
          id: 'agent-pan-2-review-security',
          issueId: 'PAN-2',
          role: 'review',
          status: 'running',
          runtime: 'claude-code',
          model: 'claude-opus-4-7',
          startedAt: '2026-05-18T00:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
      recentActivity: [
        { id: 'keep', timestamp: '2026-05-18T00:00:00.000Z', source: 'review', level: 'info', message: 'Security reviewer active', agentId: 'agent-pan-1-review-security' },
        { id: 'drop', timestamp: '2026-05-18T00:01:00.000Z', source: 'review', level: 'info', message: 'Other reviewer active', agentId: 'agent-pan-2-review-security' },
      ],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'activity');

    renderDrawer();
    const rail = screen.getByTestId('drawer-tab-panel-activity');

    expect(within(rail).getByText('Security reviewer active')).toBeInTheDocument();
    expect(within(rail).queryByText('Other reviewer active')).not.toBeInTheDocument();
  });

  it('renders phase timeline from drawer data with done current and upcoming states', () => {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, hasPlan: true, status: 'In Progress' }],
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    // PAN-5244: the drawer renders the compact six-phase pipeline strip.
    const timeline = screen.getByTestId('drawer-pipeline-strip');
    expect(within(timeline).getByText('Plan')).toBeInTheDocument();
    expect(within(timeline).getByText('Work')).toBeInTheDocument();
    expect(within(timeline).getByText('Review')).toBeInTheDocument();
    expect(within(timeline).getByText('Test')).toBeInTheDocument();
    expect(within(timeline).getByText('Ship')).toBeInTheDocument();
    expect(within(timeline).getByText('Done')).toBeInTheDocument();
    const steps = timeline.querySelectorAll('button[data-phase]');
    expect(steps).toHaveLength(6);
    // Fixture: review passed, ready to merge → plan..test done, ship current, done pending.
    expect(steps[0].getAttribute('data-state')).toBe('done');
    expect(steps[3].getAttribute('data-state')).toBe('done');
    expect(steps[4].getAttribute('data-state')).toBe('current');
    expect(steps[5].getAttribute('data-state')).toBe('pending');
    // Legacy when-stamps are preserved in the step title.
    expect(steps[0].getAttribute('title')).toContain('05/18');
    expect(steps[4].getAttribute('data-kind')).toBe('next');
  });

  it('renders the PR check-run gate from drawer data with PRD border tones', async () => {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, workspacePath: '/tmp/pan-1' }],
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested', checks: 'red', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    await waitFor(() => expect(screen.getByTestId('verification-gate-checks')).toHaveAttribute('data-gate-status', 'failed'));

    expect(screen.getByTestId('verification-gates')).toBeInTheDocument();
    expect(screen.getByTestId('verification-gate-checks')).toHaveClass('border-destructive/40', 'bg-destructive/10', 'text-destructive-foreground');
    expect(within(screen.getByTestId('verification-gate-checks')).getByText('fail')).toHaveClass('text-[14px]', 'font-medium');
    expect(within(screen.getByTestId('verification-gate-checks')).getByText('checks')).toHaveClass('font-mono', 'text-[10px]', 'text-muted-foreground');
  });

  it('renders active agent card without the deleted stream excerpt and sends tell input', async () => {
    const fetchMock = vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ success: true }) } as Response);
    useDashboardStore.setState({
      agentsById: {
        'agent-PAN-1': {
          id: 'agent-PAN-1',
          issueId: 'PAN-1',
          runtime: 'claude-code',
          harness: 'claude-code',
          model: 'gpt-5.5',
          status: 'running',
          role: 'work',
          startedAt: '2026-05-18T00:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
      agentOutputById: {
        'agent-PAN-1': ['Implementing drawer card'],
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    expect(screen.getByTestId('active-agent-panel')).toHaveClass('border-l-[3px]', 'border-l-signal-review');
    expect(within(screen.getByTestId('active-agent-panel')).getByText('agent-PAN-1')).toHaveClass('font-mono', 'text-[13px]');
    expect(screen.getByText('WORK RUNNING').closest('[data-component="verb-badge"]')).toHaveClass('text-[9px]');
    expect(screen.getByText(/GPT-5\.5 · claude-code · spend —/)).toHaveClass('text-right', 'font-mono');
    // PAN-2908 C-DETAIL: the stream-excerpt box and its "No recent stream
    // output" state are deleted — the conversation pane is the live view.
    expect(screen.queryByTestId('active-agent-panel-stream')).not.toBeInTheDocument();
    expect(screen.queryByText('No recent stream output')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Tell agent-PAN-1'), { target: { value: 'Please continue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-PAN-1/tell', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: 'Please continue' }),
      }));
    });
    expect(screen.getByLabelText('Tell agent-PAN-1')).toHaveValue('');
  });

  it('renders action bar with the shared primary-strip menu and pinned merge control', async () => {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, status: 'In Review', state: 'in_review', hasPlan: true, workspacePath: '/tmp/pan-1' }],
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    // PAN-5244: the action strip sits in the one-row header; there is no footer.
    expect(screen.getByTestId('issue-drawer').querySelector('header')).toContainElement(screen.getByTestId('drawer-action-bar'));
    expect(screen.getByTestId('issue-drawer').querySelector('footer')).toBeNull();
    expect(screen.getByTestId('issue-action-menu')).toBeInTheDocument();
    expect(screen.getByTestId('issue-action-overflow-button')).toBeInTheDocument();
    expect(screen.getByTestId('issue-action-pin-spacer')).toBeInTheDocument();
    expect(screen.getByTestId('issue-action-viewPr')).toHaveTextContent('Open pull request');
    // Merge is a first-class registry action in the primary strip (no bespoke pin).
    await waitFor(() => {
      const mergeButton = screen.getByTestId('issue-action-merge');
      expect(mergeButton).toBeEnabled();
      expect(screen.getByTestId('issue-action-menu')).toContainElement(mergeButton);
      expect(screen.queryByTestId('merge-btn')).toBeNull();
    });
    expect(screen.queryByTestId('drawer-action-reset')).toBeNull();
    expect(screen.queryByTestId('drawer-action-stop')).toBeNull();
  });

  it('renders the header as one row with the state badge and the cost', async () => {
    const baseFetch = mockFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input).endsWith('/costs')
        ? Response.json({ totalCost: 18.9, totalTokens: 0, sessions: [], byModel: {} })
        : baseFetch(input, init)
    )));
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    const header = screen.getByTestId('issue-drawer').querySelector('header') as HTMLElement;
    expect(within(header).getByTestId('drawer-state-badge')).toHaveTextContent('Working');
    expect(await within(header).findByTestId('drawer-cost')).toHaveTextContent('$18.90');
    expect(header.querySelector('h2')).toHaveAttribute('title', 'Drawer issue');
  });

  it('Escape with the pickup popover open closes the popover and keeps the drawer open', async () => {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, hasPlan: true }],
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    fireEvent.click(await screen.findByTestId('pickup-strip-more'));
    fireEvent.keyDown(screen.getByTestId('pickup-strip-popover'), { key: 'Escape' });

    expect(screen.queryByTestId('pickup-strip-popover')).toBeNull();
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
  });

  it('Escape with the checks popover open closes the popover and keeps the drawer open', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested', checks: 'green', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    const chip = screen.getByTestId('drawer-checks-chip');
    fireEvent.click(chip);
    expect(screen.getByTestId('drawer-checks-popover')).toBeInTheDocument();
    // The popover has nothing focusable, so focus stays on the chip.
    fireEvent.keyDown(chip, { key: 'Escape' });

    expect(screen.queryByTestId('drawer-checks-popover')).toBeNull();
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
  });

  it('shows no pickup strip for a merged issue and shows the checks chip', async () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'merged',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    expect(screen.getByTestId('drawer-checks-chip')).toHaveAttribute('data-status', 'passed');
    await waitFor(() => expect(screen.queryByTestId('drawer-pickup-strip')).toBeNull());
  });

  it('opening the drawer issues no skills request', async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal('fetch', fetchMock);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    await screen.findByTestId('drawer-pickup-strip');
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/skills/overrides'))).toBe(false);
  });

  it('snapshots enabled drawer footer actions for work-running and ready-to-merge phases', () => {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, status: 'In Progress', state: 'in_progress', hasPlan: true, hasBeads: true, workspacePath: '/tmp/pan-1' }],
      agentsById: {
        'agent-PAN-1': {
          id: 'agent-PAN-1',
          issueId: 'PAN-1',
          runtime: 'claude-code',
          harness: 'claude-code',
          model: 'gpt-5.5',
          status: 'running',
          role: 'work',
          startedAt: '2026-05-18T00:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } },
      backendPanesById: {
        'pane-work': { id: 'pane-work', issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'gpt-5.5', state: 'working' },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    const first = renderDrawer();
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }));
    const actionSets: Record<string, (string | null)[]> = {
      WORK_RUNNING: drawerIssueActionIds(),
    };
    // PAN-2937: menu open state is global (survives unmount by design, so WS
    // ticks can't close it). A real user can't reach this unmount with the
    // menu still open — the overlay eats outside clicks — so close it before
    // tearing down, mirroring the only reachable flow.
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    first.unmount();
    resetDrawerIssueSubscriptionForTest();

    useDashboardStore.setState({
      drawer: { issueId: null, tab: 'overview' },
      issuesRaw: [{ ...issue, status: 'In Review', state: 'in_review', hasPlan: true, hasBeads: true, workspacePath: '/tmp/pan-1' }],
      agentsById: {},
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
      backendPanesById: {},
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();
    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }));
    actionSets.READY_TO_MERGE = drawerIssueActionIds();

    expect(actionSets).toMatchInlineSnapshot(`
      {
        "READY_TO_MERGE": [
          "issue-action-merge",
          "issue-action-syncMain",
          "issue-action-runOnDeft",
          "issue-action-open",
          "issue-action-tasks",
          "issue-action-resetIssue",
          "issue-action-cancel",
          "issue-action-viewPr",
        ],
        "WORK_RUNNING": [
          "issue-action-tell",
          "issue-action-doneWork",
          "issue-action-stopAgent",
          "issue-action-restartAgent",
          "issue-action-runOnDeft",
          "issue-action-open",
          "issue-action-tasks",
          "issue-action-resetIssue",
          "issue-action-cancel",
        ],
      }
    `);
  });

  it('routes reset stop and merge requests through the shared action controls', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, status: 'In Progress', state: 'in_progress', hasPlan: true, workspacePath: '/tmp/pan-1' }],
      agentsById: {
        'agent-PAN-1': {
          id: 'agent-PAN-1',
          issueId: 'PAN-1',
          runtime: 'claude-code',
          harness: 'claude-code',
          model: 'gpt-5.5',
          status: 'running',
          role: 'work',
          startedAt: '2026-05-18T00:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Danger' }));
    fireEvent.click(screen.getByTestId('issue-action-resetIssue'));
    const resetDialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(resetDialog).getByLabelText('Confirmation text'), { target: { value: 'Reset to Todo' } });
    const resetConfirm = within(resetDialog).getByRole('button', { name: 'Reset to Todo' });
    await waitFor(() => expect(resetConfirm).not.toBeDisabled());
    fireEvent.click(resetConfirm);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/issues/PAN-1/reset', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ deleteWorkspace: true }),
      }));
    });

    fireEvent.click(screen.getByTestId('issue-action-overflow-button'));
    // PAN-4198: Stop agent is an Actions row now, not a Danger one.
    fireEvent.click(screen.getByTestId('issue-action-stopAgent'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-PAN-1/stop', expect.objectContaining({ method: 'POST' }));
    });

    fireEvent.click(screen.getByTestId('issue-action-merge'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/issues/PAN-1/merge', expect.objectContaining({ method: 'POST' }));
    });
  });

  it('hides unavailable pinned PR and merge controls', () => {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, url: '' }],
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'merged' } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    expect(screen.queryByTestId('issue-action-viewPr')).toBeNull();
    expect(screen.queryByTestId('merge-btn')).toBeNull();
    expect(screen.queryByTestId('drawer-action-stop')).toBeNull();
  });

  it('renders active agent placeholder when no agent is active', () => {
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    expect(screen.getByTestId('active-agent-panel')).toBeInTheDocument();
    expect(screen.getByText('No active agent.')).toHaveClass('text-muted-foreground');
  });

  // PAN-5244 FR-18: every console inventory marker, on the tab that renders it.
  const MARKERS_BY_TAB: Array<{ tab: string; sections: string[] }> = [
    { tab: 'conversation', sections: ['DrawerActionBar', 'PhaseTimeline', 'DrawerTabs', 'DrawerPausedBanner', 'DrawerAgentSession', 'StartAgentCta'] },
    { tab: 'overview', sections: ['DrawerPickupSection / PickupGateControls', 'DrawerWorkspaceSection', 'UatEnvironmentPanel', 'DrawerActiveAgent', 'DrawerVerificationGates', 'DrawerReviewSpecialists', 'DrawerActivityRail / DrawerActivityPanel'] },
    { tab: 'tasks', sections: ['DrawerTasksList'] },
    { tab: 'plan', sections: ['DrawerPlanPanel / XBriefViewer'] },
    { tab: 'artifacts', sections: ['DrawerArtifactsPanel'] },
    { tab: 'activity', sections: ['DrawerActivityRail / DrawerActivityPanel'] },
  ];

  it('renders every console inventory marker on a visible element', () => {
    for (const { tab, sections } of MARKERS_BY_TAB) {
      useDashboardStore.getState().openIssue('PAN-1', tab);
      const { container, unmount } = renderDrawer();
      for (const section of sections) {
        const el = container.querySelector(`[data-section="${section}"]`);
        expect(el, `${tab}: ${section}`).toBeInTheDocument();
        expect(el?.closest('[hidden]'), `${tab}: ${section} is hidden`).toBeNull();
      }
      unmount();
      resetDrawerIssueSubscriptionForTest();
    }
  });

  it('the marker table covers DENSITY_SECTIONS.console exactly', () => {
    expect(new Set(MARKERS_BY_TAB.flatMap((row) => row.sections))).toEqual(new Set(DENSITY_SECTIONS.console));
  });

  it('renders four review specialist rows from drawer data with status dots', async () => {
    activitySections = [
      activitySection('review', undefined, 'running'),
      activitySection('reviewer', 'security', 'running'),
      activitySection('reviewer', 'correctness', 'completed'),
    ];
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'in-review' },
      },
      agentsById: {
        'agent-pan-1-review-security': { id: 'agent-pan-1-review-security', issueId: 'PAN-1', status: 'running', role: 'review', model: 'sonnet-5', startedAt: '2026-05-18T00:00:00.000Z' },
        'agent-pan-1-review-correctness': { id: 'agent-pan-1-review-correctness', issueId: 'PAN-1', status: 'stopped', role: 'review', model: 'sonnet-5', startedAt: '2026-05-18T00:00:00.000Z' },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    // PAN-5244: the Details tab lists the four review specialists.
    await waitFor(() => expect(screen.getByTestId('drawer-details-review').querySelectorAll('[data-reviewer]')).toHaveLength(4));
    const review = screen.getByTestId('drawer-details-review');
    expect(review.querySelector('[data-reviewer="security"]')!.getAttribute('data-status')).toBe('running');
    expect(review.querySelector('[data-reviewer="correctness"]')!.getAttribute('data-status')).toBe('done');
  });

  it('resolves a legacy Conversation URL to the consolidated Session surface', () => {
    window.history.replaceState(null, '', '/?issue=PAN-1&tab=conversation');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('drawer-tab-conversation')).not.toBeInTheDocument();
    expect(screen.queryByTestId('drawer-tab-terminal')).not.toBeInTheDocument();
    const panel = screen.getByTestId('drawer-tab-panel-conversation');
    expect(within(panel).getByText('No agent has run on this issue yet')).toBeInTheDocument();
    expect(within(panel).getByText(/each agent's conversation appears here/)).toBeInTheDocument();
  });

  it('resolves a legacy Terminal URL to the consolidated Session surface', () => {
    window.history.replaceState(null, '', '/?issue=PAN-1&tab=terminal');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
    const panel = screen.getByTestId('drawer-tab-panel-terminal');
    expect(within(panel).getByText(/live terminal/)).toBeInTheDocument();
  });

  it('opens Session from the tab strip and switches modes through the in-pane selector', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': {
          id: 'agent-pan-1',
          issueId: 'PAN-1',
          runtime: 'claude-code',
          harness: 'claude-code',
          model: 'gpt-5.5',
          status: 'running',
          role: 'work',
          startedAt: '2026-05-18T00:00:00.000Z',
          consecutiveFailures: 0,
          killCount: 0,
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'overview');

    renderDrawer();

    fireEvent.click(screen.getByTestId('drawer-tab-session'));
    expect(screen.getByTestId('drawer-tab-panel-conversation')).toBeInTheDocument();

    const selector = screen.getByRole('tablist', { name: 'Agent session view' });
    fireEvent.click(within(selector).getByRole('tab', { name: 'Terminal' }));
    expect(screen.getByTestId('drawer-tab-panel-terminal')).toBeInTheDocument();
  });
describe('conversation switching (PAN-2908 C-DETAIL)', () => {
  const switchingAgent = (id: string, role: string, status = 'running') => ({
    id,
    issueId: 'PAN-1',
    runtime: 'claude-code',
    harness: 'claude-code',
    model: 'gpt-5.5',
    status,
    role,
    startedAt: '2026-05-18T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
  });

  function seedWithAgents() {
    useDashboardStore.setState({
      issuesRaw: [{ ...issue, status: 'In Review', state: 'in_review', hasPlan: true, workspacePath: '/tmp/pan-1' }],
      agentsById: {
        'agent-pan-1': switchingAgent('agent-pan-1', 'work', 'stopped'),
        'agent-pan-1-review': switchingAgent('agent-pan-1-review', 'review'),
        'agent-pan-1-review-security': switchingAgent('agent-pan-1-review-security', 'review'),
      },
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://example.test/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
  }

  it('opens on Conversation before the store is bootstrapped', () => {
    useDashboardStore.getState().openIssue('PAN-1');
    expect(useDashboardStore.getState().drawer.tab).toBe('conversation');
  });

  it('clicking a rail phase opens that phase agent in the conversation tab', () => {
    seedWithAgents();
    useDashboardStore.getState().openIssue('PAN-1', 'overview');
    renderDrawer();

    const reviewStep = document.querySelector('[data-component="pipeline-strip"] [data-phase="review"]') as HTMLButtonElement;
    expect(reviewStep.disabled).toBe(false);
    fireEvent.click(reviewStep);

    expect(useDashboardStore.getState().drawer.tab).toBe('conversation');
    expect(screen.getByTestId('drawer-agent-meta')).toHaveTextContent('agent-pan-1-review');
  });

  it('clicking a specialist chip opens THAT specialist conversation', async () => {
    activitySections = [activitySection('review', undefined, 'running'), activitySection('reviewer', 'security', 'running')];
    seedWithAgents();
    useDashboardStore.getState().openIssue('PAN-1');
    renderDrawer();

    // The reviewer chips render only while a review agent is selected.
    fireEvent.click(document.querySelector('[data-component="pipeline-strip"] [data-phase="review"]') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('[data-specialist="security"]')).not.toBeNull());
    const chip = document.querySelector('[data-specialist="security"]') as HTMLButtonElement;
    expect(chip.disabled).toBe(false);
    fireEvent.click(chip);

    expect(useDashboardStore.getState().drawer.tab).toBe('conversation');
    expect(screen.getByTestId('drawer-agent-meta')).toHaveTextContent('agent-pan-1-review-security');
  });
});

describe('opening tab (PAN-6326)', () => {
  const liveAgent = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    issueId: 'PAN-1',
    runtime: 'claude-code',
    harness: 'claude-code',
    model: 'gpt-5.5',
    status: 'running',
    role: 'work',
    startedAt: '2026-05-18T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  });

  afterEach(() => {
    useDashboardStore.setState({ bootstrapComplete: false } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('opens a backlog issue on Overview and writes no tab to the URL', () => {
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');
    const params = new URLSearchParams(window.location.search);
    expect(params.has('tab')).toBe(false);
    expect(params.get('issue')).toBe('PAN-1');
  });

  it('opens a planned issue on Plan', () => {
    useDashboardStore.setState({
      bootstrapComplete: true,
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-plan')).toHaveAttribute('aria-selected', 'true');
  });

  it('opens an issue with a live agent on Conversation', () => {
    useDashboardStore.setState({
      bootstrapComplete: true,
      agentsById: { 'agent-1': liveAgent('agent-1') },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
  });

  it('focuses the waiting agent when one has a pending question', () => {
    useDashboardStore.setState({
      bootstrapComplete: true,
      agentsById: { 'agent-1': liveAgent('agent-1', { hasPendingQuestion: true }) },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-session')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('drawer-agent-meta')).toHaveTextContent('agent-1');
  });

  it('keeps a tab the caller named and writes it to the URL', () => {
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1', 'tasks');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
    expect(window.location.search).toContain('tab=tasks');
  });

  it('ignores an unknown tab in the URL', () => {
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    window.history.replaceState(null, '', '/?issue=PAN-1&tab=nonsense');

    renderDrawer();

    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('drawer-tab-panel-nonsense')).not.toBeInTheDocument();
  });

  it('writes the tab to the URL after a tab click', () => {
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();
    fireEvent.click(screen.getByTestId('drawer-tab-tasks'));

    expect(window.location.search).toContain('tab=tasks');
  });

  it("does not move to another tab when the issue's state changes after open", () => {
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();
    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');

    act(() => {
      useDashboardStore.setState({
        agentsById: { 'agent-1': liveAgent('agent-1') },
      } as Parameters<typeof useDashboardStore.setState>[0]);
    });

    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('chooses the opening tab once the store is bootstrapped', () => {
    useDashboardStore.setState({ bootstrapComplete: false } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');
    expect(useDashboardStore.getState().drawer.tabSource).toBe('pending');
    expect(useDashboardStore.getState().drawer.tab).toBe('conversation');

    renderDrawer();

    const snapshot: DashboardSnapshot = {
      sequence: 1,
      agents: [],
      specialists: [],
      reviewStatuses: [],
      issues: [issue],
      channelPermissionRequests: [],
      timestamp: '2026-05-18T00:00:00.000Z',
    };
    act(() => {
      useDashboardStore.getState().syncSnapshot(snapshot);
    });

    const drawer = useDashboardStore.getState().drawer;
    expect(drawer.tabSource).toBe('auto');
    expect(drawer.tab).toBe('overview');
    expect(new URLSearchParams(window.location.search).has('tab')).toBe(false);
  });

  it('keeps the chosen tab when the drawer syncs from the URL again for the same issue', () => {
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    useDashboardStore.getState().openIssue('PAN-1');

    renderDrawer();
    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');

    act(() => {
      useDashboardStore.setState({
        agentsById: { 'agent-1': liveAgent('agent-1') },
      } as Parameters<typeof useDashboardStore.setState>[0]);
      useDashboardStore.getState().syncDrawerFromUrl();
    });

    expect(screen.getByTestId('drawer-tab-overview')).toHaveAttribute('aria-selected', 'true');
  });

  it("does not write the rule's waiting agent to the URL", () => {
    useDashboardStore.setState({
      bootstrapComplete: true,
      agentsById: { 'agent-1': liveAgent('agent-1', { hasPendingQuestion: true }) },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    useDashboardStore.getState().openIssue('PAN-1');

    expect(new URLSearchParams(window.location.search).has('agent')).toBe(false);
  });
});

});

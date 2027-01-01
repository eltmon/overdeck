/**
 * PAN-8031 (FR-7) — the functions that God View's panel, the issue block of the Agents page and the unfolded row of the
 * left column had are in the drawer. It renders the real drawer, so each one is found where a person looks for it.
 *
 * PAN-8033 (FR-3) — the same for the functions of the Simple issue page, which is gone.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  subscribe: vi.fn(() => vi.fn()),
  request: vi.fn(),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('../../lib/wsTransport', () => ({ getTransport: () => transport, dashboardMutationJsonHeaders: transport.dashboardMutationJsonHeaders }));
// A press reads the snapshot again, and this transport has none.
vi.mock('../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
// The live stream needs a server; the transcript is read over HTTP here.
vi.mock('../chat/useConversationMessagesStream', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chat/useConversationMessagesStream')>()),
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
}));

import { useConnectionState } from '../../lib/connectionState';
import { getHelpUrl } from '../../lib/simple/helpUrl';
import { useDashboardStore } from '../../lib/store';
import type { Agent, Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { TestDeckNavigationProvider } from '../frame/deck/deckNavigation';
import { IssueDrawer } from './IssueDrawer';
import { resetDrawerIssueSubscriptionForTest } from './useDrawerData';

const AT = '2026-12-30T10:00:00.000Z';
const APP = 'https://feature-pan-1.overdeck.localhost';
const PR = { url: 'https://example.test/pull/7', number: 7, reviewState: 'none', checks: 'green', mergeable: true };

interface Scene {
  state: string; derived?: Record<string, unknown>; agents?: Agent[]; tab?: string;
  /** The address of the issue in its tracker. */
  url?: string;
  /** What stands on the screen of the agent. */
  output?: string;
  browserTabs?: BrowserTabSnapshot[];
}

function workAgent(status: Agent['status'], over: Partial<Agent> = {}): Agent {
  return { id: 'agent-pan-1', issueId: 'PAN-1', runtime: 'claude-code', model: 'claude-opus-5', status, startedAt: AT, consecutiveFailures: 0, killCount: 0, role: 'work', ...over };
}

function openDrawer({ state, derived, agents = [], tab = 'overview', url: trackerUrl = 'https://example.test/PAN-1', output = '', browserTabs = [] }: Scene) {
  const closed = state === 'closed';
  const issue = {
    id: 'PAN-1', identifier: 'PAN-1', title: 'Every function', status: closed ? 'Done' : 'Todo', state: closed ? 'done' : 'todo', priority: 3, labels: [],
    url: trackerUrl, createdAt: AT, updatedAt: AT, hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1',
  } as unknown as Issue;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/command-deck/activity/')) return Response.json({ sections: agents.map(({ id, role, status }) => ({ type: role, sessionId: id, model: 'opus', status, startedAt: AT })) });
    if (url === '/api/issues/PAN-1/activity') {
      return Response.json({ issueId: 'PAN-1', title: null, trail: [], items: [{ id: 'e1', at: AT, kind: 'activity', stage: null, text: 'Work started on the login', details: null, level: 'info', source: 'work', link: null }] });
    }
    if (url.includes('/api/agents/agent-pan-1/conversation')) {
      return Response.json({ messages: [{ id: 'm1', role: 'assistant', text: 'The login works again.', createdAt: AT }], workLog: [], streaming: false });
    }
    if (url.includes('/api/agents/agent-pan-1/output')) return Response.json({ output });
    if (url === '/api/browser/tabs?issue=PAN-1') return Response.json({ tabs: browserTabs });
    if (url.endsWith('/costs')) return Response.json({ sessions: [] });
    if (url.endsWith('/conversations')) return Response.json({ conversations: [] });
    if (url.endsWith('/artifacts')) return Response.json({ artifacts: [] });
    if (url.endsWith('/plan')) return Response.json(null);
    if (url.endsWith('/tasks')) return Response.json({ issueId: 'PAN-1', workspacePath: '/tmp/pan-1', tasks: [] });
    if (url.endsWith('/api/issues/PAN-1')) return Response.json(issue);
    if (url.startsWith('/api/backlog/issue-state')) {
      return Response.json({ issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' } });
    }
    if (url.includes('/planning-state')) return Response.json({ hasPlan: true, hasTasks: true, tasksCount: 1, planningComplete: true });
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: true } });
    if (url.includes('/api/workspaces/')) {
      return Response.json({
        exists: true, issueId: 'PAN-1', path: '/tmp/pan-1', frontendUrl: APP,
        containers: { api: { running: true, uptime: '2m', health: 'healthy' } },
        stackHealth: { healthy: true, reasons: [], lastObserved: AT },
      });
    }
    if (url === '/api/agent-requests') return Response.json({ requests: [] });
    if (url.startsWith('/api/playbooks/runs?')) return Response.json({ runs: [], mayDecide: false });
    return Response.json({ success: true });
  }));
  useDashboardStore.setState({
    drawer: { issueId: null, tab: 'overview' },
    issuesRaw: [issue],
    agentsById: Object.fromEntries(agents.map((agent) => [agent.id, agent])),
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state, plan: 'planned', ...derived } },
    backendPanesById: {},
    recentActivity: [],
    detailedActivity: [],
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  useDashboardStore.getState().openIssue('PAN-1', tab);

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryDefaults(['registered-projects'], { staleTime: Infinity });
  queryClient.setQueryData(['registered-projects'], [{ key: 'od', name: 'Overdeck', path: '/p', issuePrefixes: ['PAN'] }]);
  render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <TestDeckNavigationProvider navigation={{ openInDeck: vi.fn() }}><IssueDrawer /></TestDeckNavigationProvider>
      </DialogProvider>
    </QueryClientProvider>,
  );
  return within(screen.getByTestId('issue-drawer'));
}

/** The bodies of the POST requests to one address. */
const posted = (path: string) => vi.mocked(fetch).mock.calls
  .filter(([input, init]) => String(input) === path && init?.method === 'POST')
  .map(([, init]) => (init?.body ? JSON.parse(String(init.body)) as unknown : undefined));

const band = () => within(screen.getByTestId('issue-top-band'));

beforeEach(() => {
  resetDrawerIssueSubscriptionForTest();
  transport.request.mockResolvedValue({ editors: [] });
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  useConnectionState.setState({ liveSnapshot: true });
});
afterEach(() => {
  cleanup();
  useConnectionState.setState({ liveSnapshot: false });
  vi.unstubAllGlobals();
});

describe('the drawer has every function of the small issue panels (PAN-8031)', () => {
  it('Start, for a planned issue', async () => {
    openDrawer({ state: 'planned' });
    expect(await band().findByRole('button', { name: 'Start work' })).toBeEnabled();
  });

  it('Resume, for requested changes whose agent has stopped', async () => {
    openDrawer({ state: 'changes-requested', derived: { pr: { ...PR, reviewState: 'changes-requested' } }, agents: [workAgent('stopped')] });
    fireEvent.click(await screen.findByTestId('issue-action-overflow-button'));
    expect(await screen.findByTestId('issue-action-resumeSession')).toBeEnabled();
  });

  it('Merge, for an issue that is ready', async () => {
    openDrawer({ state: 'ready', derived: { pr: { ...PR, reviewState: 'approved' } } });
    expect(await band().findByRole('button', { name: 'Merge to main' })).toBeEnabled();
  });

  it('"Delete workspace", for a closed issue', async () => {
    const drawer = openDrawer({ state: 'closed' });
    // The action needs the workspace to be known.
    await drawer.findByTestId('drawer-details-test-stack');
    fireEvent.click(await screen.findByTestId('issue-action-overflow-button'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Danger' }));
    expect(await screen.findByTestId('issue-action-destroyWorkspace')).toHaveTextContent('Delete workspace');
  });

  it('the link to the tracker, "Full page" and close', () => {
    const drawer = openDrawer({ state: 'planned' });
    expect(drawer.getByTestId('header-tracker-link')).toBeInTheDocument();
    expect(drawer.getByRole('button', { name: 'Full page' })).toBeInTheDocument();
    fireEvent.click(drawer.getByRole('button', { name: 'Close issue drawer' }));
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
  });

  it('the message box, for the agent of the issue', async () => {
    const drawer = openDrawer({ state: 'working', agents: [workAgent('running')] });
    expect(await drawer.findByTestId('issue-message-dock')).toHaveTextContent('To Work agent');
    expect(await drawer.findByRole('textbox')).toBeInTheDocument();
  });

  it('the test stack with the app and its actions', async () => {
    const drawer = openDrawer({ state: 'ready', derived: { pr: PR } });
    const stack = within(await drawer.findByTestId('drawer-details-test-stack'));
    expect(stack.getByRole('heading', { name: 'Test stack' })).toBeInTheDocument();
    expect(stack.getByRole('link', { name: 'feature-pan-1.overdeck.localhost' })).toHaveAttribute('href', APP);
    for (const name of ['View logs', 'Restart', 'Rebuild', 'Stop', 'Remove workspace']) {
      expect(stack.getByRole('button', { name })).toBeEnabled();
    }
  });

  it('the transcript of an agent, in Conversation', async () => {
    const drawer = openDrawer({ state: 'working', agents: [workAgent('running')], tab: 'conversation' });
    expect(await drawer.findByText('The login works again.')).toBeInTheDocument();
  });

  it('the timeline of the issue, in Activity', async () => {
    const drawer = openDrawer({ state: 'working', tab: 'activity' });
    expect(await drawer.findByText('Work started on the login')).toBeInTheDocument();
  });
});

describe('the drawer has every function of the Simple page (PAN-8033)', () => {
  it('gets a stuck issue going again, at the top', async () => {
    openDrawer({ state: 'working', derived: { attention: 'stuck' }, agents: [workAgent('stuck')] });
    fireEvent.click(await band().findByRole('button', { name: 'Recover agent' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/recover')).toHaveLength(1));
  });

  it('tells the agent to fix what the review found, at the top', async () => {
    openDrawer({ state: 'changes-requested', derived: { agentLive: true, pr: { ...PR, reviewState: 'changes-requested' } }, agents: [workAgent('running')] });
    fireEvent.click(await band().findByRole('button', { name: 'Tell the agent to fix them' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/tell')).toEqual([{ message: 'Please address the review findings and get this back to green.' }]));
  });

  it('shows what changed, in Changes', async () => {
    const drawer = openDrawer({ state: 'merged', derived: { pr: { ...PR, merged: true } }, tab: 'changes' });
    const facts = within(await drawer.findByTestId('issue-merge-facts'));
    expect(facts.getByText('Merged')).toBeInTheDocument();
    expect(facts.getByRole('link', { name: '#7' })).toHaveAttribute('href', PR.url);
  });

  it('shows the screen of an agent whose question cannot be quoted, in the card at the top', async () => {
    openDrawer({
      state: 'working', derived: { agentLive: true, attention: 'needs-you' }, output: 'Keep the old table?\n1. Yes\n2. No\n',
      agents: [workAgent('running', { hasPendingQuestion: true, pendingInputKinds: ['paneQuestion'] } as Partial<Agent>)],
    });
    const card = within(await band().findByTestId('question-card'));
    expect(await card.findByText(/Keep the old table\?/)).toHaveTextContent('1. Yes 2. No');
  });

  it('tells the work in sentences, with its time and the open browser tabs, under "Latest"', async () => {
    const drawer = openDrawer({
      state: 'working', derived: { agentLive: true }, agents: [workAgent('running', { startedAt: new Date(Date.now() - 12 * 60_000).toISOString() })],
      browserTabs: [{ tabId: 'tab-1', navStatus: { _tag: 'Success', url: 'http://localhost:5173/login', title: 'Login' } } as unknown as BrowserTabSnapshot],
    });
    expect(await within(await drawer.findByTestId('work-story')).findByText('The login works again.')).toBeInTheDocument();
    expect(drawer.getByText('started 12m ago')).toBeInTheDocument();
    expect(within(await drawer.findByRole('region', { name: 'Open browser tabs' })).getByRole('link', { name: /Login/ })).toHaveAttribute('href', '/m/browser?tab=tab-1');
    fireEvent.click(drawer.getByRole('button', { name: 'The whole story' }));
    await waitFor(() => expect(useDashboardStore.getState().drawer.tab).toBe('short'));
  });

  it('names who works on it, in Conversation', async () => {
    const drawer = openDrawer({
      state: 'merged', derived: { pr: { ...PR, merged: true } }, tab: 'conversation',
      agents: [workAgent('stopped'), workAgent('stopped', { id: 'planning-pan-1', role: 'plan' }), workAgent('stopped', { id: 'agent-pan-1-review', role: 'review' })],
    });
    const list = within(await drawer.findByRole('list', { name: 'Who worked on this issue' }));
    for (const name of ['Work agent', 'Planner', 'Review']) expect(list.getByText(name)).toBeInTheDocument();
  });

  it('asks a person for help, in Actions', async () => {
    const url = 'https://github.com/eltmon/overdeck/issues/1';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openDrawer({ state: 'planned', url });
    fireEvent.click(await screen.findByTestId('issue-action-overflow-button'));
    await screen.findByRole('menuitem', { name: 'Get help' });
    // The menu renders its items anew when an answer arrives, so the press takes the newest one.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Get help' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(getHelpUrl({ identifier: 'PAN-1', title: 'Every function', url }), '_blank', expect.anything()));
    open.mockRestore();
  });
});

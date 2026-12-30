/** PAN-8026 (WI-3, WI-4) — the drawer and the full page have the same top for one issue, in every state, and one message box on every tab. */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { ISSUE_STATES, WS_METHODS } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  subscribe: vi.fn(() => vi.fn()),
  request: vi.fn(),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('../../lib/wsTransport', () => ({ getTransport: () => transport, dashboardMutationJsonHeaders: transport.dashboardMutationJsonHeaders }));
vi.mock('../chat/ConversationPanel', () => ({ ConversationPanel: () => <div data-composer-editor="" /> }));
vi.mock('../XTerminal', () => ({ XTerminal: () => null }));

import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useConnectionState } from '../../lib/connectionState';
import { useDashboardStore } from '../../lib/store';
import type { Agent, Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { IssueDrawer } from '../drawer/IssueDrawer';
import { resetDrawerIssueSubscriptionForTest } from '../drawer/useDrawerData';
import { IssueMissionControl } from '../Stage/cockpit/IssueMissionControl';

const AT = '2026-12-29T10:00:00.000Z';
const PR = { url: 'https://example.test/pull/7', number: 7, reviewState: 'none', checks: 'pending', mergeable: true };
const TABS = ['overview', 'session', 'tasks', 'plan', 'changes', 'activity', 'discussion', 'skills'].map((tab) => `drawer-tab-${tab}`);

function agent(over: Partial<Agent> = {}): Agent {
  return { id: 'agent-pan-1', issueId: 'PAN-1', runtime: 'claude-code', model: 'claude-opus-5', status: 'running', startedAt: AT, consecutiveFailures: 0, killCount: 0, role: 'work', ...over };
}
const QUESTION = {
  hasPendingQuestion: true, pendingInputKinds: ['askUserQuestion'],
  pendingAskUserQuestion: { toolUseId: 'tool-1', askedAt: AT, questions: [{ question: 'Which storage path?', options: [{ label: 'Left' }, { label: 'Right' }] }] },
} as Partial<Agent>;

interface Scene { state: string; derived?: Record<string, unknown>; agents?: Agent[]; button: string | null; card?: true }

const PER_STATE: Record<(typeof ISSUE_STATES)[number], Omit<Scene, 'state'>> = {
  backlog: { button: 'Plan and start…' },
  parked: { button: 'Unpark' },
  planned: { button: 'Release for pickup' },
  working: { agents: [agent()], button: null },
  'in-review': { derived: { pr: PR }, button: 'Open pull request' },
  'changes-requested': { derived: { pr: { ...PR, reviewState: 'changes-requested' } }, agents: [agent()], button: 'Tell the agent to fix them' },
  ready: { derived: { pr: { ...PR, reviewState: 'approved', checks: 'green' } }, button: 'Merge to main' },
  merged: { derived: { pr: { ...PR, merged: true }, closeOut: { status: 'held', reason: 'no merged pull request finishes it', details: '#7 merged without closing it.', needsYou: true } }, button: 'Close out' },
  closed: { button: 'Reopen' },
};
const SCENES: Array<[string, Scene]> = [
  ...ISSUE_STATES.map((state): [string, Scene] => [state, { state, ...PER_STATE[state] }]),
  ['a question', { state: 'working', agents: [agent(QUESTION)], button: 'Send', card: true }],
  ['a paused agent', { state: 'working', agents: [agent({ paused: true, pausedReason: 'Operator pause' })], button: 'Let agent continue' }],
  ['a stopped agent', { state: 'working', agents: [agent({ status: 'stopped' })], button: 'Recover agent' }],
  ['a refused merge', { state: 'in-review', derived: { pr: { ...PR, reviewState: 'approved', checks: 'green', mergeable: false }, mergeRefusal: { text: 'GitHub refuses the merge. Update the branch.', url: PR.url } }, button: 'Open pull request' }],
];

function setScene({ state, derived, agents = [] }: Scene) {
  const planned = state !== 'backlog';
  const closed = state === 'closed';
  const issue = {
    id: 'PAN-1', identifier: 'PAN-1', title: 'One top', status: closed ? 'Done' : 'Todo', state: closed ? 'done' : 'todo', priority: 3, labels: state === 'planned' ? ['ready'] : [],
    url: 'https://example.test/PAN-1', createdAt: AT, updatedAt: AT, hasPlan: planned, hasTasks: planned,
  } as unknown as Issue;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/command-deck/activity/')) return Response.json({ sections: agents.map(({ id, role, status }) => ({ type: role, sessionId: id, model: 'opus', status, startedAt: AT, ...(status === 'stopped' ? { presence: 'ended' } : {}) })) });
    if (url === '/api/issues/PAN-1/activity') return Response.json({ issueId: 'PAN-1', title: null, trail: [], items: [] });
    if (url.endsWith('/costs')) return Response.json({ sessions: [] });
    if (url.endsWith('/conversations')) return Response.json({ conversations: [] });
    if (url.endsWith('/artifacts')) return Response.json({ artifacts: [] });
    if (url.endsWith('/plan')) return Response.json(null);
    if (url.endsWith('/tasks')) return Response.json({ issueId: 'PAN-1', workspacePath: '/tmp/pan-1', tasks: [] });
    if (url.endsWith('/api/issues/PAN-1')) return Response.json(issue);
    if (url.startsWith('/api/backlog/issue-state')) {
      return Response.json({ issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, state: { ready: true, planned, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' } });
    }
    if (url.includes('/planning-state')) return Response.json({ hasPlan: planned, hasTasks: planned, tasksCount: planned ? 1 : 0, planningComplete: planned });
    if (url.includes('/api/workspaces/')) return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
    if (url === '/api/agent-requests') return Response.json({ requests: [] });
    if (url === '/api/questions') return Response.json({ questions: [], endedIds: [] });
    return Response.json({});
  }));
  useDashboardStore.setState({
    bootstrapped: true, issuesRaw: [issue], agentsById: Object.fromEntries(agents.map((entry) => [entry.id, entry])), backendPanesById: {}, recentActivity: [], detailedActivity: [],
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state, ...derived } },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

function open(view: 'drawer' | 'page', tab: string, launcher: ReactNode = null): QueryClient {
  if (view === 'drawer') useDashboardStore.getState().openIssue('PAN-1', tab);
  else window.history.replaceState(null, '', `/?tab=${tab}`);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        {view === 'drawer' ? <IssueDrawer /> : (
          <IssueMissionControl issueId="PAN-1" title="One top" branch="feature/pan-1" launcher={launcher} agentDock={null} actionDock={null} timeline={null} onOpenPane={vi.fn()} />
        )}
      </DialogProvider>
    </QueryClientProvider>,
  );
  return client;
}

function close() {
  cleanup();
  resetDrawerIssueSubscriptionForTest();
  useDashboardStore.getState().closeIssue();
}

/** What the top of one view shows, after its reads have settled. */
async function topOf(view: 'drawer' | 'page', scene: Scene) {
  setScene(scene);
  const client = open(view, 'conversation');
  const buttons = () => within(screen.getByTestId('issue-top-band')).queryAllByRole('button').map((button) => button.textContent);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await waitFor(() => (scene.button ? expect(buttons()).toContain(scene.button) : expect(buttons()).toEqual([])));
  const band = screen.getByTestId('issue-top-band');
  const top = {
    headline: within(band).getByTestId('status-narrative').textContent,
    next: within(band).getByTestId('status-narrative-next').textContent,
    reasons: within(band).getByTestId('issue-band-reasons').textContent,
    buttons: buttons(),
    cards: within(band).queryAllByTestId('question-card').length,
    actions: screen.getAllByTestId('issue-action-overflow-button').filter((button) => button.textContent?.includes('Actions')).length,
    answer: screen.queryAllByRole('button', { name: /^Answer/ }).length,
    activeAgentCard: screen.queryAllByText('Active agent').length,
    tabs: within(screen.getByTestId('drawer-tabs')).getAllByRole('tab').map((tab) => tab.getAttribute('data-testid')),
  };
  close();
  return top;
}

beforeEach(() => {
  resetDrawerIssueSubscriptionForTest();
  transport.request.mockImplementation((connect: (client: Record<string, unknown>) => unknown) => connect({ [WS_METHODS.getAvailableEditors]: async () => ({ editors: [] }) }));
  useConnectionState.setState({ serverReachable: true, streamLive: true, liveSnapshot: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false });
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set(), reopenId: null });
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the message box of an issue', () => {
  const SESSION_TABS = new Set(['conversation', 'terminal']);
  const TAB_VALUES = ['overview', 'conversation', 'short', 'terminal', 'tasks', 'plan', 'changes', 'activity', 'discussion', 'skills'];

  it.each(['drawer', 'page'] as const)('is there once on every tab of the %s', async (view) => {
    setScene({ state: 'working', agents: [agent()], button: null });
    for (const tab of TAB_VALUES) {
      open(view, tab, <button type="button">Launch</button>);
      await screen.findByTestId('issue-top-band');
      expect({ tab, boxes: document.querySelectorAll('[data-composer-editor]').length }).toEqual({ tab, boxes: tab === 'terminal' ? 0 : 1 });
      expect({ tab, docks: screen.queryAllByTestId('issue-message-dock').length }).toEqual({ tab, docks: SESSION_TABS.has(tab) ? 0 : 1 });
      close();
    }
  });
});

describe('the top of an issue', () => {
  it.each(SCENES)('is the same in the drawer and on the full page: %s', async (_name, scene) => {
    const drawer = await topOf('drawer', scene);
    const page = await topOf('page', scene);
    expect(page).toEqual(drawer);
    expect(drawer).toMatchObject({ cards: scene.card ? 1 : 0, actions: 1, answer: 0, activeAgentCard: 0, tabs: TABS });
    if (!scene.card) expect(drawer.buttons).toEqual(scene.button ? [scene.button] : []);
  });
});

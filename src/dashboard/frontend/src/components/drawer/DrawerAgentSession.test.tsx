import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Agent } from '../../types';
import type { DerivedIssueState } from '@overdeck/contracts';
import { useDashboardStore } from '../../lib/store';
import { useConnectionState } from '../../lib/connectionState';
import type { Conversation } from '../CommandDeck/ConversationList';
import { DrawerAgentSession, pickDefaultDrawerAgent, pickDefaultSessionId, sortIssueAgents } from './DrawerAgentSession';
import type { ActivitySection } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { agentDisplayName } from '../../lib/agentConversation';

const useQueryMock = vi.fn(() => ({ data: null }));
vi.mock('@tanstack/react-query', () => ({
  // The pinned questions (PAN-8359) are not what these tests are about: no feed, no card.
  useQuery: (...args: unknown[]) =>
    (args[0] as { queryKey?: readonly unknown[] } | undefined)?.queryKey?.[0] === 'agent-questions' ? { data: undefined } : useQueryMock(...args),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('../chat/ConversationPanel', () => ({
  ConversationPanel: ({ agentId, conversation, viewMode }: { agentId?: string; conversation: { name: string; tmuxSession: string }; viewMode: string }) => (
    <div data-testid="conversation-panel" data-conversation={conversation.name} data-session={conversation.tmuxSession} data-view={viewMode}>{agentId}</div>
  ),
}));

// The live stream needs a server; these tests read the messages over HTTP.
vi.mock('../chat/useConversationMessagesStream', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chat/useConversationMessagesStream')>()),
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
}));

/** Each mount of the real terminal opens its own socket. */
const terminalMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../XTerminal', () => ({
  XTerminal: ({ sessionName, wayOut }: { sessionName: string; wayOut?: import('react').ReactNode }) => (
    <div data-testid="xterminal" data-mount={useState(() => ++terminalMounts.count)[0]}>{sessionName}{wayOut}</div>
  ),
}));

vi.mock('../issue-view/StartAgentCta', () => ({
  StartAgentCta: () => <button type="button">Start agent</button>,
}));

vi.mock('../../hooks/useConversationUiState', () => ({
  useConversationUiState: () => ({ hideToolCalls: false, toggleHideToolCalls: vi.fn() }),
}));

vi.mock('../CommandDeck/styles/command-deck.module.css', () => ({
  default: {
    conversationAboutToggle: 'conversationAboutToggle',
    conversationAboutToggleActive: 'conversationAboutToggleActive',
    terminalBranchBar: 'terminalBranchBar',
    terminalBranchBarMissing: 'terminalBranchBarMissing',
    terminalBranchBarDrift: 'terminalBranchBarDrift',
    terminalBranchBarMode: 'terminalBranchBarMode',
    terminalBranchBarText: 'terminalBranchBarText',
    viewToggle: 'viewToggle',
    viewToggleBtn: 'viewToggleBtn',
    viewToggleBtnActive: 'viewToggleBtnActive',
  },
}));

// PAN-6397 FR-16: the empty states below assume a live snapshot has applied.
beforeEach(() => {
  useConnectionState.setState({ liveSnapshot: true });
});
afterEach(() => {
  useConnectionState.setState({ liveSnapshot: false });
});

function agent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    runtime: 'claude-code',
    model: 'claude-sonnet-4-6',
    status: 'running',
    startedAt: '2026-05-22T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  };
}

describe('pickDefaultDrawerAgent', () => {
  it('returns null when there are no agents', () => {
    expect(pickDefaultDrawerAgent([])).toBeNull();
  });

  it('prefers a live work agent over other live agents', () => {
    const agents = [
      agent({ id: 'agent-review', role: 'review', status: 'running' }),
      agent({ id: 'agent-work', role: 'work', status: 'running' }),
    ];
    expect(pickDefaultDrawerAgent(agents)?.id).toBe('agent-work');
  });

  it('falls back to an ended work agent when no work agent is live', () => {
    const agents = [
      agent({ id: 'agent-review', role: 'review', status: 'running' }),
      agent({ id: 'agent-work', role: 'work', status: 'stopped' }),
    ];
    expect(pickDefaultDrawerAgent(agents)?.id).toBe('agent-work');
  });

  it('falls back to any live agent when there is no work agent', () => {
    const agents = [
      agent({ id: 'agent-plan-dead', role: 'plan', status: 'dead' }),
      agent({ id: 'agent-review-live', role: 'review', status: 'running' }),
    ];
    expect(pickDefaultDrawerAgent(agents)?.id).toBe('agent-review-live');
  });

  it('falls back to the first agent when every agent has ended', () => {
    const agents = [
      agent({ id: 'agent-a', role: 'review', status: 'failed' }),
      agent({ id: 'agent-b', role: 'plan', status: 'stopped' }),
    ];
    expect(pickDefaultDrawerAgent(agents)?.id).toBe('agent-a');
  });
});

function linkedConversation(overrides: Partial<Conversation> & { name: string }): Conversation {
  return {
    id: 1,
    tmuxSession: `conv-${overrides.name}`,
    status: 'active',
    cwd: '/home/me/hoff',
    issueId: 'PAN-1',
    createdAt: '2026-12-19T13:46:00.000Z',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: true,
    ...overrides,
  };
}

describe('pickDefaultSessionId (PAN-6824)', () => {
  const live = linkedConversation({ name: '20261219-6193' });
  const ended = linkedConversation({ name: '20261218-3353', sessionAlive: false });

  it('keeps a live work agent first', () => {
    expect(pickDefaultSessionId([agent({ id: 'agent-work', role: 'work' })], [live], 'PAN-1')).toBe('agent-work');
  });

  it('prefers a live conversation over a review agent and an ended work agent', () => {
    expect(pickDefaultSessionId([agent({ id: 'agent-review', role: 'review' })], [live], 'PAN-1')).toBe('20261219-6193');
    expect(pickDefaultSessionId([agent({ id: 'agent-work', role: 'work', status: 'stopped' })], [live], 'PAN-1')).toBe('20261219-6193');
  });

  it('never lets an unlinked chat displace an agent, and uses it when there is none (PAN-6829)', () => {
    const chat = linkedConversation({ name: '20261219-9034', issueId: null });
    expect(pickDefaultSessionId([agent({ id: 'agent-work', role: 'work', status: 'stopped' })], [chat], 'PAN-1')).toBe('agent-work');
    expect(pickDefaultSessionId([], [chat], 'PAN-1')).toBe('20261219-9034');
  });

  it('treats a conversation linked to another issue as a visitor (PAN-6829)', () => {
    const other = linkedConversation({ name: '20261219-aaaa', issueId: 'PAN-2' });
    expect(pickDefaultSessionId([agent({ id: 'agent-work', role: 'work', status: 'stopped' })], [other], 'PAN-1')).toBe('agent-work');
  });

  it('takes the conversation that wrote the commits before a reviewer, never before a work agent (PAN-7324)', () => {
    const author = {
      ...linkedConversation({ name: '20261224-41cb', issueId: 'PAN-2', sessionAlive: false }),
      issueWork: { reasons: ['commits' as const], pullRequests: [7], alsoWorkedOn: ['PAN-2'] },
    };
    expect(pickDefaultSessionId([agent({ id: 'agent-review', role: 'review' })], [author], 'PAN-1')).toBe('20261224-41cb');
    expect(pickDefaultSessionId([agent({ id: 'agent-work', role: 'work', status: 'stopped' })], [author], 'PAN-1')).toBe('agent-work');
  });

  it('never chooses one that only ran in a checkout of the issue (PAN-8029)', () => {
    const visitor = { ...linkedConversation({ name: '20261229-5555', issueId: null }), checkout: 'web' };
    const started = { ...linkedConversation({ name: '20261229-6666', issueId: null }), checkout: '' };
    expect(pickDefaultSessionId([], [visitor, started], 'PAN-1')).toBeNull();
    expect(pickDefaultSessionId([], [visitor, ended], 'PAN-1')).toBe('20261218-3353');
    expect(pickDefaultSessionId([agent({ id: 'agent-review', role: 'review' })], [visitor], 'PAN-1')).toBe('agent-review');
  });

  it('prefers any agent over an ended conversation, and an ended conversation over nothing', () => {
    expect(pickDefaultSessionId([agent({ id: 'agent-work', role: 'work', status: 'stopped' })], [ended], 'PAN-1')).toBe('agent-work');
    expect(pickDefaultSessionId([], [ended], 'PAN-1')).toBe('20261218-3353');
    expect(pickDefaultSessionId([], [], 'PAN-1')).toBeNull();
  });
});

describe('DrawerAgentSession with a linked conversation (PAN-6824)', () => {
  const working = linkedConversation({ name: '20261219-6193', title: 'GitHub call attribution', isWorking: true, branch: 'feature/pan-1' });
  const older = linkedConversation({ name: '20261218-3353', title: 'GitHub polling PRD' });

  it('renders the real conversation row instead of the no-agent surface', () => {
    render(
      <DrawerAgentSession view="conversation" agents={[]} conversations={[working]} agentId={working.name}
        onSelectAgent={vi.fn()} onChangeView={vi.fn()} issueId="PAN-1" layout="conversation-header" />,
    );
    const panel = screen.getByTestId('conversation-panel');
    expect(panel).toHaveAttribute('data-conversation', '20261219-6193');
    expect(panel).toHaveAttribute('data-session', 'conv-20261219-6193');
    expect(screen.getByTestId('drawer-agent-name')).toHaveTextContent('GitHub call attribution');
    expect(screen.getByTestId('drawer-agent-status')).toHaveTextContent('working');
    expect(screen.getByTestId('drawer-agent-meta')).toHaveTextContent('feature/pan-1');
    expect(screen.queryByTestId('drawer-start-surface')).not.toBeInTheDocument();
  });

  it.each([
    ['ended', { sessionAlive: false, machineState: 'online' }, 'You can read it here. To reply or link it to another ticket, open it on studio.'],
    ['live', { sessionAlive: true, machineState: 'online' }, 'a linked machine. To link it to another ticket, open it on studio.'],
  ] as const)("says that a linked machine's %s conversation runs there, and opens it (PAN-8029)", (_name, over, words) => {
    const remote = linkedConversation({ name: '@env-1/20261220-0001', origin: 'linked', machineLabel: 'studio.local', ...over });
    const props = { view: 'conversation', agents: [], onSelectAgent: vi.fn(), onChangeView: vi.fn(), issueId: 'PAN-1', layout: 'conversation-header' } as const;
    const { rerender } = render(<DrawerAgentSession {...props} conversations={[remote]} agentId={remote.name} />);
    expect(screen.getByTestId('linked-machine-notice')).toHaveTextContent(`This conversation runs on studio, a linked machine.`);
    expect(screen.getByTestId('linked-machine-notice')).toHaveTextContent(words);
    fireEvent.click(screen.getByRole('button', { name: 'Open on studio' }));
    expect(window.location.pathname).toBe('/conv/@env-1/20261220-0001');
    window.history.replaceState(null, '', '/');
    rerender(<DrawerAgentSession {...props} conversations={[working]} agentId={working.name} />);
    expect(screen.queryByTestId('linked-machine-notice')).not.toBeInTheDocument();
  });

  it('shows the pick-up fix above an idle conversation, and not while one is working (PAN-6829)', () => {
    const pr = { url: 'https://github.com/o/r/pull/7', number: 7, reviewState: 'review-requested', checks: 'green', mergeable: true } as const;
    const seed = (prOutsidePipeline: NonNullable<DerivedIssueState['prOutsidePipeline']>) => useDashboardStore.setState({
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'in-review', pr, prOutsidePipeline } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    const tab = (
      <DrawerAgentSession view="conversation" agents={[]} conversations={[older]} agentId={older.name}
        onSelectAgent={vi.fn()} issueId="PAN-1" layout="conversation-header" />
    );

    seed({ prNumber: 7, fix: 'Run `pan review request PAN-1`.' });
    const { unmount } = render(tab);
    expect(screen.getByTestId('drawer-no-agent-pr-notice')).toHaveTextContent('pan review request PAN-1');
    expect(screen.getByTestId('conversation-panel')).toHaveAttribute('data-conversation', older.name);
    unmount();

    seed({ prNumber: 7, fix: 'Let it finish.', workingConversation: older.name });
    render(tab);
    expect(screen.queryByTestId('drawer-no-agent-pr-notice')).not.toBeInTheDocument();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('never shows the fix above an unlinked chat that is working, and keeps the start controls once it stops (PAN-6829)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1', state: 'in-review',
          pr: { url: 'https://github.com/o/r/pull/7', number: 7, reviewState: 'review-requested', checks: 'green', mergeable: true },
          prOutsidePipeline: { prNumber: 7, fix: 'Run `git -C /hoff switch --detach`.', worktreePath: '/hoff' },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    const chat = linkedConversation({ name: '20261219-9034', issueId: null, isWorking: true });
    const tab = (conversation: Conversation) => (
      <DrawerAgentSession view="conversation" agents={[]} conversations={[conversation]} agentId={conversation.name}
        onSelectAgent={vi.fn()} issueId="PAN-1" layout="conversation-header" />
    );
    const { rerender } = render(tab(chat));
    expect(screen.getByTestId('drawer-agent-status')).toHaveTextContent('working');
    expect(screen.queryByTestId('drawer-no-agent-pr-notice')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start agent' })).not.toBeInTheDocument();

    rerender(tab({ ...chat, isWorking: false }));
    expect(screen.getByTestId('drawer-no-agent-pr-notice')).toHaveTextContent('switch --detach');
    expect(screen.getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('shows no no-agent PR notice or Start CTA for a visited conversation before a live snapshot (PAN-6397 FR-16)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1', state: 'in-review',
          pr: { url: 'https://github.com/o/r/pull/7', number: 7, reviewState: 'review-requested', checks: 'green', mergeable: true },
          prOutsidePipeline: { prNumber: 7, fix: 'Run `git -C /hoff switch --detach`.', worktreePath: '/hoff' },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    useConnectionState.setState({ liveSnapshot: false });
    const chat = linkedConversation({ name: '20261219-9035', issueId: null, isWorking: false });
    render(
      <DrawerAgentSession view="conversation" agents={[]} conversations={[chat]} agentId={chat.name}
        onSelectAgent={vi.fn()} issueId="PAN-1" layout="conversation-header" />,
    );
    expect(screen.queryByTestId('drawer-no-agent-pr-notice')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start agent' })).not.toBeInTheDocument();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('PAN-7454: an agent shown through its conversation row says what it does, never a guessed "idle"', () => {
    // GET /api/issues/:id/conversations sends an agent's row without `isWorking`.
    const row = linkedConversation({ name: 'agent-pan-1', tmuxSession: 'agent-pan-1' });
    delete (row as { isWorking?: boolean }).isWorking;
    const section = { type: 'work', sessionId: 'agent-pan-1', model: 'claude-opus-5-6', startedAt: '2026-12-26T22:50:27.992Z', duration: 60, status: 'running' };
    const tab = (sections?: ActivitySection[]) => (
      <DrawerAgentSession view="conversation" agents={[]} conversations={[row]} agentId={row.name} sections={sections}
        onSelectAgent={vi.fn()} issueId="PAN-1" layout="conversation-header" />
    );
    const status = () => screen.getByTestId('drawer-agent-status').textContent;
    const { rerender } = render(tab());
    expect(status()).toBe('open');
    rerender(tab([{ ...section, presence: 'active' }]));
    expect(status()).toBe('working');
    rerender(tab([{ ...section, presence: 'idle', runningBackgroundTaskCount: 1 }]));
    expect(status()).toBe('waiting for a command it started');
  });

  it('PAN-7454: the agent header uses the same words, and its dot pulses only for live work', () => {
    const section: ActivitySection = { type: 'work', sessionId: 'agent-pan-1', model: 'claude-opus-5-6', startedAt: '2026-12-26T22:50:27.992Z', duration: 60, status: 'running', presence: 'active' };
    const tab = (presence: ActivitySection['presence']) => (
      <DrawerAgentSession view="conversation" agents={[agent({ id: 'agent-pan-1', role: 'work' })]} agentId="agent-pan-1" sections={[{ ...section, presence }]}
        onSelectAgent={vi.fn()} issueId="PAN-1" layout="conversation-header" />
    );
    const { rerender } = render(tab('active'));
    expect(screen.getByTestId('drawer-agent-status')).toHaveTextContent('working');
    expect(screen.getByTestId('drawer-agent-pulse')).toBeInTheDocument();
    rerender(tab('idle'));
    expect(screen.getByTestId('drawer-agent-status')).toHaveTextContent('idle');
    expect(screen.queryByTestId('drawer-agent-pulse')).toBeNull();
  });

  it('PAN-7454: an open terminal stays when the agent ends, so it can say so', () => {
    const tab = (status: string) => (
      <DrawerAgentSession view="terminal" agents={[agent({ id: 'agent-pan-1', role: 'work', status })]} agentId="agent-pan-1" onSelectAgent={vi.fn()} />
    );
    const { rerender, unmount } = render(tab('running'));
    const mount = () => Number(screen.getByTestId('xterminal').getAttribute('data-mount'));
    const first = mount();
    rerender(tab('stopped'));
    expect(mount()).toBe(first);
    // Resumed: a fresh terminal attaches to the agent that runs now.
    rerender(tab('running'));
    expect(mount()).toBe(first + 1);
    unmount();
    render(tab('stopped'));
    expect(screen.queryByTestId('xterminal')).toBeNull();
  });

  it('opens the terminal of a live conversation and disables it for an ended one', () => {
    const props = { agents: [], onSelectAgent: vi.fn(), onChangeView: vi.fn(), layout: 'conversation-header' as const };
    const { rerender } = render(<DrawerAgentSession {...props} view="terminal" conversations={[working]} agentId={working.name} />);
    expect(screen.getByTestId('conversation-panel')).toHaveAttribute('data-view', 'terminal');
    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeEnabled();

    const ended = { ...working, sessionAlive: false };
    rerender(<DrawerAgentSession {...props} view="conversation" conversations={[ended]} agentId={ended.name} />);
    expect(screen.getByRole('tab', { name: /^Terminal/ })).toBeDisabled();
    expect(screen.getByTestId('drawer-agent-status')).toHaveTextContent('ended');
  });

  it('Short tells the story in sentences, without the transcript and its Tools button (PAN-8026)', () => {
    useQueryMock.mockImplementation((...args: unknown[]) => ({
      data: (args[0] as { queryKey: unknown[] }).queryKey[0] === 'conversation-messages'
        ? { messages: [{ id: 'a1', role: 'assistant', text: 'The login works again.', createdAt: '2026-05-22T00:01:00.000Z' }], workLog: [], streaming: false }
        : null,
    }) as { data: null });
    try {
      const onChangeView = vi.fn();
      render(<DrawerAgentSession view="short" agents={[agent({ id: 'agent-work', role: 'work' })]} agentId="agent-work" onSelectAgent={() => {}} onChangeView={onChangeView} issueId="PAN-1" layout="conversation-header" />);
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Conversation', 'Short', 'Terminal']);
      expect(screen.getByRole('tab', { name: 'Short' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('The login works again.')).toBeInTheDocument();
      expect(screen.queryByTestId('conversation-panel')).toBeNull();
      expect(screen.queryByText('Tools')).toBeNull();
      fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }));
      expect(onChangeView).toHaveBeenCalledWith('conversation');
    } finally {
      useQueryMock.mockImplementation(() => ({ data: null }));
    }
  });

  it('PAN-8031: says when a live agent was last active, after its status, and nothing for an ended one', () => {
    const lastActivity = new Date(Date.now() - 125_000).toISOString();
    const tab = (overrides: Partial<Agent>) => (
      <DrawerAgentSession view="conversation" agents={[agent({ id: 'agent-pan-1', role: 'work', lastActivity, ...overrides })]} agentId="agent-pan-1" onSelectAgent={() => {}} layout="conversation-header" />
    );
    const { rerender } = render(tab({}));
    expect(screen.getByTestId('drawer-agent-active')).toHaveTextContent('active 2m ago');
    expect(screen.getByTestId('drawer-agent-meta')).toHaveTextContent(/^active·active 2m ago·/);
    rerender(tab({ lastActivity: undefined }));
    expect(screen.queryByTestId('drawer-agent-active')).toBeNull();
    expect(screen.getByTestId('drawer-agent-meta')).not.toHaveTextContent('··');
    rerender(tab({ status: 'stopped' }));
    expect(screen.queryByTestId('drawer-agent-active')).toBeNull();
  });

  it('keeps conversations in the menu while an agent is shown', () => {
    const onSelectAgent = vi.fn();
    const reviewer = agent({ id: 'agent-pan-1-review', role: 'review' });
    render(
      <DrawerAgentSession view="conversation" agents={[reviewer]} conversations={[working, older]} agentId={reviewer.id}
        onSelectAgent={onSelectAgent} layout="conversation-header" />,
    );
    fireEvent.click(screen.getByTestId('drawer-agent-picker'));
    fireEvent.click(screen.getByTestId('drawer-conversation-option-20261218-3353'));
    expect(onSelectAgent).toHaveBeenCalledWith('20261218-3353');
    expect(screen.queryByTestId('drawer-agent-menu')).not.toBeInTheDocument();
  });

  it('offers conversations in the toolbar select', () => {
    const onSelectAgent = vi.fn();
    render(<DrawerAgentSession view="conversation" agents={[]} conversations={[working, older]} agentId={working.name} onSelectAgent={onSelectAgent} />);
    fireEvent.change(screen.getByLabelText('Select agent session'), { target: { value: older.name } });
    expect(onSelectAgent).toHaveBeenCalledWith('20261218-3353');
  });
});

describe('sortIssueAgents', () => {
  it('keeps stopped agents and orders work, coordinator, lanes, test, planning, strike', () => {
    const agents = [
      agent({ id: 'strike-pan-1', role: 'strike', status: 'stopped' }),
      agent({ id: 'planning-pan-1', role: 'plan', status: 'stopped' }),
      agent({ id: 'agent-pan-1-review-security', role: 'review', status: 'stopped' }),
      agent({ id: 'agent-pan-1-test', role: 'test', status: 'stopped' }),
      agent({ id: 'agent-pan-1-review', role: 'review', status: 'stopped' }),
      agent({ id: 'agent-pan-1', role: 'work', status: 'stopped' }),
    ];

    expect(sortIssueAgents(agents).map((entry) => entry.id)).toEqual([
      'agent-pan-1',
      'agent-pan-1-review',
      'agent-pan-1-review-security',
      'agent-pan-1-test',
      'planning-pan-1',
      'strike-pan-1',
    ]);
  });
});

describe('DrawerAgentSession view selector', () => {
  afterEach(() => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: {}, agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('renders the selector only when onChangeView is provided', () => {
    const liveAgent = agent({ id: 'agent-work', role: 'work' });
    const { rerender } = render(
      <DrawerAgentSession
        view="conversation"
        agents={[liveAgent]}
        agentId={liveAgent.id}
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.queryByRole('tablist', { name: 'Agent session view' })).not.toBeInTheDocument();

    rerender(
      <DrawerAgentSession
        view="conversation"
        agents={[liveAgent]}
        agentId={liveAgent.id}
        onSelectAgent={vi.fn()}
        onChangeView={vi.fn()}
      />,
    );

    expect(screen.getByRole('tablist', { name: 'Agent session view' })).toBeInTheDocument();
  });

  it('disables Terminal with the fallback reason for a stopped agent with no derived state', () => {
    // No issueId on the fixture and nothing seeded in the store, so the
    // outcome derivation has no facts to work with and falls back.
    const endedAgent = agent({ id: 'agent-work', role: 'work', status: 'stopped' });
    render(
      <DrawerAgentSession
        view="conversation"
        agents={[endedAgent]}
        agentId={endedAgent.id}
        onSelectAgent={vi.fn()}
        onChangeView={vi.fn()}
      />,
    );

    const terminal = screen.getByRole('tab', {
      name: 'Terminal — Session ended — no live terminal to attach',
    });
    expect(terminal).toBeDisabled();
    expect(terminal).toHaveAttribute('title', 'Session ended — no live terminal to attach');
    expect(screen.getByRole('tab', { name: 'Conversation' })).toBeEnabled();
  });

  it('disables Terminal with the close-out reason for a stopped agent on a closed issue (PAN-4290)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-4290': { issueId: 'PAN-4290', state: 'closed' } as DerivedIssueState,
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    const endedAgent = agent({ id: 'agent-work', role: 'work', status: 'stopped', issueId: 'PAN-4290' });
    render(
      <DrawerAgentSession
        view="conversation"
        agents={[endedAgent]}
        agentId={endedAgent.id}
        onSelectAgent={vi.fn()}
        onChangeView={vi.fn()}
      />,
    );

    const terminal = screen.getByRole('tab', {
      name: 'Terminal — Stopped by close-out — no live terminal to attach',
    });
    expect(terminal).toBeDisabled();
  });

  it('disables Terminal with the no-agent reason when no agent is selected', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        agents={[]}
        agentId={null}
        onSelectAgent={vi.fn()}
        onChangeView={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', {
      name: 'Terminal — No agent selected — start work to attach a terminal',
    })).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Conversation' })).toBeEnabled();
  });

  it('shows "Nothing here yet" in the toolbar layout when the issue has no agent and no PR (PAN-5934)', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        agents={[]}
        agentId={null}
        issueId="PAN-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByText('Nothing here yet — no agent has started on this issue.')).toBeInTheDocument();
  });

  it('shows the PR notice instead of "Nothing here yet" for a draft PR with no agent (PAN-5934)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://github.com/o/r/pull/9', number: 9, reviewState: 'none', checks: 'green', mergeable: true, isDraft: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    render(
      <DrawerAgentSession
        view="conversation"
        agents={[]}
        agentId={null}
        issueId="PAN-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByText('PR #9 is a draft')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open PR #9' })).toHaveAttribute('href', 'https://github.com/o/r/pull/9');
    expect(screen.queryByText('Nothing here yet — no agent has started on this issue.')).not.toBeInTheDocument();
  });

  it('emits view changes without changing the selected agent', () => {
    const agents = [
      agent({ id: 'agent-work', role: 'work' }),
      agent({ id: 'agent-specialist', role: 'review' }),
    ];
    const onChangeView = vi.fn();
    render(
      <DrawerAgentSession
        view="conversation"
        agents={agents}
        agentId="agent-specialist"
        onSelectAgent={vi.fn()}
        onChangeView={onChangeView}
      />,
    );

    const picker = screen.getByRole('combobox', { name: 'Select agent session' });
    expect(picker).toHaveValue('agent-specialist');

    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }));

    expect(onChangeView).toHaveBeenNthCalledWith(1, 'terminal');
    expect(onChangeView).toHaveBeenNthCalledWith(2, 'conversation');
    expect(picker).toHaveValue('agent-specialist');
  });

  it('sorts every caller\'s picker centrally by lifecycle role', () => {
    const agents = [
      agent({ id: 'strike-pan-1', role: 'strike', status: 'stopped' }),
      agent({ id: 'planning-pan-1', role: 'plan', status: 'stopped' }),
      agent({ id: 'agent-pan-1-review-security', role: 'review', status: 'stopped' }),
      agent({ id: 'agent-pan-1-test', role: 'test', status: 'stopped' }),
      agent({ id: 'agent-pan-1-review', role: 'review', status: 'stopped' }),
      agent({ id: 'agent-pan-1', role: 'work', status: 'stopped' }),
    ];
    render(
      <DrawerAgentSession
        view="conversation"
        agents={agents}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual([
      'agent-pan-1',
      'agent-pan-1-review',
      'agent-pan-1-review-security',
      'agent-pan-1-test',
      'planning-pan-1',
      'strike-pan-1',
    ]);
  });
});

describe('DrawerAgentSession conversation-header layout', () => {
  afterEach(() => {
    useDashboardStore.setState({ agentsById: {}, derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
    useQueryMock.mockReturnValue({ data: null });
  });

  it('agentDisplayName names slots, workers, reviewers and roles', () => {
    expect(agentDisplayName(agent({ id: 'agent-pan-1-slot-2', role: 'work' }))).toBe('Slot 2');
    expect(agentDisplayName(agent({ id: 'agent-pan-1-worker-3', role: 'worker' }))).toBe('Worker 3');
    expect(agentDisplayName(agent({ id: 'agent-pan-1-review-security', role: 'review' }))).toBe('Security reviewer');
    expect(agentDisplayName(agent({ id: 'agent-pan-1-review-supervisor', role: 'review' }))).toBe('Review');
    expect(agentDisplayName(agent({ id: 'planning-pan-1', role: 'plan' }))).toBe('Planner');
    expect(agentDisplayName(agent({ id: 'agent-pan-1', role: 'work' }))).toBe('Work agent');
  });

  it('renders the header and meta rows and no select', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' }), agent({ id: 'agent-pan-1-review', role: 'review' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByTestId('drawer-agent-header')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-agent-meta')).toHaveTextContent('agent-pan-1');
    expect(screen.getByTestId('drawer-agent-status')).toHaveTextContent('active');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('conversation-panel')).toHaveTextContent('agent-pan-1');
  });

  it('separates the facts, with no separator at the start or the end', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' }), agent({ id: 'agent-pan-1-review', role: 'review' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    const meta = screen.getByTestId('drawer-agent-meta');
    const text = meta.textContent ?? '';
    expect(text.startsWith('active')).toBe(true);
    expect(text.endsWith('·')).toBe(false);
    const facts = meta.children.length;
    const separators = meta.querySelectorAll('[aria-hidden]');
    expect(separators.length).toBe(facts - 1);
  });

  it('a single agent has a plain name and no menu button', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByTestId('drawer-agent-name')).toHaveTextContent('Work agent');
    expect(screen.queryByTestId('drawer-agent-picker')).toBeNull();
  });

  it('the agent menu lists every agent in lifecycle order, workers included, and selects one', () => {
    const agents = [
      agent({ id: 'agent-pan-1-worker-1', role: 'worker' }),
      agent({ id: 'agent-pan-1-review', role: 'review' }),
      agent({ id: 'agent-pan-1', role: 'work' }),
    ];
    const onSelectAgent = vi.fn();
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={agents}
        agentId="agent-pan-1"
        onSelectAgent={onSelectAgent}
      />,
    );

    fireEvent.click(screen.getByTestId('drawer-agent-picker'));
    const menu = screen.getByTestId('drawer-agent-menu');
    expect(
      Array.from(menu.querySelectorAll('[data-testid^="drawer-agent-option-"]')).map((row) => row.getAttribute('data-testid')),
    ).toEqual(sortIssueAgents(agents).map((candidate) => `drawer-agent-option-${candidate.id}`));

    fireEvent.click(screen.getByTestId('drawer-agent-option-agent-pan-1-worker-1'));
    expect(onSelectAgent).toHaveBeenCalledWith('agent-pan-1-worker-1');
    expect(screen.queryByTestId('drawer-agent-menu')).toBeNull();
  });

  it('shows the start surface when the issue has no agent', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[]}
        agentId={null}
        issueId="PAN-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByText('No agent has run on this issue yet')).toBeInTheDocument();
    const surface = screen.getByTestId('drawer-start-surface');
    expect(surface).toHaveAttribute('data-section', 'StartAgentCta');
    expect(within(surface).getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
  });

  it('shows the PR notice instead of the start surface for a draft PR with no agent (PAN-5934)', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'in-review',
          pr: { url: 'https://github.com/o/r/pull/9', number: 9, reviewState: 'none', checks: 'green', mergeable: true, isDraft: true },
        },
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);

    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[]}
        agentId={null}
        issueId="PAN-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByText('PR #9 is a draft')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open PR #9' })).toHaveAttribute('href', 'https://github.com/o/r/pull/9');
    expect(screen.queryByText('No agent has run on this issue yet')).not.toBeInTheDocument();
  });

  it('shows the start or resume row under the meta row for an ended agent', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work', status: 'stopped' })]}
        agentId="agent-pan-1"
        issueId="PAN-1"
        onSelectAgent={vi.fn()}
      />,
    );

    const row = screen.getByTestId('drawer-agent-restart-row');
    expect(within(row).getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
    expect(screen.getByTestId('drawer-agent-meta').compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows none for a live agent', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work', status: 'running' })]}
        agentId="agent-pan-1"
        issueId="PAN-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('drawer-agent-restart-row')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start agent' })).toBeNull();
  });

  it('the conversation header carries the AgentsLane and SessionPanel markers', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByTestId('drawer-agent-header')).toHaveAttribute('data-section', 'AgentsLane');
    const panel = document.querySelector('[data-section="SessionPanel"]');
    expect(panel).toHaveClass('contents');
    expect(panel).toContainElement(screen.getByTestId('conversation-panel'));
  });

  it('renders belowHeader between the meta row and the transcript', () => {
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
        belowHeader={<div data-testid="below-header">reviewers</div>}
      />,
    );

    const meta = screen.getByTestId('drawer-agent-meta');
    const below = screen.getByTestId('below-header');
    const transcript = screen.getByTestId('conversation-panel');
    expect(meta.compareDocumentPosition(below) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(below.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the meta row shows the agent cost from the store snapshot', () => {
    useDashboardStore.setState({
      agentsById: { 'agent-pan-1': { id: 'agent-pan-1', status: 'running', costSoFar: 1.5 } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByTestId('drawer-agent-cost')).toHaveTextContent('$1.50');
  });

  it('the branch chip copies the branch name', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    useQueryMock.mockReturnValue({ data: { actualBranch: 'feature/pan-1', workspaceMissing: false } });

    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('drawer-agent-branch-copy'));
    expect(writeText).toHaveBeenCalledWith('feature/pan-1');
  });

  it('no copy button renders for a missing workspace', () => {
    useQueryMock.mockReturnValue({ data: { actualBranch: null, workspaceMissing: true } });

    render(
      <DrawerAgentSession
        view="conversation"
        layout="conversation-header"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByTestId('drawer-agent-branch-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-agent-branch-copy')).toBeNull();
  });

  it('the toolbar layout has no copy button', () => {
    useQueryMock.mockReturnValue({ data: { actualBranch: 'feature/pan-1', workspaceMissing: false } });

    render(
      <DrawerAgentSession
        view="conversation"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );

    expect(screen.getByTestId('drawer-agent-branch-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('drawer-agent-branch-copy')).toBeNull();
  });
});

describe('DrawerAgentSession pinned agent-request card (PAN-5541 WI-6b)', () => {
  const secretRow = {
    id: 'req-1',
    kind: 'secret' as const,
    agentId: 'agent-pan-1',
    agentKind: 'agent' as const,
    issueId: 'PAN-1',
    label: 'agent-pan-1 · PAN-1',
    name: 'OPENAI_API_KEY',
    prompt: 'The key for the eval run',
    createdAt: '2026-11-04T00:00:00.000Z',
    expiresAt: '2026-11-04T00:10:00.000Z',
  };

  afterEach(() => {
    useQueryMock.mockReturnValue({ data: null });
  });

  function seedPendingRequest() {
    useQueryMock.mockImplementation((opts: { queryKey?: readonly unknown[] }) => {
      const key = opts?.queryKey?.[0];
      if (key === 'anywhere-status') {
        return { data: { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: 'root-session' } } };
      }
      if (key === 'agent-requests') return { data: [secretRow], isFetched: true };
      return { data: null };
    });
  }

  it('PAN-7454: a terminal that is gone switches to the conversation', () => {
    const onChangeView = vi.fn();
    render(
      <DrawerAgentSession
        view="terminal"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
        onChangeView={onChangeView}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }));
    expect(onChangeView).toHaveBeenCalledWith('conversation');
  });

  it('renders the password input in the terminal view (AC1)', () => {
    seedPendingRequest();
    render(
      <DrawerAgentSession
        view="terminal"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );
    expect(screen.getByTestId('xterminal')).toBeInTheDocument();
    expect(screen.getByLabelText('Value for OPENAI_API_KEY')).toHaveAttribute('type', 'password');
  });

  it('renders the pinned card exactly once in the conversation view', () => {
    seedPendingRequest();
    render(
      <DrawerAgentSession
        view="conversation"
        agents={[agent({ id: 'agent-pan-1', role: 'work' })]}
        agentId="agent-pan-1"
        onSelectAgent={vi.fn()}
      />,
    );
    expect(screen.getAllByTestId('pinned-agent-requests')).toHaveLength(1);
  });
});

describe('DrawerAgentSession before a live snapshot (PAN-6397 FR-16)', () => {
  afterEach(() => {
    useDashboardStore.setState({ bootstrapComplete: false } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it.each(['toolbar', 'conversation-header'] as const)('shows Loading agents… and no empty state in the %s layout', (layout) => {
    useConnectionState.setState({ liveSnapshot: false });
    render(
      <DrawerAgentSession view="conversation" layout={layout} agents={[]} agentId={null} issueId="PAN-1" onSelectAgent={vi.fn()} />,
    );

    expect(screen.getByTestId('drawer-tab-panel-conversation')).toHaveTextContent('Loading agents…');
    expect(screen.queryByText('No agent has run on this issue yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing here yet/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start agent' })).not.toBeInTheDocument();
  });

  it.each(['toolbar', 'conversation-header'] as const)('still loads when the store is bootstrapped from the cache (%s)', (layout) => {
    useConnectionState.setState({ liveSnapshot: false });
    useDashboardStore.setState({ bootstrapComplete: true } as Parameters<typeof useDashboardStore.setState>[0]);
    render(
      <DrawerAgentSession view="terminal" layout={layout} agents={[]} agentId={null} issueId="PAN-1" onSelectAgent={vi.fn()} />,
    );

    expect(screen.getByText('Loading agents…')).toBeInTheDocument();
    expect(screen.queryByText('No agent has run on this issue yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing here yet/)).not.toBeInTheDocument();
  });

  it('shows the existing empty state once a live snapshot has applied', () => {
    useConnectionState.setState({ liveSnapshot: true });
    render(
      <DrawerAgentSession view="conversation" agents={[]} agentId={null} issueId="PAN-1" onSelectAgent={vi.fn()} />,
    );

    expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument();
    expect(screen.getByText('Nothing here yet — no agent has started on this issue.')).toBeInTheDocument();
  });
});

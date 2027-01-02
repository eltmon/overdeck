import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render as rtlRender, screen, fireEvent, within, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import type { SessionNode as SessionNodeType } from '@overdeck/contracts';
import type { DerivedIssueState } from '@overdeck/contracts';
import { SessionPanel } from './SessionPanel';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { useDashboardStore } from '../../../lib/store';

let fetchControl: ReturnType<typeof installStrictFetchMock>;

// SessionPanel renders SessionPanelBranchChip, which uses react-query. Wrap
// every render in a fresh QueryClientProvider so the hook has a client.
function render(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

vi.mock('../styles/command-deck.module.css', () => ({
  default: {
    sessionPanel: 'sessionPanel',
    sessionPanelHeader: 'sessionPanelHeader',
    sessionPanelInfo: 'sessionPanelInfo',
    sessionPanelType: 'sessionPanelType',
    sessionPanelPresence: 'sessionPanelPresence',
    sessionPanelModel: 'sessionPanelModel',
    sessionPanelDuration: 'sessionPanelDuration',
    sessionPanelToggle: 'sessionPanelToggle',
    sessionPanelToggleBtn: 'sessionPanelToggleBtn',
    sessionPanelToggleBtnActive: 'sessionPanelToggleBtnActive',
    sessionPanelContent: 'sessionPanelContent',
    sessionPanelTranscript: 'sessionPanelTranscript',
    sessionPanelEmpty: 'sessionPanelEmpty',
  },
}));

vi.mock('../../chat/ConversationPanel', () => ({
  // PAN-5011: sessionAlive and agentId decide whether the composer appears
  // and where it sends — surface both as data attributes for assertions.
  ConversationPanel: ({ conversation, agentId }: { conversation: { name: string; sessionAlive: boolean }; agentId?: string }) => (
    <div data-testid="conversation-panel" data-session-alive={String(conversation.sessionAlive)} data-agent-id={agentId}>
      {conversation.name}
    </div>
  ),
}));

vi.mock('../../chat/ChatMarkdown', () => ({
  ChatMarkdown: ({ text }: { text: string }) => (
    <div data-testid="chat-markdown">{text}</div>
  ),
}));

/** Each mount of the real terminal opens its own socket. */
const terminalMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../XTerminal', () => ({
  XTerminal: ({ sessionName, wayOut }: { sessionName: string; wayOut?: import('react').ReactNode }) => (
    <div data-testid="x-terminal" data-mount={useState(() => ++terminalMounts.count)[0]}>{sessionName}{wayOut}</div>
  ),
}));

vi.mock('../RoundCard', () => ({
  RoundCard: ({ round }: { round: { round: number; verdict: string } }) => (
    <div data-testid="round-card" data-round={round.round} data-verdict={round.verdict} />
  ),
}));

vi.mock('./SessionResumeButton', () => ({
  SessionResumeButton: ({ issueId }: { issueId: string }) => (
    <div data-testid="session-resume-button">{issueId}</div>
  ),
}));

function makeSession(overrides?: Partial<SessionNodeType>): SessionNodeType {
  return {
    type: 'work',
    sessionId: 'agent-pan-821',
    tmuxSession: 'agent-pan-821',
    model: 'claude-sonnet-4-6',
    startedAt: new Date().toISOString(),
    duration: 120,
    status: 'running',
    presence: 'active',
    ...overrides,
  };
}

describe('SessionPanel', () => {
  beforeEach(() => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url.endsWith('/git-info')) return Response.json({});
      if (method === 'GET' && url === '/api/models/resolve') return Response.json({});
      // PAN-6239: the Skills button reads the agent's skills; 404 (no agent state) hides it.
      if (method === 'GET' && /^\/api\/agents\/[^/]+\/skills$/.test(url)) return Response.json({ error: 'Agent not found' }, { status: 404 });
      // PAN-5541 — PendingAgentRequestCards polls the shared agent-requests feed.
      if (method === 'GET' && url === '/api/agent-requests') return Response.json({ requests: [] });
      if (method === 'GET' && url === '/api/questions') return Response.json({ questions: [], endedIds: [] });
      return undefined;
    });
    localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await fetchControl.assertNoUnexpectedRequests();
    vi.unstubAllGlobals();
    localStorage.clear();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {}, agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('renders toggle bar with Conversation and Terminal tabs', () => {
    render(<SessionPanel session={makeSession()} />);
    expect(screen.getByText('Conversation')).toBeInTheDocument();
    expect(screen.getByText('Terminal')).toBeInTheDocument();
  });

  it('offers no Channels delivery, and shows an agent stored with it as Auto (PAN-8474)', () => {
    render(<SessionPanel session={makeSession({ deliveryMethod: 'channels' })} />);
    const select = screen.getByLabelText('Message delivery method');
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['Auto', 'Tmux', 'Supervisor']);
    expect(select).toHaveValue('auto');
  });

  it('mounts the canonical resume action even when session status is stale-running', () => {
    render(<SessionPanel issueId="MIN-865" session={makeSession({ status: 'running', presence: 'ended' })} />);
    expect(screen.getByTestId('session-resume-button')).toHaveTextContent('MIN-865');
  });

  it('defaults to conversation view', () => {
    render(<SessionPanel session={makeSession({ hasJsonl: true })} />);
    expect(screen.getByTestId('conversation-panel')).toBeInTheDocument();
  });

  it('hands ConversationPanel sessionAlive true and the agent id for an idle session (PAN-5011)', () => {
    render(<SessionPanel session={makeSession({ sessionId: 'agent-pan-4841', presence: 'idle', hasJsonl: true })} />);
    const panel = screen.getByTestId('conversation-panel');
    expect(panel).toHaveAttribute('data-session-alive', 'true');
    expect(panel).toHaveAttribute('data-agent-id', 'agent-pan-4841');
  });

  it('hands ConversationPanel sessionAlive false for an ended session', () => {
    render(<SessionPanel session={makeSession({ presence: 'ended', hasJsonl: true })} />);
    expect(screen.getByTestId('conversation-panel')).toHaveAttribute('data-session-alive', 'false');
  });

  it('falls back to ChatMarkdown when no hasJsonl but transcript exists', () => {
    render(<SessionPanel session={makeSession({ transcript: 'Hello world' })} />);
    expect(screen.getByTestId('chat-markdown')).toHaveTextContent('Hello world');
  });

  it('shows empty state when no hasJsonl and no transcript for an ENDED session', () => {
    render(<SessionPanel session={makeSession({ presence: 'ended', endedAt: new Date().toISOString() })} />);
    expect(screen.getByText('No conversation data available for this session.')).toBeInTheDocument();
    expect(screen.queryByText(/Starting agent/)).not.toBeInTheDocument();
  });

  it('shows a Starting placeholder for a live session that has not produced output yet', () => {
    render(<SessionPanel session={makeSession({ presence: 'active' })} />);
    expect(screen.getByText(/Starting agent/)).toBeInTheDocument();
    expect(screen.queryByText('No conversation data available for this session.')).not.toBeInTheDocument();
  });

  it('shows the Starting placeholder during the pre-tmux placeholder window (presence still ended)', () => {
    // Spawn window: state.json says 'starting' but tmux doesn't exist yet, so
    // deriveSessionPresence reports 'ended'. This is exactly the state that
    // used to read "No conversation data available" while an agent spawned.
    render(<SessionPanel session={makeSession({ status: 'starting', presence: 'ended' })} />);
    expect(screen.getByText(/Starting agent/)).toBeInTheDocument();
    expect(screen.queryByText('No conversation data available for this session.')).not.toBeInTheDocument();
  });

  it('switches to terminal view on toggle click', () => {
    render(<SessionPanel session={makeSession()} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByTestId('x-terminal')).toBeInTheDocument();
  });

  it('shows an RPC notice instead of the terminal for pi agents', () => {
    // Pi runs `--mode rpc` with no TUI — the pane streams raw protocol JSON, so
    // the Terminal view must show a notice pointing at the Conversation tab.
    render(<SessionPanel session={makeSession({ harness: 'pi' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByText(/No live terminal for this agent/)).toBeInTheDocument();
    expect(screen.getByText(/--mode rpc/)).toBeInTheDocument();
    expect(screen.queryByTestId('x-terminal')).not.toBeInTheDocument();
  });

  it('keeps the live terminal for claude-code agents', () => {
    render(<SessionPanel session={makeSession({ harness: 'claude-code' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByTestId('x-terminal')).toBeInTheDocument();
  });

  it('switches back to conversation view on toggle click', () => {
    render(<SessionPanel session={makeSession({ transcript: 'hello' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    fireEvent.click(screen.getByText('Conversation'));
    expect(screen.getByTestId('chat-markdown')).toBeInTheDocument();
  });

  it('PAN-7454: a terminal that is gone offers the conversation, and Resume only for a work session', () => {
    const { unmount } = render(<SessionPanel issueId="PAN-1" session={makeSession({ type: 'work', hasJsonl: true })} />);
    fireEvent.click(screen.getByText('Terminal'));
    const terminal = within(screen.getByTestId('x-terminal'));
    expect(terminal.getByTestId('session-resume-button')).toBeInTheDocument();
    fireEvent.click(terminal.getByRole('button', { name: 'Open conversation' }));
    expect(screen.getByTestId('conversation-panel')).toBeInTheDocument();
    unmount();

    render(<SessionPanel issueId="PAN-1" session={makeSession({ sessionId: 'sess-test', type: 'test', hasJsonl: false })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(within(screen.getByTestId('x-terminal')).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('session-resume-button')).toBeNull();
  });

  it('PAN-7454: keeps an open terminal when the session list reports the end first', () => {
    let setEnded!: (ended: boolean) => void;
    function Host() {
      const [ended, set] = useState(false);
      setEnded = set;
      return <SessionPanel issueId="PAN-1" session={makeSession({ hasJsonl: true, ...(ended ? { presence: 'ended' as const, tmuxSession: undefined } : {}) })} />;
    }
    render(<Host />);
    fireEvent.click(screen.getByText('Terminal'));
    const mount = () => Number(screen.getByTestId('x-terminal').getAttribute('data-mount'));
    const first = mount();
    act(() => setEnded(true));
    expect(mount()).toBe(first);
    expect(within(screen.getByTestId('x-terminal')).getByRole('button', { name: 'Open conversation' })).toBeInTheDocument();
    // Resumed: a fresh terminal attaches to the agent that runs now.
    act(() => setEnded(false));
    expect(mount()).toBe(first + 1);
  });

  it('persists view toggle to localStorage per session', () => {
    const { unmount } = render(<SessionPanel session={makeSession({ sessionId: 'sess-a' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(localStorage.getItem('mc-session-panel-view:sess-a')).toBe('terminal');
    unmount();

    render(<SessionPanel session={makeSession({ sessionId: 'sess-a' })} />);
    expect(screen.getByTestId('x-terminal')).toBeInTheDocument();
  });

  it('does not share toggle state across different sessions', () => {
    const { unmount } = render(<SessionPanel session={makeSession({ sessionId: 'sess-a' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    unmount();

    render(<SessionPanel session={makeSession({ sessionId: 'sess-b', transcript: 'hi' })} />);
    expect(screen.getByTestId('chat-markdown')).toBeInTheDocument();
  });

  it('shows session ended empty state for ended session terminal view', () => {
    // No issueId and no derived state seeded — the outcome derivation has
    // nothing to work with, so it falls back to the plain label.
    render(<SessionPanel session={makeSession({ presence: 'ended', status: 'stopped' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByText('Session ended')).toBeInTheDocument();
  });

  it('shows Merged for an ended session whose issue has a merged PR', () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: {
        'PAN-821': {
          issueId: 'PAN-821',
          state: 'closed',
          pr: { url: 'https://github.com/o/r/pull/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true, merged: true },
        } as DerivedIssueState,
      },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    render(<SessionPanel issueId="PAN-821" session={makeSession({ presence: 'ended', status: 'stopped' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByText('Merged')).toBeInTheDocument();
  });

  it('still shows conversation for ended session with transcript', () => {
    render(
      <SessionPanel session={makeSession({ presence: 'ended', transcript: 'ended transcript' })} />,
    );
    expect(screen.getByTestId('chat-markdown')).toHaveTextContent('ended transcript');
  });

  it('falls back to sessionId for terminal when tmuxSession is missing but active', () => {
    render(<SessionPanel session={makeSession({ tmuxSession: undefined, presence: 'active' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByTestId('x-terminal')).toBeInTheDocument();
  });

  it('shows no terminal available when tmuxSession is missing and session is idle', () => {
    render(<SessionPanel session={makeSession({ tmuxSession: undefined, presence: 'idle' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByText('No terminal session available.')).toBeInTheDocument();
  });

  it('hides Findings tab when session has no roundMetadata', () => {
    render(<SessionPanel session={makeSession({ type: 'work' })} />);
    expect(screen.queryByText('Findings')).not.toBeInTheDocument();
  });

  it('shows Findings tab for reviewer sessions with roundMetadata', () => {
    render(
      <SessionPanel
        session={makeSession({
          type: 'reviewer',
          role: 'correctness',
          roundMetadata: {
            roundCount: 1,
            latestRound: 1,
            history: [{ round: 1, status: 'passed', findings: 0, durationSec: 30, cost: 0.12 }],
          },
        })}
      />,
    );
    expect(screen.getByText('Findings')).toBeInTheDocument();
  });

  it('switches to Findings view and renders round cards', () => {
    render(
      <SessionPanel
        session={makeSession({
          type: 'reviewer',
          role: 'correctness',
          roundMetadata: {
            roundCount: 2,
            latestRound: 2,
            history: [
              { round: 1, status: 'failed', findings: 3, durationSec: 45, cost: 0.25 },
              { round: 2, status: 'passed', findings: 0, durationSec: 30, cost: 0.12 },
            ],
          },
        })}
      />,
    );
    fireEvent.click(screen.getByText('Findings'));
    expect(screen.getByText('Review rounds')).toBeInTheDocument();
    const cards = screen.getAllByTestId('round-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute('data-round', '1');
    expect(cards[0]).toHaveAttribute('data-verdict', 'failed');
    expect(cards[1]).toHaveAttribute('data-round', '2');
    expect(cards[1]).toHaveAttribute('data-verdict', 'passed');
  });

  it('persists findings view to localStorage', () => {
    const { unmount } = render(
      <SessionPanel
        session={makeSession({
          sessionId: 'sess-findings',
          roundMetadata: {
            roundCount: 1,
            latestRound: 1,
            history: [{ round: 1, status: 'passed' }],
          },
        })}
      />,
    );
    fireEvent.click(screen.getByText('Findings'));
    expect(localStorage.getItem('mc-session-panel-view:sess-findings')).toBe('findings');
    unmount();

    render(
      <SessionPanel
        session={makeSession({
          sessionId: 'sess-findings',
          roundMetadata: {
            roundCount: 1,
            latestRound: 1,
            history: [{ round: 1, status: 'passed' }],
          },
        })}
      />,
    );
    expect(screen.getByText('Review rounds')).toBeInTheDocument();
  });
});

describe('SessionPanel pinned agent-request card (PAN-5541 WI-6b)', () => {
  const secretRow = {
    id: 'req-1',
    kind: 'secret',
    agentId: 'agent-pan-821',
    agentKind: 'agent',
    issueId: 'PAN-821',
    label: 'agent-pan-821 · PAN-821',
    name: 'OPENAI_API_KEY',
    prompt: 'The key for the eval run',
    createdAt: '2026-11-04T00:00:00.000Z',
    expiresAt: '2026-11-04T00:10:00.000Z',
  };

  beforeEach(() => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url.endsWith('/git-info')) return Response.json({});
      if (method === 'GET' && url === '/api/models/resolve') return Response.json({});
      // PAN-6239: the Skills button reads the agent's skills; 404 (no agent state) hides it.
      if (method === 'GET' && /^\/api\/agents\/[^/]+\/skills$/.test(url)) return Response.json({ error: 'Agent not found' }, { status: 404 });
      if (method === 'GET' && url === '/api/agent-requests') return Response.json({ requests: [secretRow] });
      if (method === 'GET' && url === '/api/questions') return Response.json({ questions: [], endedIds: [] });
      if (method === 'GET' && url === '/api/anywhere/status') {
        return Response.json({ machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: 'root-session' } });
      }
      return undefined;
    });
    localStorage.clear();
  });

  afterEach(async () => {
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    useDashboardStore.setState({ derivedIssueStateByIssueId: {}, agentsById: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('renders the password input in the terminal view (AC2)', async () => {
    render(<SessionPanel session={makeSession({ sessionId: 'agent-pan-821' })} />);
    fireEvent.click(screen.getByText('Terminal'));
    expect(screen.getByTestId('x-terminal')).toBeInTheDocument();
    expect(await screen.findByLabelText('Value for OPENAI_API_KEY')).toHaveAttribute('type', 'password');
  });

  it('renders the pinned card exactly once in the conversation view', async () => {
    render(<SessionPanel session={makeSession({ sessionId: 'agent-pan-821', hasJsonl: true })} />);
    expect(await screen.findAllByTestId('pinned-agent-requests')).toHaveLength(1);
  });
});

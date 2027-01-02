/**
 * PAN-2908 · C-VERB §3.9 gate — the wordy-transcript contract AS AMENDED by
 * the operator (2026-07-20): turns render in FULL (the per-turn line-budget
 * collapse was shipped then rejected), completion messages become structured
 * verdict cards, and the pre-existing work-log group collapse stays.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { AssistantMessageRow, TurnBody, UserMessageRow } from './messageRows';
import { WorkLogGroup } from './workLogRows';
import type { ChatMessage, SubagentSummary, WorkLogEntry } from '../chat-types';
import { addCitation, consumeCitations, resetCitationStore } from '../../../lib/composerCitations.js';
import { useEditFromHereStore } from '../../../lib/conversationRewind';
import { useConnectionState } from '../../../lib/connectionState';

// ChatMarkdown pulls in the syntax-highlight chain; the gate asserts budget
// behavior, not markdown fidelity.
vi.mock('../ChatMarkdown', () => ({
  ChatMarkdown: ({ text }: { text: string }) => <div data-testid="md">{text}</div>,
}));

const sendNowQueued = vi.hoisted(() => vi.fn(async (_name: string, _agentId?: string) => {}));
vi.mock('../../../lib/composerSendNow', () => ({ sendNowQueued }));
// PAN-5295: the turn card has its own tests; here only the row's wiring.
vi.mock('./ScheduledMessageRow', () => ({
  ScheduledMessageRow: () => <div data-testid="scheduled-row" />,
}));
vi.mock('./TurnChangesCard', () => ({
  TurnChangesCard: ({ turn }: { turn: { anchorId: string; files: number } }) => (
    <div data-testid="turn-changes-card" data-anchor={turn.anchorId}>{turn.files} files changed</div>
  ),
}));

function paragraphs(n: number, prefix = 'Paragraph'): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${i + 1} — the agent explains at length.`).join('\n\n');
}

// PAN-6644: the store defaults to phase 'delayed' (streamLive: false); every
// row test here renders UserMessageRow expecting the live-phase labels.
beforeEach(() => {
  useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false });
});

describe('C-VERB gate: turns render in full (collapse rejected by operator)', () => {
  it('renders a 10-paragraph turn completely, with no budget toggle', () => {
    render(<TurnBody text={paragraphs(10)} streaming={false} />);
    expect(screen.getByText(/Paragraph 1 —/)).toBeInTheDocument();
    expect(screen.getByText(/Paragraph 10 —/)).toBeInTheDocument();
    expect(screen.queryByTestId('turn-budget-toggle')).not.toBeInTheDocument();
  });

  it('renders the full body after a verdict card too', () => {
    render(<TurnBody text={'ALL CHECKS PASSED for PAN-2377.\n\n' + paragraphs(8, 'Detail')} streaming={false} />);
    expect(screen.getByTestId('turn-verdict-card')).toBeInTheDocument();
    expect(screen.getByText(/Detail 8 —/)).toBeInTheDocument();
    expect(screen.queryByTestId('turn-budget-toggle')).not.toBeInTheDocument();
  });
});

describe('C-VERB gate: verdict extraction', () => {
  it('renders a pass verdict card for completion messages', () => {
    render(<TurnBody text={'ALL CHECKS PASSED for PAN-2377. Review: passed. Tests: passed.\n\nFull write-up follows here.'} streaming={false} />);
    const card = screen.getByTestId('turn-verdict-card');
    expect(card).toHaveAttribute('data-tone', 'pass');
    expect(card).toHaveTextContent('✓');
    expect(card).toHaveTextContent('ALL CHECKS PASSED for PAN-2377');
  });

  it('renders a fail verdict card for changes-requested messages', () => {
    render(<TurnBody text={'Changes requested: 2 findings need attention before merge.'} streaming={false} />);
    const card = screen.getByTestId('turn-verdict-card');
    expect(card).toHaveAttribute('data-tone', 'fail');
    expect(card).toHaveTextContent('✗');
  });

  it('renders a glyph-led verdict from the leading check mark', () => {
    render(<TurnBody text={'✓ Ship it — everything is green.'} streaming={false} />);
    expect(screen.getByTestId('turn-verdict-card')).toHaveAttribute('data-tone', 'pass');
  });

  it('does not card an ordinary turn', () => {
    render(<TurnBody text={paragraphs(2)} streaming={false} />);
    expect(screen.queryByTestId('turn-verdict-card')).not.toBeInTheDocument();
  });

  it('does not card neutral mentions of "blocked" (over-fire guard)', () => {
    render(<TurnBody text={'Work is blocked by the upstream task finishing first.'} streaming={false} />);
    expect(screen.queryByTestId('turn-verdict-card')).not.toBeInTheDocument();
  });
});

describe('C-VERB gate: command groups collapse (pre-existing)', () => {
  function entries(n: number): WorkLogEntry[] {
    return Array.from({ length: n }, (_, i) => ({
      id: `e-${i}`,
      createdAt: '2026-07-20T00:00:00Z',
      label: i % 2 === 0 ? 'Bash' : 'wait',
      detail: `payload-${i}`,
      tone: 'tool' as const,
    }));
  }

  it('keeps only the newest entries visible with an overflow expander', () => {
    render(<WorkLogGroup entries={entries(60)} />);
    // Newest 6 visible; the earlier 54 collapse behind the expander.
    expect(screen.getByText(/payload-59/)).toBeInTheDocument();
    expect(screen.queryByText(/payload-10/)).not.toBeInTheDocument();
    const expander = screen.getByRole('button', { name: /Show 54 earlier/ });
    fireEvent.click(expander);
    expect(screen.getByText(/payload-10/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Collapse/ }));
    expect(screen.queryByText(/payload-10/)).not.toBeInTheDocument();
  });
});

describe('subagent transcript action', () => {
  const entry: WorkLogEntry = {
    id: 'toolu-subagent',
    createdAt: '2026-07-20T00:00:00Z',
    label: 'Task',
    toolTitle: 'Task',
    tone: 'tool',
    toolInput: {
      subagent_type: 'Explore',
      description: 'Trace the parser',
      prompt: 'Find the relevant message path.',
    },
  };
  const subagent: SubagentSummary = {
    agentId: 'subagent-1',
    agentType: 'Explore',
    description: 'Trace the parser',
    toolUseId: entry.id,
    spawnDepth: 1,
    status: 'done',
  };

  it.each(['Agent', 'Task'])('opens the matching subagent from an expanded %s row', (tool) => {
    const agentEntry = { ...entry, label: tool, toolTitle: tool };
    const onOpenSubagent = vi.fn();
    render(
      <WorkLogGroup
        entries={[agentEntry]}
        subagentByToolUseId={new Map([[entry.id, subagent]])}
        onOpenSubagent={onOpenSubagent}
      />,
    );

    fireEvent.click(screen.getByText(tool));
    expect(screen.getByText('Explore')).toBeInTheDocument();
    expect(screen.getByTestId('md')).toHaveTextContent('Find the relevant message path.');
    expect(screen.queryByText(/"subagent_type"/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent transcript' }));
    expect(onOpenSubagent).toHaveBeenCalledWith(entry.id);
  });

  it('opens a Codex child while preserving every spawn argument and the tool result', () => {
    const toolInput = { task_name: 'reader', message: 'Inspect the parser', fork_turns: 'all', agent_type: 'explorer' };
    const result = '{"task_name":"/root/reader"}';
    const onOpenSubagent = vi.fn();
    render(<WorkLogGroup entries={[{ ...entry, label: 'spawn_agent', toolTitle: 'spawn_agent', toolInput, result }]}
      subagentByToolUseId={new Map([[entry.id, subagent]])} onOpenSubagent={onOpenSubagent} />);
    fireEvent.click(screen.getByText('spawn_agent'));
    expect(screen.getByText((_, element) => element?.tagName === 'CODE' && element.textContent === JSON.stringify(toolInput, null, 2))).toBeInTheDocument();
    expect(screen.getByText(result)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open subagent transcript' }));
    expect(onOpenSubagent).toHaveBeenCalledWith(entry.id);
  });

  it('omits the action when no subagent matches the tool use id', () => {
    render(<WorkLogGroup entries={[entry]} subagentByToolUseId={new Map()} onOpenSubagent={vi.fn()} />);

    fireEvent.click(screen.getByText('Task'));
    expect(screen.queryByRole('button', { name: 'Open subagent transcript' })).not.toBeInTheDocument();
  });
});

describe('PAN-4642 cite-row gate', () => {
  function assistantMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return { id: 'asst-1', role: 'assistant', text: 'Here is my reply.', createdAt: '2026-11-01T00:00:00Z', completedAt: '2026-11-01T00:00:01Z', ...overrides };
  }
  function userMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return { id: 'user-1', role: 'user', text: 'My question.', createdAt: '2026-11-01T00:00:00Z', ...overrides };
  }

  it('marks a completed assistant row citable when citeConversationName is set', () => {
    render(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} citeConversationName="conv-a" />);
    expect(document.querySelector('[data-cite-message-id="asst-1"][data-cite-role="assistant"]')).toBeInTheDocument();
  });

  it('does not mark a still-streaming assistant row citable', () => {
    render(<AssistantMessageRow message={assistantMessage({ completedAt: undefined })} durationStart="2026-11-01T00:00:00Z" isStreaming citeConversationName="conv-a" />);
    expect(document.querySelector('[data-cite-message-id]')).not.toBeInTheDocument();
  });

  it('does not mark an assistant row citable without citeConversationName', () => {
    render(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} />);
    expect(document.querySelector('[data-cite-message-id]')).not.toBeInTheDocument();
  });

  it('marks a settled user row citable when citeConversationName is set', () => {
    render(<UserMessageRow message={userMessage()} citeConversationName="conv-a" />);
    expect(document.querySelector('[data-cite-message-id="user-1"][data-cite-role="user"]')).toBeInTheDocument();
  });

  it('does not mark an optimistic user row citable', () => {
    render(<UserMessageRow message={userMessage({ id: 'optimistic-1' })} citeConversationName="conv-a" />);
    expect(document.querySelector('[data-cite-message-id]')).not.toBeInTheDocument();
  });
});

describe('PAN-4642 citation highlight (data-cited)', () => {
  const SOURCE = { kind: 'message' as const, messageId: 'asst-1', role: 'assistant' as const };

  function assistantMessage(): ChatMessage {
    return { id: 'asst-1', role: 'assistant', text: 'Here is my reply.', createdAt: '2026-11-01T00:00:00Z', completedAt: '2026-11-01T00:00:01Z' };
  }

  beforeEach(() => {
    localStorage.clear();
    resetCitationStore();
  });

  it('renders data-cited="true" on an assistant row with a pending citation', () => {
    addCitation('conv-a', { source: SOURCE, quotedText: 'my reply', comment: '' });
    render(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} citeConversationName="conv-a" />);
    expect(document.querySelector('[data-cite-message-id="asst-1"]')).toHaveAttribute('data-cited', 'true');
  });

  it('removes data-cited once the citation is consumed', () => {
    addCitation('conv-a', { source: SOURCE, quotedText: 'my reply', comment: '' });
    render(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} citeConversationName="conv-a" />);
    expect(document.querySelector('[data-cite-message-id="asst-1"]')).toHaveAttribute('data-cited', 'true');

    act(() => { consumeCitations('conv-a'); });
    expect(document.querySelector('[data-cite-message-id="asst-1"]')).not.toHaveAttribute('data-cited', 'true');
  });
});

describe('PAN-4476 shared prompt author', () => {
  const user = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
    id: 'user-1',
    role: 'user',
    text: 'Run the tests.',
    createdAt: '2026-11-01T00:00:00Z',
    ...overrides,
  });
  const alice = { login: 'alice', avatarUrl: 'https://avatars.githubusercontent.com/u/1' };

  it('renders @login and the avatar on a user message with an author', () => {
    render(<UserMessageRow message={user({ author: alice })} />);
    const line = screen.getByTestId('user-message-author');
    expect(line.textContent).toContain('@alice');
    expect(line.querySelector('img')?.getAttribute('src')).toBe(alice.avatarUrl);
  });

  it('renders no author line without an author', () => {
    render(<UserMessageRow message={user()} />);
    expect(screen.queryByTestId('user-message-author')).toBeNull();
  });

  it('leaves an optimistic message unchanged', () => {
    render(<UserMessageRow message={user({ id: 'optimistic-1', acknowledged: true })} />);
    expect(screen.queryByTestId('user-message-author')).toBeNull();
    expect(screen.getByText('Sent · waiting for transcript')).toBeTruthy();
  });
});

describe('Sending… bubble Cancel (PAN-5237)', () => {
  function pending(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return {
      id: 'optimistic-c1', role: 'user', text: 'hello', createdAt: '2026-11-13T12:00:00.000Z',
      clientMessageId: 'c1', deliveryState: 'pending', sendPhase: 'queued', ...overrides,
    };
  }
  const cancelButton = () => screen.queryByRole('button', { name: 'Cancel this message' });

  it('a queued bubble renders Cancel and its click calls cancelSend with the bubble id', async () => {
    const { useComposerStore } = await import('../../../lib/composerStore');
    const cancelSend = vi.spyOn(useComposerStore.getState(), 'cancelSend').mockResolvedValue();
    render(<UserMessageRow message={pending()} />);
    expect(screen.getByText(/Sending…/)).toBeInTheDocument();
    fireEvent.click(cancelButton()!);
    expect(cancelSend).toHaveBeenCalledWith('optimistic-c1');
    cancelSend.mockRestore();
  });

  it('an in-flight agent-route bubble renders Sending… and no Cancel', () => {
    render(<UserMessageRow message={pending({ sendPhase: 'in-flight', sendRoute: 'agent' })} />);
    expect(screen.getByText(/Sending…/)).toBeInTheDocument();
    expect(cancelButton()).toBeNull();
  });

  it('reads Sent once the server has the message, and still offers Cancel (PAN-7275)', () => {
    const { container } = render(<UserMessageRow message={pending({ sendPhase: 'in-flight', sendRoute: 'conversation', received: true })} />);
    expect(screen.queryByText(/Sending…/)).toBeNull();
    expect(cancelButton()!.parentElement).toHaveTextContent('Sent · Cancel');
    expect(container.querySelector('svg[style*="spin"]')).toBeNull();
  });

  it('an in-flight conversation-route bubble renders Cancel', () => {
    render(<UserMessageRow message={pending({ sendPhase: 'in-flight', sendRoute: 'conversation' })} />);
    expect(cancelButton()).not.toBeNull();
  });

  it("cancelState too-late renders \"Already delivered, can't cancel\" with no Cancel", () => {
    render(<UserMessageRow message={pending({ sendPhase: 'in-flight', cancelState: 'too-late' })} />);
    expect(screen.getByText(/Already delivered, can't cancel/)).toBeInTheDocument();
    expect(cancelButton()).toBeNull();
  });

  it("cancelState unconfirmed renders \"Couldn't confirm the cancel\" with Cancel", () => {
    render(<UserMessageRow message={pending({ sendPhase: 'in-flight', cancelState: 'unconfirmed' })} />);
    expect(screen.getByText(/Couldn't confirm the cancel/)).toBeInTheDocument();
    expect(cancelButton()).not.toBeNull();
  });

  it('cancelState cancelling renders Cancelling… with no Cancel', () => {
    render(<UserMessageRow message={pending({ sendPhase: 'in-flight', cancelState: 'cancelling' })} />);
    expect(screen.getByText(/Cancelling…/)).toBeInTheDocument();
    expect(cancelButton()).toBeNull();
  });

  it('a bubble without sendPhase renders no Cancel', () => {
    render(<UserMessageRow message={pending({ sendPhase: undefined })} />);
    expect(cancelButton()).toBeNull();
  });

  it('a held bubble renders Cancel and no Discard', () => {
    render(<UserMessageRow message={pending({ deliveryState: 'held', heldAt: 1 })} />);
    expect(screen.getByText(/Waiting: the agent needs a permission answer first/)).toBeInTheDocument();
    expect(cancelButton()).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  });
});

describe('Send now link on the queued bubble (PAN-5353)', () => {
  function acknowledged(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return {
      id: 'optimistic-c1', role: 'user', text: 'hello', createdAt: '2026-11-13T12:00:00.000Z',
      acknowledged: true, ...overrides,
    };
  }
  const sendNowButton = () => screen.queryByRole('button', { name: 'Send now: queued messages' });

  beforeEach(() => {
    sendNowQueued.mockClear();
  });

  it('renders Send now on an acknowledged optimistic bubble with sendNowConversationName set', () => {
    render(<UserMessageRow message={acknowledged()} sendNowConversationName="c1" />);
    const button = sendNowButton();
    expect(button).not.toBeNull();
    expect(button).toHaveTextContent('Send now');
  });

  it('renders no Send now button without sendNowConversationName', () => {
    render(<UserMessageRow message={acknowledged()} />);
    expect(sendNowButton()).toBeNull();
  });

  it('renders no Send now button on an unacknowledged (Sending…) bubble', () => {
    render(<UserMessageRow message={acknowledged({ acknowledged: false, clientMessageId: 'c1', sendPhase: 'queued' })} sendNowConversationName="c1" />);
    expect(sendNowButton()).toBeNull();
  });

  it('renders no Send now button on a held bubble', () => {
    render(<UserMessageRow message={acknowledged({ deliveryState: 'held', heldAt: 1 })} sendNowConversationName="c1" />);
    expect(sendNowButton()).toBeNull();
  });

  it('renders no Send now button when deliveryState is unknown', () => {
    render(<UserMessageRow message={acknowledged({ deliveryState: 'unknown' })} sendNowConversationName="c1" />);
    expect(sendNowButton()).toBeNull();
  });

  it('renders no Send now button on a settled transcript bubble (no optimistic- prefix)', () => {
    render(<UserMessageRow message={acknowledged({ id: 'msg-1' })} sendNowConversationName="c1" />);
    expect(sendNowButton()).toBeNull();
  });

  it('clicking Send now calls sendNowQueued and shows Sending now… disabled until it resolves', async () => {
    let resolveSend!: () => void;
    sendNowQueued.mockImplementation(() => new Promise((resolve) => { resolveSend = () => resolve(undefined); }));
    render(<UserMessageRow message={acknowledged()} sendNowConversationName="c1" sendNowAgentId="agent-pan-1" />);

    fireEvent.click(sendNowButton()!);
    expect(sendNowQueued).toHaveBeenCalledWith('c1', 'agent-pan-1');
    const running = screen.getByRole('button', { name: 'Send now: queued messages' });
    expect(running).toHaveTextContent('Sending now…');
    expect(running).toBeDisabled();

    await act(async () => { resolveSend(); await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Send now: queued messages' })).toHaveTextContent('Send now');
  });

  it('keeps Send now disabled across a disconnect and reconnect while the first request is still in flight (CodeRabbit PAN-6644 thread 4954936926)', async () => {
    let resolveSend!: () => void;
    sendNowQueued.mockImplementation(() => new Promise((resolve) => { resolveSend = () => resolve(undefined); }));
    render(<UserMessageRow message={acknowledged()} sendNowConversationName="c1" />);

    fireEvent.click(sendNowButton()!);
    expect(sendNowQueued).toHaveBeenCalledTimes(1);

    // The button unmounts while disconnected (connectionPhase !== 'live').
    act(() => { useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false }); });
    expect(sendNowButton()).toBeNull();

    // It remounts on reconnect; the row kept `running` true, so it stays disabled.
    act(() => { useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false }); });
    const remounted = sendNowButton()!;
    expect(remounted).toHaveTextContent('Sending now…');
    expect(remounted).toBeDisabled();
    fireEvent.click(remounted);
    expect(sendNowQueued).toHaveBeenCalledTimes(1);

    await act(async () => { resolveSend(); await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Send now: queued messages' })).toHaveTextContent('Send now');
  });
});

describe('Accepted bubble connection-lost label (PAN-6644)', () => {
  const acknowledged: ChatMessage = {
    id: 'optimistic-c1', role: 'user', text: 'hello', createdAt: '2026-11-13T12:00:00.000Z', acknowledged: true,
  };

  it('renders "Sent · connection lost, delivery unknown" and no Send now button while disconnected', () => {
    useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false, sessionAuthFailed: false });
    render(<UserMessageRow message={acknowledged} sendNowConversationName="c1" />);
    expect(screen.getByText('Sent · connection lost, delivery unknown')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send now: queued messages' })).toBeNull();
  });

  it('renders "Sent · waiting for transcript" while connected', () => {
    useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false });
    render(<UserMessageRow message={acknowledged} />);
    expect(screen.getByText('Sent · waiting for transcript')).toBeInTheDocument();
  });
});

describe('PAN-5295 turn card on the assistant row', () => {
  const message: ChatMessage = { id: 'a-2', role: 'assistant', text: 'Done.', createdAt: '2026-11-01T00:00:00Z', completedAt: '2026-11-01T00:00:05Z' };
  const turn = {
    anchorId: 'a-2', assistantIds: ['a-1', 'a-2'], rows: [],
    files: 2, additions: 86, deletions: 1, commitsPushed: 2, commitsLocal: 0, uncommittedFiles: 1,
  };

  it('renders the turn card under the turn\'s last assistant message and no Changed files card', () => {
    render(<AssistantMessageRow message={message} durationStart="2026-11-01T00:00:00Z" isStreaming={false} turnChanges={turn} />);
    expect(screen.getByTestId('turn-changes-card')).toHaveAttribute('data-anchor', 'a-2');
    expect(screen.queryByText(/Changed files/)).not.toBeInTheDocument();
  });

  it('renders no turn card without turn changes', () => {
    render(<AssistantMessageRow message={message} durationStart="2026-11-01T00:00:00Z" isStreaming={false} />);
    expect(screen.queryByTestId('turn-changes-card')).not.toBeInTheDocument();
  });
});

describe('PAN-5690 normalised slash command renders as an ordinary bubble', () => {
  const message: ChatMessage = {
    id: 'u-1',
    role: 'user',
    text: '/pan-consolidate-conversations And then recontinue',
    createdAt: '2026-11-30T00:27:16.379Z',
  };

  it('shows the normalised text in the message markdown', () => {
    render(<UserMessageRow message={message} />);
    expect(screen.getByTestId('md')).toHaveTextContent('/pan-consolidate-conversations And then recontinue');
  });

  it('renders no Slash command: divider', () => {
    render(<UserMessageRow message={message} />);
    expect(screen.queryByText(/Slash command:/)).not.toBeInTheDocument();
  });
});

describe('PAN-5852 Edit from here button', () => {
  function userMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return { id: 'user-1', role: 'user', text: 'My question.', createdAt: '2026-11-01T00:00:00Z', ...overrides };
  }

  beforeEach(() => { useEditFromHereStore.getState().close(); });

  it('renders on a real user row and opens the dialog target on click', () => {
    render(<UserMessageRow message={userMessage()} editFromHereConversationName="conv-a" />);
    const button = screen.getByRole('button', { name: 'Edit from here' });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(useEditFromHereStore.getState().target).toEqual({ conversationName: 'conv-a', messageId: 'user-1' });
  });

  it('is disabled while the conversation is streaming', () => {
    render(<UserMessageRow message={userMessage()} editFromHereConversationName="conv-a" editFromHereDisabled />);
    expect(screen.getByRole('button', { name: 'Edit from here' })).toBeDisabled();
  });

  it('does not render without editFromHereConversationName', () => {
    render(<UserMessageRow message={userMessage()} />);
    expect(screen.queryByRole('button', { name: 'Edit from here' })).not.toBeInTheDocument();
  });

  it.each([
    ['slash command', userMessage({ text: '<command-name>/clear</command-name>' })],
    ['fork context', userMessage({ text: '**Do not take any action.** This is context from a prior conversation fork. Read it.' })],
    ['reviewer context', userMessage({ text: '# Review Context\nRound 1' })],
    ['scheduled', userMessage({ deliveryState: 'scheduled', scheduled: { id: 's1' } as unknown as ChatMessage['scheduled'] })],
    ['held', userMessage({ deliveryState: 'held' })],
    ['optimistic', userMessage({ id: 'optimistic-1' })],
    ['local command', userMessage({ localCommand: true })],
  ])('does not render on a %s row', (_label, message) => {
    render(<UserMessageRow message={message} editFromHereConversationName="conv-a" />);
    expect(screen.queryByRole('button', { name: 'Edit from here' })).not.toBeInTheDocument();
  });
});

describe('PAN-5852 Fork from this response button', () => {
  function assistantMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return { id: 'asst-7', role: 'assistant', text: 'Here is my reply.', createdAt: '2026-11-01T00:00:00Z', completedAt: '2026-11-01T00:00:01Z', ...overrides };
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it('renders only when the row is a fork anchor', () => {
    const { rerender } = render(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} />);
    expect(screen.queryByRole('button', { name: 'Fork from this response' })).not.toBeInTheDocument();
    rerender(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} forkFromHereConversationName="conv-a" forkFromHereLastRowId="last-1" />);
    expect(screen.getByRole('button', { name: 'Fork from this response' })).toBeInTheDocument();
  });

  it('is hidden while the row is still streaming', () => {
    render(<AssistantMessageRow message={assistantMessage({ completedAt: undefined })} durationStart="2026-11-01T00:00:00Z" isStreaming forkFromHereConversationName="conv-a" forkFromHereLastRowId="last-1" />);
    expect(screen.queryByRole('button', { name: 'Fork from this response' })).not.toBeInTheDocument();
  });

  it('posts throughMessageId and expectedLastRowId, then opens the new conversation', async () => {
    const fetchMock = vi.fn(async () => Response.json({ success: true, conversation: { id: 812, name: 'conv-fork' } }));
    vi.stubGlobal('fetch', fetchMock);
    const pushState = vi.spyOn(window.history, 'pushState');
    render(<AssistantMessageRow message={assistantMessage()} durationStart="2026-11-01T00:00:00Z" isStreaming={false} forkFromHereConversationName="conv-a" forkFromHereLastRowId="last-1" />);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fork from this response' })); });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/conversations/conv-a/summary-fork');
    expect(JSON.parse(String(init.body))).toMatchObject({ throughMessageId: 'asst-7', expectedLastRowId: 'last-1' });
    expect(pushState).toHaveBeenCalledWith(null, '', '/conv/conv-fork');
  });
});

describe('PAN-6814 flywheel tick marker', () => {
  const MARKER = 'flywheel-tick: tick=49 pick=none phase=watch in-flight=none needs-you=none';

  function assistantMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return { id: 'asst-tick', role: 'assistant', text: 'Here is my reply.', createdAt: '2026-11-01T00:00:00Z', completedAt: '2026-11-01T00:00:01Z', ...overrides };
  }

  it('renders the prose and no marker text for a completed message', () => {
    render(<AssistantMessageRow message={assistantMessage({ text: `Here is my reply.\n\n${MARKER}` })} durationStart="2026-11-01T00:00:00Z" isStreaming={false} />);
    expect(screen.getByText('Here is my reply.')).toBeInTheDocument();
    expect(screen.queryByText(/flywheel-tick:/)).not.toBeInTheDocument();
  });

  it('renders no marker text while the same message is still streaming', () => {
    render(<AssistantMessageRow message={assistantMessage({ text: `Here is my reply.\n\n${MARKER}`, completedAt: undefined })} durationStart="2026-11-01T00:00:00Z" isStreaming />);
    expect(screen.queryByText(/flywheel-tick:/)).not.toBeInTheDocument();
  });

  it('renders the muted tick note and no link for a marker-only message', () => {
    render(<AssistantMessageRow message={assistantMessage({ text: MARKER })} durationStart="2026-11-01T00:00:00Z" isStreaming={false} />);
    const note = screen.getByTestId('flywheel-tick-note');
    expect(note).toHaveTextContent('tick 49 · watch');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('still renders the verdict card and strips the marker from the remaining text', () => {
    render(<AssistantMessageRow message={assistantMessage({ text: `ALL CHECKS PASSED for PAN-2377.\n\n${MARKER}` })} durationStart="2026-11-01T00:00:00Z" isStreaming={false} />);
    expect(screen.getByTestId('turn-verdict-card')).toBeInTheDocument();
    expect(screen.queryByText(/flywheel-tick:/)).not.toBeInTheDocument();
  });

  it('leaves a marker line in a user message unchanged', () => {
    render(<UserMessageRow message={{ id: 'user-tick', role: 'user', text: MARKER, createdAt: '2026-11-01T00:00:00Z' }} />);
    expect(screen.getByText(MARKER)).toBeInTheDocument();
  });
});

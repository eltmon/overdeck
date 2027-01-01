/**
 * PAN-3090, PAN-8026 — the whole story of the work, as the tab Conversation shows it under "Short": the prompt as one
 * line, prose that folds, and tool calls as one-line actions.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentToConversation, type SessionAgent } from '../../lib/agentConversation';
import { WorkStory } from './WorkStory';

// The WS stream needs a live transport; tests run the HTTP-poll path only.
vi.mock('../chat/useConversationMessagesStream', () => ({
  conversationMessagesQueryKey: (name: string) => ['conversation-messages', name] as const,
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
  shouldStreamConversationMessages: () => false,
}));

const KICKOFF = '# Working on Issue: PAN-1\n\n## Per-Issue Record\n\n```json\n{ "decisions": [] }\n```';
const AGENT: SessionAgent = { id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', status: 'running', startedAt: '2026-07-25T10:00:00Z', model: 'claude-opus-5', harness: 'claude-code' };

let streaming: boolean;

function renderStory() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkStory conversation={agentToConversation(AGENT)} agentId={AGENT.id} issueTitle="Set up PostHog product analytics" />
    </QueryClientProvider>,
  );
}

describe('WorkStory without a limit', () => {
  beforeEach(() => {
    streaming = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('/api/agents/agent-pan-1/conversation')
      ? Response.json({
        streaming,
        messages: [
          { id: 'u1', role: 'user', text: KICKOFF, createdAt: '2026-07-25T10:00:00Z' },
          { id: 'a1', role: 'assistant', text: `I will read the code first. ${'More detail here. '.repeat(30)}`, createdAt: '2026-07-25T10:02:00Z' },
        ],
        workLog: [
          { id: 'w1', createdAt: '2026-07-25T10:01:00Z', label: 'Edited', tone: 'tool', changedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
          { id: 'w2', createdAt: '2026-07-25T10:03:00Z', label: 'Ran', tone: 'error', command: 'npm test' },
        ],
      })
      : Response.json({}))));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders narrative entries instead of raw message bubbles', async () => {
    renderStory();
    // The raw prompt sits behind a CLOSED disclosure; its content is in the DOM regardless of the open state.
    expect(await screen.findByText('Task started · told to set up posthog product analytics')).toBeInTheDocument();
    expect(screen.getByText('See the full instructions it was given')).toBeInTheDocument();
    expect(screen.getByText(/Per-Issue Record/).closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText(/I will read the code first/)).toBeInTheDocument();
    expect(screen.getByText('Read more')).toBeInTheDocument();
    // Tool calls are one-line actions; the failure carries the only color signal.
    expect(screen.getByText('Edited src/a.ts, src/b.ts (+1 more)').className).not.toMatch(/destructive/);
    expect(screen.getByText('Ran npm test').className).toMatch(/destructive/);
    expect(screen.queryByText('Thinking')).toBeNull();
  });

  it('says at its end what the agent does right now', async () => {
    streaming = true;
    renderStory();
    expect(await screen.findByText('Thinking')).toBeInTheDocument();
  });
});

describe('WorkStory in each state of its session', () => {
  const message = (id: string, minute: number, text: string, role = 'assistant') => ({ id, role, text, createdAt: `2026-07-25T10:${String(minute).padStart(2, '0')}:00Z` });
  const LONG = `The first sentence. ${'More detail here. '.repeat(30)}The last sentence.`;
  /** What the server answers; `older` answers a page before the first one. */
  let answer: () => Response | Promise<Response>;
  let older: () => Response;
  const payload = (over: Record<string, unknown> = {}) => () => Response.json({ streaming: false, messages: [message('u1', 0, 'Go', 'user')], workLog: [], ...over });

  function show({ limit, status = 'running' }: { limit?: number; status?: string } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WorkStory conversation={agentToConversation({ ...AGENT, status } as SessionAgent)} agentId={AGENT.id} issueTitle="A title" limit={limit} />
      </QueryClientProvider>,
    );
    return client;
  }
  const rows = () => [...screen.getByTestId('work-story').children].map((row) => row.textContent);

  beforeEach(() => {
    answer = payload();
    older = () => Response.json({ messages: [message('a0', 0, 'What came first')], workLog: [], window: { hasOlder: false, cursor: null } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('before=') ? older() : answer())));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('with a limit shows only the newest entries, newest first', async () => {
    answer = payload({ messages: [1, 2, 3, 4].map((n) => message(`a${n}`, n, `Entry ${n}`)) });
    show({ limit: 2 });
    await screen.findByText('Entry 4');
    expect(rows().map((text) => text?.slice(0, 7))).toEqual(['Entry 4', 'Entry 3']);
  });

  it('with a limit does not say what the agent does right now, nor offer what came before', async () => {
    answer = payload({ streaming: true, window: { hasOlder: true, cursor: 'c1' } });
    show({ limit: 5 });
    await screen.findByTestId('work-story');
    expect(screen.queryByText('now')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show what came before' })).toBeNull();
  });

  it('says that it loads until the first answer', () => {
    answer = () => new Promise<Response>(() => {});
    show();
    expect(screen.getByText('Loading the messages…')).toBeInTheDocument();
  });

  it('reads again when the first read times out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let reads = 0;
      answer = () => (++reads === 1
        ? Promise.reject(new DOMException('signal timed out', 'TimeoutError'))
        : payload({ messages: [message('a1', 1, 'Read at the second try')] })());
      // A stopped session is not polled, so only the retry reads again.
      show({ status: 'stopped' });
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(screen.getByText('Loading the messages…')).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(await screen.findByText('Read at the second try')).toBeInTheDocument();
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that nothing has happened for a session without messages', async () => {
    answer = payload({ messages: [] });
    show();
    expect(await screen.findByText(/Nothing has happened yet/)).toBeInTheDocument();
  });

  it('says that the messages could not be loaded, and does not call the story empty', async () => {
    answer = () => Response.json({ error: 'broken' }, { status: 500 });
    show();
    expect(await screen.findByText('The messages could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing has happened yet/)).toBeNull();
  });

  it('unfolds a long message and folds it again', async () => {
    answer = payload({ messages: [message('a1', 1, LONG)] });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Read more' }));
    expect(screen.getByText(/The last sentence\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.queryByText(/The last sentence\./)).toBeNull();
  });

  it('marks a later message to the agent as sent, and not as the start of the task', async () => {
    answer = payload({ messages: [message('u1', 0, 'Go', 'user'), message('u2', 3, 'Use the left path', 'user')] });
    show();
    expect((await screen.findByText('Use the left path')).parentElement).toHaveTextContent('Sent to the agent');
    expect(screen.getAllByText(/^Task started/)).toHaveLength(1);
  });

  it('unfolds a long message that was sent to the agent', async () => {
    answer = payload({ messages: [message('u1', 0, 'Go', 'user'), message('u2', 3, LONG, 'user')] });
    show();
    const text = await screen.findByText(/The first sentence/);
    expect(text.className).toMatch(/line-clamp/);
    fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
    expect(text.className).not.toMatch(/line-clamp/);
  });

  it('says nothing about right now for an agent that has stopped', async () => {
    answer = payload({ streaming: true });
    show({ status: 'stopped' });
    await screen.findByText(/^Task started/);
    expect(screen.queryByText('now')).toBeNull();
  });

  it('puts what came before in front of the story', async () => {
    answer = payload({ messages: [message('a1', 5, 'What came later')], window: { hasOlder: true, cursor: 'c1' } });
    show({ status: 'stopped' });
    fireEvent.click(await screen.findByRole('button', { name: 'Show what came before' }));
    const first = await screen.findByText('What came first');
    expect(first.compareDocumentPosition(screen.getByText('What came later')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show what came before' })).toBeNull();
  });

  it('says why what came before could not be loaded, and offers it again', async () => {
    answer = payload({ messages: [message('a1', 5, 'What came later')], window: { hasOlder: true, cursor: 'c1' } });
    older = () => new Response('', { status: 500 });
    show({ status: 'stopped' });
    fireEvent.click(await screen.findByRole('button', { name: 'Show what came before' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load earlier messages (500)');
    expect(screen.getByRole('button', { name: 'Show what came before' })).toBeEnabled();
  });

  describe('when an entry arrives', () => {
    /** The story in a box of 100 px with 500 px of rows, read up to `scrollTop`; then one more message arrives. */
    async function arriveAt(scrollTop: number) {
      answer = payload({ messages: [message('a1', 1, 'Entry 1')] });
      const client = show({ status: 'stopped' });
      await screen.findByText('Entry 1');
      const box = screen.getByTestId('work-story');
      Object.defineProperties(box, { scrollHeight: { value: 500, configurable: true }, clientHeight: { value: 100, configurable: true } });
      box.scrollTop = scrollTop;
      fireEvent.scroll(box);
      answer = payload({ messages: [message('a1', 1, 'Entry 1'), message('a2', 2, 'Entry 2')] });
      await act(() => client.invalidateQueries());
      await screen.findByText('Entry 2');
      return box;
    }

    it('stays at the end for a reader who is there', async () => {
      const box = await arriveAt(400);
      await waitFor(() => expect(box.scrollTop).toBe(500));
    });

    it('stays where a reader has scrolled to', async () => {
      const box = await arriveAt(120);
      expect(box.scrollTop).toBe(120);
    });
  });
});

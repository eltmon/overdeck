/**
 * PAN-7143 WI-4: a new conversation's first message shows from the browser's
 * record as the first timeline row while the session starts and the transcript
 * loads, and exactly one copy shows once the transcript has it. The real
 * MessagesTimeline renders here so the text is what the viewer would see.
 */
import { Profiler } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { ConversationPanel } from '../ConversationPanel';
import { DialogProvider } from '../../DialogProvider';
import { refreshScheduledMessages } from '../scheduledMessages';
import { MESSAGES_HTTP_FALLBACK_MS } from '../useMessagesHttpFallback';
import { readFirstMessage, rememberFirstMessage, resetFirstMessages } from '../../../lib/firstMessage';

const streamTransportMock = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown) => void>(),
  initialEvents: new Map<string, unknown>(),
}));

vi.mock('../../skills/SkillsButton', () => ({ SkillsButton: () => null }));
vi.mock('../../../lib/wsTransport', () => ({
  getTransport: () => ({
    request: () => new Promise(() => {}),
    subscribe: (createStream: (client: unknown) => unknown, listener: (event: unknown) => void) => {
      let conversationName = '';
      const client = new Proxy({}, {
        get: () => (args: { conversationName: string }) => {
          conversationName = args.conversationName;
          return {};
        },
      });
      createStream(client);
      streamTransportMock.listeners.set(conversationName, listener);
      const initialEvent = streamTransportMock.initialEvents.get(conversationName);
      if (initialEvent) listener(initialEvent);
      return vi.fn();
    },
  }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: React.ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../XTerminal', () => ({ XTerminal: () => <div data-testid="xterminal" /> }));
vi.mock('../../DiffWorkerPoolProvider', () => ({
  DiffWorkerPoolProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../DiffPanel', () => ({ DiffPanel: () => <div data-testid="diff-panel" /> }));
vi.mock('../ComposerFooter', () => ({ ComposerFooter: () => <div data-testid="composer-footer" /> }));
vi.mock('../ModelPicker', () => ({
  loadStoredHarness: () => 'claude-code',
  saveStoredHarness: vi.fn(),
  saveStoredModel: vi.fn(),
  ModelPicker: ({ value, onChange }: { value: string; onChange: (m: string) => void }) => (
    <select data-testid="model-picker" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('../../CommandDeck/ConversationList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../CommandDeck/ConversationList')>()),
  updateConversationTitle: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey, estimateSize }: {
    count: number;
    getItemKey?: (index: number) => string;
    estimateSize?: (index: number) => number;
  }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
      index,
      key: getItemKey?.(index) ?? index,
      start: index * 40,
      size: estimateSize?.(index) ?? 40,
    })),
    getTotalSize: () => count * 40,
    measure: vi.fn(),
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    resizeItem: vi.fn(),
    elementsCache: new Map<string, Element>(),
    indexFromElement: (el: Element) => Number(el.getAttribute('data-index') ?? -1),
  }),
}));

type PanelConversation = React.ComponentProps<typeof ConversationPanel>['conversation'];

const UNIQUE = 'Zebra-crossing-7143 is the first line';
const TEXT = `${UNIQUE}\nsecond line of the prompt\nthird line of the prompt`;

let fetchControl: ReturnType<typeof installStrictFetchMock>;
let queryClients: QueryClient[] = [];
let heldReads: Array<(response: Response) => void> = [];
let messagePosts: string[] = [];
/** PAN-8169: the queue of a conversation that waits for its start. */
let keptTexts: string[] | null = null;

function conversation(overrides: Partial<PanelConversation> = {}): PanelConversation {
  return {
    id: 1,
    name: 'test-conv',
    tmuxSession: 'test-session',
    status: 'active',
    cwd: '/home/user',
    issueId: null,
    createdAt: new Date().toISOString(),
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    title: 'First message panel',
    model: 'claude-opus-4-6',
    ...overrides,
  } as PanelConversation;
}

function emptyChanges(name: string) {
  return {
    conversation: name, repoRoot: '/home/user', rootId: null, branch: 'main', scope: 'conversation',
    uncommitted: [], commits: [],
    totals: { files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 },
  };
}

function respond(method: string, url: string): Response | Promise<Response> | undefined {
  if (method === 'POST' && /\/message(s)?$/.test(url)) {
    messagePosts.push(url);
    return Response.json({ ok: true });
  }
  if (method === 'POST' && url === 'http://localhost:3000/api/dashboard/session') return Response.json({ csrfToken: 't' });
  const changes = /^\/api\/conversations\/(test-conv|next-conv)\/changes\?scope=conversation$/.exec(url);
  if (method === 'GET' && changes) return Response.json(emptyChanges(changes[1]!));
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/messages$/.test(url)) {
    return new Promise<Response>((resolve) => { heldReads.push(resolve); });
  }
  if (method === 'GET' && url.endsWith('/api/conversations/pending-input')) return Response.json([]);
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/kickoff$/.test(url)) return Response.json({ held: false });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/questions$/.test(url)) return Response.json({ complete: true, tracksSeen: true, rows: [] });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/bookmarks$/.test(url)) return Response.json({ bookmarks: [] });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/sign-in$/.test(url)) return Response.json({ way: 'browser', run: null });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/scheduled-messages$/.test(url)) {
    return Response.json({ supported: true, limit: null, awaitingStart: keptTexts !== null, messages: (keptTexts ?? []).map((text, index) => ({
      id: index + 1, conversationName: 'test-conv', text, status: 'pending', resetSource: 'start', limitWindow: null, attempts: 0, lastError: null,
      notBefore: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sentAt: null, deliveredAt: null,
    })) });
  }
  if (method === 'GET' && url === '/api/agent-requests') return Response.json({ requests: [] });
  if (method === 'GET' && url === '/api/questions') return Response.json({ questions: [], endedIds: [] });
  if (method === 'GET' && url === '/api/registered-projects') return Response.json([]);
  // PAN-7880: the bar above the composer reads the connected chat spaces.
  if (method === 'GET' && url === '/api/anywhere/chat-ties') return Response.json({ ties: [] });
  // PAN-8208: the line about the newest delegation of the conversation.
  if (method === 'GET' && url.startsWith('/api/agent-directory/log?callerId=')) return Response.json({ records: [], nextCursor: null });
  // ChatMarkdown reads the experimental renderer flag.
  if (method === 'GET' && url === '/api/settings') return Response.json({});
  if (method === 'GET' && url === '/api/prereqs/installs') return Response.json({ starting: false, targets: {} });
  return undefined;
}

/** How many times the first line of the prompt appears on the page right now. */
function copiesOnPage(): number {
  return (document.body.textContent ?? '').split(UNIQUE).length - 1;
}

function panelTree(conv: PanelConversation, client: QueryClient, onCommit?: () => void) {
  const panel = <ConversationPanel conversation={conv} viewMode="conversation" onArchived={() => {}} />;
  return (
    <DialogProvider>
      <QueryClientProvider client={client}>
        {onCommit ? <Profiler id="panel" onRender={onCommit}>{panel}</Profiler> : panel}
      </QueryClientProvider>
    </DialogProvider>
  );
}

function renderPanel(conv: PanelConversation, onCommit?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  queryClients.push(client);
  const view = render(panelTree(conv, client, onCommit));
  return { client, ...view, rerenderWith: (next: PanelConversation) => view.rerender(panelTree(next, client, onCommit)) };
}

async function flush(ms = 0) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

function deliver(name: string, messages: Array<Record<string, unknown>>) {
  const listener = streamTransportMock.listeners.get(name);
  expect(listener).toBeDefined();
  act(() => { listener!({ kind: 'messages', snapshot: true, messages, workLog: [], streaming: false }); });
}

function transcriptWithPrompt() {
  return [
    { id: 'u-1', role: 'user', text: TEXT, createdAt: new Date().toISOString() },
    { id: 'a-1', role: 'assistant', text: 'On it.', createdAt: new Date().toISOString(), completedAt: new Date().toISOString() },
  ];
}

describe('ConversationPanel first message (PAN-7143)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    queryClients = [];
    heldReads = [];
    messagePosts = [];
    keptTexts = null;
    streamTransportMock.listeners.clear();
    streamTransportMock.initialEvents.clear();
    streamTransportMock.initialEvents.set('next-conv', { kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false });
    localStorage.clear();
    resetFirstMessages();
    fetchControl = installStrictFetchMock(({ method, url }) => respond(method, url));
    vi.stubGlobal('navigator', { platform: 'Linux x86_64', clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });

  afterEach(async () => {
    keptTexts = null;
    await refreshScheduledMessages('test-conv'); // the queue store outlives the panel
    for (const resolve of heldReads) resolve(Response.json({ messages: [], workLog: [], streaming: false }));
    cleanup();
    vi.useRealTimers();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    // NFR-1: the panel never sends a message because of a record.
    expect(messagePosts).toEqual([]);
    vi.unstubAllGlobals();
    localStorage.clear();
    resetFirstMessages();
  });

  it('shows the whole text and "Starting…" on the first render while the first payload is pending', () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    const { container } = renderPanel(conversation());
    const row = screen.getByTestId('first-message-row');
    expect(row.textContent).toContain(UNIQUE);
    expect(row.textContent).toContain('second line of the prompt');
    expect(row.textContent).toContain('third line of the prompt');
    expect(screen.getByTestId('first-message-notice').textContent).toContain('Starting… Waiting for the session to start.');
    expect(screen.queryByLabelText('Loading conversation')).toBeNull();
    expect(container.textContent).not.toContain('How can I help you?');
  });

  it('shows one copy once the stream delivers the transcript, never two in any commit, and forgets the record', async () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    const counts: number[] = [];
    renderPanel(conversation(), () => { counts.push(copiesOnPage()); });
    expect(copiesOnPage()).toBe(1);

    deliver('test-conv', transcriptWithPrompt());
    await flush();

    expect(copiesOnPage()).toBe(1);
    expect(screen.queryByTestId('first-message-row')).toBeNull();
    expect(readFirstMessage('test-conv')).toBeNull();
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every((count) => count <= 1)).toBe(true);
  });

  it('keeps the text while the HTTP fallback read is still running', async () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    renderPanel(conversation());
    await flush(MESSAGES_HTTP_FALLBACK_MS + 10);
    expect(heldReads.length).toBe(1);
    expect(screen.getByTestId('first-message-row').textContent).toContain(UNIQUE);
    expect(screen.queryByLabelText('Loading conversation')).toBeNull();
  });

  // PAN-8169
  it.each([
    ['is new', {}],
    ['is older than the spawn window', { createdAt: '2026-01-01T00:00:00Z' }],
    ['has the raw reason of a failed try', { spawnError: 'claude exited: unknown model' }],
  ])('while the conversation waits and %s, shows the kept rows once, the line and the composer', async (_case, fields) => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    keptTexts = [TEXT, 'and the sign-up page'];
    renderPanel(conversation({ ...fields, startWait: { state: 'needs-you', line: 'Your message goes out as soon as you are signed in', action: { kind: 'sign-in', terminal: 'claude', label: 'Sign in to Claude' } } }));
    expect(copiesOnPage()).toBe(1);
    deliver('test-conv', []);
    await flush(10);
    expect(copiesOnPage()).toBe(1);
    expect(screen.queryByTestId('first-message-row')).toBeNull();
    expect(screen.getByText('and the sign-up page')).toBeInTheDocument();
    expect(screen.getByTestId('start-wait-notice')).toHaveTextContent('Your message goes out as soon as you are signed in');
    expect(screen.getByRole('button', { name: 'Sign in to Claude' })).toBeInTheDocument();
    expect(screen.getByTestId('composer-footer')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/failed to start|Starting…|unknown model|How can I help|no saved history/i);
    expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull();
  });

  it('after a failed start shows the text, the reason and Copy', () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    renderPanel(conversation({ spawnError: 'claude exited: unknown model' }));
    const row = screen.getByTestId('first-message-row');
    expect(row.textContent).toContain(UNIQUE);
    expect(row.textContent).toContain('The session failed to start');
    expect(screen.getByTestId('first-message-notice').textContent).toContain('Failed to start: claude exited: unknown model');
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
  });

  it('after a session ended with an empty transcript shows the text, the reason and the resume bar', async () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    renderPanel(conversation({ status: 'ended', endedAt: new Date().toISOString() }));
    await flush();
    expect(heldReads.length).toBe(1);
    await act(async () => {
      heldReads[0]!(Response.json({ messages: [], workLog: [], streaming: false }));
    });
    await flush(10);
    expect(screen.getByTestId('first-message-row').textContent).toContain(UNIQUE);
    expect(screen.getByTestId('first-message-notice').textContent).toContain('The session ended before any messages were saved.');
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume Session' })).toBeInTheDocument();
  });

  it('shows the text only in its own conversation across a switch and back', async () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    const own = conversation();
    const { rerenderWith } = renderPanel(own);
    expect(copiesOnPage()).toBe(1);

    rerenderWith(conversation({ id: 2, name: 'next-conv', title: 'Other conversation' }));
    await flush();
    expect(copiesOnPage()).toBe(0);

    rerenderWith(own);
    await flush();
    expect(copiesOnPage()).toBe(1);
  });

  it('an ended conversation with a leftover record shows the skeleton until the read answers, then one copy', async () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    let missingSeen = false;
    renderPanel(
      conversation({ status: 'ended', createdAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T01:00:00Z' }),
      () => { if ((document.body.textContent ?? '').includes('Not in the transcript')) missingSeen = true; },
    );
    await flush();
    expect(screen.getByLabelText('Loading conversation')).toBeInTheDocument();
    expect(copiesOnPage()).toBe(0);

    await act(async () => {
      heldReads[0]!(Response.json({ messages: transcriptWithPrompt(), workLog: [], streaming: false }));
    });
    await flush(10);
    expect(copiesOnPage()).toBe(1);
    expect(screen.queryByTestId('first-message-row')).toBeNull();
    expect(missingSeen).toBe(false);
  });

  it('a live conversation created before the spawn window with a leftover record waits for the stream, then shows one copy', async () => {
    rememberFirstMessage({ name: 'test-conv' }, { text: TEXT });
    let missingSeen = false;
    renderPanel(
      conversation({ sessionAlive: true, createdAt: '2026-01-01T00:00:00Z' }),
      () => { if ((document.body.textContent ?? '').includes('Not in the transcript')) missingSeen = true; },
    );
    expect(screen.getByLabelText('Loading conversation')).toBeInTheDocument();
    expect(copiesOnPage()).toBe(0);

    deliver('test-conv', transcriptWithPrompt());
    await flush();
    expect(copiesOnPage()).toBe(1);
    expect(missingSeen).toBe(false);
  });

  describe('without a stored first message', () => {
    it('shows the loading skeleton while the first payload is pending', () => {
      renderPanel(conversation());
      expect(screen.getByLabelText('Loading conversation')).toBeInTheDocument();
    });

    it('shows the full-pane "Starting…" view for a new empty conversation', () => {
      streamTransportMock.initialEvents.set('test-conv', { kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false });
      renderPanel(conversation());
      expect(screen.getByText('Waiting for the session to start.')).toBeInTheDocument();
      expect(screen.queryByTestId('first-message-notice')).toBeNull();
    });

    it('shows the full-pane "Failed to start" view', () => {
      streamTransportMock.initialEvents.set('test-conv', { kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false });
      renderPanel(conversation({ spawnError: 'boom' }));
      expect(screen.getByText('Failed to start')).toBeInTheDocument();
      expect(screen.getByText('boom')).toBeInTheDocument();
    });

    it('shows "How can I help you?" for a live empty conversation', () => {
      streamTransportMock.initialEvents.set('test-conv', { kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false });
      renderPanel(conversation({ sessionAlive: true }));
      expect(screen.getByText('How can I help you?')).toBeInTheDocument();
    });
  });
});

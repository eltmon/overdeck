/**
 * Tests for ConversationPanel inline title rename UI.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { installAnnouncer, resetAnnouncerForTests } from '../../../lib/announcer';
import { ConversationPanel } from '../ConversationPanel';
import { DialogProvider } from '../../DialogProvider';
import { MESSAGES_HTTP_FALLBACK_MS } from '../useMessagesHttpFallback';
import { TURN_STALL_MS } from '@overdeck/contracts';
import { SPAWN_PLACEHOLDER_MAX_AGE_MS } from '../sessionStartSignal';
import { StageDeckProvider, type StageDeckContextValue } from '../../Stage/StageDeckContext';
import type { TerminalPendingPermission } from '../../../lib/permissionPromptView';
import { useConversationViewRequest } from '../../../lib/conversationViewRequest';

const streamTransportMock = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown) => void>(),
  initialEvents: new Map<string, unknown>(),
}));

// PAN-6239: the header Skills button fetches the session's skills; these tests cover other header parts.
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
      const initialEvent = streamTransportMock.initialEvents.get(conversationName)
        ?? (conversationName === 'next-conv'
          ? { kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false }
          : undefined);
      if (initialEvent) listener(initialEvent);
      return vi.fn();
    },
  }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Mock DialogProvider hooks so ConversationPanel can mount without the full provider tree
vi.mock('../../DialogProvider', () => ({
  DialogProvider: ({ children }: { children: React.ReactNode }) => children,
  useConfirm: () => vi.fn().mockResolvedValue(true),
  useAlert: () => vi.fn().mockResolvedValue(undefined),
}));

// Mock heavy child components that are not under test
vi.mock('../../XTerminal', () => ({ XTerminal: () => <div data-testid="xterminal" /> }));
const timelineMock = vi.hoisted(() => ({ props: vi.fn() }));
vi.mock('../MessagesTimeline', () => ({
  MessagesTimeline: (props: Record<string, unknown>) => {
    timelineMock.props(props);
    return null;
  },
}));
vi.mock('../../DiffWorkerPoolProvider', () => ({
  DiffWorkerPoolProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../DiffPanel', () => ({
  DiffPanel: (props: { explorerRootId?: string | null }) => (
    <div data-testid="diff-panel" data-root={props.explorerRootId ?? ''} />
  ),
}));
// PAN-1523 moved the context-usage meter into the composer footer. Capture the
// usage snapshot ConversationPanel computes and passes down so we can assert it
// without rendering the real ContextWindowMeter.
vi.mock('../ComposerFooter', () => ({
  ComposerFooter: ({ contextWindowUsage }: { contextWindowUsage: unknown }) => (
    <div data-testid="composer-footer" data-usage={JSON.stringify(contextWindowUsage)} />
  ),
}));
vi.mock('../ModelPicker', () => ({
  loadStoredHarness: () => 'claude-code',
  saveStoredHarness: vi.fn(),
  saveStoredModel: vi.fn(),
  ModelPicker: ({ value, onChange }: { value: string; onChange: (m: string) => void }) => (
    <select
      data-testid="model-picker"
      value={value}
      onChange={e => onChange(e.target.value)}
    />
  ),
}));

// Mock updateConversationTitle — we only want to assert calls, not hit the network
vi.mock('../../CommandDeck/ConversationList', () => ({
  updateConversationTitle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../CommandDeck/styles/command-deck.module.css', () => ({
  default: {
    conversationTerminal: 'conversationTerminal',
    conversationTerminalHeader: 'conversationTerminalHeader',
    conversationHeaderContainer: 'conversationHeaderContainer',
    conversationTerminalTitle: 'conversationTerminalTitle',
    conversationTerminalStatus: 'conversationTerminalStatus',
    conversationTerminalBody: 'conversationTerminalBody',
    spinnerIcon: 'spinnerIcon',
    conversationTitleInput: 'conversationTitleInput',
    conversationTitleEditBtn: 'conversationTitleEditBtn',
    copyLinkButton: 'copyLinkButton',
    conversationAboutToggle: 'conversationAboutToggle',
    conversationAboutToggleActive: 'conversationAboutToggleActive',
    conversationAboutDrawer: 'conversationAboutDrawer',
    conversationAboutText: 'conversationAboutText',
    conversationAboutMeta: 'conversationAboutMeta',
    conversationAboutMuted: 'conversationAboutMuted',
    viewToggle: 'viewToggle',
    viewToggleBtn: 'viewToggleBtn',
    viewToggleBtnActive: 'viewToggleBtnActive',
  },
}));

// PAN-5291: the header keeps the favorite-editor shortcut once the picker leaves the status line.
const keybindingsMock = vi.hoisted(() => ({ useEditorOpenFavoriteShortcut: vi.fn() }));
vi.mock('../../../lib/keybindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/keybindings')>()),
  useEditorOpenFavoriteShortcut: keybindingsMock.useEditorOpenFavoriteShortcut,
}));

// Import the mock so we can assert on it
import { updateConversationTitle } from '../../CommandDeck/ConversationList';
import { toast } from 'sonner';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const mockConversation: React.ComponentProps<typeof ConversationPanel>['conversation'] = {
  id: 1,
  name: 'test-conv',
  tmuxSession: 'test-session',
  status: 'ended' as const,
  cwd: '/home/user',
  issueId: null,
  createdAt: '2024-01-01T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
  title: 'My Panel Title',
  model: 'claude-opus-4-6',
};

let queryClients: QueryClient[] = [];
let fetchControl: ReturnType<typeof installStrictFetchMock>;

function emptyChanges(name: string) {
  return {
    conversation: name, repoRoot: '/home/user', rootId: null, branch: 'main', scope: 'conversation',
    uncommitted: [], commits: [],
    totals: { files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 },
  };
}

function defaultConversationResponse(method: string, url: string): Response | undefined {
  if (method === 'POST' && url === 'http://localhost:3000/api/dashboard/session') {
    return Response.json({ csrfToken: 'test-csrf-token' });
  }
  // PAN-5295: the panel's one changes query (no /diffs request any more).
  const changes = /^\/api\/conversations\/(test-conv|next-conv|agent-test-stream-[ab])\/changes\?scope=conversation$/.exec(url);
  if (method === 'GET' && changes) return Response.json(emptyChanges(changes[1]!));
  if (method === 'GET' && /^\/api\/agents\/agent-test-stream-[ab]\/conversation\?window=initial$/.test(url)) {
    return Response.json({ messages: [], workLog: [], streaming: false });
  }
  // PAN-3113 — the panel polls the shared pending-input feed for pane choice
  // menus; nothing is pending in these fixtures.
  if (method === 'GET' && url.endsWith('/api/conversations/pending-input')) {
    return Response.json([]);
  }
  // PAN-4596 — an ended conversation asks the kickoff door whether it is a
  // held handoff before it shows the orphaned state; none is held here.
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/kickoff$/.test(url)) {
    return Response.json({ held: false });
  }
  // PAN-4498 — ConversationBookmarksProvider fetches on every mount.
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/questions$/.test(url)) return Response.json({ complete: true, tracksSeen: true, rows: [] });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/bookmarks$/.test(url)) {
    return Response.json({ bookmarks: [] });
  }
  // PAN-4641 — the timeline polls the conversation's scheduled messages.
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/scheduled-messages$/.test(url)) {
    return Response.json({ supported: true, limit: null, messages: [] });
  }
  // PAN-5541 — PendingAgentRequestCards polls the shared agent-requests feed.
  if (method === 'GET' && url === '/api/agent-requests') return Response.json({ requests: [] });
  if (method === 'GET' && url === '/api/questions') return Response.json({ questions: [], endedIds: [] });
  // PAN-6385 — ConversationHeader reads registered projects for the status line's project chip.
  if (method === 'GET' && url === '/api/registered-projects') return Response.json([]);
  // PAN-7880: the bar above the composer reads the connected chat spaces.
  if (method === 'GET' && url === '/api/anywhere/chat-ties') return Response.json({ ties: [] });
  // PAN-8208: the line about the newest delegation of the conversation.
  if (method === 'GET' && url.startsWith('/api/agent-directory/log?callerId=')) return Response.json({ records: [], nextCursor: null });
  if (method === 'GET' && url.startsWith('/api/playbooks/runs?')) return Response.json({ runs: [], mayDecide: false });
  return undefined;
}

function makeClient(messagesData: {
  messages: Array<Record<string, unknown>>;
  workLog: Array<Record<string, unknown>>;
  streaming: boolean;
  error?: string;
  checked?: string[];
} = {
  messages: [],
  workLog: [],
  streaming: false,
}) {
  streamTransportMock.initialEvents.set('test-conv', {
    kind: 'messages',
    snapshot: true,
    ...messagesData,
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  // Pre-seed messages so the useQuery doesn't attempt a real fetch
  client.setQueryData(['conversation-messages', 'test-conv'], messagesData);
  queryClients.push(client);
  return client;
}

function renderPanel(
  conversation = mockConversation,
  props: Partial<React.ComponentProps<typeof ConversationPanel>> = {},
  messagesData?: Parameters<typeof makeClient>[0],
  deck?: StageDeckContextValue,
) {
  const client = makeClient(messagesData);
  const panel = (
    <ConversationPanel
      conversation={conversation}
      viewMode="conversation"
      onArchived={() => {}}
      {...props}
    />
  );
  const view = render(
    <DialogProvider>
      <QueryClientProvider client={client}>
        {deck ? <StageDeckProvider value={deck}>{panel}</StageDeckProvider> : panel}
      </QueryClientProvider>
    </DialogProvider>,
  );
  return { client, ...view };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ConversationPanel rename flow', () => {
  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('navigator', {
      platform: 'Linux x86_64',
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders the conversation title in the header', () => {
    renderPanel();
    expect(screen.getByText('My Panel Title')).toBeInTheDocument();
  });

  it('renders no Changes or Files button outside a Stage and asks only for the conversation changes (PAN-5291, PAN-5295)', async () => {
    renderPanel();
    expect(screen.getByText('My Panel Title')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Files' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Changes/ })).not.toBeInTheDocument();
    // D2-3: the turn cards still need the changes outside a Stage, so the panel
    // makes exactly one /changes?scope=conversation request and resolves no root.
    // PAN-6385: the header's own registered-projects/workspace-registry requests
    // are unrelated to this assertion, so only /changes requests are checked.
    await waitFor(() => {
      const urls = fetchControl.fetchMock.mock.calls.map(([input]) => String(input));
      expect(urls.filter((url) => url.includes('/changes')))
        .toEqual(['/api/conversations/test-conv/changes?scope=conversation']);
    });
  });

  it('shows one turn card under the turn\'s last assistant message inside a Stage, with no Changed files text and no /diffs request (PAN-5295)', async () => {
    vi.stubGlobal('navigator', { platform: 'Linux x86_64', clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/registered-projects') return Response.json([]);
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url === '/api/conversations/test-conv/changes?scope=conversation') {
        return Response.json({
          ...emptyChanges('test-conv'),
          uncommitted: [{ path: 'docs/shared.md', status: 'M', additions: 6, deletions: 0, attribution: 'lines', turnIds: ['a-1'] }],
          commits: [{
            sha: 'abc1234', shortSha: 'abc1234', subject: 'feat: app', authoredAt: '2024-01-01T00:02:00Z', pushed: true,
            attribution: 'trailer', turnId: 'a-2', files: [{ path: 'src/app.ts', status: 'A', additions: 3, deletions: 0 }],
          }],
          totals: { files: 2, additions: 9, deletions: 0, commitsPushed: 1, commitsLocal: 0, uncommittedFiles: 1 },
        });
      }
      return defaultConversationResponse(method, url);
    });
    const messages = [
      { id: 'u-1', role: 'user', text: 'do it', createdAt: '2024-01-01T00:00:00Z' },
      { id: 'a-1', role: 'assistant', text: 'editing', createdAt: '2024-01-01T00:01:00Z' },
      { id: 'a-2', role: 'assistant', text: 'done', createdAt: '2024-01-01T00:03:00Z' },
    ];
    renderPanel(mockConversation, {}, { messages, workLog: [] } as unknown as Parameters<typeof makeClient>[0], {
      deckKey: 'p', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn(), openDock: vi.fn(), openBeside: vi.fn(() => 'pane'),
    });

    await waitFor(() => {
      const cards = timelineMock.props.mock.lastCall?.[0]?.turnChangesByAssistantMessageId as ReadonlyMap<string, { files: number }> | undefined;
      expect(cards ? [...cards.keys()] : []).toEqual(['a-2']);
      expect(cards?.get('a-2')?.files).toBe(2);
    });
    expect(screen.queryByText(/Changed files/)).not.toBeInTheDocument();
    const urls = fetchControl.fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.filter((url) => url.endsWith('/diffs'))).toEqual([]);
  });

  it('shows Changes and Files inside a Stage and opens the dock from them (PAN-5291)', async () => {
    vi.stubGlobal('navigator', {
      platform: 'Linux x86_64',
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/registered-projects') return Response.json([]);
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (method === 'GET' && url === '/api/conversations/test-conv/changes?scope=conversation') {
        return Response.json({
          conversation: 'test-conv', repoRoot: '/home/user', rootId: null, branch: 'main', scope: 'conversation',
          uncommitted: [], commits: [],
          totals: { files: 2, additions: 86, deletions: 1, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 },
        });
      }
      return defaultConversationResponse(method, url);
    });
    const openDock = vi.fn();
    renderPanel(mockConversation, {}, undefined, {
      deckKey: 'p', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn(), openDock,
    });
    const changes = await screen.findByRole('button', { name: 'Changes, 86 lines added, 1 removed' });
    expect(changes).toHaveTextContent('+86');
    fireEvent.click(changes);
    expect(openDock).toHaveBeenLastCalledWith({ tab: 'changes', changesScope: 'conversation' });
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(openDock).toHaveBeenLastCalledWith({ tab: 'files' });
  });

  it('shows the effective pull request badge beside the branch in the header (PAN-3822)', () => {
    renderPanel({
      ...mockConversation,
      branch: 'feature/pan-3822',
      pullRequestCount: 1,
      pullRequest: {
        host: 'github.com', repository: 'eltmon/overdeck', number: 4067,
        url: 'https://github.com/eltmon/overdeck/pull/4067', source: 'manual',
        linkedAt: '2026-09-24T00:00:00.000Z', dismissedAt: null, snapshot: null,
      },
    });
    expect(screen.getByText('feature/pan-3822')).toBeInTheDocument();
    const badge = screen.getByRole('link', { name: /eltmon\/overdeck #4067/ });
    expect(badge).toHaveTextContent('#4067');
    expect(badge).not.toHaveTextContent('+');
  });

  it('renders no pull request badge without a linked PR', () => {
    renderPanel();
    expect(screen.queryByRole('link', { name: /#\d+/ })).not.toBeInTheDocument();
  });

  it('shows About as a visible pressed-state toggle', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/conversations/test-conv/about') {
        return Response.json({
          summary: 'This conversation is about tightening dashboard behavior.',
          messageCount: 2,
          generatedAt: '2026-06-11T00:00:00.000Z',
        });
      }
      return defaultConversationResponse(method, url);
    });

    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    const item = screen.getByRole('menuitemcheckbox', { name: 'About this conversation' });
    expect(item).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(item);

    expect(await screen.findByText('This conversation is about tightening dashboard behavior.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'About this conversation' })).toHaveAttribute('aria-checked', 'true');
  });

  it('shows Hide tool calls as a visible pressed-state toggle', () => {
    // An ended conversation with history renders the (mocked) timeline, which receives hideToolCalls.
    renderPanel(
      { ...mockConversation, endedAt: '2024-01-01T01:00:01Z' },
      {},
      { messages: [{ id: 'u1', role: 'user', text: 'hello', createdAt: '2024-01-01T00:00:00Z' }], workLog: [], streaming: false },
    );
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    const item = screen.getByRole('menuitemcheckbox', { name: /Show tool calls/ });
    expect(item).toHaveAttribute('aria-checked', 'true');
    expect(item).toHaveTextContent(/on$/);

    expect(timelineMock.props).toHaveBeenLastCalledWith(expect.objectContaining({ hideToolCalls: false }));
    fireEvent.click(item);
    expect(timelineMock.props).toHaveBeenLastCalledWith(expect.objectContaining({ hideToolCalls: true }));

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.getByRole('menuitemcheckbox', { name: /Show tool calls/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('menuitemcheckbox', { name: /Show tool calls/ })).toHaveTextContent(/off$/);
  });

  it('registers the favorite-editor shortcut for the conversation cwd with the menu closed (PAN-5291)', () => {
    renderPanel();
    expect(screen.queryByRole('menu', { name: 'Conversation actions' })).toBeNull();
    expect(keybindingsMock.useEditorOpenFavoriteShortcut).toHaveBeenLastCalledWith(mockConversation.cwd);
  });

  it('lists ⋯ → Subagents only when the conversation has subagents, and toggles the rail from it (PAN-5291)', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.queryByRole('menuitem', { name: /^Subagents/ })).toBeNull();
    cleanup();

    const subagent = (agentId: string) => ({ agentId, agentType: 'Explore', description: `Task ${agentId}`, toolUseId: `toolu_${agentId}`, spawnDepth: 1, status: 'done' });
    renderPanel(mockConversation, {}, {
      messages: [{ id: 'm-1', role: 'user', text: 'hello', createdAt: '2026-08-04T14:00:00Z' }],
      workLog: [],
      streaming: false,
      subagents: [subagent('a1'), subagent('b2')],
    } as Parameters<typeof makeClient>[0]);
    // PAN-5295 D2-15: with nothing stored the rail starts as the collapsed strip.
    expect(screen.getByRole('button', { name: 'Show agents rail' })).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Conversation agents' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    const item = screen.getByRole('menuitem', { name: /^Subagents/ });
    expect(item).toHaveTextContent(/Subagents\s*2/);
    fireEvent.click(item);
    expect(screen.getByRole('complementary', { name: 'Conversation agents' })).toBeInTheDocument();
  });

  it('keeps About, Tools and Bookmarks out of row 1 (PAN-5291)', () => {
    renderPanel();
    for (const name of ['Show about this conversation', 'Hide tool calls', 'Show tool calls']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: 'More conversation actions' })).toHaveAttribute('aria-haspopup', 'menu');
  });

  it('a non-embedded panel renders the header Bookmarks button', async () => {
    renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Bookmarks/ })).toBeInTheDocument());
  });

  it('shows a pi Stop button during a running turn and posts abort', async () => {
    let resolveAbort: ((response: Response) => void) | null = null;
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'POST' && url === '/api/conversations/test-conv/abort') {
        return new Promise<Response>((resolve) => {
          resolveAbort = resolve;
        });
      }
      return defaultConversationResponse(method, url);
    });

    renderPanel(
      {
        ...mockConversation,
        harness: 'pi',
        sessionAlive: true,
        status: 'active',
      },
      {},
      {
        messages: [{
          id: 'u1',
          role: 'user',
          text: 'please keep working',
          createdAt: new Date().toISOString(),
        }],
        workLog: [],
        streaming: true,
      },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Stop current turn' }));

    await waitFor(() => expect(screen.getByText('Stopping…')).toBeInTheDocument());
    expect(fetchControl.fetchMock).toHaveBeenCalledWith('/api/conversations/test-conv/abort', expect.objectContaining({ method: 'POST' }));

    resolveAbort?.(new Response('{}', { status: 200 }));
    await waitFor(() => expect(screen.getByText('Stop')).toBeInTheDocument());
  });

  it('toasts only the server sentence when Stop reached nobody (PAN-8345)', async () => {
    const sentence = 'Stop reached nobody: no running agent was found in the terminal of this conversation.';
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'POST' && url === '/api/conversations/test-conv/abort') {
        return Response.json({ error: sentence, code: 'no-terminal' }, { status: 409 });
      }
      return defaultConversationResponse(method, url);
    });

    renderPanel(
      { ...mockConversation, harness: 'pi', sessionAlive: true, status: 'active' },
      {},
      {
        messages: [{ id: 'u1', role: 'user', text: 'please keep working', createdAt: new Date().toISOString() }],
        workLog: [],
        streaming: true,
      },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Stop current turn' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(sentence, { duration: 6000 }));
  });

  it('offers to resume an ended conversation, but not one that is shown read-only (PAN-2649)', async () => {
    const ended = { ...mockConversation, status: 'ended' as const, sessionAlive: false };
    const messages = { messages: [{ id: 'u-1', role: 'user', text: 'A question', createdAt: '2026-12-29T10:00:00.000Z' }], workLog: [], streaming: false };
    const view = renderPanel(ended, {}, messages);
    expect(await screen.findByRole('button', { name: 'Resume Session' })).toBeInTheDocument();
    view.unmount();
    timelineMock.props.mockClear();
    renderPanel(ended, { hideComposer: true }, messages);
    await waitFor(() => expect(timelineMock.props).toHaveBeenCalledWith(expect.objectContaining({ messages: [expect.objectContaining({ id: 'u-1' })] })));
    expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull();
    expect(screen.queryByTestId('composer-footer')).toBeNull();
  });

  it('closes the About drawer when switching conversations', () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && [
        '/api/conversations/test-conv/about',
        '/api/conversations/next-conv/about',
      ].includes(url)) {
        return Response.json({ summary: null, messageCount: 0, generatedAt: null });
      }
      return defaultConversationResponse(method, url);
    });

    const { rerender, client } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'About this conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'About this conversation' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));

    const nextConversation = {
      ...mockConversation,
      id: 2,
      name: 'next-conv',
      title: 'Next Conversation',
    };
    client.setQueryData(['conversation-messages', 'next-conv'], { messages: [], workLog: [], streaming: false });
    rerender(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationPanel
            conversation={nextConversation}
            viewMode="conversation"
            onArchived={() => {}}
          />
        </QueryClientProvider>
      </DialogProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'About this conversation' })).toHaveAttribute('aria-checked', 'false');
  });

  it('ignores a stale ?diff=1 deep link: no inline diff panel mounts and terminal mode follows viewMode (PAN-5295)', () => {
    window.history.replaceState(null, '', '/conv/1?diff=1&diffTurnId=turn-1&diffFilePath=src%2Ffile.ts');
    const activeConversation = {
      ...mockConversation,
      sessionAlive: true,
      endedAt: null,
    };
    renderPanel(activeConversation, { viewMode: 'terminal' });

    expect(screen.queryByTestId('diff-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('xterminal')).toBeInTheDocument();
  });

  it('⋯ → Full diff in a new window passes the conversation\'s explorer root inside a Stage (PAN-5338, PAN-5295)', async () => {
    vi.stubGlobal('navigator', { platform: 'Linux x86_64', clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/registered-projects') return Response.json([]);
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      return defaultConversationResponse(method, url);
    });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const issueConversation = { ...mockConversation, issueId: 'PAN-1' };
    renderPanel(issueConversation, {}, undefined, {
      deckKey: 'p', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn(), openDock: vi.fn(), openBeside: vi.fn(() => 'pane'),
    });

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Full diff in a new window' }));

    const params = new URLSearchParams(String(openSpy.mock.calls[0]?.[0]).split('?')[1]);
    expect(params.get('root')).toBe('issue:PAN-1');
    expect(params.get('prefix')).toBe('/api/conversations/test-conv/diffs');
    openSpy.mockRestore();
    await waitFor(() => expect(fetchControl.fetchMock.mock.calls.map(([input]) => String(input))).toContain('/api/conversations/test-conv/changes?scope=conversation'));
  });

  it('passes conversation context usage to the composer footer', () => {
    renderPanel({
      ...mockConversation,
      sessionAlive: true,
      status: 'active',
      contextUsage: {
        activeBytes: 6_000,
        estimatedTokens: 1_500,
        contextWindow: 200_000,
        percentUsed: 0.75,
      },
    });
    expect(screen.getByTestId('composer-footer')).toHaveAttribute(
      'data-usage',
      expect.stringContaining('"usedTokens":1500'),
    );
  });

  it('prefers the latest messages response context usage', () => {
    renderPanel(
      {
        ...mockConversation,
        sessionAlive: true,
        status: 'active',
        contextUsage: {
          activeBytes: 6_000,
          estimatedTokens: 1_500,
          contextWindow: 200_000,
          percentUsed: 0.75,
        },
      },
      {},
      {
        messages: [],
        workLog: [],
        streaming: false,
        contextUsage: {
          activeBytes: 132_164,
          estimatedTokens: 33_041,
          contextWindow: 200_000,
          percentUsed: 16.52,
        },
      },
    );
    expect(screen.getByTestId('composer-footer')).toHaveAttribute(
      'data-usage',
      expect.stringContaining('"usedTokens":33041'),
    );
  });

  it('shows title input with current value when pencil button is clicked', () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('My Panel Title');
  });

  it('falls back to conversation name when title is null', () => {
    renderPanel({ ...mockConversation, title: null });
    expect(screen.getByRole('button', { name: 'Rename test-conv' })).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    expect(input).toHaveValue('test-conv');
  });

  it('commits rename via Enter key', async () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Renamed Panel' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(updateConversationTitle).toHaveBeenCalledWith('test-conv', 'Renamed Panel');
    });
  });

  it('closes the input after pressing Enter', async () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.queryByRole('textbox', { name: 'Rename test-conv' })).not.toBeInTheDocument();
    });
  });

  it('cancels rename via Escape key', () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Rename test-conv' })).not.toBeInTheDocument();
    expect(updateConversationTitle).not.toHaveBeenCalled();
  });

  it('commits rename on blur', async () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Blur Commit' } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(updateConversationTitle).toHaveBeenCalledWith('test-conv', 'Blur Commit');
    });
  });

  it('does not call API when title is empty', () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateConversationTitle).not.toHaveBeenCalled();
  });

  it('does not call API when title is whitespace only', () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateConversationTitle).not.toHaveBeenCalled();
  });

  it('does not call API when title is unchanged', () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    // title is already 'My Panel Title', don't change it
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateConversationTitle).not.toHaveBeenCalled();
  });

  it('prevents double-commit when Enter is followed immediately by blur', async () => {
    renderPanel();
    fireEvent.click(screen.getByTitle('Rename conversation'));
    const input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Once Only' } });

    // Simulate the race: Enter commits, blur fires before React can unmount the input
    act(() => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);
    });

    await waitFor(() => {
      expect(updateConversationTitle).toHaveBeenCalledTimes(1);
    });
    expect(updateConversationTitle).toHaveBeenCalledWith('test-conv', 'Once Only');
  });

  it('resets the committed guard when a new edit session starts', async () => {
    renderPanel();

    // First rename
    fireEvent.click(screen.getByTitle('Rename conversation'));
    let input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'First' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    // Second rename — guard must have been reset
    fireEvent.click(screen.getByTitle('Rename conversation'));
    input = screen.getByRole('textbox', { name: 'Rename test-conv' });
    fireEvent.change(input, { target: { value: 'Second' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(updateConversationTitle).toHaveBeenCalledTimes(2);
    });
    expect(updateConversationTitle).toHaveBeenNthCalledWith(1, 'test-conv', 'First');
    expect(updateConversationTitle).toHaveBeenNthCalledWith(2, 'test-conv', 'Second');
  });

  it('renders terminal mode from props and reports toggle changes upward', () => {
    const onViewModeChange = vi.fn();
    renderPanel({ ...mockConversation, sessionAlive: true }, {
      viewMode: 'terminal',
      onViewModeChange,
    });

    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Conversation' }));

    expect(onViewModeChange).toHaveBeenCalledWith('conversation');
  });

  // Open in new window (formerly the header's Detach button, PAN-5291) —
  // ⋯ → Open in new window opens the conversation in a new browser window.
  // Same target as the drag-off-to-detach in the PaneBar: both land on
  // /popout/conversation/<id>, a bare conversation view (no sidebar or
  // awareness rail) so the detached window focuses on the one chat.
  it('exposes Open in new window, which opens /popout/conversation/<id> in a new window', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderPanel();

    expect(screen.queryByRole('button', { name: 'Detach conversation' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link to conversation' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in new window' }));

    expect(openSpy).toHaveBeenCalledWith('/popout/conversation/1', '_blank', expect.stringContaining('popup=yes'));
    openSpy.mockRestore();
  });

  it('passes ?view=terminal to the popout when in terminal mode', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderPanel({ ...mockConversation, sessionAlive: true }, { viewMode: 'terminal' });

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in new window' }));

    expect(openSpy).toHaveBeenCalledWith(
      '/popout/conversation/1?view=terminal',
      '_blank',
      expect.stringContaining('popup=yes'),
    );
    openSpy.mockRestore();
  });

  it('⋯ → Full diff in a new window opens /popout/diff with the conversation\'s prefix (PAN-5295)', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderPanel();

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Full diff in a new window' }));

    expect(openSpy).toHaveBeenCalledTimes(1);
    const [url, target, features] = openSpy.mock.calls[0];
    expect(String(url)).toMatch(/^\/popout\/diff\?/);
    const params = new URLSearchParams(String(url).split('?')[1]);
    expect(params.get('diff')).toBe('1');
    expect(params.get('prefix')).toBe('/api/conversations/test-conv/diffs');
    expect(target).toBe('_blank');
    expect(features).toBe('width=1000,height=800');
    openSpy.mockRestore();
  });

  it('hides Full diff in a new window for a linked conversation (PAN-5295)', () => {
    renderPanel({ ...mockConversation, origin: 'linked' });

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.getByRole('menuitem', { name: 'Open in new window' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Full diff in a new window' })).toBeNull();
  });

  it('hides the ⋯ menu when the panel is embedded', () => {
    renderPanel(mockConversation, { embedded: true });
    expect(screen.queryByRole('button', { name: 'More conversation actions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Detach conversation' })).toBeNull();
  });

  it('an embedded panel with one bookmark renders the embedded Bookmarks bar and opens the list on click', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && /^\/api\/conversations\/[^/]+\/bookmarks$/.test(url)) {
        return Response.json({
          bookmarks: [{ messageId: 'm1', label: 'Saved', messageCreatedAt: null, createdAt: 'a', updatedAt: 'a' }],
        });
      }
      return defaultConversationResponse(method, url);
    });
    renderPanel(mockConversation, { embedded: true });
    const button = await screen.findByRole('button', { name: /^Bookmarks, 1 saved/ });

    fireEvent.click(button);

    expect(screen.getByRole('list', { name: 'Bookmarks' })).toBeInTheDocument();
  });

  it('an embedded panel with zero bookmarks renders no Bookmarks button', async () => {
    renderPanel(mockConversation, { embedded: true });
    await waitFor(() => expect(fetchControl.fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Bookmarks/ })).not.toBeInTheDocument();
  });

  it('a panel whose bookmarks GET answers 404 renders no button whose name matches /Bookmark/', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && /^\/api\/conversations\/[^/]+\/bookmarks$/.test(url)) {
        return new Response('{}', { status: 404 });
      }
      return defaultConversationResponse(method, url);
    });
    renderPanel();
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /Bookmark/ })).toHaveLength(0));
  });

  it('copies the conversation id and the link from the ⋯ menu (PAN-5291)', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Copy conversation id/ }));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('test-conv');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Copied conversation id'));

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(`${window.location.origin}/conv/1`);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Copied link'));
  });

  it('offers Copy session id only when the session file id differs from the name (PAN-5291)', async () => {
    renderPanel({ ...mockConversation, sessionFile: '/x/abc12345-0000.jsonl' });
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    const item = screen.getByRole('menuitem', { name: /^Copy session id/ });
    expect(item).toHaveTextContent('abc12345');
    fireEvent.click(item);
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('abc12345-0000');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Copied session id'));
    // The status line no longer shows the session id.
    expect(screen.queryByText('abc12345-0000')).toBeNull();
  });

  it('has no Copy session id item and no session id text without a session file (PAN-5291)', () => {
    renderPanel();
    // The status line used to fall back to the conversation name here.
    expect(screen.queryByText('test-conv')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.queryByRole('menuitem', { name: /^Copy session id/ })).toBeNull();
  });

  it('offers Copy session id from claudeSessionId when the row has no session file (PAN-5334)', async () => {
    renderPanel({ ...mockConversation, claudeSessionId: 'abc12345-0000-0000-0000-000000000000' });
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    const item = screen.getByRole('menuitem', { name: /^Copy session id/ });
    expect(item).toHaveTextContent('abc12345');
    fireEvent.click(item);
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('abc12345-0000-0000-0000-000000000000');
  });

  it('hides Copy session id when claudeSessionId equals the name (PAN-5334)', () => {
    renderPanel({ ...mockConversation, claudeSessionId: 'test-conv' });
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    expect(screen.queryByRole('menuitem', { name: /^Copy session id/ })).toBeNull();
  });
});

describe('ConversationPanel resume message control', () => {
  // A transcript with timeline activity keeps the pane off the isOrphaned
  // "no saved history" empty state, so the tests exercise the real
  // resume-bar-vs-composer footer choice. Served both as the seeded query
  // data and as the /messages refetch a successful resume triggers.
  const resumeWorkLog = [{
    id: 'call_1',
    createdAt: '2024-01-01T00:30:00Z',
    label: 'Bash',
    tone: 'tool' as const,
    toolTitle: 'Bash',
    detail: 'git status',
  }];
  const resumeMessagesData = { messages: [], workLog: resumeWorkLog, streaming: false };

  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => {
      const defaultResponse = defaultConversationResponse(method, url);
      if (defaultResponse) return defaultResponse;
      if (method === 'POST' && url === '/api/conversations/test-conv/resume') {
        return Response.json({ ...mockConversation, status: 'active', sessionAlive: true });
      }
      // A successful resume invalidates the messages query; serve the refetch.
      if (method === 'GET' && url === '/api/conversations/test-conv/messages') {
        return Response.json(resumeMessagesData);
      }
      return undefined;
    });
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('places a checked send-message checkbox beside the resume button', async () => {
    renderPanel();

    // PAN-4596: the orphaned state waits for the kickoff lookup to answer.
    expect(await screen.findByRole('checkbox', { name: 'Send resume message' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Resume Session' })).toBeInTheDocument();
  });

  it('passes the checkbox choice to the resume endpoint', async () => {
    renderPanel();

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Send resume message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume Session' }));

    await waitFor(() => {
      const resumeCall = fetchControl.fetchMock.mock.calls.find(([url]) => String(url) === '/api/conversations/test-conv/resume');
      expect(resumeCall).toBeDefined();
      expect(JSON.parse(String((resumeCall?.[1] as RequestInit).body))).toMatchObject({ sendResumeContract: false });
    });
  });

  // The old `resumed` latch was one-way: a successful resume POST pinned
  // showTerminal forever, so when the resumed session stopped again the pane
  // showed a read-only composer with no resume bar short of a browser refresh.
  it('brings the resume bar back when a resumed session stops again', async () => {
    const dead = { ...mockConversation, status: 'ended' as const, sessionAlive: false, endedAt: '2024-01-01T01:00:01Z' };
    const alive = { ...mockConversation, status: 'active' as const, sessionAlive: true, endedAt: null };
    const { client, rerender } = renderPanel(dead, {}, resumeMessagesData);
    expect(screen.getByRole('button', { name: 'Resume Session' })).toBeInTheDocument();

    // Operator resumes; until the poll confirms the session, the latch (not
    // the composer) owns the footer.
    fireEvent.click(screen.getByRole('button', { name: 'Resume Session' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull());
    expect(screen.getByTestId('composer-footer')).toBeInTheDocument();

    // Poll confirms the session came alive — the latch is spent, harmlessly,
    // because sessionAlive now carries showTerminal on its own.
    const tree = (conv: typeof dead) => (
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationPanel conversation={conv} viewMode="conversation" onArchived={() => {}} />
        </QueryClientProvider>
      </DialogProvider>
    );
    rerender(tree(alive));
    expect(screen.getByTestId('composer-footer')).toBeInTheDocument();

    // The session stops again — the resume bar must come back.
    rerender(tree(dead));
    expect(screen.getByRole('button', { name: 'Resume Session' })).toBeInTheDocument();
    expect(screen.queryByTestId('composer-footer')).toBeNull();
  });
});

describe('ConversationPanel citation gate (PAN-4681)', () => {
  // workLog-only fixture keeps the pane off the isOrphaned/isFirstMessage empty
  // states so MessagesTimeline (and its citationsEnabled prop) actually renders.
  const gateWorkLog = [{
    id: 'call_1',
    createdAt: '2024-01-01T00:30:00Z',
    label: 'Bash',
    tone: 'tool' as const,
    toolTitle: 'Bash',
    detail: 'git status',
  }];
  const gateMessagesData = { messages: [], workLog: gateWorkLog, streaming: false };

  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('disables citations while the resume bar is shown for an ended conversation', async () => {
    const dead = { ...mockConversation, status: 'ended' as const, sessionAlive: false, endedAt: '2024-01-01T01:00:01Z' };
    renderPanel(dead, {}, gateMessagesData);

    await screen.findByRole('button', { name: 'Resume Session' });
    expect(timelineMock.props.mock.calls.at(-1)?.[0]).toMatchObject({ citationsEnabled: false });
  });

  it('disables citations for a read-only vault copy', async () => {
    const vaultCopy = { ...mockConversation, origin: 'vault' as const };
    renderPanel(vaultCopy, {}, gateMessagesData);

    await screen.findByTestId('composer-footer');
    expect(timelineMock.props.mock.calls.at(-1)?.[0]).toMatchObject({ citationsEnabled: false });
  });

  it('enables citations for a live conversation with a mounted composer', async () => {
    const active = { ...mockConversation, sessionAlive: true, status: 'active' as const, endedAt: null };
    renderPanel(active, {}, gateMessagesData);

    await screen.findByTestId('composer-footer');
    expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull();
    expect(timelineMock.props.mock.calls.at(-1)?.[0]).toMatchObject({ citationsEnabled: true });
  });

  it('PAN-5852: enables Edit from here for a live conversation whose harness can rewind', async () => {
    const active = { ...mockConversation, sessionAlive: true, status: 'active' as const, endedAt: null };
    renderPanel(active, {}, gateMessagesData);

    await screen.findByTestId('composer-footer');
    expect(timelineMock.props.mock.calls.at(-1)?.[0]).toMatchObject({ editFromHereEnabled: true, forkFromHereEnabled: true });
  });

  it('PAN-5852: disables Edit from here when the harness rewind tier is none', async () => {
    const muse = { ...mockConversation, harness: 'muse' as const, sessionAlive: true, status: 'active' as const, endedAt: null };
    renderPanel(muse, {}, gateMessagesData);

    await screen.findByTestId('composer-footer');
    expect(timelineMock.props.mock.calls.at(-1)?.[0]).toMatchObject({ editFromHereEnabled: false, forkFromHereEnabled: false });
  });

  it('PAN-5852: disables Edit from here for an ended conversation', async () => {
    const dead = { ...mockConversation, status: 'ended' as const, sessionAlive: false, endedAt: '2024-01-01T01:00:01Z' };
    renderPanel(dead, {}, gateMessagesData);

    await screen.findByRole('button', { name: 'Resume Session' });
    expect(timelineMock.props.mock.calls.at(-1)?.[0]).toMatchObject({ editFromHereEnabled: false });
  });
});

describe('ConversationPanel empty-state gating (workLog-only agent sessions)', () => {
  const workOnlyData = {
    messages: [],
    workLog: [{
      id: 'call_1',
      createdAt: new Date().toISOString(),
      label: 'Bash',
      tone: 'tool',
      toolTitle: 'Bash',
      detail: 'git status',
    }],
    streaming: false,
  };

  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  // Regression: since the CLIProxy 7.2 upgrade (2026-08-03), GPT-harness work
  // agents emit no assistant text blocks — only thinking/tool_use — and every
  // user entry is a filtered hook injection, so messages.length stays 0 for a
  // live, hard-at-work agent. The panel must render the work timeline, not the
  // "How can I help you?" first-message state (2026-08-04, agent-pan-3511).
  it('does not show the first-message empty state for a live session with workLog activity', () => {
    renderPanel(
      { ...mockConversation, sessionAlive: true, status: 'active', endedAt: null },
      {},
      workOnlyData,
    );
    expect(screen.queryByText('How can I help you?')).toBeNull();
    expect(screen.queryByText('Type a message below to start the conversation.')).toBeNull();
  });

  it('does not claim "no saved history" for an ended session with workLog activity', () => {
    renderPanel(
      { ...mockConversation, sessionAlive: false, status: 'ended', endedAt: '2024-01-01T01:00:00Z' },
      {},
      workOnlyData,
    );
    expect(screen.queryByText(/no saved history/)).toBeNull();
  });

  it('still shows the first-message empty state for a live session with no activity at all', () => {
    renderPanel(
      { ...mockConversation, sessionAlive: true, status: 'active', endedAt: null },
      {},
      { messages: [], workLog: [], streaming: false },
    );
    expect(screen.getByText('How can I help you?')).toBeInTheDocument();
  });

  // PAN-3827: a harness that exits before writing a transcript leaves the
  // launcher keep-alive loop holding the pane, so sessionAlive stays true.
  // The recorded exit reason must win over the greeting.
  it('shows the harness exit reason instead of the greeting when the spawn failed over a live pane', () => {
    const reason = 'The conversation process exited before it was ready. Last output: Error: unknown model';
    renderPanel(
      { ...mockConversation, sessionAlive: true, status: 'active', endedAt: null, spawnError: reason },
      {},
      { messages: [], workLog: [], streaming: false },
    );
    expect(screen.getByText('Failed to start')).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText('How can I help you?')).toBeNull();
  });

  it('shows Archive with a spawn failure on a conversation that has no transcript', () => {
    const onArchived = vi.fn();
    renderPanel(
      { ...mockConversation, sessionAlive: false, status: 'ended', endedAt: '2024-01-01T01:00:00Z', spawnError: 'spawn exploded' },
      { onArchived },
      { messages: [], workLog: [], streaming: false },
    );
    expect(screen.getByText('Failed to start')).toBeInTheDocument();
    expect(screen.getByText('spawn exploded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument();
  });

  it('a failed messages read on an ended conversation offers Retry, which reads the messages again', async () => {
    let messagesReads = 0;
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/conversations/test-conv/messages') {
        messagesReads += 1;
        return new Response('down', { status: 503 });
      }
      return defaultConversationResponse(method, url);
    });
    const ended = { ...mockConversation, sessionAlive: false, status: 'ended' as const, endedAt: '2024-01-01T01:00:00Z' };
    const { client } = renderPanel(ended, {}, { messages: [], workLog: [], streaming: false });
    await act(async () => {
      await client.resetQueries({ queryKey: ['conversation-messages', 'test-conv'] });
    });
    await screen.findByText(/Couldn.t load history/);
    const before = messagesReads;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(messagesReads).toBe(before + 1));
  });

  /** An ended conversation whose history reads time out `timeouts` times before one answers. */
  async function readHistoryWithTimeouts(timeouts: number) {
    const reads = { count: 0 };
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/conversations/test-conv/messages') {
        reads.count += 1;
        return reads.count <= timeouts
          ? Promise.reject(new DOMException('signal timed out', 'TimeoutError'))
          : Response.json({ messages: [{ id: 'm1', role: 'user', text: 'Hello', createdAt: '2024-01-01T00:00:00Z' }], workLog: [], streaming: false });
      }
      return defaultConversationResponse(method, url);
    });
    const ended = { ...mockConversation, sessionAlive: false, status: 'ended' as const, endedAt: '2024-01-01T01:00:00Z' };
    const { client } = renderPanel(ended, {}, { messages: [], workLog: [], streaming: false });
    await act(async () => {
      void client.resetQueries({ queryKey: ['conversation-messages', 'test-conv'] });
      await vi.advanceTimersByTimeAsync(100);
    });
    return reads;
  }

  it('keeps the skeleton and reads again when the first history read times out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const reads = await readHistoryWithTimeouts(1);
      expect(screen.getByRole('status', { name: 'Loading conversation' })).toBeInTheDocument();
      expect(screen.queryByText(/Couldn.t load history/)).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync(1100));
      await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading conversation' })).toBeNull());
      expect(screen.queryByText(/Couldn.t load history/)).toBeNull();
      expect(reads.count).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the error after a second timeout', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const reads = await readHistoryWithTimeouts(2);
      await act(() => vi.advanceTimersByTimeAsync(1100));
      expect(await screen.findByText(/Couldn.t load history/)).toBeInTheDocument();
      expect(reads.count).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the agent id and every checked path when its transcript is missing', () => {
    renderPanel(
      mockConversation,
      { agentId: 'agent-pan-3950' },
      {
        messages: [],
        workLog: [],
        streaming: false,
        error: 'No transcript found for agent-pan-3950.',
        checked: ['/transcripts/new.jsonl', '/transcripts/old.jsonl'],
      },
    );
    expect(screen.getByText(
      'No transcript found for agent-pan-3950. Checked: /transcripts/new.jsonl, /transcripts/old.jsonl',
    )).toBeInTheDocument();
  });

  it('omits the Checked suffix when no candidate path is available', () => {
    renderPanel(
      mockConversation,
      { agentId: 'agent-pan-3950' },
      { messages: [], workLog: [], streaming: false, error: 'No transcript found for agent-pan-3950.', checked: [] },
    );
    expect(screen.getByText('No transcript found for agent-pan-3950.')).toBeInTheDocument();
    expect(screen.queryByText(/Checked:/)).toBeNull();
  });
});

describe('ConversationPanel first stream payload', () => {
  const streamConversation = {
    ...mockConversation,
    id: -1,
    name: 'agent-test-stream-a',
    tmuxSession: 'agent-test-stream-a',
    status: 'active' as const,
    sessionAlive: true,
    endedAt: null,
    harness: 'ohmypi' as const,
  };

  beforeEach(() => {
    queryClients = [];
    streamTransportMock.listeners.clear();
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('shows the loading skeleton instead of the greeting before the first payload', () => {
    renderPanel(streamConversation, { agentId: streamConversation.name });

    expect(screen.getByRole('status', { name: 'Loading conversation' })).toBeInTheDocument();
    expect(screen.queryByText('How can I help you?')).toBeNull();
  });

  it('shows the greeting after the first payload confirms an empty transcript', () => {
    renderPanel(streamConversation, { agentId: streamConversation.name });

    act(() => {
      streamTransportMock.listeners.get(streamConversation.name)?.({
        kind: 'messages',
        snapshot: true,
        messages: [],
        workLog: [],
        streaming: false,
      });
    });

    expect(screen.getByText('How can I help you?')).toBeInTheDocument();
  });

  it('speaks the final answer of an agent session, and not its history (PAN-8432)', () => {
    vi.useFakeTimers();
    resetAnnouncerForTests();
    installAnnouncer();
    renderPanel(streamConversation, { agentId: streamConversation.name });
    const at = '2026-01-01T00:00:00.000Z';
    const show = (...texts: string[]) => act(() => {
      streamTransportMock.listeners.get(streamConversation.name)?.({
        kind: 'messages',
        snapshot: true,
        messages: texts.map((text, index) => ({ id: `m${index}`, role: 'assistant', text, createdAt: at, completedAt: at })),
        workLog: [],
        streaming: false,
      });
    });
    const region = screen.getByTestId('announcer');
    show('Old answer.');
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(region.textContent).toBe('');
    show('Old answer.', 'All items are built.');
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(region.textContent).toMatch(/^Answer from .+: All items are built\.$/);
    resetAnnouncerForTests();
    vi.useRealTimers();
  });

  it('returns to the loading skeleton when switching conversations', () => {
    const view = renderPanel(streamConversation, { agentId: streamConversation.name });

    act(() => {
      streamTransportMock.listeners.get(streamConversation.name)?.({
        kind: 'messages',
        snapshot: true,
        messages: [],
        workLog: [],
        streaming: false,
      });
    });
    expect(screen.getByText('How can I help you?')).toBeInTheDocument();

    view.rerender(
      <DialogProvider>
        <QueryClientProvider client={view.client}>
          <ConversationPanel
            conversation={{
              ...streamConversation,
              name: 'agent-test-stream-b',
              tmuxSession: 'agent-test-stream-b',
            }}
            viewMode="conversation"
            onArchived={() => {}}
            agentId="agent-test-stream-b"
          />
        </QueryClientProvider>
      </DialogProvider>,
    );

    expect(screen.getByRole('status', { name: 'Loading conversation' })).toBeInTheDocument();
    expect(screen.queryByText('How can I help you?')).toBeNull();
  });
});

describe('ConversationPanel spawn-placeholder window (post-reboot interrupted rows)', () => {
  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  // 2026-08-05 post-reboot: a dead tmux session + no endedAt rendered
  // "Starting…" for 5+ minutes over a day-old conversation whose transcript
  // was on disk. Interrupted rows must render their content, not the spawn
  // placeholder.
  it('does not show Starting… for an old interrupted conversation with transcript content', () => {
    renderPanel(
      { ...mockConversation, sessionAlive: false, status: 'active', endedAt: null, createdAt: '2026-08-04T13:48:50.505Z' },
      {},
      {
        messages: [{ id: 'u1', role: 'user', text: 'older conversation content', createdAt: '2026-08-04T14:00:00Z' }],
        workLog: [],
        streaming: false,
      },
    );
    expect(screen.queryByText('Starting…')).toBeNull();
    expect(screen.queryByText('Waiting for the session to start.')).toBeNull();
  });

  it('still shows Starting… for a genuinely fresh spawn', () => {
    renderPanel(
      { ...mockConversation, sessionAlive: false, status: 'active', endedAt: null, createdAt: new Date().toISOString() },
      {},
      { messages: [], workLog: [], streaming: false },
    );
    expect(screen.getByText('Starting…')).toBeInTheDocument();
  });
});

describe('ConversationPanel header follows the clock (PAN-7820)', () => {
  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T12:00:00Z') });
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  /** Renders the panel, and renders it again with the very same conversation and data, only later. */
  function renderThenWait(
    conversation: React.ComponentProps<typeof ConversationPanel>['conversation'],
    messagesData: Parameters<typeof makeClient>[0],
  ) {
    const { client, rerender } = renderPanel(conversation, {}, messagesData);
    return (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      rerender(
        <DialogProvider>
          <QueryClientProvider client={client}>
            <ConversationPanel conversation={conversation} viewMode="conversation" onArchived={() => {}} />
          </QueryClientProvider>
        </DialogProvider>,
      );
    };
  }

  it('drops the starting status once the spawn window has passed', () => {
    const wait = renderThenWait(
      { ...mockConversation, sessionAlive: false, status: 'active', endedAt: null, createdAt: new Date().toISOString() },
      { messages: [], workLog: [], streaming: false },
    );
    expect(screen.getByText('starting')).toBeInTheDocument();
    wait(SPAWN_PLACEHOLDER_MAX_AGE_MS + 1_000);
    expect(screen.queryByText('starting')).toBeNull();
  });

  it('stops showing a stalled turn as working', () => {
    const wait = renderThenWait(
      { ...mockConversation, harness: 'pi', sessionAlive: true, status: 'active', endedAt: null },
      { messages: [{ id: 'u1', role: 'user', text: 'go', createdAt: new Date().toISOString() }], workLog: [], streaming: false },
    );
    expect(screen.getByRole('button', { name: 'Stop current turn' })).toBeInTheDocument();
    wait(TURN_STALL_MS + 1_000);
    expect(screen.queryByRole('button', { name: 'Stop current turn' })).toBeNull();
  });
});

describe('ConversationPanel subagent message target (PAN-3982)', () => {
  const subagentMessages = {
    messages: [{ id: 'm-1', role: 'user', text: 'main agent content', createdAt: '2026-08-04T14:00:00Z' }],
    workLog: [],
    streaming: false,
    subagents: [{
      agentId: 'cafe01',
      agentType: 'Explore',
      description: 'Find the needle',
      toolUseId: 'toolu_cafe01',
      spawnDepth: 1,
      status: 'done',
    }],
  };

  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/conversations/test-conv/messages?agentId=cafe01') {
        return Response.json({ messages: [], workLog: [], streaming: false });
      }
      return defaultConversationResponse(method, url);
    });
    vi.clearAllMocks();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('selects the target subagent once the rail lists it, once per open', async () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    renderPanel(
      mockConversation,
      { targetSubagentId: 'cafe01', targetMessageId: 'm-2', targetMessageIndex: 1, targetMessageNonce: 1 },
      subagentMessages as Parameters<typeof makeClient>[0],
    );

    await waitFor(() => expect(window.location.search).toContain('subagent=cafe01'));
    expect(screen.getByRole('button', { name: 'Back to main agent' })).toBeInTheDocument();
    expect(pushState).toHaveBeenCalledTimes(1);
    pushState.mockRestore();
  });

  it('keeps the main timeline from consuming a subagent target', () => {
    const onTargetMessageHandled = vi.fn();
    renderPanel(
      mockConversation,
      { targetSubagentId: 'not-listed', targetMessageId: 'm-2', targetMessageIndex: 1, targetMessageNonce: 1, onTargetMessageHandled },
      subagentMessages as Parameters<typeof makeClient>[0],
    );

    expect(timelineMock.props).toHaveBeenCalled();
    for (const [props] of timelineMock.props.mock.calls) {
      expect(props).toMatchObject({ targetMessageId: undefined, targetMessageIndex: undefined, targetMessageNonce: undefined, onTargetMessageHandled: undefined });
    }
    expect(window.location.search).not.toContain('subagent=');
  });
});

describe('ConversationPanel /changes polling (PAN-4312, PAN-5295)', () => {
  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
  });

  function changesCallCount(): number {
    return fetchControl.fetchMock.mock.calls.filter(([input]) => {
      const url = input instanceof Request ? input.url : String(input);
      return url === '/api/conversations/test-conv/changes?scope=conversation';
    }).length;
  }

  it('asks for /changes exactly once over 15s for an idle conversation, and never for /diffs', async () => {
    renderPanel({ ...mockConversation, sessionAlive: false, isWorking: false });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(changesCallCount()).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(changesCallCount()).toBe(1);
    expect(fetchControl.fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/diffs'))).toEqual([]);
  });

  it('asks for /changes every 30 s while the conversation is working and no list of changes is open (PAN-7159)', async () => {
    renderPanel({ ...mockConversation, sessionAlive: true, isWorking: true });
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(changesCallCount()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(changesCallCount()).toBe(2);
  });
});

describe('ConversationPanel HTTP /messages fallback (PAN-4312)', () => {
  beforeEach(() => {
    queryClients = [];
    // Unlike renderPanel()/makeClient(), these tests need to observe whether
    // the WS stream delivers a first payload before the HTTP fallback fires,
    // so they must not pre-seed the stream's initial event for 'test-conv'.
    streamTransportMock.initialEvents.delete('test-conv');
    streamTransportMock.listeners.delete('test-conv');
    fetchControl = installStrictFetchMock(({ method, url }) => {
      const defaultResponse = defaultConversationResponse(method, url);
      if (defaultResponse) return defaultResponse;
      if (method === 'GET' && url === '/api/conversations/test-conv/messages') {
        return Response.json({ messages: [], workLog: [], streaming: false });
      }
      if (method === 'POST' && url === '/api/conversations/test-conv/resume') {
        return Response.json({ ...mockConversation, status: 'active', sessionAlive: true });
      }
      return undefined;
    });
    vi.clearAllMocks();
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
  });

  function renderStreamingPanel(conversation = mockConversation, staleTime: number = Infinity) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime }, mutations: { retry: false } },
    });
    queryClients.push(client);
    const view = render(
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationPanel conversation={conversation} viewMode="conversation" onArchived={() => {}} />
        </QueryClientProvider>
      </DialogProvider>,
    );
    return { client, ...view };
  }

  function messagesCallCount(): number {
    return fetchControl.fetchMock.mock.calls.filter(([input]) => {
      const url = input instanceof Request ? input.url : String(input);
      return /\/api\/conversations\/test-conv\/messages$/.test(url);
    }).length;
  }

  it('sends zero GET …/messages when the stream payload arrives before the fallback delay', async () => {
    renderStreamingPanel();

    await act(() => vi.advanceTimersByTimeAsync(500));
    const listener = streamTransportMock.listeners.get('test-conv');
    act(() => { listener?.({ kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false }); });

    await act(() => vi.advanceTimersByTimeAsync(4_500));
    expect(messagesCallCount()).toBe(0);
  });

  it('sends exactly one GET …/messages when no stream payload arrives within the fallback delay', async () => {
    renderStreamingPanel();

    await act(() => vi.advanceTimersByTimeAsync(MESSAGES_HTTP_FALLBACK_MS - 1));
    expect(messagesCallCount()).toBe(0);

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(messagesCallCount()).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(messagesCallCount()).toBe(1);
  });

  it('sends one GET …/messages through fetchQuery when resume succeeds on a streaming conversation', async () => {
    renderStreamingPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Resume Session' }));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(messagesCallCount()).toBe(1);
  });

  it('still re-reads over HTTP on resume when a recent stream event left the cache fresh', async () => {
    // Matches the production QueryClient's 30s default staleTime (main.tsx). Without
    // `staleTime: 0` on the fetchQuery call, this is a no-op: fetchQuery returns the
    // fresh cached data without invoking queryFn at all.
    renderStreamingPanel(mockConversation, 30_000);

    const listener = streamTransportMock.listeners.get('test-conv');
    act(() => { listener?.({ kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false }); });
    // PAN-4596: the empty ended transcript shows Resume once the kickoff lookup answers.
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByRole('button', { name: 'Resume Session' }));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(messagesCallCount()).toBe(1);
  });

  it('keeps paged-in older rows when an HTTP read lands after a prepend (PAN-4558)', async () => {
    const at = (i: number) => new Date(Date.UTC(2026, 9, 19) + i * 1000).toISOString();
    const message = (i: number) => ({ id: `m${i}`, role: 'user' as const, text: `m${i}`, createdAt: at(i), sequence: i });
    const cursor = (i: number) => JSON.stringify([at(i), i, 0, `m${i}`]);
    fetchControl = installStrictFetchMock(({ method, url }) => {
      const defaultResponse = defaultConversationResponse(method, url);
      if (defaultResponse) return defaultResponse;
      if (method === 'GET' && url === '/api/conversations/test-conv/messages') {
        return Response.json({ messages: [message(2), message(3), message(4)], workLog: [], streaming: false,
          window: { cursor: cursor(2), hasOlder: true, transcript: '1:2' } });
      }
      if (method === 'POST' && url === '/api/conversations/test-conv/resume') {
        return Response.json({ ...mockConversation, status: 'active', sessionAlive: true });
      }
      return undefined;
    });
    const { client } = renderStreamingPanel();
    const listener = streamTransportMock.listeners.get('test-conv');
    act(() => { listener?.({ kind: 'messages', snapshot: true, messages: [message(2), message(3)], workLog: [], streaming: false,
      window: { cursor: cursor(2), hasOlder: true, transcript: '1:2' } }); });
    // An older page was prepended (useOlderHistory does this on scroll-to-top).
    act(() => {
      client.setQueryData(['conversation-messages', 'test-conv'], (previous: { messages: unknown[]; history: object }) => ({
        ...previous, messages: [message(0), message(1), ...previous.messages],
        history: { cursor: cursor(0), hasOlder: false, transcript: '1:2' },
      }));
    });

    fireEvent.click(screen.getByRole('button', { name: 'Resume Session' }));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(messagesCallCount()).toBe(1);
    const cache = client.getQueryData<{ messages: Array<{ id: string }>; history: unknown }>(['conversation-messages', 'test-conv']);
    expect(cache?.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(cache?.history).toEqual({ cursor: cursor(0), hasOlder: false, transcript: '1:2' });
  });

  it('exports the whole transcript, not the loaded window (PAN-4558)', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      const defaultResponse = defaultConversationResponse(method, url);
      if (defaultResponse) return defaultResponse;
      if (method === 'GET' && url === '/api/conversations/test-conv/messages?window=all') {
        return Response.json({ messages: [
          { id: 'm0', role: 'user', text: 'first message', createdAt: '2026-10-19T00:00:00.000Z' },
          { id: 'm1', role: 'assistant', text: 'second message', createdAt: '2026-10-19T00:00:01.000Z' },
          { id: 'm2', role: 'user', text: 'newest message', createdAt: '2026-10-19T00:00:02.000Z' },
        ], workLog: [], streaming: false });
      }
      return undefined;
    });
    const blobs: Blob[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:export'; });
    URL.revokeObjectURL = vi.fn();
    try {
      renderStreamingPanel();
      const listener = streamTransportMock.listeners.get('test-conv');
      act(() => { listener?.({ kind: 'messages', snapshot: true, workLog: [], streaming: false,
        messages: [{ id: 'm2', role: 'user', text: 'newest message', createdAt: '2026-10-19T00:00:02.000Z' }],
        window: { cursor: JSON.stringify(['2026-10-19T00:00:02.000Z', 0, 0, 'm2']), hasOlder: true, transcript: '1:2' } }); });

      fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
      fireEvent.click(screen.getByText('Export transcript'));
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(blobs).toHaveLength(1);
      const markdown = await blobs[0]!.text();
      expect(markdown).toContain('first message');
      expect(markdown).toContain('second message');
      expect(markdown).toContain('newest message');
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe('ConversationPanel archive (PAN-4584)', () => {
  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
  });

  function openArchiveMenu() {
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive conversation' }));
  }

  it('a 500 error response toasts the server message and does not call onArchived', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'POST' && url === '/api/conversations/test-conv/archive') {
        return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      }
      return defaultConversationResponse(method, url);
    });
    const onArchived = vi.fn();
    renderPanel(mockConversation, { onArchived });

    openArchiveMenu();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('boom', { duration: 6000 }));
    expect(onArchived).not.toHaveBeenCalled();
  });

  it('a 200 response calls onArchived once and toasts success with the title', async () => {
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'POST' && url === '/api/conversations/test-conv/archive') {
        return Response.json({ success: true });
      }
      return defaultConversationResponse(method, url);
    });
    const onArchived = vi.fn();
    const { client } = renderPanel(mockConversation, { onArchived });
    client.setQueryData(['conversations'], [{ name: 'test-conv', title: 'My Panel Title' }]);

    openArchiveMenu();

    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith('Archived "My Panel Title"', { duration: 4000 });
  });

  it('shows an Archiving… status in the header while the request is unresolved', async () => {
    let resolveArchive: ((response: Response) => void) | null = null;
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'POST' && url === '/api/conversations/test-conv/archive') {
        return new Promise<Response>((resolve) => { resolveArchive = resolve; });
      }
      return defaultConversationResponse(method, url);
    });
    renderPanel();
    // PAN-4596: let the kickoff lookup answer so its loading skeleton (also a
    // status region) is gone before the header status is read.
    await screen.findByText(/no saved history/);

    openArchiveMenu();

    expect(await screen.findByRole('status', { name: 'Archiving conversation' })).toHaveTextContent('Archiving…');

    resolveArchive?.(Response.json({ success: true }));
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Archiving conversation' })).not.toBeInTheDocument());
  });

  it('shows a Stopping… status in the header while the stop request is unresolved', async () => {
    let resolveStop: ((response: Response) => void) | null = null;
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'POST' && url === '/api/conversations/test-conv/stop') {
        return new Promise<Response>((resolve) => { resolveStop = resolve; });
      }
      return defaultConversationResponse(method, url);
    });
    renderPanel({ ...mockConversation, sessionAlive: true });

    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop the agent' }));

    expect(await screen.findByRole('status', { name: 'Stopping conversation' })).toHaveTextContent('Stopping…');

    resolveStop?.(Response.json({ success: true }));
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Stopping conversation' })).not.toBeInTheDocument());
  });
});

describe('ConversationPanel held handoff (PAN-4596)', () => {
  const ended = {
    ...mockConversation,
    status: 'ended' as const,
    sessionAlive: false,
    endedAt: '2024-01-01T01:00:00Z',
    handoffDocPath: '/home/user/.overdeck/handoffs/test-conv.md',
  };
  const HELD = { held: true, text: 'KICKOFF BODY', focus: 'Read the brief' };
  // Each kickoff GET takes the next answer; the last one repeats.
  let kickoffAnswers: Array<() => Response | Promise<Response>>;
  let kickoffPosts: Array<RequestInit | undefined>;

  function kickoffGetCount(): number {
    return fetchControl.fetchMock.mock.calls.filter(([input, init]) => (
      /\/api\/conversations\/test-conv\/kickoff$/.test(String(input)) && (init?.method ?? 'GET') === 'GET'
    )).length;
  }

  function tree(client: QueryClient, conversation: typeof ended) {
    return (
      <DialogProvider>
        <QueryClientProvider client={client}>
          <ConversationPanel conversation={conversation} viewMode="conversation" onArchived={() => {}} />
        </QueryClientProvider>
      </DialogProvider>
    );
  }

  beforeEach(() => {
    queryClients = [];
    kickoffAnswers = [() => Response.json(HELD)];
    kickoffPosts = [];
    fetchControl = installStrictFetchMock(({ method, url, init }) => {
      if (url === '/api/conversations/test-conv/kickoff' && method === 'GET') {
        const answer = kickoffAnswers.length > 1 ? kickoffAnswers.shift()! : kickoffAnswers[0]!;
        return answer();
      }
      if (url === '/api/conversations/test-conv/kickoff' && method === 'POST') {
        kickoffPosts.push(init);
        return Response.json({ success: true, conversation: { ...ended, forkStatus: 'spawning' } });
      }
      return defaultConversationResponse(method, url);
    });
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
  });

  it('shows the held handoff view instead of "no saved history", with no Resume control', async () => {
    renderPanel(ended);
    const view = await screen.findByTestId('held-handoff-view');
    expect(view).toHaveTextContent('Held handoff — kickoff not sent');
    expect(view).toHaveTextContent('Read the brief');
    expect(view).toHaveTextContent('/home/user/.overdeck/handoffs/test-conv.md');
    expect(screen.queryByText(/no saved history/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Send resume message' })).toBeNull();
  });

  it('Start POSTs the kickoff door with an empty body', async () => {
    renderPanel(ended);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(kickoffPosts).toHaveLength(1));
    expect(JSON.parse(String(kickoffPosts[0]?.body))).toEqual({});
    // Until the server shows the start, the spawn placeholder covers the gap.
    expect(await screen.findByText('Waiting for the session to start.')).toBeInTheDocument();
  });

  it('a failed previous start shows the held view with its error, not the fork progress view', async () => {
    renderPanel({ ...ended, forkStatus: 'failed', forkError: 'spawn timed out' });
    expect(await screen.findByText('The last start failed: spawn timed out')).toBeInTheDocument();
    expect(screen.getByTestId('held-handoff-view')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).not.toBeDisabled();
  });

  it('a not-held ended conversation still shows "no saved history"', async () => {
    kickoffAnswers = [() => Response.json({ held: false })];
    renderPanel(ended);
    expect(await screen.findByText(/no saved history/)).toBeInTheDocument();
    expect(screen.queryByTestId('held-handoff-view')).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume Session' })).toBeInTheDocument();
  });

  it('a live conversation sends no kickoff request from the panel', async () => {
    renderPanel({ ...ended, status: 'active', sessionAlive: true, endedAt: null });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('composer-footer')).toBeInTheDocument();
    expect(kickoffGetCount()).toBe(0);
  });

  it('shows the loading skeleton, never "no saved history", while the lookup is pending', async () => {
    let answer: (response: Response) => void = () => {};
    kickoffAnswers = [() => new Promise<Response>((resolve) => { answer = resolve; })];
    renderPanel(ended);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByText(/no saved history/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull();
    await act(async () => { answer(Response.json(HELD)); });
    expect(await screen.findByTestId('held-handoff-view')).toBeInTheDocument();
  });

  it('a failed lookup shows a retryable warning; Retry re-reads the door', async () => {
    kickoffAnswers = [() => Response.json({ error: 'boom' }, { status: 500 }), () => Response.json({ held: false })];
    renderPanel(ended);
    expect(await screen.findByText(/Couldn.t check whether this conversation is waiting to start/)).toBeInTheDocument();
    expect(screen.queryByText(/no saved history/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume Session' })).toBeNull();
    const before = kickoffGetCount();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/no saved history/)).toBeInTheDocument();
    expect(kickoffGetCount()).toBe(before + 1);
  });

  it('after a successful start, a later session end shows the transcript and Resume, not "Starting…"', async () => {
    kickoffAnswers = [() => Response.json(HELD), () => Response.json({ held: false })];
    const { client, rerender } = renderPanel(ended);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByText('Waiting for the session to start.')).toBeInTheDocument();

    // The door delivers: the session comes up and forkStatus returns to null.
    rerender(tree(client, { ...ended, status: 'active', sessionAlive: true, endedAt: null, forkStatus: null }));
    expect(screen.getByTestId('composer-footer')).toBeInTheDocument();

    // The agent works, then its session ends; forkStatus is still null, as at Start time.
    await act(async () => {
      client.setQueryData(['conversation-messages', 'test-conv'], {
        messages: [],
        workLog: [{ id: 'call_1', createdAt: '2024-01-01T00:30:00Z', label: 'Bash', tone: 'tool', toolTitle: 'Bash', detail: 'git status' }],
        streaming: false,
      });
    });
    rerender(tree(client, { ...ended, forkStatus: null }));
    expect(await screen.findByRole('button', { name: 'Resume Session' })).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the session to start.')).toBeNull();
  });

  it('after a successful start, a later end with an empty transcript is not "Starting…"', async () => {
    kickoffAnswers = [() => Response.json(HELD), () => Response.json({ held: false })];
    const { client, rerender } = renderPanel(ended);
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByText('Waiting for the session to start.')).toBeInTheDocument();
    rerender(tree(client, { ...ended, status: 'active', sessionAlive: true, endedAt: null, forkStatus: null }));
    rerender(tree(client, { ...ended, forkStatus: null }));
    expect(await screen.findByText(/no saved history/)).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the session to start.')).toBeNull();
  });

  it('a start that fails in the background brings the held view and Start back', async () => {
    vi.useFakeTimers();
    kickoffAnswers = [() => Response.json(HELD), () => Response.json({ held: false }), () => Response.json(HELD)];
    const { client, rerender } = renderPanel(ended);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByTestId('held-handoff-view')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(kickoffPosts).toHaveLength(1);
    expect(screen.getByText('Waiting for the session to start.')).toBeInTheDocument();

    // The background delivery fails: the door restores the hold and marks the fork failed.
    rerender(tree(client, { ...ended, forkStatus: 'failed', forkError: 'spawn timed out' }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId('held-handoff-view')).toBeInTheDocument();
    expect(screen.getByText('The last start failed: spawn timed out')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).not.toBeDisabled();
  });
});

describe('ConversationPanel permission card Open terminal (PAN-6195)', () => {
  // A clipped prompt: the card offers only Open terminal, never answer buttons.
  const CLIPPED_PERMISSION: TerminalPendingPermission = {
    signature: 'Bash command::rm::1:Yes|2:No',
    answerable: true,
    agentLabel: 'Main agent',
    agentKey: 'main',
    toolName: 'Bash',
    header: null,
    clipped: true,
    inputPreview: null,
    detailLines: ['rm -rf "$TMPD"/cache'],
    reason: 'Dangerous rm operation on possibly-empty variable path: "$TMPD"/cache',
    options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }],
    since: '2024-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url.endsWith('/api/conversations/pending-input')) {
        return Response.json([{ name: mockConversation.name, title: mockConversation.title, pendingPermission: CLIPPED_PERMISSION }]);
      }
      return defaultConversationResponse(method, url);
    });
    vi.clearAllMocks();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('embedded panel with no view toggle offers Open terminal that opens the conversation terminal', async () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    renderPanel(mockConversation, { embedded: true });
    const button = await screen.findByRole('button', { name: 'Open terminal' });
    fireEvent.click(button);
    expect(pushState).toHaveBeenCalledWith({}, '', `/conv/${mockConversation.name}?view=terminal`);
    pushState.mockRestore();
  });

  it('host onOpenTerminal wins', async () => {
    const onOpenTerminal = vi.fn();
    renderPanel(mockConversation, { onOpenTerminal });
    const button = await screen.findByRole('button', { name: 'Open terminal' });
    fireEvent.click(button);
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('noTerminal shows the computer wording and no button', async () => {
    renderPanel(mockConversation, { noTerminal: true });
    expect(await screen.findByText(/Answer it from the dashboard on a computer/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open terminal' })).toBeNull();
  });
});

describe('ConversationPanel conversation-view request (PAN-6195)', () => {
  beforeEach(() => {
    queryClients = [];
    fetchControl = installStrictFetchMock(({ method, url }) => defaultConversationResponse(method, url));
    vi.clearAllMocks();
    localStorage.clear();
    useConversationViewRequest.setState({ name: null, at: 0 });
  });

  afterEach(async () => {
    cleanup();
    await Promise.all(queryClients.map((client) => client.cancelQueries()));
    queryClients.forEach((client) => client.clear());
    await fetchControl.assertNoUnexpectedRequests();
    localStorage.clear();
    vi.clearAllMocks();
    useConversationViewRequest.setState({ name: null, at: 0 });
  });

  it('switches terminal mode back to conversation when a request names this conversation, and ignores one for another name', async () => {
    const onViewModeChange = vi.fn();
    renderPanel(mockConversation, { viewMode: 'terminal', onViewModeChange });
    await screen.findByTestId('conversation-pane-row');

    act(() => { useConversationViewRequest.getState().request('some-other-conv'); });
    expect(onViewModeChange).not.toHaveBeenCalled();

    act(() => { useConversationViewRequest.getState().request(mockConversation.name); });
    expect(onViewModeChange).toHaveBeenCalledWith('conversation');
  });

  it('a panel in conversation mode consumes the request; a later panel in terminal mode for the same conversation never re-fires it', async () => {
    const onViewModeChange = vi.fn();
    renderPanel(mockConversation, { viewMode: 'conversation', onViewModeChange });
    await screen.findByTestId('conversation-pane-row');

    act(() => { useConversationViewRequest.getState().request(mockConversation.name); });
    expect(onViewModeChange).not.toHaveBeenCalled();
    expect(useConversationViewRequest.getState().name).toBeNull();

    cleanup();
    renderPanel(mockConversation, { viewMode: 'terminal', onViewModeChange });
    await screen.findByTestId('conversation-pane-row');
    expect(onViewModeChange).not.toHaveBeenCalledWith('conversation');
  });
});

describe('ConversationPanel composer resize frame (PAN-6670)', () => {
  it('wraps a live conversation composer in the resize frame with a divider', () => {
    renderPanel({ ...mockConversation, sessionAlive: true, status: 'active' });
    expect(screen.getByTestId('composer-resize-divider')).toBeInTheDocument();
    expect(screen.getByTestId('composer-resize-frame')).toContainElement(screen.getByTestId('composer-footer'));
  });

  it('renders the frame with no divider for a vault (read-only) conversation', () => {
    renderPanel({ ...mockConversation, sessionAlive: true, status: 'active', origin: 'vault' });
    expect(screen.getByTestId('composer-footer')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-resize-divider')).toBeNull();
  });

  it('renders no resize frame while an ended conversation shows the resume controls', async () => {
    renderPanel({ ...mockConversation, status: 'ended', sessionAlive: false, endedAt: '2024-01-01T01:00:01Z' });
    await screen.findByRole('button', { name: 'Resume Session' });
    expect(screen.queryByTestId('composer-resize-frame')).toBeNull();
  });
});

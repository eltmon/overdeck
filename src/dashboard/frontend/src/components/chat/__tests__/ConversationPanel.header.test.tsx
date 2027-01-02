/**
 * PAN-8340: a host can draw the conversation's header and its menu entries itself. Without that, the panel
 * shows the desktop's header, menu and About drawer as before.
 */
import { useRef, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock';
import { ConversationPanel } from '../ConversationPanel';
import { ConversationHeaderMenu } from '../header/ConversationHeaderMenu';
import type { ConversationHeaderProps } from '../header/ConversationHeader';
import { useConversationQuestions } from '../questions/ConversationQuestions';
import { useConversationBookmarks } from '../bookmarks/ConversationBookmarks';

// PAN-6239: the header Skills button fetches the session's skills; these tests cover other header parts.
vi.mock('../../skills/SkillsButton', () => ({ SkillsButton: () => null }));
vi.mock('../../../lib/wsTransport', () => ({
  getTransport: () => ({
    request: () => new Promise(() => {}),
    subscribe: (createStream: (client: unknown) => unknown, listener: (event: unknown) => void) => {
      createStream(new Proxy({}, { get: () => () => ({}) }));
      listener({ kind: 'messages', snapshot: true, messages: [], workLog: [], streaming: false });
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
vi.mock('../MessagesTimeline', () => ({ MessagesTimeline: () => null }));
vi.mock('../../DiffWorkerPoolProvider', () => ({
  DiffWorkerPoolProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../DiffPanel', () => ({ DiffPanel: () => <div data-testid="diff-panel" /> }));
vi.mock('../ComposerFooter', () => ({ ComposerFooter: () => <div data-testid="composer-footer" /> }));
vi.mock('../header/OpenFolderMenuItems', () => ({ OpenFolderMenuItems: () => <div data-testid="open-folder-items" /> }));

const native = globalThis as { __OVERDECK_NATIVE__?: boolean };

const conversation: ComponentProps<typeof ConversationPanel>['conversation'] = {
  id: 1,
  name: 'test-conv',
  tmuxSession: 'test-session',
  status: 'running' as const,
  cwd: '/home/user',
  issueId: null,
  createdAt: '2024-01-01T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  title: 'My Panel Title',
  model: 'claude-opus-4-6',
};

function defaultResponse(method: string, url: string): Response | undefined {
  if (method === 'POST' && url === 'http://localhost:3000/api/dashboard/session') return Response.json({ csrfToken: 'csrf' });
  if (method === 'GET' && url === '/api/conversations/test-conv/changes?scope=conversation') return Response.json({ conversation: 'test-conv', repoRoot: '/home/user', rootId: null, branch: 'main', scope: 'conversation', uncommitted: [], commits: [], totals: { files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 } });
  if (method === 'GET' && url.endsWith('/api/conversations/pending-input')) return Response.json([]);
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/kickoff$/.test(url)) return Response.json({ held: false });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/questions$/.test(url)) return Response.json({ complete: true, tracksSeen: true, rows: [] });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/bookmarks$/.test(url)) return Response.json({ bookmarks: [{ id: 'b1', messageId: 'm1', label: 'Kept', createdAt: '2026-12-31T00:00:00Z' }] });
  if (method === 'GET' && /^\/api\/conversations\/[^/]+\/scheduled-messages$/.test(url)) {
    return Response.json({ supported: true, limit: null, messages: [] });
  }
  if (method === 'GET' && url === '/api/conversations/test-conv/about') return Response.json({ summary: 'It adds a header.', messageCount: 3, generatedAt: null });
  if (method === 'GET' && url === '/api/agent-requests') return Response.json({ requests: [] });
  if (method === 'GET' && url === '/api/questions') return Response.json({ questions: [], endedIds: [] });
  // PAN-8208: the line about the newest delegation of the conversation.
  if (method === 'GET' && url.startsWith('/api/agent-directory/log?callerId=')) return Response.json({ records: [], nextCursor: null });
  // PAN-6385: ConversationHeader reads registered projects for the status line's project chip.
  if (method === 'GET' && url === '/api/registered-projects') return Response.json([]);
  // PAN-7880: the bar above the composer reads the connected chat spaces.
  if (method === 'GET' && url === '/api/anywhere/chat-ties') return Response.json({ ties: [] });
  return undefined;
}

let client: QueryClient;
let fetchControl: ReturnType<typeof installStrictFetchMock>;

type RenderHeader = NonNullable<ComponentProps<typeof ConversationPanel>['renderHeader']>;

function renderPanel(renderHeader?: RenderHeader, embedded = false) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(['conversation-messages', 'test-conv'], { messages: [], workLog: [], streaming: false });
  return render(
    <QueryClientProvider client={client}>
      <ConversationPanel conversation={conversation} viewMode="conversation" onArchived={() => {}} renderHeader={renderHeader} embedded={embedded} />
    </QueryClientProvider>,
  );
}

function OwnHeader({ header }: { header: ConversationHeaderProps }) {
  const questions = useConversationQuestions();
  const bookmarks = useConversationBookmarks();
  return (
    <div data-testid="own-header">
      <button type="button" onClick={header.onToggleAbout}>About</button>
      <span data-testid="questions-of">{questions?.conversationName}</span>
      <span data-testid="bookmarks-of">{bookmarks?.bookmarks.map((bookmark) => bookmark.label).join()}</span>
    </div>
  );
}

/** The menu's entries in a surface of the caller. */
function OwnMenu({ header }: { header: ConversationHeaderProps }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <ConversationHeaderMenu
      open
      conversation={header.conversation}
      viewMode={header.viewMode}
      convMutations={header.convMutations}
      archivePending={header.archivePending}
      onArchive={header.onArchive}
      onClose={() => {}}
      triggerRef={triggerRef}
      native={native.__OVERDECK_NATIVE__ === true}
      aboutOpen={header.aboutOpen}
      onToggleAbout={header.onToggleAbout}
      hideToolCalls={header.hideToolCalls}
      onToggleHideToolCalls={header.onToggleHideToolCalls}
      subagentCount={header.subagentCount}
      onToggleSubagents={header.onToggleSubagents}
      retitlePending={false}
      onRetitle={() => {}}
      renderSurface={(items) => <div data-testid="own-surface">{items}</div>}
    />
  );
}

const DESKTOP_MENU = '[aria-label="Conversation actions"]';

describe('the header of a ConversationPanel (PAN-8340)', () => {
  beforeEach(() => {
    fetchControl = installStrictFetchMock(({ method, url }) => defaultResponse(method, url));
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    await client.cancelQueries();
    client.clear();
    await fetchControl.assertNoUnexpectedRequests();
    delete native.__OVERDECK_NATIVE__;
    localStorage.clear();
  });

  it('draws the desktop header, its menu and the About drawer without renderHeader', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'More conversation actions' }));
    const menu = screen.getByRole('menu', { name: 'Conversation actions' });
    const entries = Array.from(menu.querySelectorAll('[role^="menuitem"]'), (entry) => entry.textContent ?? '');
    const order = ['About this conversation', 'Show tool calls', 'Copy conversation id', 'Copy link', 'Open in new window', 'Favorite', 'Regenerate title', 'Export transcript', 'Archive conversation', 'Stop the agent']
      .map((label) => entries.findIndex((entry) => entry.startsWith(label)));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'About this conversation' }));
    expect(await screen.findByText('It adds a header.')).toBeInTheDocument();
  });

  it.each([[false, 'My Panel Title'], [true, 'Conversation: My Panel Title']])('has its title as a level 2 heading, embedded: %s (PAN-8432)', (embedded, name) => {
    renderPanel(undefined, embedded);
    expect(screen.getByRole('heading', { level: 2, name })).toBeInTheDocument();
  });

  it('draws the header of the caller in its place and hands it the drawer while it is open', async () => {
    const abouts: boolean[] = [];
    renderPanel((header, about) => {
      abouts.push(about !== null);
      return <><OwnHeader header={header} /><div data-testid="own-about">{about}</div></>;
    });
    expect(screen.queryByRole('button', { name: 'More conversation actions' })).not.toBeInTheDocument();
    expect(abouts).not.toContain(true);
    fireEvent.click(screen.getByRole('button', { name: 'About' }));
    expect(await within(screen.getByTestId('own-about')).findByText('It adds a header.')).toBeInTheDocument();
    expect(screen.getAllByText('It adds a header.')).toHaveLength(1);
  });

  it('gives that header the questions and the bookmarks of the conversation', async () => {
    renderPanel((header) => <OwnHeader header={header} />);
    expect(screen.getByTestId('questions-of')).toHaveTextContent('test-conv');
    await waitFor(() => expect(screen.getByTestId('bookmarks-of')).toHaveTextContent('Kept'));
  });

  it('draws the menu entries in the surface of the caller, without the overlay menu', () => {
    const { container } = renderPanel((header) => <OwnMenu header={header} />);
    const surface = screen.getByTestId('own-surface');
    expect(within(surface).getByRole('menuitem', { name: 'Archive conversation' })).toBeInTheDocument();
    expect(container.querySelector(DESKTOP_MENU)).toBeNull();
    expect(container.querySelector('.fixed.inset-0')).toBeNull();
  });

  it('keeps the entries that the phone app hides out of that surface', () => {
    native.__OVERDECK_NATIVE__ = true;
    renderPanel((header) => <OwnMenu header={header} />);
    const surface = screen.getByTestId('own-surface');
    expect(surface).toHaveTextContent('Stop the agent');
    for (const label of ['Favorite', 'Archive conversation', 'Export transcript']) expect(surface).not.toHaveTextContent(label);
  });
});

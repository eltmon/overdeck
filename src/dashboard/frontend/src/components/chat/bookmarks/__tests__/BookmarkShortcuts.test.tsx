/** PAN-6351 WI-7: the two bookmark shortcuts, registered per conversation panel. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRef, type ReactNode } from 'react';
import type { ChatMessage } from '../../chat-types';

const { toastFn } = vi.hoisted(() => ({ toastFn: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: toastFn }));

import { installShortcutListener, resetShortcutsForTests } from '../../../../lib/shortcuts/registry';
import { ShortcutsSheet } from '../../../../lib/shortcuts/ShortcutsSheet';
import { ConversationBookmarksProvider } from '../ConversationBookmarks';
import { BookmarkShortcuts } from '../BookmarkShortcuts';
import { BookmarksDrawer } from '../BookmarksDrawer';
import { markActiveConversationPanel } from '../bookmarkShortcutTargets';

const fetchMock = vi.fn();

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    text: 'First line of the message\nmore text',
    createdAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    ...overrides,
  };
}

function Panel({ conversationName, messages, canAdd = true, streaming = false }: {
  conversationName: string;
  messages: ChatMessage[];
  canAdd?: boolean;
  streaming?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={rootRef}
      data-conversation-panel=""
      onPointerDownCapture={() => markActiveConversationPanel(rootRef.current)}
      onFocusCapture={() => markActiveConversationPanel(rootRef.current)}
    >
      <ConversationBookmarksProvider conversationName={conversationName}>
        <BookmarkShortcuts rootRef={rootRef} messages={messages} streaming={streaming} canAdd={canAdd} />
        <BookmarksDrawer />
        {messages.map((message) => (
          <div key={message.id} data-message-id={message.id}>
            <button type="button">{`focus-${message.id}`}</button>
          </div>
        ))}
      </ConversationBookmarksProvider>
    </div>
  );
}

function renderPanels(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

function putResponder(stored: Array<{ messageId: string; label: string; messageCreatedAt: string | null; createdAt: string; updatedAt: string }>) {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET') return Promise.resolve(new Response(JSON.stringify({ bookmarks: [...stored] }), { status: 200 }));
    if (method === 'PUT') {
      const url = String(input);
      const messageId = decodeURIComponent(url.split('/bookmarks/')[1] ?? '');
      const body = JSON.parse(String(init?.body)) as { label: string; messageCreatedAt: string | null };
      const bookmark = { messageId, label: body.label, messageCreatedAt: body.messageCreatedAt, createdAt: 'a', updatedAt: 'a' };
      stored.push(bookmark);
      return Promise.resolve(new Response(JSON.stringify({ bookmark }), { status: 200 }));
    }
    throw new Error(`unexpected ${method}`);
  };
}

function putCalls() {
  return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
}

function press(extra: Partial<KeyboardEventInit> = {}) {
  fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true, altKey: true, ...extra });
}

function pressList() {
  press({ shiftKey: true });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  toastFn.mockClear();
  toastFn.success.mockClear();
  installShortcutListener();
});

afterEach(() => {
  resetShortcutsForTests();
  markActiveConversationPanel(null);
  vi.unstubAllGlobals();
});

describe('BookmarkShortcuts', () => {
  it('Ctrl+Alt+B with no focused message bookmarks the last bookmarkable message and toasts success', async () => {
    const stored: Array<{ messageId: string; label: string; messageCreatedAt: string | null; createdAt: string; updatedAt: string }> = [];
    fetchMock.mockImplementation(putResponder(stored));
    renderPanels(<Panel conversationName="conv-a" messages={[makeMessage({ id: 'm1' })]} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    press();

    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(String(putCalls()[0]![0])).toBe('/api/conversations/conv-a/bookmarks/m1');
    await waitFor(() => expect(toastFn.success).toHaveBeenCalledWith('Bookmarked: First line of the message'));
  });

  it('Ctrl+Alt+B with focus inside [data-message-id="m1"] targets m1; already bookmarked sends no PUT', async () => {
    const stored: Array<{ messageId: string; label: string; messageCreatedAt: string | null; createdAt: string; updatedAt: string }> = [
      { messageId: 'm1', label: 'Saved', messageCreatedAt: null, createdAt: 'a', updatedAt: 'a' },
    ];
    fetchMock.mockImplementation(putResponder(stored));
    renderPanels(
      <Panel
        conversationName="conv-b"
        messages={[makeMessage({ id: 'm1' }), makeMessage({ id: 'm2', text: 'Second message' })]}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'focus-m2' })).toBeInTheDocument());

    screen.getByRole('button', { name: 'focus-m2' }).focus();
    press();

    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(String(putCalls()[0]![0])).toBe('/api/conversations/conv-b/bookmarks/m2');

    // m1 is already bookmarked: focusing inside it sends no PUT.
    screen.getByRole('button', { name: 'focus-m1' }).focus();
    press();
    await waitFor(() => expect(toastFn).toHaveBeenCalledWith('Already bookmarked: Saved'));
    expect(putCalls()).toHaveLength(1);
  });

  it('Ctrl+Alt+Shift+B opens the drawer list; canAdd=false blocks the add shortcut but not the list one', async () => {
    fetchMock.mockImplementation(putResponder([]));
    renderPanels(<Panel conversationName="conv-c" messages={[makeMessage({ id: 'm1' })]} canAdd={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    press();
    expect(putCalls()).toHaveLength(0);
    expect(screen.queryByText(/No bookmarks yet/)).not.toBeInTheDocument();

    pressList();
    expect(screen.getByText(/No bookmarks yet/)).toBeInTheDocument();
    expect(putCalls()).toHaveLength(0);
  });

  it('with two mounted panels, Ctrl+Alt+B with focus inside panel B bookmarks only in B', async () => {
    const storedA: Array<{ messageId: string; label: string; messageCreatedAt: string | null; createdAt: string; updatedAt: string }> = [];
    const storedB: Array<{ messageId: string; label: string; messageCreatedAt: string | null; createdAt: string; updatedAt: string }> = [];
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/conv-a/')) return putResponder(storedA)(input, init);
      return putResponder(storedB)(input, init);
    });
    renderPanels(
      <>
        <Panel conversationName="conv-a" messages={[makeMessage({ id: 'm1' })]} />
        <Panel conversationName="conv-b" messages={[makeMessage({ id: 'm1' })]} />
      </>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const buttons = screen.getAllByRole('button', { name: 'focus-m1' });
    buttons[1]!.focus();
    press();

    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(String(putCalls()[0]![0])).toBe('/api/conversations/conv-b/bookmarks/m1');
  });

  it('lists Bookmark message and Show or hide bookmarks under Conversation in the ? sheet', async () => {
    fetchMock.mockImplementation(putResponder([]));
    renderPanels(<Panel conversationName="conv-d" messages={[makeMessage({ id: 'm1' })]} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    render(<ShortcutsSheet onClose={() => {}} />);
    const section = screen.getByRole('region', { name: 'Conversation' });
    expect(within(section).getByText('Bookmark message')).toBeInTheDocument();
    expect(within(section).getByText('Show or hide bookmarks')).toBeInTheDocument();
  });
});

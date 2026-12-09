/** PAN-6351 WI-4: the header Bookmarks button and its drawer toggle. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { ConversationBookmarksProvider, useConversationBookmarks } from '../ConversationBookmarks';
import { BookmarksButton } from '../BookmarksButton';
import { BookmarksDrawer } from '../BookmarksDrawer';

interface StoredBookmark {
  messageId: string;
  label: string;
  messageCreatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const fetchMock = vi.fn();
const jumpProbe = vi.fn();

/** Reads useConversationBookmarks().jumpRequest so tests can observe jumpTo calls. */
function JumpProbe() {
  const ctx = useConversationBookmarks();
  useEffect(() => {
    if (ctx?.jumpRequest) jumpProbe(ctx.jumpRequest.messageId);
  }, [ctx?.jumpRequest]);
  return null;
}

function renderButton(initial: StoredBookmark[] = []) {
  fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ bookmarks: initial }), { status: 200 })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConversationBookmarksProvider conversationName="conv-a">
        <BookmarksButton />
        <BookmarksDrawer />
        <JumpProbe />
      </ConversationBookmarksProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  jumpProbe.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BookmarksButton', () => {
  it('with zero bookmarks, renders a button named Bookmarks with no count text', async () => {
    renderButton([]);
    const button = await screen.findByRole('button', { name: 'Bookmarks' });
    expect(button).not.toHaveTextContent(/\d/);
  });

  it('with three bookmarks, renders a button named "Bookmarks, 3 saved" containing the text 3', async () => {
    renderButton([
      { messageId: 'm1', label: 'First', messageCreatedAt: null, createdAt: 'a', updatedAt: 'a' },
      { messageId: 'm2', label: 'Second', messageCreatedAt: null, createdAt: 'b', updatedAt: 'b' },
      { messageId: 'm3', label: 'Third', messageCreatedAt: null, createdAt: 'c', updatedAt: 'c' },
    ]);
    const button = await screen.findByRole('button', { name: 'Bookmarks, 3 saved' });
    expect(button).toHaveTextContent('3');
  });

  it('clicking the button sets aria-expanded true and renders the bookmarks list', async () => {
    renderButton([
      { messageId: 'm1', label: 'First', messageCreatedAt: null, createdAt: 'a', updatedAt: 'a' },
    ]);
    const button = await screen.findByRole('button', { name: /^Bookmarks/ });
    expect(button).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(button);

    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('list', { name: 'Bookmarks' })).toBeInTheDocument();
  });

  it('clicking an entry in the drawer list calls jumpTo with that entry\'s message id', async () => {
    renderButton([
      { messageId: 'm1', label: 'First', messageCreatedAt: null, createdAt: 'a', updatedAt: 'a' },
    ]);
    const button = await screen.findByRole('button', { name: /^Bookmarks/ });
    fireEvent.click(button);

    fireEvent.click(screen.getByRole('button', { name: 'First' }));

    await waitFor(() => expect(jumpProbe).toHaveBeenCalledWith('m1'));
  });
});

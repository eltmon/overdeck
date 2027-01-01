/** PAN-8318 WI-4: "Show the files" in a conversation's menu, the list, and the folder that opens. */
import { createRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThingFiles } from '@overdeck/contracts';

import type { Conversation } from '../../CommandDeck/ConversationList';
import type { useConversationMutations } from '../../CommandDeck/useConversationMutations';
import { DialogProvider } from '../../DialogProvider';
import { ConversationHeaderMenu, type ConversationHeaderMenuProps } from '../header/ConversationHeaderMenu';
import { ShowFilesDialogHost, useShowFilesStore } from '../ShowFilesDialog';

// The server refuses a write without the token of the dashboard session.
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: async () => ({ 'x-overdeck-csrf-token': 'token' }),
}));
vi.mock('../header/OpenFolderMenuItems', () => ({ OpenFolderMenuItems: () => null }));
vi.mock('../../CommandDeck/PullRequestMenuItems', () => ({ PullRequestMenuItems: () => null }));
vi.mock('../sharing/ShareDialog', () => ({ ShareConversationMenuItem: () => null }));
vi.mock('../bookmarks/BookmarksDrawer', () => ({ BookmarksMenuItem: () => null }));

const ITEM = 'conversation-menu-show-files';
const LIST: ThingFiles = {
  place: ['Overdeck', 'Space game'],
  state: 'there',
  files: [{ name: 'index.html', folder: false }, { name: 'Pictures', folder: true }],
  more: 0,
  here: true,
  opens: true,
};

let answer: ThingFiles | null = LIST;
let openStatus = 204;
const posts: string[] = [];
const reads: string[] = [];

function renderMenu(over: Partial<Conversation> = {}, props: Partial<ConversationHeaderMenuProps> = {}) {
  const onClose = vi.fn();
  const conversation = {
    id: 7, name: 'game', tmuxSession: 'conv-game', status: 'ended', cwd: '/home/ada/Overdeck/Space game',
    issueId: null, createdAt: '2026-12-05T00:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: false, ...over,
  } as unknown as Conversation;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <ConversationHeaderMenu
          open conversation={conversation} viewMode="conversation" archivePending={false} onClose={onClose}
          convMutations={{ isStopPending: () => false } as unknown as ReturnType<typeof useConversationMutations>}
          triggerRef={createRef<HTMLButtonElement>()} native={false} aboutOpen={false} onToggleAbout={() => {}}
          hideToolCalls={false} onToggleHideToolCalls={() => {}} subagentCount={0} onToggleSubagents={() => {}}
          retitlePending={false} onRetitle={() => {}} {...props}
        />
        <ShowFilesDialogHost />
      </DialogProvider>
    </QueryClientProvider>,
  );
  return { onClose };
}

const press = () => fireEvent.click(screen.getByTestId(ITEM));
const dialog = () => screen.findByRole('dialog', { name: 'Show the files' });

beforeEach(() => {
  answer = LIST;
  openStatus = 204;
  posts.length = 0;
  reads.length = 0;
  window.history.replaceState(null, '', '/conv/7');
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url.includes('/files/open')) {
      if (new Headers(init.headers).get('x-overdeck-csrf-token') !== 'token') return new Response(null, { status: 403 });
      posts.push(url);
      return new Response(null, { status: openStatus });
    }
    if (url === '/api/conversations/game/files') {
      reads.push(url);
      return answer ? Response.json(answer) : new Response('no', { status: 500 });
    }
    return Response.json([]);
  }));
});

afterEach(() => {
  useShowFilesStore.getState().close();
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Show the files', () => {
  it('shows the place and the files, closes the menu and opens the folder once', async () => {
    const { onClose } = renderMenu();
    const stored = { ...localStorage };
    press();

    const shown = await dialog();
    expect(await within(shown).findByText('Overdeck › Space game')).toBeTruthy();
    expect(within(shown).getByText('index.html')).toBeTruthy();
    expect(within(shown).getByText('Pictures')).toBeTruthy();
    expect(within(shown).getByText('Kept on this computer')).toBeTruthy();
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(posts).toEqual(['/api/conversations/game/files/open']));
    expect({ ...localStorage }).toEqual(stored);

    fireEvent.click(within(shown).getByRole('button', { name: 'Open the folder' }));
    await waitFor(() => expect(posts).toHaveLength(2));
  });

  it('on another computer says where the files are kept and opens nothing', async () => {
    answer = { ...LIST, here: false, opens: false };
    renderMenu();
    press();

    expect(await screen.findByText('Kept on the computer that Overdeck runs on')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open the folder' })).toBeNull();
    expect(posts).toEqual([]);
  });

  it('on the phone page shows the list and opens no folder', async () => {
    window.history.replaceState(null, '', '/m');
    renderMenu();
    press();

    expect(await screen.findByText('index.html')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open the folder' })).toBeNull();
    expect(posts).toEqual([]);
  });

  it.each([
    ['an empty folder', { ...LIST, files: [] }, 'Nothing is in it yet.'],
    ['a folder that is gone', { ...LIST, state: 'gone' as const, files: [], opens: false }, 'This folder is not there any more.'],
    ['more than fit', { ...LIST, more: 12 }, 'and 12 more'],
  ])('says so for %s', async (_what, list, words) => {
    answer = list;
    renderMenu();
    press();
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it('says that the folder did not open', async () => {
    openStatus = 409;
    renderMenu();
    press();
    expect(await screen.findByText('The folder did not open. It is in your home folder.')).toBeTruthy();
  });

  it('says that the files could not be read, and tries again', async () => {
    answer = null;
    renderMenu();
    press();
    expect(await screen.findByText('Overdeck could not read the files. Try again.')).toBeTruthy();
    expect(posts).toEqual([]);

    answer = LIST;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('index.html')).toBeTruthy();
    expect(reads).toHaveLength(2);
  });

  it.each([
    ['a conversation of a project', { projectKey: 'shop' }, {}],
    ['a conversation in the home folder', { cwd: '/home/ada' }, {}],
    ['a linked machine', { origin: 'linked' }, {}],
    ['a vault copy', { origin: 'vault' }, {}],
    ['the phone app', {}, { native: true }],
  ])('is not in the menu of %s', (_what, over, props) => {
    renderMenu(over as Partial<Conversation>, props);
    expect(screen.queryByTestId(ITEM)).toBeNull();
  });
});

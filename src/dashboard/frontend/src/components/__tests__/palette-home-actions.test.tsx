/** PAN-8326, PAN-8467: the way back to the simple Home and the trial in the search window, with the rules of the Help menu. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HomeViewState, TrialState } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HOME_VIEW_QUERY_KEY } from '../../lib/homeView';
import { useTrialView } from '../../lib/trial';
import { installStrictFetchMock } from '../../test-utils/strictFetchMock';
import { CommandPalette } from '../../test-utils/paletteUnderTest';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const EVERYTHING: HomeViewState = { view: 'everything', choice: null, answered: true, offerSimple: false };
const onNavigate = vi.fn();
const onClose = vi.fn();
let put: () => Response;
let puts: number;

/** As in `App`: the search window is gone before the action of its row runs. */
function show(state: HomeViewState): { client: QueryClient; choose: () => Promise<void> } {
  puts = 0;
  installStrictFetchMock(({ method, url }) => {
    if (method === 'PUT' && url === '/api/home-view') { puts += 1; return put(); }
    if (url === '/api/home-view') return Response.json(state);
    if (url === '/api/palette/commands') return Response.json({ commands: [] });
    if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
    if (url.startsWith('/api/palette/search')) return Response.json({ observations: [], conversations: [], memory: [], summaries: [] });
    if (url.startsWith('/api/fleet/search')) return Response.json({ machines: [] });
    return Response.json([]);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(HOME_VIEW_QUERY_KEY, state);
  const { unmount } = render(
    <QueryClientProvider client={client}><CommandPalette isOpen onClose={() => { onClose(); unmount(); }} onNavigate={onNavigate} /></QueryClientProvider>,
  );
  const choose = async () => {
    fireEvent.click(document.querySelector('[role="option"][data-value="simple-view"]')!);
    await act(async () => {});
  };
  return { client, choose };
}

const search = (text: string) => fireEvent.change(screen.getByPlaceholderText('Search Overdeck'), { target: { value: text } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  onNavigate.mockClear();
  onClose.mockClear();
});

describe('Back to the simple view in the search window', () => {
  it.each(['simple view', 'first day'])('is found with "%s", stores the choice and opens Home', async (words) => {
    const simple: HomeViewState = { ...EVERYTHING, view: 'simple', choice: { view: 'simple', at: '2027-01-01T10:00:00.000Z' } };
    put = () => Response.json(simple);
    const { client, choose } = show(EVERYTHING);
    search(words);
    expect(document.querySelector('[role="option"][data-value="simple-view"]')).toHaveTextContent('Back to the simple view');
    await choose();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('home'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(puts).toBe(1);
    expect(client.getQueryData(HOME_VIEW_QUERY_KEY)).toEqual(simple);
  });

  it('only opens Home when the view is simple already', async () => {
    const { choose } = show({ ...EVERYTHING, view: 'simple' });
    search('simple view');
    await choose();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('home'));
    expect(puts).toBe(0);
  });

  it('says when it did not work, and stays where it is', async () => {
    put = () => Response.json({ error: 'EACCES' }, { status: 500 });
    const error = vi.spyOn(toast, 'error').mockReturnValue('');
    const { choose } = show(EVERYTHING);
    search('simple view');
    await choose();
    await waitFor(() => expect(error).toHaveBeenCalledWith('That did not work. Try again.'));
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe('The trial of the first day in the search window (PAN-8467)', () => {
  const MADE = { conversations: { names: [], total: 0 }, files: { names: [], total: 0 } };
  const rows = () => [...document.querySelectorAll('[role="option"][data-value^="trial-"]')].map((row) => row.getAttribute('data-value'));
  /** Each state of the server, seen by the search window for "first day". */
  function showTrial(state: TrialState | null, start: () => Response = () => Response.json({ kind: 'running', url: 'http://127.0.0.1:4001' })) {
    useTrialView.setState({ follows: false, asksDelete: false });
    const posts: string[] = [];
    installStrictFetchMock(({ method, url }) => {
      if (url === '/api/trial') return state ? Response.json(state) : Response.json({ error: 'no' }, { status: 403 });
      if (method === 'POST' && url.startsWith('/api/trial/')) { posts.push(url); return start(); }
      if (url === '/api/home-view') return Response.json(EVERYTHING);
      if (url === '/api/palette/commands') return Response.json({ commands: [] });
      if (url === '/api/workspace-registry') return Response.json({ workspaces: [] });
      if (url.startsWith('/api/palette/search')) return Response.json({ observations: [], conversations: [], memory: [], summaries: [] });
      if (url.startsWith('/api/fleet/search')) return Response.json({ machines: [] });
      return Response.json([]);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}><CommandPalette isOpen onClose={() => unmount()} onNavigate={onNavigate} /></QueryClientProvider>,
    );
    search('first day');
    return { posts, choose: (id: string) => fireEvent.click(document.querySelector(`[role="option"][data-value="${id}"]`)!) };
  }

  it.each<[string, TrialState, string[]]>([
    ['none', { kind: 'none' }, ['trial-start']],
    ['running', { kind: 'running', url: 'http://127.0.0.1:4001' }, ['trial-start']],
    ['left', { kind: 'left', made: MADE }, ['trial-start', 'trial-delete']],
    ['ended', { kind: 'ended', made: MADE }, ['trial-start', 'trial-delete']],
  ])('has the rows of the state %s', async (_, state, ids) => {
    showTrial(state);
    await waitFor(() => expect(rows().sort()).toEqual([...ids].sort()));
  });

  it.each<[string, TrialState | null]>([['unavailable', { kind: 'unavailable' }], ['starting', { kind: 'starting' }], ['refused', null]])('has no row when it is %s', async (_, state) => {
    showTrial(state);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(document.querySelector('[role="option"][data-value="simple-view"]')).not.toBeNull();
    expect(rows()).toEqual([]);
  });

  it('opens the tab inside the click and gives it the address when the trial is ready', async () => {
    const replace = vi.fn();
    const tab = { opener: window, closed: false, close: vi.fn(), document: document.implementation.createHTMLDocument(), location: { replace } };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const { choose, posts } = showTrial({ kind: 'none' });
    await waitFor(() => expect(rows()).toEqual(['trial-start']));
    choose('trial-start');
    await waitFor(() => expect(open).toHaveBeenCalledWith('about:blank', '_blank'));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('http://127.0.0.1:4001'));
    expect(tab.opener).toBeNull();
    expect(posts).toEqual(['/api/trial/start']);
  });

  it('shows the address as a link when the browser blocked the tab', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const said = vi.spyOn(toast, 'message').mockReturnValue('');
    const { choose } = showTrial({ kind: 'none' });
    await waitFor(() => expect(rows()).toEqual(['trial-start']));
    choose('trial-start');
    await waitFor(() => expect(said).toHaveBeenCalled());
    const [words, options] = said.mock.calls[0]!;
    expect(words).toBe('Your trial is ready');
    render(<>{options!.description as ReactNode}</>);
    expect(screen.getByRole('link', { name: 'http://127.0.0.1:4001' })).toHaveAttribute('href', 'http://127.0.0.1:4001');
  });

  it('closes the empty tab and says when the trial did not start', async () => {
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ opener: null, close, document: document.implementation.createHTMLDocument() } as unknown as Window);
    const error = vi.spyOn(toast, 'error').mockReturnValue('');
    const words = 'The trial did not start. Nothing of yours was changed.';
    const { choose } = showTrial({ kind: 'none' }, () => Response.json({ error: words }, { status: 409 }));
    await waitFor(() => expect(rows()).toEqual(['trial-start']));
    choose('trial-start');
    await waitFor(() => expect(error).toHaveBeenCalledWith(words));
    expect(close).toHaveBeenCalledOnce();
  });
});

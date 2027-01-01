/** PAN-8326: the way back to the simple Home in the search window, with the rule of the Help menu. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HomeViewState } from '@overdeck/contracts';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HOME_VIEW_QUERY_KEY } from '../../lib/homeView';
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

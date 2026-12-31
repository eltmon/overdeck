/** PAN-7895: the notice "People to allow" as a card, on the desktop and on `/m`. */
import { type ChatPlaceNoticeRow, chatPlaceDecisions } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DecisionCard } from '../DecisionCard';
import { useNeedsYouDialogStore } from '../../lib/needsYouDialogStore';
import { CHAT_PLACES_QUERY_KEY, fetchChatPlaces } from '../Settings/anywhere/integrationsApi';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const TEAM: ChatPlaceNoticeRow = { provider: 'google-chat', workspaceId: '1001', place: 'AAAA', label: 'Team', offeredAt: new Date().toISOString() };
const TARGET = { provider: 'google-chat', workspaceId: '1001', place: 'AAAA' };
let answer: { status: number; body: unknown };
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(answer.body, { status: answer.status }));
let client: QueryClient;

function show(row: Partial<ChatPlaceNoticeRow> = {}) {
  client = new QueryClient();
  vi.spyOn(client, 'invalidateQueries');
  const [decision] = chatPlaceDecisions([{ ...TEAM, ...row }]);
  render(<QueryClientProvider client={client}><DecisionCard decision={decision!} renderRow={() => <p>generic row</p>} /></QueryClientProvider>);
  return screen.getByTestId('chat-place-card');
}

beforeEach(() => {
  answer = { status: 200, body: { ok: true } };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  useNeedsYouDialogStore.getState().close();
});
afterEach(() => {
  vi.unstubAllGlobals();
  useNeedsYouDialogStore.getState().close();
});

describe('ChatPlaceCard (PAN-7895)', () => {
  it.each([
    [{}, 'Overdeck is now in the Google Chat space “Team”'],
    [{ label: null }, 'Overdeck is now in a Google Chat space'],
    [{ provider: 'slack', label: '#team' }, 'Overdeck is now in the Slack channel “#team”'],
    [{ provider: 'slack', label: null }, 'Overdeck is now in a Slack channel'],
  ] as const)('names the place: %j', (row, text) => {
    expect(show(row)).toHaveTextContent(text);
    expect(screen.getByText('People there can use it once you allow them.')).toBeInTheDocument();
  });

  it('opens the dialog with the people of the place, and does not end the notice', () => {
    show();
    const link = screen.getByRole('link', { name: 'Add people' });
    expect(link).toHaveAttribute('href', '/settings?add-people=google-chat&install=1001&place=AAAA#anywhere-integrations');
    expect(fireEvent.click(link)).toBe(false);
    expect(useNeedsYouDialogStore.getState().item).toMatchObject({ key: 'decision:chat-place:google-chat:1001:AAAA', decision: { chatPlace: TARGET } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves a click with Ctrl to the browser, which opens the address in a new tab', () => {
    show();
    const link = screen.getByRole('link', { name: 'Add people' });
    link.addEventListener('click', (event) => { expect(event.defaultPrevented).toBe(false); });
    fireEvent.click(link, { ctrlKey: true });
    expect(useNeedsYouDialogStore.getState().item).toBeNull();
  });

  it('Not now ends the notice and reads the feed again', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: CHAT_PLACES_QUERY_KEY }));
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body)) as unknown])).toEqual([['/api/anywhere/chat-places/done', 'POST', TARGET]]);
  });

  it('says why Not now failed', async () => {
    answer = { status: 403, body: { error: 'only this machine' } };
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('only this machine');
    expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
    expect(client.invalidateQueries).not.toHaveBeenCalled();
  });
});

describe('fetchChatPlaces (PAN-7895)', () => {
  const read = () => client.fetchQuery({ queryKey: CHAT_PLACES_QUERY_KEY, queryFn: () => fetchChatPlaces(), retry: false }).catch(() => undefined);

  it('keeps the rows of the last answer when a read fails', async () => {
    client = new QueryClient();
    answer = { status: 200, body: { places: [TEAM] } };
    await read();
    answer = { status: 502, body: { error: 'no' } };
    await read();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await read();
    expect(client.getQueryData(CHAT_PLACES_QUERY_KEY)).toEqual([TEAM]);
  });

  it.each([[404, { error: 'Not found' }], [200, {}]])('has no rows from an older server (%s)', async (status, body) => {
    answer = { status, body };
    expect(await fetchChatPlaces()).toEqual([]);
  });
});

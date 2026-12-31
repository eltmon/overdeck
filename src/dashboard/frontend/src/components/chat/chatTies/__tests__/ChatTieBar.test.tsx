/** PAN-7880 WI-4: the bar above the composer, and one click to end a tie. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../../../CommandDeck/ConversationList';
import { ChatTieBar } from '../ChatTieBar';
import type { ChatTieRow } from '../chatTiesApi';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const OTTER = { name: 'otter', id: 42, title: 'Design work' };
const DESIGN: ChatTieRow = { id: 'tie-1', provider: 'slack', installationId: 'T0ACME', place: 'C1', placeLabel: '#design', conversation: OTTER, state: 'ok', waiting: 0 };
const TEAM: ChatTieRow = { ...DESIGN, id: 'tie-2', provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team' };
const ELSEWHERE: ChatTieRow = { ...DESIGN, id: 'tie-3', place: 'C9', placeLabel: '#other', conversation: { name: 'badger', id: 43, title: 'Other' } };

let ties: ChatTieRow[];
let status: number;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (status !== 200) return Response.json({ error: 'refused' }, { status });
  if (init?.method === 'DELETE') ties = ties.filter(({ id }) => !url.endsWith(id));
  return Response.json(url.endsWith('/answers') ? { answers: [] } : { ties });
});

async function show(row: Partial<Conversation> = {}) {
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><ChatTieBar conversation={{ name: 'otter', origin: 'local', ...row } as Conversation} /></QueryClientProvider>);
  await act(async () => { await Promise.resolve(); });
}
const bar = () => screen.queryByTestId('chat-tie-bar');
const lines = () => screen.getAllByRole('listitem').map((item) => item.textContent);

beforeEach(() => {
  ties = [DESIGN, TEAM, ELSEWHERE];
  status = 200;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('ChatTieBar', () => {
  it('names every place of this conversation, and no other', async () => {
    await show();
    await waitFor(() => expect(bar()).not.toBeNull());
    expect(lines()).toEqual([
      'Connected to #design in Slack. Your messages that mention Overdeck come in. Those of other people wait in To approve.Disconnect',
      'Connected to Team in Google Chat. Your messages that mention Overdeck come in. Those of other people wait in To approve.Send an answer again…Disconnect',
    ]);
  });

  describe('the messages that wait (PAN-8249)', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString();
    const BOB = { at: ago(4), writer: 'Bob', words: 'why is CI red?' };
    const MIA = { at: ago(2), writer: 'Mia', words: '' };

    it('are counted with the age of the oldest, and listed when they are opened', async () => {
      ties = [{ ...DESIGN, waiting: 2, queue: [BOB, MIA] }];
      await show();
      const summary = await screen.findByText('2 messages wait for their turn, the oldest for 4 min');
      expect(summary.closest('details')!.open).toBe(false);
      const rows = summary.closest('details')!.querySelectorAll('li');
      expect([...rows].map((row) => row.textContent)).toEqual(['Bob: "why is CI red?" · 4 min', 'Mia: a message without text · 2 min']);
    });

    it('one message alone', async () => {
      ties = [{ ...DESIGN, waiting: 1, queue: [BOB] }];
      await show();
      expect(await screen.findByText('1 message waits for its turn, for 4 min')).not.toBeNull();
    });

    it.each([['an empty queue', { queue: [] }], ['an older server', { waiting: 2 }]])('nothing for %s', async (_name, more) => {
      ties = [{ ...DESIGN, ...more }];
      await show();
      await waitFor(() => expect(bar()).not.toBeNull());
      expect(bar()!.querySelector('details')).toBeNull();
      expect(bar()!.textContent).not.toContain('turn');
    });
  });

  it('offers it for a Google Chat space, not for Slack', async () => {
    await show();
    const button = await screen.findByRole('button', { name: /Send an answer again/ });
    expect(button.closest('li')!.textContent).toContain('Connected to Team in Google Chat.');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByRole('dialog', { name: 'Send an answer again' })).not.toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/anywhere/chat-ties/tie-2/answers'));
  });

  it('one click ends the tie and takes its line away', async () => {
    await show();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect #design' }));
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledWith('/api/anywhere/chat-ties/tie-1', expect.objectContaining({ method: 'DELETE' }));
    expect(toast.success).toHaveBeenCalledWith('Disconnected from #design');
  });

  it('keeps the line and says why when the server refuses', async () => {
    await show();
    const button = await screen.findByRole('button', { name: 'Disconnect Team' });
    status = 503;
    fireEvent.click(button);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('refused'));
    expect(lines()).toHaveLength(2);
  });

  it('shows nothing without a tie or when the read is refused', async () => {
    ties = [ELSEWHERE];
    await show();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(bar()).toBeNull();
    cleanup();
    status = 403;
    await show();
    expect(bar()).toBeNull();
  });

  it.each([['a lane', { laneKey: 'a' }], ['a vault copy', { origin: 'vault' }], ['a linked row', { origin: 'linked' }]])('reads and shows nothing for %s', async (_name, row) => {
    await show(row as Partial<Conversation>);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bar()).toBeNull();
  });

  it('reads and shows nothing in the phone app', async () => {
    vi.stubGlobal('__OVERDECK_NATIVE__', true);
    await show();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bar()).toBeNull();
  });
});

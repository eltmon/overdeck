/** PAN-7990 WI-3: the dialog that posts an answer of a connected space again. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatTieRow } from '../chatTiesApi';
import { ResendAnswerDialog } from '../ResendAnswerDialog';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const TEAM: ChatTieRow = {
  id: 'tie-2', provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team', conversation: { name: 'otter', id: 42, title: 'Design work' }, state: 'ok', waiting: 0,
};
const PATH = '/api/anywhere/chat-ties/tie-2/answers';
const ANSWERS = [{ id: 'a2', at: '2026-12-29T11:25:00.000Z', text: 'The build <b>fails</b>.' }, { id: 'a1', at: '2026-12-29T09:00:00.000Z', text: 'Since Monday.' }];

let answers: Response;
/** Answers the POST. */
let settle: (response: Response) => void;
const fetchMock = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => (init?.method === 'POST' ? new Promise((resolve) => { settle = resolve; }) : answers));
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [url, JSON.parse(String(init!.body))]);
const buttons = () => screen.getAllByRole<HTMLButtonElement>('button');
const onClose = vi.fn();

function open() {
  render(<QueryClientProvider client={new QueryClient()}><ResendAnswerDialog tie={TEAM} onClose={onClose} /></QueryClientProvider>);
}
async function sendFirst() {
  open();
  fireEvent.click((await screen.findAllByRole('button', { name: /^Send the answer of/ }))[0]!);
  await waitFor(() => expect(posts()).toHaveLength(1));
}

beforeEach(() => {
  answers = Response.json({ answers: ANSWERS });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('ResendAnswerDialog', () => {
  it('shows time and text of each answer, and who can read it', async () => {
    open();
    const rows = await screen.findAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('p')!.textContent)).toEqual(['The build <b>fails</b>.', 'Since Monday.']);
    expect(rows.map((row) => row.querySelector('time')!.dateTime)).toEqual(ANSWERS.map(({ at }) => at));
    expect(screen.getByText('Everyone in Team can read it.')).not.toBeNull();
    expect(posts()).toEqual([]);
  });

  it('sends the chosen answer once', async () => {
    await sendFirst();
    expect(buttons().every(({ disabled }) => disabled)).toBe(true);
    for (const button of buttons()) fireEvent.click(button);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    settle(Response.json({ posted: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(posts()).toEqual([[PATH, { answer: 'a2' }]]);
    expect(toast.success).toHaveBeenCalledWith('Sent to Team');
  });

  it('keeps the dialog and says why when the server refuses', async () => {
    await sendFirst();
    settle(Response.json({ error: 'Google Chat did not confirm the post.', code: 'unsure' }, { status: 502 }));
    expect((await screen.findByRole('alert')).textContent).toBe('Google Chat did not confirm the post.');
    expect(onClose).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(buttons().every(({ disabled }) => !disabled)).toBe(true);
  });

  it('says why the list is not there, and that a conversation has no answer', async () => {
    answers = Response.json({ error: 'The conversation is archived.' }, { status: 409 });
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('The conversation is archived.');
    cleanup();
    answers = Response.json({ answers: [] });
    open();
    expect(await screen.findByText('The conversation has no answer yet.')).not.toBeNull();
  });
});

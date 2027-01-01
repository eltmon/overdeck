/** PAN-8326: a question that waits is not hidden in the simple view. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeViewState } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../../../lib/askUserQuestionUiStore';
import { HOME_VIEW_QUERY_KEY } from '../../../../lib/homeView';
import { useLoopPopupHold } from '../../../../lib/loop/loopPopupHold';
import { WaitingQuestions } from '../WaitingQuestions';

vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const EVERYTHING: HomeViewState = { view: 'everything', choice: { view: 'everything', at: '2027-01-01T10:00:00.000Z' }, answered: true, offerSimple: false };

const question = (name: string) => ({
  name,
  pendingAskUserQuestion: { toolUseId: `tool-${name}`, questions: [{ question: 'Which color?', header: 'Color', options: [] }], askedAt: '2027-01-01T09:00:00.000Z' },
});

async function show(count: number, put: () => Response = () => Response.json(EVERYTHING)): Promise<QueryClient> {
  const rows = Array.from({ length: count }, (_, index) => question(`conv-${index}`));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/conversations/pending-input') return Response.json(rows);
    if (String(input) === '/api/home-view' && init?.method === 'PUT') return put();
    throw new Error(`Unexpected request: ${String(input)}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><WaitingQuestions /></QueryClientProvider>);
  await waitFor(() => expect(client.getQueryData(['conv-ask-user-question'])).toHaveLength(count));
  return client;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('WaitingQuestions', () => {
  it('shows nothing when no question waits', async () => {
    await show(0);
    expect(document.body.textContent).toBe('');
  });

  it.each([
    [1, '1 question waits for you'],
    [2, '2 questions wait for you'],
  ])('with %i it says "%s", and a click opens the full view', async (count, line) => {
    const client = await show(count);
    fireEvent.click(await screen.findByRole('button', { name: line }));
    await waitFor(() => expect(client.getQueryData(HOME_VIEW_QUERY_KEY)).toEqual(EVERYTHING));
    const [, init] = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === 'PUT')!;
    expect(init!.body).toBe('{"view":"everything"}');
  });

  it('keeps the windows of the questions closed, but not one that the person asks for', async () => {
    await show(2);
    await screen.findByRole('button', { name: '2 questions wait for you' });
    expect(Object.keys(useLoopPopupHold.getState().held).sort()).toEqual(['conv-0', 'conv-1']);
    act(() => useAskUserQuestionUiStore.getState().requestReopen('conv-1'));
    expect(Object.keys(useLoopPopupHold.getState().held)).toEqual(['conv-0']);
    cleanup();
    expect(useLoopPopupHold.getState().held).toEqual({});
  });

  it('says when it did not work, and stays', async () => {
    await show(1, () => Response.json({ error: 'EACCES' }, { status: 500 }));
    fireEvent.click(await screen.findByRole('button'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    expect(screen.getByRole('button')).toBeEnabled();
  });
});

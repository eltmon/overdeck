/** PAN-8315: the visible way back on the full Home, only for somebody who came from the first screen. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeViewState } from '@overdeck/contracts';
import { HOME_VIEW_QUERY_KEY } from '../../../../lib/homeView';
import { BackToSimpleView } from '../BackToSimpleView';

vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const CHOSE_ALL: HomeViewState = { view: 'everything', choice: { view: 'everything', at: '2026-12-31T10:00:00.000Z' }, answered: false, offerSimple: false };

function show(state: HomeViewState, answer: () => Response): QueryClient {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'PUT' ? answer() : Response.json(state))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(HOME_VIEW_QUERY_KEY, state);
  render(<QueryClientProvider client={client}><BackToSimpleView /></QueryClientProvider>);
  return client;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('BackToSimpleView', () => {
  it('stores the simple view', async () => {
    const simple: HomeViewState = { ...CHOSE_ALL, view: 'simple', choice: { view: 'simple', at: '2026-12-31T10:01:00.000Z' } };
    const client = show(CHOSE_ALL, () => Response.json(simple));
    fireEvent.click(screen.getByRole('button', { name: 'Back to the simple view' }));
    await waitFor(() => expect(client.getQueryData(HOME_VIEW_QUERY_KEY)).toEqual(simple));
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body))).toEqual({ view: 'simple' });
  });

  it('says plainly that it did not work, and stays', async () => {
    show(CHOSE_ALL, () => Response.json({ error: 'EACCES' }, { status: 500 }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to the simple view' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That did not work. Try again.');
    expect(screen.getByRole('button', { name: 'Back to the simple view' })).toBeEnabled();
  });

  it('is not there for somebody who never saw the first screen', () => {
    show({ view: 'everything', choice: null, answered: true, offerSimple: false }, () => Response.json({}));
    expect(screen.queryByRole('button')).toBeNull();
  });
});

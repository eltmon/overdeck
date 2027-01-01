/** PAN-8326: the offer of the simple view after a long time away; the server decides when it shows. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeViewState } from '@overdeck/contracts';
import { HOME_VIEW_QUERY_KEY } from '../../../lib/homeView';
import { SimpleViewOffer } from '../SimpleViewOffer';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const AWAY: HomeViewState = { view: 'everything', choice: null, answered: true, offerSimple: true };
const QUESTION = 'It has been a while. Would you like to start simple?';

function show(state: Partial<HomeViewState>, put: (view: HomeViewState['view']) => Response = () => Response.json({})): void {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'PUT' ? put(JSON.parse(String(init.body)).view) : Response.json(state))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(HOME_VIEW_QUERY_KEY, state);
  render(<QueryClientProvider client={client}><SimpleViewOffer /></QueryClientProvider>);
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('SimpleViewOffer', () => {
  it('asks in one sentence with two buttons, and does not take the focus', () => {
    show(AWAY);
    expect(screen.getByRole('region', { name: QUESTION })).toHaveTextContent(QUESTION);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Simple view', 'Keep everything']);
    expect(document.body).toHaveFocus();
  });

  it('is not there without the word of the server, which an older one leaves out', () => {
    show({ view: 'everything', choice: null, answered: true });
    expect(screen.queryByRole('region')).toBeNull();
  });

  it.each([['Simple view', 'simple'], ['Keep everything', 'everything']] as const)('"%s" stores "%s" and ends the offer', async (name, view) => {
    const put = vi.fn((chosen: HomeViewState['view']) => Response.json({ ...AWAY, view: chosen, choice: { view: chosen, at: '2027-01-01T10:00:00.000Z' }, offerSimple: false }));
    show(AWAY, put);
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
    expect(put.mock.calls).toEqual([[view]]);
  });

  it('says when it did not work, and stays', async () => {
    show(AWAY, () => Response.json({ error: 'EACCES' }, { status: 500 }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep everything' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    expect(screen.getByRole('region')).toBeVisible();
  });
});

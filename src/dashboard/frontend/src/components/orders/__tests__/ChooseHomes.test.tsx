import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { ChooseHomes } from '../ChooseHomes';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json' })),
}));

const SHARERS = [{ key: 'analytics', name: 'Analytics' }, { key: 'monolith', name: 'Monolith' }];
type Suggestion = { key: string; reason: string } | null;
const missing = (suggestion: Suggestion = null) => ({ status: 'missing', sharers: SHARERS, message: 'none', suggestion });

let tickets: Record<string, unknown>;
let results: Record<string, { saved: boolean; home?: string; error?: string }>;
let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;
const onClose = vi.fn();

beforeEach(() => {
  onClose.mockReset();
  tickets = {
    'ACME-1': missing({ key: 'monolith', reason: 'monolith has a draft or a spec for it' }),
    'ACME-2': missing(),
    'ACME-3': missing(),
  };
  results = {};
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ shared: { ACME: SHARERS }, homes: {}, tickets });
    for (const [id, result] of Object.entries(results)) if (result.saved) tickets[id] = { status: 'home', home: result.home };
    return Response.json({ results }, { status: Object.values(results).some(({ saved }) => saved) ? 200 : 409 });
  });
  vi.stubGlobal('fetch', fetchMock);
  useDashboardStore.setState({ issuesRaw: [{ id: 'ACME-1', identifier: 'ACME-1', title: 'Fix the import', status: 'Open', labels: [] }] } as never);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ChooseHomes issues={['ACME-1', 'ACME-2', 'ACME-3']} onClose={onClose} /></QueryClientProvider>);
});
afterEach(() => vi.unstubAllGlobals());

const select = (id: string) => screen.getByRole<HTMLSelectElement>('combobox', { name: `Home project of ${id}` });
const choose = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const posts = () => fetchMock.mock.calls.flatMap(([, init]) => ((init as RequestInit | undefined)?.method === 'POST' ? [JSON.parse(String((init as RequestInit).body))] : []));

describe('ChooseHomes', () => {
  it('choose-homes-ui.ac1: shows one row per ticket, preselects only a suggestion and gives its reason', async () => {
    const dialog = await screen.findByRole('dialog', { name: 'Choose homes' });
    await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(3));

    expect(['ACME-1', 'ACME-2', 'ACME-3'].map((id) => select(id).value)).toEqual(['monolith', '', '']);
    expect(within(dialog).getByText('Fix the import')).toBeInTheDocument();
    expect(within(dialog).getAllByText(/^Suggested:/).map((node) => node.textContent)).toEqual(['Suggested: monolith has a draft or a spec for it']);
    expect([...select('ACME-2').options].map((option) => option.text)).toEqual(['Choose a project', 'Analytics', 'Monolith']);
    expect(fetchMock).toHaveBeenCalledWith('/api/issue-homes?issues=ACME-1%2CACME-2%2CACME-3');
  });

  it('choose-homes-ui.ac2: sends the filled tickets in one request, keeps a refused row with its reason and reads the book again', async () => {
    const invalidated = vi.spyOn(client, 'invalidateQueries');
    await screen.findByRole('combobox', { name: 'Home project of ACME-2' });
    choose(select('ACME-2'), 'analytics');
    results = { 'ACME-1': { saved: true, home: 'monolith' }, 'ACME-2': { saved: false, error: 'ACME-2 cannot have the home project analytics.' } };

    fireEvent.click(screen.getByRole('button', { name: 'Save 2 homes' }));

    expect(await screen.findByText('ACME-2 cannot have the home project analytics.')).toBeInTheDocument();
    expect(posts()).toEqual([{ homes: { 'ACME-1': 'monolith', 'ACME-2': 'analytics' } }]);
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Home project of ACME-1' })).toBeNull());
    expect(select('ACME-2').value).toBe('analytics');
    expect(onClose).not.toHaveBeenCalled();
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ['order-books'] });
  });

  it('closes when nothing was refused, and "Set all to" fills only the empty rows', async () => {
    await screen.findByRole('combobox', { name: 'Home project of ACME-2' });
    choose(select('ACME-3'), 'monolith');
    choose(screen.getByRole('combobox', { name: 'Set all to' }), 'analytics');
    expect(['ACME-1', 'ACME-2', 'ACME-3'].map((id) => select(id).value)).toEqual(['monolith', 'analytics', 'monolith']);

    results = { 'ACME-1': { saved: true, home: 'monolith' }, 'ACME-2': { saved: true, home: 'analytics' }, 'ACME-3': { saved: true, home: 'monolith' } };
    fireEvent.click(screen.getByRole('button', { name: 'Save 3 homes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('cannot save without a choice', async () => {
    await screen.findByRole('combobox', { name: 'Home project of ACME-1' });
    choose(select('ACME-1'), '');
    expect(screen.getByRole('button', { name: 'Save homes' })).toBeDisabled();
  });
});

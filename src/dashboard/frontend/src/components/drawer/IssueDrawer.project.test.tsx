/** PAN-8168 (WI-1): what the drawer says while the project of its issue is not known. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ subscribe: vi.fn(() => vi.fn()), request: vi.fn(async () => ({ editors: [] })) }));
vi.mock('../../lib/wsTransport', () => ({
  getTransport: () => transport,
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { TestDeckNavigationProvider } from '../frame/deck/deckNavigation';
import { IssueDrawer } from './IssueDrawer';
import { resetDrawerIssueSubscriptionForTest } from './useDrawerData';

const AT = '2026-12-30T10:00:00.000Z';
const ISSUE: Issue = { id: 'PAN-1', identifier: 'PAN-1', title: 'Drawer issue', status: 'Todo', priority: 3, labels: [], url: 'https://example.com/PAN-1', createdAt: AT, updatedAt: AT };
const LIST = [{ key: 'overdeck', name: 'Overdeck', path: '/p', issuePrefixes: ['PAN'] }];
const FAILED = 'Overdeck could not read the list of your projects, so parts of this issue are missing.';
const held = () => new Promise<Response>(() => {});
const failure = async () => new Response(null, { status: 500 });
const read = async () => Response.json(LIST);

let answerList: () => Promise<Response>;
let listRequests = 0;

function open(issueId: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <DialogProvider><TestDeckNavigationProvider><IssueDrawer /></TestDeckNavigationProvider></DialogProvider>
    </QueryClientProvider>,
  );
  act(() => useDashboardStore.getState().openIssue(issueId, 'overview'));
  return client;
}

beforeEach(() => {
  resetDrawerIssueSubscriptionForTest();
  listRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/registered-projects') { listRequests += 1; return answerList(); }
    if (/\/api\/issues\/[^/]+$/.test(url)) return new Response(null, { status: 404 });
    if (url.endsWith('/artifacts')) return Response.json({ artifacts: [] });
    if (url.endsWith('/plan')) return Response.json(null);
    if (url.includes('/api/workspaces/')) return Response.json({ exists: false });
    if (url.endsWith('/tasks')) return Response.json({ issueId: 'PAN-1', workspacePath: '', tasks: [] });
    return Response.json({});
  }));
  window.history.replaceState(null, '', '/');
  useDashboardStore.setState({
    drawer: { issueId: null, tab: 'overview' }, issuesRaw: [ISSUE], agentsById: {}, derivedIssueStateByIssueId: {}, backendPanesById: {}, recentActivity: [], detailedActivity: [],
  } as Parameters<typeof useDashboardStore.setState>[0]);
});
afterEach(() => vi.unstubAllGlobals());

describe('IssueDrawer: the project list (PAN-8168)', () => {
  it('says that the list could not be read, without a status code, and says it also while it reads again', async () => {
    answerList = failure;
    const client = open('PAN-1');
    const notice = (await screen.findByText(FAILED)).closest<HTMLElement>('[role="status"]')!;
    expect(notice).not.toHaveTextContent(/500|HTTP/);
    expect(within(notice).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Full page' })).toBeNull();

    answerList = held;
    act(() => { void client.invalidateQueries({ queryKey: ['registered-projects'] }); });
    expect(await screen.findByRole('button', { name: 'Trying again…' })).toBeInTheDocument();
    expect(screen.getByText(FAILED)).toBeInTheDocument();
  });

  it('reads again at once on Try again, keeps the focus on the button, and then shows Full page', async () => {
    answerList = failure;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // A pause that does not end within the test: only the press can send the second request.
    client.setQueryDefaults(['registered-projects'], { retry: 5, retryDelay: 600_000 });
    open('PAN-1', client);
    const button = within(await screen.findByTestId('issue-project-notice')).getByRole('button', { name: 'Try again' });
    expect(listRequests).toBe(1);

    let answer: (response: Response) => void = () => {};
    answerList = () => new Promise((resolve) => { answer = resolve; });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent('Trying again…'));
    expect(listRequests).toBe(2);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    fireEvent.click(button);
    await act(async () => { await Promise.resolve(); });
    expect(listRequests).toBe(2);

    await act(async () => { answer(await read()); });
    expect(await screen.findByRole('button', { name: 'Full page' })).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it('says that the issue belongs to no project only once the list is read', async () => {
    let answer: (response: Response) => void = () => {};
    answerList = () => new Promise((resolve) => { answer = resolve; });
    open('ZZZ-9');
    await waitFor(() => expect(listRequests).toBe(1));
    expect(screen.queryByText(/belongs to no project/)).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
    await act(async () => { answer(await read()); });
    expect(await screen.findByText('ZZZ-9 belongs to no project in Overdeck.')).toBeInTheDocument();
  });

  it('says nothing about the project of an issue that has one', async () => {
    answerList = read;
    open('PAN-1');
    expect(await screen.findByRole('button', { name: 'Full page' })).toBeInTheDocument();
    expect(screen.queryByTestId('issue-project-notice')).toBeNull();
  });
});

describe('IssueDrawer: an issue that the tracker answers 404 for (PAN-8168)', () => {
  const recordRead = () => waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/issues/ZZZ-9')).toBe(true));

  it('keeps the skeleton while the list is read', async () => {
    answerList = held;
    const client = open('ZZZ-9');
    await recordRead();
    await waitFor(() => expect(client.getQueryState(['issue', 'ZZZ-9'])?.status).toBe('success'));
    expect(screen.getByTestId('issue-title-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('not found on tracker')).toBeNull();
    expect(screen.queryByText(/No tracker knows/)).toBeNull();
  });

  it('says "title unavailable" when the list failed', async () => {
    answerList = failure;
    open('ZZZ-9');
    expect(await screen.findByText('title unavailable')).toBeInTheDocument();
    expect(await screen.findByText('Overdeck cannot say yet where this issue stands.')).toBeInTheDocument();
    expect(screen.queryByText('not found on tracker')).toBeNull();
  });

  it('says "not found on tracker" once the list is read', async () => {
    answerList = read;
    open('ZZZ-9');
    expect(await screen.findByText('not found on tracker')).toBeInTheDocument();
    expect(await screen.findByText('No tracker knows ZZZ-9, so Overdeck cannot say where it stands.')).toBeInTheDocument();
  });
});

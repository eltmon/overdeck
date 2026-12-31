/** PAN-8030: every way to an issue's folder goes through this opener. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IssueAddressRoute } from '../../../App/IssueAddressRoute';
import { getIssueAddress } from '../../../App/routes';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { DeckNavigationProvider } from '../../frame/deck/deckNavigation';
import { ISSUE_ADDRESS_EVENT } from '../useOpenFullPage';
import { useOpenIssueFolder } from '../useOpenIssueFolder';

vi.mock('../../drawer/IssueDrawer', () => ({ IssueDrawer: () => null }));

let leave: () => void;
let calls: string[];
const note = () => calls.push('event');
const openInDeck = vi.fn((target: object) => {
  calls.push(`deck ${JSON.stringify(target)}`, `address ${window.location.pathname}${window.location.search}`);
});

beforeEach(() => {
  calls = [];
  openInDeck.mockClear();
  leave = registerDrawerHost();
  window.history.replaceState(null, '', '/resources');
  window.addEventListener(ISSUE_ADDRESS_EVENT, note);
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
});
afterEach(() => {
  leave();
  window.removeEventListener(ISSUE_ADDRESS_EVENT, note);
});

function opener(issueId: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['registered-projects'], [{ key: 'od', name: 'Overdeck', path: '/p', issuePrefixes: ['PAN'] }]);
  client.setQueryData(['conversations'], []);
  return renderHook(() => useOpenIssueFolder(issueId), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <DeckNavigationProvider value={{ openInDeck, selectProject: vi.fn() }}>{children}</DeckNavigationProvider>
      </QueryClientProvider>
    ),
  }).result.current;
}

describe('useOpenIssueFolder', () => {
  it('closes the drawer, opens the full page on the tab Folder, then announces the address', () => {
    act(() => useDashboardStore.getState().openIssue('PAN-1', 'overview'));
    expect(window.location.search).toContain('issue=PAN-1');
    const open = opener('PAN-1');
    act(() => open());
    expect(calls).toEqual(['deck {"projectKey":"Overdeck","issueId":"PAN-1","tab":"folder"}', 'address /resources', 'event']);
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
  });

  it('opens the drawer on the tab for an issue without a project', () => {
    const open = opener('XYZ-9');
    act(() => open());
    expect(openInDeck).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'XYZ-9', tab: 'folder' });
  });

  it('does nothing without an issue', () => {
    const open = opener(null);
    act(() => open());
    expect(calls).toEqual([]);
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
  });
});

describe('useOpenIssueFolder while the project is not known (PAN-8079)', () => {
  const LIST = [{ key: 'od', name: 'Overdeck', path: '/p', issuePrefixes: ['PAN'] }];
  const DECK = { projectKey: 'Overdeck', issueId: 'PAN-1', tab: 'folder', agentId: undefined };
  const onNoProject = vi.fn();
  let answerList: () => Promise<Response>;

  /** Holds the address as App does. */
  function AddressHost({ children }: { children: ReactNode }) {
    const [issueId, setIssueId] = useState(getIssueAddress);
    useEffect(() => {
      const read = () => setIssueId(getIssueAddress());
      window.addEventListener('popstate', read);
      return () => window.removeEventListener('popstate', read);
    }, []);
    return (
      <IssueAddressRoute issueId={issueId} onNoProject={onNoProject} onDone={() => setIssueId(null)}>{children}</IssueAddressRoute>
    );
  }
  function FolderButton() {
    const open = useOpenIssueFolder('PAN-1');
    return <button type="button" onClick={open}>Folder</button>;
  }
  function show(known?: typeof LIST) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryDefaults(['registered-projects'], { retry: 1, retryDelay: 1_000 });
    if (known) client.setQueryData(['registered-projects'], known);
    render(
      <QueryClientProvider client={client}>
        <DeckNavigationProvider value={{ openInDeck, selectProject: vi.fn() }}>
          <AddressHost><FolderButton /></AddressHost>
        </DeckNavigationProvider>
      </QueryClientProvider>,
    );
  }
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const press = () => act(() => { fireEvent.click(screen.getByRole('button', { name: 'Folder' })); });
  const address = () => window.location.pathname + window.location.search;
  const answersAfter = (ms: number, body: unknown = LIST) => () => new Promise<Response>((resolve) => { setTimeout(() => resolve(Response.json(body)), ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    onNoProject.mockClear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input) === '/api/registered-projects' ? answerList() : Response.json([]))));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('opens the full page once when the list answers, although the pressed button is gone by then', async () => {
    answerList = answersAfter(2_000);
    show();
    await press();
    expect(address()).toBe('/issues/PAN-1?tab=folder');
    expect(screen.getByRole('status')).toHaveTextContent('Opening PAN-1…');
    expect(screen.queryByRole('button', { name: 'Folder' })).toBeNull();
    expect(openInDeck).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();

    await pass(2_100);
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith(DECK);
    await pass(10_000);
    expect(openInDeck).toHaveBeenCalledOnce();
    expect(onNoProject).not.toHaveBeenCalled();
  });

  it('waits also between a failed read and its retry', async () => {
    let reads = 0;
    answerList = async () => (++reads === 1 ? new Response(null, { status: 500 }) : Response.json(LIST));
    show();
    await pass(100);
    expect(reads).toBe(1);
    await press();
    expect(screen.getByRole('status')).toHaveTextContent('Opening PAN-1…');
    await pass(1_500);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith(DECK);
    expect(onNoProject).not.toHaveBeenCalled();
  });

  it('opens the drawer of an issue that turns out to have no project', async () => {
    answerList = answersAfter(1_000, []);
    show();
    await press();
    await pass(1_100);
    expect(onNoProject).toHaveBeenCalledExactlyOnceWith('PAN-1');
    expect(openInDeck).not.toHaveBeenCalled();
  });

  it('closes an open drawer and leaves no ?issue= in the history entry before', async () => {
    answerList = answersAfter(1_000);
    show();
    act(() => useDashboardStore.getState().openIssue('PAN-1', 'overview'));
    expect(address()).toContain('issue=PAN-1');
    const push = window.history.pushState.bind(window.history);
    const left: string[] = [];
    const spy = vi.spyOn(window.history, 'pushState').mockImplementation((...args) => { left.push(address()); push(...args); });
    await press();
    spy.mockRestore();
    expect(left).toEqual(['/resources']);
    expect(address()).toBe('/issues/PAN-1?tab=folder');
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    await pass(1_100);
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith(DECK);
  });

  it.each([['with a project', LIST], ['without a project', []]])('answers at once for an issue %s, without the line', async (_name, list) => {
    answerList = async () => Response.json(list);
    show(list);
    await pass(10);
    await press();
    expect(screen.queryByRole('status')).toBeNull();
    if (list.length) expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'Overdeck', issueId: 'PAN-1', tab: 'folder' });
    else expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'PAN-1', tab: 'folder' });
  });
});

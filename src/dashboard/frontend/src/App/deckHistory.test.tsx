import { StrictMode, useState, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../components/Header';
import { openBrowserPane, usePanesStore } from '../lib/panesStore';
import { currentDeckHistoryMode, readDeckHistoryEntry, withDeckHistoryMode, writeDeckDestination } from '../lib/deckHistory';
import { useDeckHistory } from './useDeckHistory';
import { resetDeckLayoutStore, useDeckLayoutStore } from '../lib/deckLayoutStore';
import { collectLeafIds } from '../lib/paneLayout';
import { ALL_PROJECTS_KEY } from '../lib/deckKeys';
import { chooseLeftList, projectListsOf, reloadLeftLists, useLeftLists } from '../lib/leftLists';
import { revealBrowserTab } from '../lib/uiCommands/revealBrowserTab';
import { useCreateConversation } from '../components/frame/deck/useCreateConversation';
import { TestDeckNavigationProvider } from '../components/frame/deck/deckNavigation';
import { revealDeckPane } from '../lib/revealDeckPane';
import { useDashboardStore } from '../lib/store';
import { toast } from 'sonner';
vi.mock('../components/frame/deck/postNewConversation', () => ({ postNewConversation: vi.fn(async () => ({ id: 42, name: 'created', title: 'Created' })) }));
vi.mock('sonner', () => ({ toast: vi.fn() }));

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => <StrictMode><QueryClientProvider client={client}>{children}</QueryClientProvider></StrictMode>;
  const hook = renderHook(() => {
    const [tab, showTab] = useState<Tab>('command-deck');
    return { ...useDeckHistory(showTab), tab };
  }, { wrapper });
  return { ...hook, client };
}
function addConversation(name: string) {
  return usePanesStore.getState().addPane('alpha', { paneType: 'agent', label: name, conversationId: name });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetDeckLayoutStore();
  vi.clearAllMocks();
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
  window.history.replaceState({ otherConsumer: 'preserved' }, '', '/command-deck/alpha');
  usePanesStore.getState().ensureHome('alpha');
});
afterEach(() => { cleanup(); vi.runOnlyPendingTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('mounted deck history in StrictMode', () => {
  it('records only A then B after Home, and restores their route state', () => {
    const { result } = mount();
    const home = { state: history.state, path: location.pathname };
    const push = vi.spyOn(history, 'pushState');
    act(() => { addConversation('A'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }); });
    const a = { state: history.state, path: location.pathname };
    act(() => { addConversation('B'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'B' }); });
    expect(push.mock.calls.map(call => call[2])).toEqual(['/conv/A', '/conv/B']);
    for (const visit of [a, home]) {
      act(() => { history.replaceState(visit.state, '', visit.path); result.current.restoreDeckRoute(); });
      expect(result.current.selectedConvId).toBe(visit === a ? 'A' : null);
    }
    expect(push).toHaveBeenCalledTimes(2);
    expect(history.state.otherConsumer).toBe('preserved');
  });

  it('deduplicates reselects but entering from another page commits one final URL', () => {
    const { result } = mount();
    act(() => { addConversation('A'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }); });
    const push = vi.spyOn(history, 'pushState');
    act(() => result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }));
    expect(push).not.toHaveBeenCalled();
    act(() => { history.replaceState({}, '', '/settings'); result.current.restoreDeckRoute(); });
    act(() => result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }));
    expect(push.mock.calls.map(call => call[2])).toEqual(['/conv/A']);
    expect(result.current.tab).toBe('command-deck');
  });

  it('preserves terminal and linked route syntax through restore and synchronization', () => {
    const { result } = mount();
    const name = '@desk/linked';
    act(() => { addConversation(name); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: name }); });
    act(() => result.current.setConversationViewMode('terminal'));
    const terminal = { state: history.state, path: location.pathname + location.search };
    const push = vi.spyOn(history, 'pushState');
    act(() => result.current.syncSelectedConvId(name));
    act(() => { history.replaceState(terminal.state, '', terminal.path); result.current.restoreDeckRoute(); });
    expect(result.current.selectedConvId).toBe(name);
    expect(result.current.conversationViewMode).toBe('terminal');
    expect(location.pathname).toBe('/conv/@desk/linked');
    expect(location.search).toContain('view=terminal');
    expect(push).not.toHaveBeenCalled();
    expect(history.state.otherConsumer).toBe('preserved');
  });

  it('hydrates a deep link and replays synchronization without a push', () => {
    history.replaceState({ otherConsumer: 42 }, '', '/conv/A');
    const push = vi.spyOn(history, 'pushState');
    const { result, rerender } = mount();
    act(() => withDeckHistoryMode('restore', () => {
      addConversation('A');
      result.current.handleSelectProject('alpha', { updateUrl: false });
    }));
    act(() => result.current.syncSelectedConvId('A'));
    rerender();
    expect(push).not.toHaveBeenCalled();
    expect(history.state.otherConsumer).toBe(42);
    expect(readDeckHistoryEntry()?.deckKey).toBe('alpha');
  });
});

describe('a link opens the list that holds what it names (PAN-7480 D-6)', () => {
  const tabOf = (key = 'alpha') => projectListsOf(useLeftLists.getState(), key).tab;
  beforeEach(() => reloadLeftLists());

  it('openInDeck opens Conversations for a conversation, Issues for an issue, and nothing for a project', () => {
    const { result } = mount();
    act(() => result.current.openInDeck({ projectKey: 'alpha', issueId: 'PAN-1' }));
    expect(tabOf()).toBe('issues');
    expect(useLeftLists.getState().pendingIssueRow).toBe('PAN-1');
    act(() => result.current.openInDeck({ projectKey: 'alpha' }));
    expect(tabOf()).toBe('issues');
    act(() => { addConversation('A'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }); });
    expect(tabOf()).toBe('conversations');
  });

  it('a first load reads the address: an issue names its project, a conversation waits for one', () => {
    history.replaceState({}, '', '/command-deck/alpha/PAN-1');
    const first = mount();
    expect(tabOf()).toBe('issues');
    first.unmount();
    history.replaceState({}, '', '/conv/A');
    mount();
    expect(useLeftLists.getState().pendingReveal).toBe('conversations');
  });

  it('a visit follows its issue link once: a reload and Back leave the tab chosen since, a new visit follows it again', () => {
    history.replaceState({}, '', '/command-deck/alpha/PAN-1');
    const first = mount();
    const link = { state: history.state, path: location.pathname };
    act(() => chooseLeftList('alpha', 'conversations'));
    first.unmount();
    reloadLeftLists();
    const { result } = mount();
    expect(tabOf()).toBe('conversations');

    act(() => result.current.handleSelectProject('beta'));
    act(() => { history.replaceState(link.state, '', link.path); result.current.restoreDeckRoute(); });
    expect(tabOf()).toBe('conversations');

    act(() => { history.pushState({}, '', '/command-deck/alpha/PAN-1'); result.current.restoreDeckRoute(); });
    expect(tabOf()).toBe('issues');
    // The mark is about one address: a push copies the state of the entry before it.
    act(() => chooseLeftList('alpha', 'conversations'));
    act(() => { history.pushState(history.state, '', '/command-deck/alpha/PAN-2'); result.current.restoreDeckRoute(); });
    expect(tabOf()).toBe('issues');
  });

  it('a followed address does too', () => {
    const { result } = mount();
    act(() => { history.pushState({}, '', '/command-deck/alpha/PAN-1'); result.current.restoreDeckRoute(); });
    expect(tabOf()).toBe('issues');
  });

  it('a Stage tab change, Back, a project change and a reload leave the chosen tab alone', () => {
    const { result, unmount } = mount();
    let a = '';
    act(() => { a = addConversation('A'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }); });
    const onA = visit();
    act(() => chooseLeftList('alpha', 'issues'));

    act(() => { addConversation('B'); });
    act(() => usePanesStore.getState().setActivePane('alpha', a));
    expect(tabOf()).toBe('issues');
    act(() => { history.replaceState(onA.state, '', onA.path); result.current.restoreDeckRoute(); });
    expect(result.current.selectedConvId).toBe('A');
    expect(tabOf()).toBe('issues');
    act(() => result.current.handleSelectProject('beta'));
    act(() => result.current.handleSelectProject('alpha'));
    expect(tabOf()).toBe('issues');

    act(() => usePanesStore.getState().setActivePane('alpha', a));
    expect(location.pathname).toBe('/conv/A');
    unmount();
    reloadLeftLists();
    mount();
    expect(tabOf()).toBe('issues');
    expect(useLeftLists.getState().pendingReveal).toBeNull();
  });
});

describe('history writer', () => {
  it('restores nested modes even when an action throws', () => {
    withDeckHistoryMode('replace', () => {
      expect(() => withDeckHistoryMode('restore', () => { throw new Error('stop'); })).toThrow('stop');
      expect(currentDeckHistoryMode()).toBe('replace');
    });
    expect(currentDeckHistoryMode()).toBe('push');
  });
  it('distinguishes same-path panes and replaces alias enrichment', () => {
    const push = vi.spyOn(history, 'pushState');
    const entry = { version: 1 as const, deckKey: 'alpha', paneId: 'one', path: '/conv/name' };
    writeDeckDestination(entry.path, entry);
    writeDeckDestination('/conv/1', { ...entry, path: '/conv/1' });
    expect(push).toHaveBeenCalledTimes(1);
    writeDeckDestination('/conv/1', { ...entry, paneId: 'two', path: '/conv/1' });
    expect(push).toHaveBeenCalledTimes(2);
    expect(readDeckHistoryEntry({ overdeckDeck: entry }, '/settings')).toBeNull();
    expect(readDeckHistoryEntry({ overdeckDeck: { ...entry, version: 2 } }, entry.path)).toBeNull();
  });
});

const active = (key = 'alpha') => usePanesStore.getState().activePaneByWorkspace[key];
const visit = () => ({ state: history.state, path: location.pathname + location.search });

describe('pane visits and restoration', () => {
  it('records Browser once, restores B and the same Browser, and ignores stale selection replay', () => {
    const { result } = mount();
    let b = '';
    act(() => { b = addConversation('B'); });
    const before = visit();
    const push = vi.spyOn(history, 'pushState');
    let browser = '';
    act(() => { browser = openBrowserPane('alpha', { kind: 'conversation', name: 'B' }); });
    const after = visit();
    expect(push).toHaveBeenCalledTimes(1);
    expect(location.pathname).toBe('/command-deck/alpha');
    act(() => { openBrowserPane('alpha', { kind: 'conversation', name: 'B' }); usePanesStore.getState().setActivePane('alpha', browser); });
    expect(push).toHaveBeenCalledTimes(1);
    for (const target of [before, after, before, after]) {
      act(() => { history.replaceState(target.state, '', target.path); result.current.restoreDeckRoute(); });
      act(() => result.current.syncSelectedConvId('B'));
      expect(active()).toBe(target === before ? b : browser);
      expect(location.pathname).toBe(target.path);
    }
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('records distinct same-path panes, Home, issue and view-mode visits; metadata stays silent', () => {
    const { result } = mount();
    const home = active();
    const push = vi.spyOn(history, 'pushState');
    let editor = '';
    act(() => { editor = usePanesStore.getState().addPane('alpha', { paneType: 'editor', label: 'file' }); });
    act(() => { usePanesStore.getState().addPane('alpha', { paneType: 'files', label: 'files' }); });
    act(() => usePanesStore.getState().setActivePane('alpha', home));
    act(() => result.current.openInDeck({ projectKey: 'alpha', issueId: 'PAN-1' }));
    expect(push).toHaveBeenCalledTimes(4);
    expect(location.pathname).toBe('/command-deck/alpha/PAN-1');
    act(() => usePanesStore.getState().updatePane('alpha', editor, { label: 'renamed', browserTabId: 'metadata' }));
    expect(push).toHaveBeenCalledTimes(4);
    let b = '';
    act(() => { b = addConversation('B'); });
    act(() => usePanesStore.getState().updatePane('alpha', b, { viewMode: 'terminal' }));
    expect(push).toHaveBeenCalledTimes(6);
    expect(location.search).toContain('view=terminal');
  });

  it('restores a hidden pane into the focused split without changing its ratio', () => {
    const { result } = mount();
    let a = '', b = '', c = '';
    act(() => { a = addConversation('A'); });
    const aVisit = visit();
    act(() => { b = addConversation('B'); c = addConversation('C'); });
    useDeckLayoutStore.getState().setLayout('alpha', { kind: 'split', dir: 'row', ratio: 0.65, a: { kind: 'leaf', paneId: b }, b: { kind: 'leaf', paneId: c } });
    act(() => { history.replaceState(aVisit.state, '', aVisit.path); result.current.restoreDeckRoute(); });
    const layout = useDeckLayoutStore.getState().getLayout('alpha')!;
    expect(collectLeafIds(layout)).toEqual([b, a]);
    expect(layout).toMatchObject({ ratio: 0.65 });
    expect(active()).toBe(a);
  });

  it('reloads Browser, hydrates evicted panes, and replaces closed-pane history with Home', () => {
    const first = mount();
    let browser = '';
    act(() => { browser = openBrowserPane('alpha', { kind: 'conversation', name: 'B' }); });
    const browserVisit = visit();
    act(() => { addConversation('B'); });
    first.unmount();
    vi.runOnlyPendingTimers();
    usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
    history.replaceState(browserVisit.state, '', browserVisit.path);
    const push = vi.spyOn(history, 'pushState');
    const reloaded = mount();
    expect(active()).toBe(browser);
    act(() => usePanesStore.getState().closePane('alpha', browser));
    act(() => { history.replaceState(browserVisit.state, '', browserVisit.path); reloaded.result.current.restoreDeckRoute(); });
    expect(usePanesStore.getState().panesByWorkspace.alpha.find(p => p.paneId === active())?.paneType).toBe('home');
    expect(readDeckHistoryEntry()?.paneId).toBe(active());
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps off-screen reveals off screen and Show focuses the revealed pane in one visit', () => {
    const { result } = mount();
    const push = vi.spyOn(history, 'pushState');
    let browser: string | null = null;
    act(() => { browser = revealBrowserTab({ deckKey: 'beta', tabId: 'remote', owner: { kind: 'conversation', name: 'B' }, label: 'B' }, result.current, 'alpha'); });
    expect(result.current.selectedProjectKey).toBe('alpha');
    expect(push).not.toHaveBeenCalled();
    const options = vi.mocked(toast).mock.calls[0][1]!;
    act(() => { if (options.action && 'onClick' in options.action) options.action.onClick({} as never); });
    expect(result.current.selectedProjectKey).toBe('beta');
    expect(active('beta')).toBe(browser);
    expect(push).toHaveBeenCalledTimes(1);
    act(() => revealBrowserTab({ deckKey: 'beta', tabId: 'other', owner: { kind: 'conversation', name: 'C' }, label: 'C' }, result.current, 'beta'));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('restores All projects and repairs a closed final pane without creating Home', () => {
    const { result } = mount();
    act(() => result.current.handleSelectProject(ALL_PROJECTS_KEY));
    let browser = '';
    act(() => { browser = openBrowserPane(ALL_PROJECTS_KEY, { kind: 'conversation', name: 'B' }); });
    const browserVisit = visit();
    act(() => result.current.handleSelectProject('alpha'));
    const push = vi.spyOn(history, 'pushState');
    act(() => { history.replaceState(browserVisit.state, '', browserVisit.path); result.current.restoreDeckRoute(); });
    expect(result.current.selectedProjectKey).toBe(ALL_PROJECTS_KEY);
    expect(active(ALL_PROJECTS_KEY)).toBe(browser);
    act(() => usePanesStore.getState().closePane(ALL_PROJECTS_KEY, browser));
    act(() => { history.replaceState(browserVisit.state, '', browserVisit.path); result.current.restoreDeckRoute(); });
    expect(usePanesStore.getState().panesByWorkspace[ALL_PROJECTS_KEY]).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    expect(history.state.otherConsumer).toBe('preserved');
  });

  it('canonicalizes resolved conversation names without a second visit or changing pane identity', () => {
    const { result, client } = mount();
    act(() => { addConversation('A'); });
    const pane = active();
    const push = vi.spyOn(history, 'pushState');
    act(() => client.setQueryData(['conversations'], [{ id: 42, name: 'A' }]));
    expect(location.pathname).toBe('/conv/42');
    act(() => result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: '42' }));
    expect(readDeckHistoryEntry()?.paneId).toBe(pane);
    expect(push).not.toHaveBeenCalled();
  });
});

describe('the issue drawer over a deck (PAN-8027)', () => {
  const drawer = () => useDashboardStore.getState();
  const go = (result: ReturnType<typeof mount>['result'], target: ReturnType<typeof visit>) => act(() => {
    history.replaceState(target.state, '', target.path);
    result.current.restoreDeckRoute();
    drawer().syncDrawerFromUrl();
  });
  beforeEach(() => useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } }));

  it('Back closes it on the same conversation pane and address, Forward opens it again', () => {
    const { result, client } = mount();
    let a = '';
    act(() => { a = addConversation('A'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }); });
    const before = visit();
    const push = vi.spyOn(history, 'pushState');
    act(() => drawer().openIssue('PAN-1', 'plan'));
    const open = visit();
    expect(push).toHaveBeenCalledTimes(1);
    expect(open.path).toBe('/conv/A?issue=PAN-1&tab=plan');

    // The list of conversations arrives while the drawer is open: its address stays.
    act(() => { client.setQueryData(['conversations'], [{ id: 9, name: 'A' }]); });
    expect(visit().path).toBe(open.path);

    go(result, before);
    expect(drawer().drawer.issueId).toBeNull();
    expect(active()).toBe(a);
    expect(location.pathname).toBe('/conv/A');
    go(result, open);
    expect(drawer().drawer).toMatchObject({ issueId: 'PAN-1', tab: 'plan' });
    expect(active()).toBe(a);
  });

  it('Full page of another issue leaves the address of the page behind the drawer to Back', () => {
    const { result } = mount();
    let a = '';
    act(() => { a = addConversation('A'); result.current.openInDeck({ projectKey: 'alpha', conversationRouteKey: 'A' }); });
    act(() => drawer().openIssue('PAN-1', 'plan'));
    act(() => drawer().closeIssue());
    const closed = visit();
    expect(closed.path).toBe('/conv/A');
    act(() => result.current.openInDeck({ projectKey: 'alpha', issueId: 'PAN-1', tab: 'terminal', agentId: 'agent-pan-1' }));
    expect(visit().path).toBe('/command-deck/alpha/PAN-1?tab=terminal&agent=agent-pan-1');
    expect(readDeckHistoryEntry()?.paneId).toBe(active());
    go(result, closed);
    expect(active()).toBe(a);
  });
});

describe('review navigation regressions', () => {
  it.each(['alpha', ALL_PROJECTS_KEY])('creates a conversation in %s with one final visit', async (deckKey) => {
    const { result, client } = mount();
    act(() => {
      result.current.handleSelectProject(deckKey);
      usePanesStore.getState().addPane(deckKey, { paneType: 'agent', label: 'Before', conversationId: 'before' });
    });
    const before = visit();
    const push = vi.spyOn(history, 'pushState');
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <TestDeckNavigationProvider navigation={result.current}>{children}</TestDeckNavigationProvider>
      </QueryClientProvider>
    );
    const creator = renderHook(() => useCreateConversation(deckKey), { wrapper });
    await act(async () => { await creator.result.current.create(undefined, undefined, undefined, 'terminal'); });
    expect(push).toHaveBeenCalledTimes(1);
    expect(location.pathname).toBe('/conv/42');
    expect(location.search).toContain('view=terminal');
    expect(readDeckHistoryEntry()?.paneId).toBe(active(deckKey));
    act(() => { history.replaceState(before.state, '', before.path); result.current.restoreDeckRoute(); });
    expect(result.current.selectedConvId).toBe('before');
    expect(active(deckKey)).toBe(before.state.overdeckDeck.paneId);
  });

  it('keeps the empty All projects visit when its first conversation opens', () => {
    const { result } = mount();
    act(() => result.current.handleSelectProject(ALL_PROJECTS_KEY));
    const before = visit();
    const push = vi.spyOn(history, 'pushState');
    const replace = vi.spyOn(history, 'replaceState');
    act(() => usePanesStore.getState().addPane(ALL_PROJECTS_KEY, { paneType: 'agent', label: 'First', conversationId: 'first' }));
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][2]).toBe('/conv/first');
    expect(replace).not.toHaveBeenCalled();
    expect(before.path).toBe(`/command-deck/${ALL_PROJECTS_KEY}`);
    expect(before.state.overdeckDeck).toBeUndefined();
  });

  it('ignores a stale reveal without replacing a live split leaf', () => {
    const store = usePanesStore.getState();
    const home = active();
    const closed = addConversation('closed');
    const a = addConversation('A');
    store.closePane('alpha', closed);
    const layout = { kind: 'split' as const, dir: 'row' as const, ratio: 0.6, a: { kind: 'leaf' as const, paneId: home }, b: { kind: 'leaf' as const, paneId: a } };
    useDeckLayoutStore.getState().setLayout('alpha', layout);
    revealDeckPane('alpha', closed);
    expect(useDeckLayoutStore.getState().getLayout('alpha')).toEqual(layout);
    expect(active()).toBe(a);
  });
});

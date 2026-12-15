import { StrictMode, useState, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../components/Header';
import { usePanesStore } from '../lib/panesStore';
import { currentDeckHistoryMode, readDeckHistoryEntry, withDeckHistoryMode, writeDeckDestination } from '../lib/deckHistory';
import { useDeckHistory } from './useDeckHistory';

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => <StrictMode><QueryClientProvider client={client}>{children}</QueryClientProvider></StrictMode>;
  return renderHook(() => {
    const [tab, showTab] = useState<Tab>('command-deck');
    return { ...useDeckHistory(showTab), tab };
  }, { wrapper });
}
function addConversation(name: string) {
  return usePanesStore.getState().addPane('alpha', { paneType: 'agent', label: name, conversationId: name });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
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

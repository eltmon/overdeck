/** PAN-8079: where a workspace's timelapse opens, in the dashboard and in a pane window. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { usePanesStore } from '../../lib/panesStore';
import { DeckNavigationProvider } from '../frame/deck/deckNavigation';
import { StageDeckProvider, type StageDeckContextValue } from '../Stage/StageDeckContext';
import { useOpenTimelapse } from './useOpenTimelapse';

const WORKSPACE = { id: 'ws-1', kind: 'issue' as const, issueId: 'PAN-1', projectId: 'api', name: 'feature-pan-1' };
const openInDeck = vi.fn();
const deck: StageDeckContextValue = { deckKey: 'popout:p1', openOrFocusEditorPane: vi.fn(), openOrFocusAgentPane: vi.fn() };

function open({ navigation }: { navigation: boolean }) {
  const client = new QueryClient();
  client.setQueryData(['registered-projects'], [{ key: 'api', name: 'Api', path: '/p/api', issuePrefixes: ['PAN'] }]);
  const stage = (children: ReactNode) => <StageDeckProvider value={deck}>{children}</StageDeckProvider>;
  const { result } = renderHook(() => useOpenTimelapse(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        {navigation ? <DeckNavigationProvider value={{ openInDeck, selectProject: vi.fn() }}>{stage(children)}</DeckNavigationProvider> : stage(children)}
      </QueryClientProvider>
    ),
  });
  act(() => result.current(WORKSPACE));
}

const panes = (deckKey: string) => usePanesStore.getState().panesByWorkspace[deckKey] ?? [];
const TIMELAPSE = { paneType: 'timelapse', label: 'Timelapse · feature-pan-1', timelapseKind: 'workspace', timelapseId: 'ws-1', timelapseRootId: 'issue:PAN-1' };

beforeEach(() => {
  localStorage.clear();
  openInDeck.mockClear();
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
});

describe('useOpenTimelapse', () => {
  it('in a pane window opens the tab in the private deck only', () => {
    open({ navigation: false });
    // `addPane` puts a Home before the first tab of an empty deck.
    expect(panes('popout:p1')).toEqual([expect.objectContaining({ paneType: 'home' }), expect.objectContaining(TIMELAPSE)]);
    expect(Object.keys(usePanesStore.getState().panesByWorkspace)).toEqual(['popout:p1']);
  });

  it("in the dashboard opens the tab in the project's deck and goes there", () => {
    open({ navigation: true });
    expect(panes('Api')).toEqual([expect.objectContaining({ paneType: 'home' }), expect.objectContaining(TIMELAPSE)]);
    expect(panes('popout:p1')).toEqual([]);
    expect(openInDeck).toHaveBeenCalledExactlyOnceWith({ projectKey: 'Api' });
  });
});

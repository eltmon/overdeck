/** PAN-8030: every way to an issue's folder goes through this opener. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { DeckNavigationProvider } from '../../frame/deck/deckNavigation';
import { ISSUE_ADDRESS_EVENT } from '../useOpenFullPage';
import { useOpenIssueFolder } from '../useOpenIssueFolder';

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

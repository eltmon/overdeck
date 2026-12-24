/** The kept epics, and the questions that reach a conversation through other feeds (PAN-7139). */
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { epicConversations } from '../../issue-detail/useIssueConversations';
import { useAskingConversations, useEpicList } from '../useEpicList';
import { conversation, epicOf, stubServer, summary } from './epicFixtures';

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const epicReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/epics').length;

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('useAskingConversations', () => {
  it('sees a menu in the terminal and a request for a secret, which the list itself does not carry', async () => {
    stubServer(epicOf([]), {
      conversations: [conversation('menu', { issueId: 'FERRY-200' }), conversation('secret', { issueId: 'FERRY-200' }), conversation('quiet', { issueId: 'FERRY-200' })],
      pendingInput: [{ name: 'menu', pendingPaneChoice: { question: 'Continue?', options: [{ number: 1, label: 'Yes' }] } }],
      agentRequests: [{ id: 'r1', kind: 'secret', agentId: 'secret', agentKind: 'conversation', label: 'secret', name: 'KEY', createdAt: '', expiresAt: '' }],
    });
    const { result } = renderHook(() => useAskingConversations(), { wrapper: wrapper() });
    const asks = () => Object.fromEntries(epicConversations(result.current, 'FERRY-200', [], []).map((row) => [row.name, row.asks]));
    await waitFor(() => expect(asks()).toEqual({ menu: 'Needs your input', secret: 'Needs your input', quiet: null }));
  });

  it('does not read the conversations while it is off', async () => {
    stubServer(epicOf([]));
    renderHook(() => useAskingConversations(false), { wrapper: wrapper() });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).not.toContain('/api/conversations');
  });
});

describe('useEpicList', () => {
  it('reads every 10 s until each epic was read, then every 30 s', async () => {
    const server = stubServer(epicOf([]), { epics: [summary('F-1', { readAt: null })] });
    const { result } = renderHook(() => useEpicList(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current).toHaveLength(1));
    server.epics = [summary('F-1')];
    await vi.advanceTimersByTimeAsync(10_500);
    expect(epicReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(28_000);
    expect(epicReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(epicReads()).toBe(3);
  });

  it('answers no epics when the server has no such route', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not found', { status: 404 })));
    const { result } = renderHook(() => useEpicList(), { wrapper: wrapper() });
    await vi.advanceTimersByTimeAsync(100);
    expect(result.current).toEqual([]);
  });
});

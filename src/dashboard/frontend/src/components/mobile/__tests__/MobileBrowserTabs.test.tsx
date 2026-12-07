import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MobileBrowserTabs, ROW_LONG_PRESS_MS } from '../browser/MobileBrowserTabs';

// PAN-6051 WI-5: the phone's browser tab list.

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const tab = (tabId: string, owner: BrowserTabSnapshot['owner'], url: string, title: string, createdAt: string): BrowserTabSnapshot => ({
  tabId,
  owner,
  profileId: 'default',
  executionHost: { kind: 'local' },
  navStatus: { _tag: 'Success', url, title },
  lifecycle: { _tag: 'Live' } as BrowserTabSnapshot['lifecycle'],
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  agent: null,
  createdAt,
  updatedAt: createdAt,
});

const TABS = [
  tab('tab-c', { kind: 'conversation', name: 'fix-login' }, 'http://localhost:5173/login', 'Login', '2026-12-07T10:00:00.000Z'),
  tab('tab-f', { kind: 'floating', group: 'g1' }, 'https://example.com/', 'Example', '2026-12-07T11:00:00.000Z'),
];

function renderList(response: () => Response, props: Partial<Parameters<typeof MobileBrowserTabs>[0]> = {}) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return response();
    }),
  );
  const onOpen = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MobileBrowserTabs owner={null} onOpen={onOpen} {...props} />
    </QueryClientProvider>,
  );
  return { calls, onOpen };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ok = () => new Response(JSON.stringify({ tabs: TABS, serverEpoch: 'e', revision: 1 }), { status: 200 });

describe('MobileBrowserTabs', () => {
  it('groups the tabs under Conversations and Floating and opens a tapped tab', async () => {
    const { calls, onOpen } = renderList(ok);
    const conversations = await screen.findByRole('region', { name: 'Conversations' });
    expect(within(conversations).getByText('Login')).toBeInTheDocument();
    expect(within(conversations).getByText('fix-login · localhost:5173')).toBeInTheDocument();
    const floating = screen.getByRole('region', { name: 'Floating' });
    expect(within(floating).getByText('Example')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Issues' })).toBeNull();
    expect(calls[0]).toEqual({ url: '/api/browser/tabs', method: 'GET' });
    fireEvent.click(within(conversations).getByRole('button', { name: /Login/ }));
    expect(onOpen).toHaveBeenCalledWith('tab-c');
  });

  it('lists one owner through its filter', async () => {
    const { calls } = renderList(ok, { owner: { kind: 'conversation', name: 'fix-login' } });
    await screen.findByText('Login');
    expect(calls[0]?.url).toBe('/api/browser/tabs?conversation=fix-login');
  });

  it('shows the message and fix command of an engine that cannot run', async () => {
    renderList(
      () =>
        new Response(
          JSON.stringify({ error: 'browser_unavailable', reason: 'engine_not_installed', message: "Overdeck's browser is not installed.", fixCommand: 'pan browser setup' }),
          { status: 503 },
        ),
    );
    expect(await screen.findByText("Overdeck's browser is not installed.")).toBeInTheDocument();
    expect(screen.getByText('pan browser setup')).toBeInTheDocument();
  });

  it('says there are no tabs and offers New tab', async () => {
    const onNewTab = vi.fn();
    renderList(() => new Response(JSON.stringify({ tabs: [], serverEpoch: 'e', revision: 1 }), { status: 200 }), { onNewTab });
    expect(await screen.findByText('No browser tabs. Open one.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
    expect(onNewTab).toHaveBeenCalledTimes(1);
  });

  it('offers Close tab after a long press and closes the tab', async () => {
    const { calls, onOpen } = renderList(ok);
    const row = await screen.findByRole('button', { name: /Example/ });
    vi.useFakeTimers();
    fireEvent.pointerDown(row);
    act(() => {
      vi.advanceTimersByTime(ROW_LONG_PRESS_MS);
    });
    fireEvent.pointerUp(row);
    fireEvent.click(row);
    expect(onOpen).not.toHaveBeenCalled();
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
    await waitFor(() => expect(calls).toContainEqual({ url: '/api/browser/tabs/tab-f', method: 'DELETE' }));
  });

  it('renders rows without URL.parse (iOS WebKit before 18)', async () => {
    const original = Object.getOwnPropertyDescriptor(URL, 'parse');
    Object.defineProperty(URL, 'parse', { value: undefined, configurable: true });
    try {
      renderList(ok);
      expect(await screen.findByText('fix-login · localhost:5173')).toBeInTheDocument();
    } finally {
      if (original) Object.defineProperty(URL, 'parse', original);
    }
  });
});


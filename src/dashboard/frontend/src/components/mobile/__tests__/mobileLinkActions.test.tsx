import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationPullRequestProvider, TranscriptLink } from '../../chat/TranscriptPullRequestLink';
import { isLoopbackUrl, MobileBrowserLinkProvider } from '../browser/mobileLinkActions';
import { LINK_LONG_PRESS_MS } from '../browser/mobileLinkContext';

// PAN-6051 WI-14 (D-10): transcript links on the phone.

const routing = vi.hoisted(() => ({ routeBrowserLink: vi.fn(async () => true) }));
vi.mock('../../../lib/browserLinkRouting', () => routing);

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const EXISTING = { tabId: 'tab-old', navStatus: { _tag: 'Success', url: 'http://localhost:5173/', title: 'App' } };

function renderLink(href: string, phone: boolean) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET' });
      if (url === '/api/browser/tabs' && init?.method === 'POST') return Response.json({ tabId: 'tab-new' }, { status: 201 });
      if (url.startsWith('/api/browser/tabs?conversation=')) return Response.json({ tabs: [EXISTING], serverEpoch: 'e', revision: 1 });
      return new Response(null, { status: 404 });
    }),
  );
  const tree = (content: ReactNode) => (
    <QueryClientProvider client={new QueryClient()}>
      <ConversationPullRequestProvider conversation={{ name: 'fix-login' }}>{content}</ConversationPullRequestProvider>
    </QueryClientProvider>
  );
  const link = <TranscriptLink href={href}>the link</TranscriptLink>;
  render(tree(phone ? <MobileBrowserLinkProvider>{link}</MobileBrowserLinkProvider> : link));
  return { calls, anchor: screen.getByText('the link') };
}

beforeEach(() => {
  routing.routeBrowserLink.mockClear();
  window.history.pushState({}, '', '/m?conversation=7');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('isLoopbackUrl', () => {
  it('knows the loopback hosts', () => {
    for (const url of ['http://localhost:5173/', 'http://app.localhost/', 'http://127.0.0.1:8080/', 'http://[::1]:3000/', 'http://0.0.0.0:4000/']) {
      expect(isLoopbackUrl(url), url).toBe(true);
    }
    for (const url of ['https://example.com/', 'http://10.0.0.5/', 'ftp://localhost/', 'not a url']) expect(isLoopbackUrl(url), url).toBe(false);
  });
});

describe('TranscriptLink on the phone', () => {
  it("reuses the conversation's tab for a tapped loopback link and shows it", async () => {
    const { anchor } = renderLink('http://localhost:5173/', true);
    fireEvent.click(anchor);
    await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser?tab=tab-old'));
  });

  it('opens a new tab when the conversation has none at that URL', async () => {
    const { anchor, calls } = renderLink('http://localhost:3000/', true);
    fireEvent.click(anchor);
    await waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/m/browser?tab=tab-new'));
    expect(calls).toContainEqual({ url: '/api/browser/tabs', method: 'POST' });
  });

  it('opens no tab for a public link: it goes to the system browser as before', async () => {
    const { anchor, calls } = renderLink('https://example.com/', true);
    fireEvent.click(anchor);
    expect(routing.routeBrowserLink).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/', deck: null }));
    expect(calls.filter((call) => call.url.startsWith('/api/browser'))).toEqual([]);
    expect(window.location.pathname).toBe('/m');
  });

  it('opens the action sheet after a 500 ms press', () => {
    const { anchor } = renderLink('https://example.com/', true);
    vi.useFakeTimers();
    fireEvent.pointerDown(anchor);
    act(() => {
      vi.advanceTimersByTime(LINK_LONG_PRESS_MS);
    });
    fireEvent.pointerUp(anchor);
    fireEvent.click(anchor);
    expect(screen.getByRole('button', { name: 'Open in Overdeck browser' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open in system browser' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(routing.routeBrowserLink).not.toHaveBeenCalled();
  });

  it('keeps the desktop routing without the phone context', () => {
    const { anchor } = renderLink('http://localhost:5173/', false);
    fireEvent.click(anchor);
    expect(routing.routeBrowserLink).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://localhost:5173/' }));
  });
});

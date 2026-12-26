import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../../lib/store';
import { NOW, account, provider, snapshot, win } from '../../../plan-usage/__tests__/fixtures';
import { LIMITS_REFRESHED_AT_KEY, LimitsView } from '../LimitsView';

// PAN-6056 WI-18: the Usage page's Limits view.

let fetchMock: ReturnType<typeof vi.fn>;
let windowIssues: Array<{ issueId: string; kind: 'issue' | 'bucket'; cost: number; tokens: number }>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  windowIssues = [];
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/usage/window-issues')) return Response.json({ issues: windowIssues });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(LIMITS_REFRESHED_AT_KEY);
  useDashboardStore.setState({ planUsage: null });
  window.history.replaceState(null, '', '/');
});

function pooledClaude() {
  return snapshot([
    provider('claude', [
      account({
        key: 'claude:native', plan: 'Max 20x',
        windows: [win({ id: 'session', usedPercent: 10 }, 200), win({ id: 'weekly', usedPercent: 20 }, 3 * 1440)],
      }),
      account({
        key: 'claude:pool:alt', label: 'alt', plan: 'Pro', isNative: false,
        windows: [win({ id: 'session', usedPercent: 90 }, 60), win({ id: 'weekly', usedPercent: 40 }, 2 * 1440)],
      }),
    ]),
  ]);
}

function show(planUsage = pooledClaude()) {
  useDashboardStore.setState({ planUsage });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><LimitsView hiddenProviders={[]} /></QueryClientProvider>);
}

const refreshCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/plan-usage/refresh?opened=1').length;

describe('LimitsView', () => {
  it('shows one card per window kind with capacity-weighted segments', () => {
    show();
    expect(screen.getByTestId('limit-card-session')).toBeTruthy();
    expect(screen.getByTestId('limit-card-weekly')).toBeTruthy();
    const card = screen.getByTestId('limit-card-session');
    expect(within(card).getByTestId('pool-segment-claude:native').style.width).toBe(`${(20 / 21) * 100}%`);
    expect(within(card).getByTestId('pool-segment-claude:pool:alt').style.width).toBe(`${(1 / 21) * 100}%`);
    expect(within(card).getByText('2 accounts pooled', { exact: false })).toBeTruthy();
  });

  it('hatches only the segment the soonest reset gives back', () => {
    show();
    const card = screen.getByTestId('limit-card-session');
    expect(within(within(card).getByTestId('pool-segment-claude:pool:alt')).queryByTestId('pool-hatch')).toBeTruthy();
    expect(within(within(card).getByTestId('pool-segment-claude:native')).queryByTestId('pool-hatch')).toBeNull();
  });

  it('opens the account popover on hover and hides it 220 ms after leaving', async () => {
    show();
    const segment = within(screen.getByTestId('limit-card-session')).getByTestId('pool-segment-claude:pool:alt');
    fireEvent.mouseEnter(segment);
    const popover = screen.getByTestId('segment-popover');
    // Claude Pro has a published weight, so no inferred note.
    expect(popover.textContent).toContain('PlanPro');
    expect(popover.textContent).not.toContain('inferred');
    expect(within(popover).getByText('CLIProxy pool')).toBeTruthy();
    fireEvent.mouseLeave(segment);
    await act(async () => { await vi.advanceTimersByTimeAsync(219); });
    expect(screen.queryByTestId('segment-popover')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.queryByTestId('segment-popover')).toBeNull();
  });

  it('renders a dashed $0 cap segment for credits with a zero limit', () => {
    const credits = { title: 'Usage credits', enabled: true, currency: 'USD', used: 0, limit: 0, balance: null, unlimited: false, percent: 0 };
    show(snapshot([provider('claude', [account({ key: 'claude:native', plan: 'Pro', credits, windows: [win({ id: 'session', usedPercent: 5 })] })])]));
    expect(screen.getByTestId('credits-zero-cap-claude:native').textContent).toBe('$0 cap');
  });

  it('links the issues that used the window', async () => {
    windowIssues = [{ issueId: 'PAN-1', kind: 'issue', cost: 2.5, tokens: 1000 }, { issueId: 'CONVERSATIONS', kind: 'bucket', cost: 1, tokens: 10 }];
    show();
    const usedBy = await vi.waitFor(() => within(screen.getByTestId('limit-card-session')).getByTestId('limit-used-by'));
    const call = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/api/usage/window-issues'))![0] as string;
    expect(call).toContain('accountKeys=claude%3Anative%2Cclaude%3Apool');
    fireEvent.click(within(usedBy).getByRole('button', { name: 'PAN-1' }));
    expect(window.location.pathname).toBe('/issues/PAN-1');
    expect(within(usedBy).getByText('Conversations')).toBeTruthy();
  });

  it('refreshes limits on open at most once per 5 minutes', async () => {
    const first = show();
    expect(refreshCalls()).toBe(1);
    first.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
    const second = show();
    expect(refreshCalls()).toBe(1);
    second.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60_000); });
    show();
    expect(refreshCalls()).toBe(2);
  });

  it('shows a notice for a provider that is not set up', () => {
    show(snapshot([provider('codex', [account({ key: 'codex:native', status: 'not_configured' })])]));
    expect(screen.getByRole('status').textContent).toContain('Codex: not set up, nothing to read.');
  });
});

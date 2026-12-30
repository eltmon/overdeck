import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { useIssueNarrative } from './StatusNarrative';

/** What the band shows of `state`; undefined is an issue whose state is not known yet. */
function narrative(state?: Record<string, unknown>, { issueId = 'PAN-1', workRunning = false, asked = false } = {}) {
  useDashboardStore.setState({
    issuesRaw: [], derivedIssueStateByIssueId: state ? { 'PAN-1': { issueId: 'PAN-1', ...state } } : {},
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { result, unmount } = renderHook(() => useIssueNarrative(issueId, workRunning, asked), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  const words = result.current;
  unmount();
  return words;
}

describe('useIssueNarrative', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => Response.json({}))); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('says what holds a merged issue and whether it needs you, without a read of its history (PAN-7452)', () => {
    const held = { status: 'held', reason: 'no merged pull request finishes it', details: '#7 merged without closing it.' };
    const words = { headline: 'Merged', next: '#7 merged without closing it. Overdeck looks again by itself.' };
    expect(narrative({ state: 'merged', closeOut: { ...held, needsYou: true } })).toEqual({ ...words, needsYou: true });
    expect(narrative({ state: 'merged', closeOut: held })).toEqual({ ...words, needsYou: false });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.endsWith('/activity'))).toEqual([]);
  });

  it('does not say nothing needs you while an agent has a question (#5661, PAN-8089)', () => {
    expect(narrative({ state: 'working' }, { workRunning: true }).next).toBe('Nothing needs you.');
    expect(narrative({ state: 'working' }, { workRunning: true, asked: true })).toMatchObject({ headline: 'The agent has a question', next: 'Work waits until you answer.' });
  });

  it('knows an issue id typed in lower case (PAN-7434)', () => {
    expect(narrative({ state: 'ready' }, { issueId: 'pan-1' }).headline).toBe('Ready to merge');
  });

  it('has no headline while the state is unknown, except when an agent works', () => {
    expect(narrative().headline).toBe('');
    expect(narrative(undefined, { workRunning: true }).headline).toBe('An agent writes the code');
  });
});

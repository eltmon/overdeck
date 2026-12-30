/** PAN-8028: a list and a page say the same of who works on an issue. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { DerivedIssueState } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import { useIssueStanding } from '../CommandDeck/useIssueStanding';
import { useStandingOf, useWordsOf } from './useWordsOf';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const at = new Date(NOW - 60_000).toISOString();
const CONVERSATION = {
  id: 7, name: 'fix-login', title: 'Fix login', status: 'active', sessionAlive: true, isWorking: true, issueId: 'PAN-1', createdAt: at, lastActivityAt: at,
  workedIssues: [{ issueId: 'PAN-1', at, by: 'commit' }],
};

function read(derived: Record<string, Partial<DerivedIssueState>>, { bootstrapComplete = true, conversations = [CONVERSATION] as unknown[] } = {}) {
  useDashboardStore.setState({
    bootstrapComplete, agentsById: {}, backendPanesById: {}, issuesRaw: [],
    derivedIssueStateByIssueId: Object.fromEntries(Object.entries(derived).map(([issueId, state]) => [issueId, { issueId, ...state }])),
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['conversations'], conversations);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => ({ wordsOf: useWordsOf(), standingOf: useStandingOf(), standing: useIssueStanding('PAN-1') }), { wrapper }).result.current;
}

describe('useWordsOf (PAN-8028)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('names the conversation that builds it, as useIssueStanding does', () => {
    const { wordsOf, standingOf, standing } = read({ 'PAN-1': { state: 'working' }, 'PAN-2': { state: 'working' } });
    expect(standing?.text).toBe('Building: Fix login');
    expect(standingOf('pan-1')).toEqual(standing);
    expect(wordsOf('PAN-1')).toMatchObject({ text: 'Building: Fix login', headline: 'A conversation builds it' });
    expect(wordsOf('PAN-2').text).toBe('Building');
  });

  it('takes the state of another list while the store has none', () => {
    const { wordsOf } = read({}, { conversations: [] });
    expect(wordsOf('PAN-3', 'in-review').text).toBe('In review');
    expect(wordsOf('PAN-3').text).toBe('Not started');
  });

  it('names nobody before the first snapshot, because the issue may be in review', () => {
    const { standing, standingOf } = read({}, { bootstrapComplete: false });
    expect(standing).toBeNull();
    expect(standingOf('PAN-1')).toBeNull();
  });
});

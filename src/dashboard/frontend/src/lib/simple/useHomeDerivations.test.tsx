/**
 * PAN-6033 WI-1 — useHomeDerivations returns the buckets SimpleHomePage
 * computed, and leaves a Needs-you-covered issue out of `working`.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { useDashboardStore } from '../store';
import type { BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../../types';
import type { NeedsYouItem } from '../selectors/needsYou';

const needsItems = vi.hoisted(() => ({ current: [] as NeedsYouItem[] }));
vi.mock('../selectors/needsYou', () => ({ useNeedsYouItems: () => needsItems.current }));

import { useHomeDerivations } from './useHomeDerivations';

function issue(identifier: string, over: Partial<Issue> = {}): Issue {
  return {
    id: identifier,
    identifier,
    title: `Title ${identifier}`,
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: `https://github.com/eltmon/overdeck/issues/${identifier}`,
    state: 'in_progress',
    ...over,
  } as Issue;
}

const derived = (issueId: string, state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}): DerivedIssueState => ({
  issueId,
  state,
  ...over,
});

const OPEN_PR = { url: 'https://example.com/pr/2', number: 2, reviewState: 'approved', checks: 'green' as const, mergeable: true };

function seed() {
  const agents: Record<string, AgentSnapshot> = {
    'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work' },
  };
  const panes: BackendPane[] = [
    { id: 'pane-work', issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'claude-opus-5', state: 'working' },
  ];
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: [issue('PAN-1'), issue('PAN-2', { state: 'in_review' }), issue('PAN-3', { state: 'planned' })],
    agentsById: agents,
    derivedIssueStateByIssueId: {
      'PAN-1': derived('PAN-1', 'working'),
      'PAN-2': derived('PAN-2', 'ready', { pr: OPEN_PR }),
      'PAN-3': derived('PAN-3', 'planned'),
    },
    backendPanesById: Object.fromEntries(panes.map((p) => [p.id, p])),
  } as never);
}

/** The project list and the conversations name who builds an issue (PAN-8028). */
function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['command-deck-projects'], []);
  client.setQueryData(['conversations'], []);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const ids = (list: { issue: { identifier: string } }[]) => list.map((d) => d.issue.identifier);

describe('useHomeDerivations', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    needsItems.current = [];
    seed();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE } as never);
  });

  it('buckets a working, a ready-to-merge and a planned-awaiting-work issue', () => {
    const { result } = renderHook(() => useHomeDerivations(), { wrapper });
    expect(ids(result.current.buckets.working)).toEqual(['PAN-1']);
    expect(ids(result.current.working)).toEqual(['PAN-1']);
    expect(ids(result.current.buckets.ready)).toEqual(['PAN-2']);
    expect(ids(result.current.secondary.readyToStart)).toEqual(['PAN-3']);
    expect(result.current.byIdentifier.get('pan-2')?.issue.identifier).toBe('PAN-2');
    expect(result.current.cards).toEqual([]);
    expect(result.current.derivations.map((d) => d.display.title)).toEqual(['Building', 'Approved, waits for the merge', 'Planned, not started']);
  });

  it('leaves a working issue covered by a Needs-you item out of working', () => {
    needsItems.current = [
      { key: 'issue:PAN-1', kind: 'issue', title: 'PAN-1', ask: 'Approve the plan', open: () => {}, issueId: 'PAN-1' } as NeedsYouItem,
    ];
    const { result } = renderHook(() => useHomeDerivations(), { wrapper });
    expect(ids(result.current.buckets.working)).toEqual(['PAN-1']);
    expect(result.current.covered.has('PAN-1')).toBe(true);
    expect(ids(result.current.working)).toEqual([]);
    expect(result.current.cards).toHaveLength(1);
    expect(result.current.cards[0].derivation?.issue.identifier).toBe('PAN-1');
  });
});

import type { DerivedIssueState, SessionNode } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation } from '../components/CommandDeck/conversation-types';
import type { Issue } from '../types';
import { issueListFacts, useIssueListFacts } from './issueListFacts';
import { useDashboardStore } from './store';

const NOW = Date.parse('2026-12-26T17:00:00.000Z');
const session = (extra: Partial<SessionNode> = {}) => ({ sessionId: 's1', type: 'work', presence: 'idle', status: 'running', ...extra }) as SessionNode;
const derived = (extra: Partial<DerivedIssueState>) => ({ issueId: 'PAN-1', ...extra }) as DerivedIssueState;
const factsOf = (state?: DerivedIssueState, sessions: SessionNode[] = [], issue?: Issue, building?: boolean) =>
  issueListFacts({ issueId: 'PAN-1', sessions }, state, issue, (node) => (node.presence === 'active' ? 'live' : 'quiet'), NOW, building);

describe('issueListFacts (PAN-7480 D-7)', () => {
  it.each([
    ['backlog', undefined, 'open', false],
    ['working', undefined, 'open', false],
    ['ready', undefined, 'open', false],
    ['closed', undefined, 'merged', false],
    ['merged', undefined, 'merged', false],
    ['merged', { status: 'not-live' }, 'merged', false],
    ['merged', { status: 'scheduled', closesAt: '2026-12-26T17:44:00.000Z' }, 'merged', false],
    ['merged', { status: 'held', reason: 'a check runs' }, 'merged', false],
    // Someone has to act, so the row stays with the open ones.
    ['merged', { status: 'held', reason: 'unmerged commits', needsYou: true }, 'open', true],
    ['merged', { status: 'manual', details: 'Not a GitHub issue.' }, 'open', false],
  ] as const)('%s with close-out %o is %s, needs you: %s', (state, closeOut, group, needsYou) => {
    expect(factsOf(derived({ state, ...(closeOut ? { closeOut } : {}) } as Partial<DerivedIssueState>))).toEqual({ group, needsYou, working: false });
  });

  it('an issue nothing is known about is open', () => {
    expect(factsOf()).toEqual({ group: 'open', needsYou: false, working: false });
  });

  it('an issue whose branch landed before its tracker caught up is merged', () => {
    const limbo = { pipelineMembership: { available: true, bucket: 'post_merge_limbo' } } as unknown as Issue;
    expect(factsOf(undefined, [], limbo).group).toBe('merged');
  });

  it('needs you by its attention or by a session that asks, also when it is merged', () => {
    expect(factsOf(derived({ state: 'working', attention: 'needs-you' }))).toMatchObject({ needsYou: true });
    expect(factsOf(derived({ state: 'merged' }), [session({ awaitingInput: true })])).toMatchObject({ group: 'open', needsYou: true });
  });

  it('works when one session reads as live', () => {
    expect(factsOf(derived({ state: 'working' }), [session(), session({ presence: 'active' })])).toMatchObject({ working: true });
    expect(factsOf(derived({ state: 'working' }), [session()])).toMatchObject({ working: false });
  });

  it('works while a conversation builds it, but not when it is merged (PAN-7562)', () => {
    expect(factsOf(derived({ state: 'working' }), [], undefined, true)).toMatchObject({ working: true });
    expect(factsOf(derived({ state: 'merged' }), [], undefined, true)).toEqual({ group: 'merged', needsYou: false, working: false });
  });
});

describe('useIssueListFacts', () => {
  const page = (conversations: Array<Partial<Conversation>> = []) => {
    const client = new QueryClient();
    client.setQueryData(['conversations'], conversations);
    return { client, wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) };
  };
  afterEach(() => { useDashboardStore.setState({ agentRuntimeById: {}, derivedIssueStateByIssueId: {} }); });

  it('reads the words of PAN-7454 from the store, and renders again only when a fact changes', () => {
    const features = [{ issueId: 'PAN-1', sessions: [session()] }, { issueId: 'PAN-2', sessions: [] }];
    let renders = 0;
    const { result } = renderHook(() => { renders += 1; return useIssueListFacts(features); }, { wrapper: page().wrapper });
    expect(result.current.map((fact) => fact.working)).toEqual([false, false]);

    const runtime = (activity: string) => ({ agentRuntimeById: { s1: { activity } } }) as unknown as Parameters<typeof useDashboardStore.setState>[0];
    act(() => useDashboardStore.setState(runtime('working')));
    expect(result.current.map((fact) => fact.working)).toEqual([true, false]);
    const before = renders;
    act(() => useDashboardStore.setState(runtime('thinking')));
    act(() => useDashboardStore.setState({ issuesRaw: [] }));
    expect(renders).toBe(before);
  });

  it('counts an issue that a conversation builds, not one it left, and renders again only when that changed (PAN-7562)', async () => {
    const row = (first: string, second: string, extra: Partial<Conversation> = {}): Partial<Conversation> => ({
      id: 41, name: 'c', status: 'active', sessionAlive: true, isWorking: true,
      workedIssues: [{ issueId: first, at: '2026-12-26T16:00:00.000Z', by: 'commits' }, { issueId: second, at: '2026-12-26T12:00:00.000Z', by: 'commits' }], ...extra,
    });
    const { client, wrapper } = page([row('PAN-1', 'PAN-2')]);
    const features = [{ issueId: 'PAN-1' }, { issueId: 'PAN-2' }];
    let renders = 0;
    const { result } = renderHook(() => { renders += 1; return useIssueListFacts(features); }, { wrapper });
    const working = () => result.current.map((fact) => fact.working);
    const answer = (next: Partial<Conversation>) => act(async () => {
      client.setQueryData(['conversations'], [next]);
      // React Query tells its readers in the next task.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(working()).toEqual([true, false]);
    const before = renders;
    await answer(row('PAN-1', 'PAN-2', { title: 'Another title' }));
    expect(renders).toBe(before);
    await answer(row('PAN-2', 'PAN-1'));
    expect(working()).toEqual([false, true]);
    await answer(row('PAN-2', 'PAN-1', { isWorking: false }));
    expect(working()).toEqual([false, false]);
  });
});

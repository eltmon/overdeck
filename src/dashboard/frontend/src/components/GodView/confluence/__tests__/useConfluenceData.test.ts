import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import type { AgentSnapshot, BackendPane, DomainEvent, FeedRow, FeedStage } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../../lib/store';
import { CLOSE_OUT_PAUSE_REASON, orbIdleMinutes } from '../model';
import {
  countMergesToday,
  useConfluenceData,
  useConfluenceMeta,
  useConfluenceOrbs,
  useHookStream,
} from '../useConfluenceData';

const NOW = new Date('2026-08-02T12:00:00.000Z');

function agent(overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, 'id' | 'issueId'>): AgentSnapshot {
  return {
    status: 'running',
    role: 'work',
    model: 'gpt-5.6-sol',
    startedAt: NOW.toISOString(),
    lastActivity: NOW.toISOString(),
    ...overrides,
  } as AgentSnapshot;
}

function event(type: DomainEvent['type'], payload: Record<string, unknown>, sequence: number): DomainEvent {
  return {
    type,
    sequence,
    timestamp: NOW.toISOString(),
    payload,
  } as DomainEvent;
}

function wrapper(client: QueryClient) {
  return function TestWrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

function queryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

const PARKED_EMPTY = { rows: [], summary: { total: 0, byOrbit: {}, primaryByIssue: {} } };
let parkedPayload = PARKED_EMPTY;

function pane(agentId: string, state: BackendPane['state'] = 'working'): BackendPane {
  return { id: `w1:${agentId}`, agentId, role: 'work', harness: 'claude-code', model: 'unknown', state };
}

// The river only admits agents the terminal backend hosts (PAN-3540). The
// fixtures below predate that gate, so by default every agent row gets a live
// pane; the liveness tests switch this off and supply their own panes.
let hostEveryAgent = true;
let stopHostingAgents: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  parkedPayload = PARKED_EMPTY;
  // The test-setup fetch guard fails unexpected requests; answer /api/parked
  // with the controllable fixture and keep everything else forbidden.
  globalThis.fetch = vi.fn(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/api/parked')) {
      return new Response(JSON.stringify(parkedPayload), { status: 200 });
    }
    throw new Error(`Unexpected network request: ${url}`);
  }) as unknown as typeof fetch;
  useDashboardStore.setState({
    sequence: 0,
    agentsById: {},
    agentRuntimeById: {},
    backendPanesById: {},
    issuesRaw: [],
    derivedIssueStateByIssueId: {},
    recentActivity: [],
    activityFeedByKey: {},
  });
  hostEveryAgent = true;
  stopHostingAgents = useDashboardStore.subscribe((state, previous) => {
    if (!hostEveryAgent || state.agentsById === previous.agentsById) return;
    useDashboardStore.setState({
      backendPanesById: Object.fromEntries(Object.keys(state.agentsById).map((id) => [`w1:${id}`, pane(id)])),
    });
  });
});

afterEach(() => {
  stopHostingAgents();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('useConfluenceOrbs', () => {
  it('classifies live issues, maps stages and glyphs, carries health, and preserves orb identity', async () => {
    const staleAt = new Date(NOW.getTime() - 31 * 60_000).toISOString();
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': agent({
          id: 'agent-pan-1',
          issueId: 'PAN-1',
          role: 'plan',
          lastActivity: staleAt,
          model: 'claude-opus-5',
        }),
        'agent-pan-2': agent({
          id: 'agent-pan-2',
          issueId: 'PAN-2',
          paused: true,
          pausedReason: 'yield: freeing a slot',
        }),
        'agent-pan-3': agent({ id: 'agent-pan-3', issueId: 'PAN-3' }),
        'agent-pan-4-test': agent({
          id: 'agent-pan-4-test',
          issueId: 'PAN-4',
          role: 'test',
          model: 'claude-sonnet-5',
        }),
      },
      issuesRaw: [
        { id: 'PAN-1', identifier: 'PAN-1', title: 'Planning', labels: [] },
        { id: 'PAN-2', identifier: 'PAN-2', title: 'Yielded', labels: [] },
        { id: 'PAN-3', identifier: 'PAN-3', title: 'Wreck', labels: [] },
        { id: 'PAN-4', identifier: 'PAN-4', title: 'Testing', labels: [] },
      ],
      derivedIssueStateByIssueId: {
        'PAN-3': { issueId: 'PAN-3', state: 'working', attention: 'stuck' },
        'PAN-4': { issueId: 'PAN-4', state: 'in-review' },
      },
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4']], {
      workspaces: { 'PAN-4': { stackHealth: { healthy: false } } },
    });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-1')).toMatchObject({
      state: 'stale',
      stage: 'PLAN',
      glyph: 'O',
    });
    expect(result.current.find((orb) => orb.id === 'PAN-2')).toMatchObject({
      state: 'shelf',
      stage: 'WORK',
      yieldReason: 'yield: freeing a slot',
    });
    expect(result.current.find((orb) => orb.id === 'PAN-3')).toMatchObject({ state: 'failed' });
    expect(result.current.find((orb) => orb.id === 'PAN-4')).toMatchObject({
      state: 'active',
      stage: 'TEST',
      glyph: 'S',
      broken: true,
    });

    const original = result.current.find((orb) => orb.id === 'PAN-4');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    act(() => useDashboardStore.setState((state) => ({
      agentsById: { ...state.agentsById },
      sequence: state.sequence + 1,
    })));
    expect(result.current.find((orb) => orb.id === 'PAN-4')).toBe(original);
  });

  it('maps a merge-ready issue into MERGE and exposes the primary agent harness', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-5': agent({
          id: 'agent-pan-5',
          issueId: 'PAN-5',
          role: 'work',
          runtime: 'claude-code',
        }),
      },
      issuesRaw: [{ id: 'PAN-5', identifier: 'PAN-5', title: 'Ready', labels: [] }],
      derivedIssueStateByIssueId: {
        'PAN-5': { issueId: 'PAN-5', state: 'ready' },
      },
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-5']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current[0]).toMatchObject({
      stage: 'MERGE',
      role: 'ship',
      issueState: 'ready',
      harness: 'claude-code',
    });
  });

  it('lets a live agent outvote its own stopped-and-paused specialists', () => {
    // PAN-3841's real shape: eight review specialists stopped and paused by an
    // operator, one work agent still running. Nothing clears `paused` on a dead
    // row, so the issue rendered "yielded" on the shelf while that agent worked.
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-6': agent({ id: 'agent-pan-6', issueId: 'PAN-6', role: 'work' }),
        'agent-pan-6-review-security': agent({
          id: 'agent-pan-6-review-security',
          issueId: 'PAN-6',
          role: 'review',
          status: 'stopped',
          paused: true,
          pausedReason: 'Operator requested stop of these agents for independent code review',
        }),
      },
      issuesRaw: [{ id: 'PAN-6', identifier: 'PAN-6', title: 'Working', labels: [] }],
      derivedIssueStateByIssueId: {},
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-6']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-6')).toMatchObject({
      state: 'active',
      yieldReason: null,
      yieldedByScheduler: false,
    });
  });

  it('keeps a wholly stopped, paused issue on the shelf', () => {
    // The other half of the same rule: with no live agent, the stopped rows are
    // the only evidence there is, and an operator-parked issue belongs shelved.
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-7': agent({
          id: 'agent-pan-7',
          issueId: 'PAN-7',
          status: 'stopped',
          paused: true,
          pausedReason: 'Operator paused the slot',
        }),
      },
      issuesRaw: [{ id: 'PAN-7', identifier: 'PAN-7', title: 'Parked', labels: [] }],
      derivedIssueStateByIssueId: {},
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-7']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-7')).toMatchObject({
      state: 'shelf',
      yieldReason: 'Operator paused the slot',
    });
  });

  it('groups four review specialists and the review parent into a five-member convoy', () => {
    const reviewAgents = [
      'agent-min-839-review-security',
      'agent-min-839-review-correctness',
      'agent-min-839-review-performance',
      'agent-min-839-review-requirements',
      'agent-min-839-review',
    ].map((id) => agent({ id, issueId: 'MIN-839', role: 'review' }));
    useDashboardStore.setState({
      agentsById: Object.fromEntries(reviewAgents.map((item) => [item.id, item])),
      issuesRaw: [{ id: 'MIN-839', identifier: 'MIN-839', title: 'Review convoy', labels: [] }],
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['MIN-839']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    const orb = result.current[0];

    expect(orb?.stage).toBe('REVIEW');
    expect(orb?.convoy).toHaveLength(5);
    expect(orb?.convoy?.map((member) => member.role)).toEqual([
      'security',
      'correctness',
      'performance',
      'requirements',
      'synthesis',
    ]);
  });

  it('caps the shelf at eight orbs, longest-idle first', () => {
    const agentsById: Record<string, AgentSnapshot> = {};
    const issuesRaw: { id: string; identifier: string; title: string; labels: string[] }[] = [];
    for (let index = 0; index < 10; index++) {
      const issueId = `PAN-20${index}`;
      const minutesAgo = (index + 1) * 10;
      agentsById[`agent-${issueId}`] = agent({
        id: `agent-${issueId}`,
        issueId,
        status: 'stopped',
        paused: true,
        pausedReason: `hold ${index}`,
        lastActivity: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
      });
      issuesRaw.push({ id: issueId, identifier: issueId, title: `Shelf ${index}`, labels: [] });
    }
    useDashboardStore.setState({ agentsById, issuesRaw });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', issuesRaw.map((issue) => issue.id)], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    const shelfIds = () => result.current.filter((orb) => orb.state === 'shelf').map((orb) => orb.id);
    expect(shelfIds()).toHaveLength(8);
    expect(shelfIds()).not.toContain('PAN-200');
    expect(shelfIds()).not.toContain('PAN-201');

    // PAN-200 (the freshest, 10m) becomes the oldest at 200m; the cap still
    // holds at 8, and PAN-200 now displaces PAN-202 (the next freshest).
    act(() => useDashboardStore.setState((state) => ({
      agentsById: {
        ...state.agentsById,
        'agent-PAN-200': agent({
          id: 'agent-PAN-200',
          issueId: 'PAN-200',
          status: 'stopped',
          paused: true,
          pausedReason: 'hold 0',
          lastActivity: new Date(NOW.getTime() - 200 * 60_000).toISOString(),
        }),
      },
    })));

    expect(shelfIds()).toHaveLength(8);
    expect(shelfIds()).toContain('PAN-200');
    expect(shelfIds()).not.toContain('PAN-201');
    expect(shelfIds()).not.toContain('PAN-202');
  });

  it('lets a merged issue with close-out-paused agents flow to MERGE (PAN-4523 D6/D7)', () => {
    const twoHoursAgo = new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString();
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-11': agent({
          id: 'agent-pan-11',
          issueId: 'PAN-11',
          status: 'stopped',
          paused: true,
          pausedReason: CLOSE_OUT_PAUSE_REASON,
          lastActivity: twoHoursAgo,
        }),
        'planning-pan-11': agent({
          id: 'planning-pan-11',
          issueId: 'PAN-11',
          role: 'plan',
          status: 'stopped',
          paused: true,
          pausedReason: CLOSE_OUT_PAUSE_REASON,
          lastActivity: twoHoursAgo,
        }),
      },
      issuesRaw: [{ id: 'PAN-11', identifier: 'PAN-11', title: 'Merged', labels: [] }],
      derivedIssueStateByIssueId: {
        'PAN-11': { issueId: 'PAN-11', state: 'merged' },
      },
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-11']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-11')).toMatchObject({
      stage: 'MERGE',
      state: 'active',
    });
  });

  it('still shelves a merged issue carrying a non-close-out operator hold', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-16': agent({
          id: 'agent-pan-16',
          issueId: 'PAN-16',
          status: 'stopped',
          paused: true,
          pausedReason: 'operator hold',
          lastActivity: new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString(),
        }),
      },
      issuesRaw: [{ id: 'PAN-16', identifier: 'PAN-16', title: 'Merged but held', labels: [] }],
      derivedIssueStateByIssueId: {
        'PAN-16': { issueId: 'PAN-16', state: 'merged' },
      },
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-16']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-16')).toMatchObject({ state: 'shelf' });
  });
});

describe('orb stage counts only live agents (PAN-4523)', () => {
  it('does not report PLAN when the plan agent has stopped and a work agent is live', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-110-plan': agent({ id: 'agent-pan-110-plan', issueId: 'PAN-110', role: 'plan', status: 'stopped' }),
        'agent-pan-110-work': agent({ id: 'agent-pan-110-work', issueId: 'PAN-110', role: 'work' }),
      },
      issuesRaw: [{ id: 'PAN-110', identifier: 'PAN-110', title: 'Plan stopped', labels: [] }],
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-110']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-110')).toMatchObject({ stage: 'WORK' });
  });

  it('does not report REVIEW when the review agent has stopped and a work agent is live', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-111-review': agent({ id: 'agent-pan-111-review', issueId: 'PAN-111', role: 'review', status: 'stopped' }),
        'agent-pan-111-work': agent({ id: 'agent-pan-111-work', issueId: 'PAN-111', role: 'work' }),
      },
      issuesRaw: [{ id: 'PAN-111', identifier: 'PAN-111', title: 'Review stopped', labels: [] }],
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-111']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-111')).toMatchObject({ stage: 'WORK' });
  });

  it('does not report TEST when the test agent has stopped on an in-review issue', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-112-test': agent({ id: 'agent-pan-112-test', issueId: 'PAN-112', role: 'test', status: 'stopped' }),
        'agent-pan-112-work': agent({ id: 'agent-pan-112-work', issueId: 'PAN-112', role: 'work' }),
      },
      issuesRaw: [{ id: 'PAN-112', identifier: 'PAN-112', title: 'Test stopped', labels: [] }],
      derivedIssueStateByIssueId: {
        'PAN-112': { issueId: 'PAN-112', state: 'in-review' },
      },
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-112']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-112')).toMatchObject({ stage: 'REVIEW' });
  });

  it('still reports PLAN when the plan agent is live (regression)', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-113-plan': agent({ id: 'agent-pan-113-plan', issueId: 'PAN-113', role: 'plan' }),
      },
      issuesRaw: [{ id: 'PAN-113', identifier: 'PAN-113', title: 'Planning live', labels: [] }],
    });

    const client = queryClient();
    client.setQueryData(['workspace-stack-health', ['PAN-113']], { workspaces: {} });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });

    expect(result.current.find((orb) => orb.id === 'PAN-113')).toMatchObject({ stage: 'PLAN' });
  });
});

describe('useHookStream', () => {
  it('keeps the 60 second event window, preserves hook names, and decays family rates', async () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': agent({ id: 'agent-pan-1', issueId: 'PAN-1' }),
      },
    });
    const { result } = renderHook(() => useHookStream());

    act(() => {
      useDashboardStore.getState().applyEvents([
        event('agent.activity_changed', {
          agentId: 'agent-pan-1',
          activity: 'working',
          currentTool: 'Read',
          hookName: 'PreToolUse',
        }, 1),
        event('agent.hook_fired', {
          agentId: 'agent-pan-1',
          hookName: 'PostToolUseFailure',
          tool: 'Bash',
        }, 2),
      ]);
    });

    expect(result.current.entries).toMatchObject([
      { source: 'hook', agentId: 'agent-pan-1', issueId: 'PAN-1', tool: 'Read', hookName: 'PreToolUse', family: 'tool_read' },
      { sequence: 2, source: 'hook', agentId: 'agent-pan-1', issueId: 'PAN-1', tool: 'Bash', hookName: 'PostToolUseFailure', family: 'tool_exec' },
    ]);
    expect(result.current.eventsPerMin).toBe(2);
    expect(result.current.eventsPerSec).toBe(2);
    expect(result.current.specRates.tool_read).toBeCloseTo(0.13);
    expect(result.current.specRates.tool_exec).toBeCloseTo(0.13);

    await act(() => vi.advanceTimersByTimeAsync(1_600));
    expect(result.current.specRates.tool_read).toBeCloseTo(0.065);
    expect(result.current.specRates.tool_exec).toBeCloseTo(0.065);
    expect(result.current.eventsPerSec).toBe(0);

    await act(() => vi.advanceTimersByTimeAsync(60_800));
    expect(result.current.eventsPerMin).toBe(0);
    expect(result.current.entries).toEqual([]);
  });

  it('maps non-Claude activity changes to lifecycle-only choreography beats', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': agent({
          id: 'agent-pan-1',
          issueId: 'PAN-1',
          runtime: 'codex',
        }),
      },
    });
    const { result } = renderHook(() => useHookStream());

    act(() => {
      useDashboardStore.getState().applyEvents([
        event('agent.activity_changed', {
          agentId: 'agent-pan-1',
          activity: 'working',
          currentTool: 'Bash',
        }, 1),
        event('agent.activity_changed', {
          agentId: 'agent-pan-1',
          activity: 'idle',
        }, 2),
        event('agent.activity_changed', {
          agentId: 'agent-pan-1',
          activity: 'stopped',
        }, 3),
      ]);
    });

    expect(result.current.entries).toMatchObject([
      // A tool-carrying beat without a hookName IS the PostToolUse heartbeat —
      // it must light the named hook channels, not an unnamed lifecycle bucket.
      { sequence: 1, source: 'hook', issueId: 'PAN-1', tool: 'Bash', hookName: 'PostToolUse', family: 'tool_exec' },
      { sequence: 2, source: 'lifecycle', issueId: 'PAN-1', tool: 'idle', hookName: 'Lifecycle', family: 'lifecycle' },
      { sequence: 3, source: 'lifecycle', issueId: 'PAN-1', tool: 'stopped', hookName: 'Lifecycle', family: 'lifecycle' },
    ]);
  });

  it('resolves the first hook event against an agent created in the same batch', () => {
    const { result } = renderHook(() => useHookStream());
    const created = agent({ id: 'agent-pan-1', issueId: 'PAN-1' });

    act(() => {
      useDashboardStore.getState().applyEvents([
        event('agent.created', {
          agentId: created.id,
          issueId: created.issueId,
          agent: created,
        }, 1),
        event('agent.activity_changed', {
          agentId: created.id,
          activity: 'working',
          currentTool: 'Read',
          hookName: 'PreToolUse',
        }, 2),
      ]);
    });

    expect(result.current.entries).toMatchObject([
      { agentId: created.id, issueId: created.issueId, hookName: 'PreToolUse' },
    ]);
  });

  it('maps thinking, waiting, compaction, and cost events into orb micro-state', () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-1': agent({ id: 'agent-pan-1', issueId: 'PAN-1' }),
      },
    });
    const { result } = renderHook(() => useHookStream());

    act(() => {
      useDashboardStore.getState().applyEvents([
        event('agent.thinking_started', { agentId: 'agent-pan-1', lastToolAt: NOW.toISOString() }, 1),
        event('agent.waiting_started', { agentId: 'agent-pan-1', reason: 'tool_permission' }, 2),
        event('agent.context_saturation_changed', {
          agentId: 'agent-pan-1',
          contextSaturatedAt: NOW.toISOString(),
        }, 3),
        event('cost.event_recorded', {
          agentId: 'agent-pan-1',
          issueId: 'PAN-1',
          cost: 0.25,
          inputTokens: 100,
          outputTokens: 25,
        }, 4),
      ]);
    });

    expect(result.current.microStatesByAgentId['agent-pan-1']).toMatchObject({
      thinkUntil: NOW.getTime() + 30 * 60_000,
      waitUntil: NOW.getTime() + 30 * 60_000,
      compactT: 0.9,
      spend: 0.25,
    });
    expect(result.current.costEvents).toMatchObject([{ agentId: 'agent-pan-1', issueId: 'PAN-1', cost: 0.25 }]);
  });
});

describe('useConfluenceData metadata fallback', () => {
  it('returns unavailable cost values without throwing when their sources are absent', () => {
    const client = queryClient();
    client.setQueryData(['agents-fleet-cost-summary'], {});
    client.setQueryData(['conversations', 'local'], []);
    const { result } = renderHook(() => useConfluenceData(), { wrapper: wrapper(client) });

    expect(result.current.meta.tokensToday).toBeNull();
    expect(result.current.meta.costPerMin).toBeNull();
    expect(result.current.meta.conversations).toBe(0);
  });
});

describe('ages are computed at read time (PAN-5131 FR-3)', () => {
  function quietAgent() {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-40': agent({
          id: 'agent-pan-40',
          issueId: 'PAN-40',
          lastActivity: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
        }),
      },
      issuesRaw: [{ id: 'PAN-40', identifier: 'PAN-40', title: 'Quiet work', labels: [], state: 'open' }],
    });
  }

  it('flips a quiet orb to stale when the clock passes 30 idle minutes with no store change', async () => {
    quietAgent();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(queryClient()) });
    // Settle the mount-time fetches first, so only the clock tick can recompute the cast below.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.find((orb) => orb.id === 'PAN-40')?.state).toBe('active');

    await act(async () => { await vi.advanceTimersByTimeAsync(21 * 60_000); });

    expect(result.current.find((orb) => orb.id === 'PAN-40')?.state).toBe('stale');
  });

  it('grows meta.oldestIdle with the clock with no store change', async () => {
    quietAgent();
    const client = queryClient();
    client.setQueryData(['agents-fleet-cost-summary'], {});
    client.setQueryData(['conversations', 'local'], []);
    const { result } = renderHook(() => useConfluenceData(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const before = result.current.meta.oldestIdle;
    expect(before).toBeCloseTo(10, 1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });

    expect(result.current.meta.oldestIdle).toBeCloseTo(before + 5, 1);
  });

  it('re-reads the clock in useConfluenceMeta when its cast and hook stream do not change', async () => {
    quietAgent();
    const client = queryClient();
    client.setQueryData(['agents-fleet-cost-summary'], {});
    client.setQueryData(['conversations', 'local'], []);
    const cast = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    const stream = renderHook(() => useHookStream());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const orbs = cast.result.current;
    const hookStream = stream.result.current;
    const { result } = renderHook(() => useConfluenceMeta(orbs, hookStream), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const before = result.current.oldestIdle;
    expect(before).toBeCloseTo(10, 1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });

    expect(result.current.oldestIdle).toBeCloseTo(before + 5, 1);
  });
});

describe('merges today (PAN-6732)', () => {
  const midnight = Date.parse('2026-08-02T00:00:00.000Z');
  const row = (issueId: string, trail: Array<[FeedStage, string]>): FeedRow => ({
    kind: 'issue', key: `issue:${issueId}`, issueId, projectKey: null, title: null, stage: trail[trail.length - 1]![0], summary: '', at: trail[trail.length - 1]![1],
    trail: trail.map(([stage, at]) => ({ stage, at })), needsYou: false, prNumber: null, retry: null, link: null,
  });

  it('counts each issue merged since midnight, also when it was closed afterwards', () => {
    expect(countMergesToday([
      row('PAN-1', [['merged', '2026-08-02T09:00:00.000Z']]),
      row('PAN-2', [['merged', '2026-08-02T10:00:00.000Z'], ['closed', '2026-08-02T11:00:00.000Z']]),
      row('PAN-3', [['merged', '2026-08-01T23:00:00.000Z'], ['closed', '2026-08-02T01:00:00.000Z']]),
      row('PAN-4', [['closed', '2026-08-02T11:00:00.000Z']]),
      row('PAN-5', [['approved', '2026-08-02T11:00:00.000Z']]),
    ], midnight)).toBe(2);
  });

  it('shows the count from the feed rows in the store', async () => {
    const merged = row('PAN-1', [['merged', NOW.toISOString()]]);
    useDashboardStore.setState({ activityFeedByKey: { [merged.key]: merged } });
    const client = queryClient();
    client.setQueryData(['agents-fleet-cost-summary'], {});
    client.setQueryData(['conversations', 'local'], []);
    const { result } = renderHook(() => useConfluenceData(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.meta.mergesToday).toBe(1);
  });
});

describe('orbs exist only for tracker issue ids (PAN-5131 FR-6)', () => {
  function castFor(agents: AgentSnapshot[], issuesRaw: unknown[] = []) {
    useDashboardStore.setState({
      agentsById: Object.fromEntries(agents.map((row) => [row.id, row])),
      issuesRaw: issuesRaw as never,
    });
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(queryClient()) });
    return result.current.map((orb) => orb.id);
  }

  it('draws no orb for the sequencer agent, whose issue id is not a tracker id', () => {
    expect(castFor([agent({ id: 'sequencer-runner', issueId: 'sequencer-runner', role: 'sequencer' })])).toEqual([]);
  });

  it('draws an orb for a hyphen-less Rally id the store knows', () => {
    expect(castFor(
      [agent({ id: 'agent-us123', issueId: 'US123' })],
      [{ id: 'US123', identifier: 'US123', title: 'Rally story', labels: [], state: 'open' }],
    )).toEqual(['US123']);
  });

  it('draws no orb for a hyphen-less id the store does not know', () => {
    expect(castFor([agent({ id: 'agent-us123', issueId: 'US123' })])).toEqual([]);
  });

  it('still draws an orb for a prefix-number id with no issue row', () => {
    expect(castFor([agent({ id: 'agent-pan-1', issueId: 'PAN-1' })])).toEqual(['PAN-1']);
  });
});

describe('meta.flywheelLive reads the cached Flywheel status (PAN-5131 FR-6, NFR-1)', () => {
  function renderMeta(client: QueryClient) {
    client.setQueryData(['agents-fleet-cost-summary'], {});
    client.setQueryData(['conversations', 'local'], []);
    return renderHook(() => useConfluenceData(), { wrapper: wrapper(client) });
  }

  function requestedUrls(): string[] {
    return vi.mocked(globalThis.fetch).mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)));
  }

  it('is true when the cached status says the run is running, and makes no request', async () => {
    const client = queryClient();
    client.setQueryData(['flywheel', 'status'], { run: 'running' });
    const { result } = renderMeta(client);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    expect(result.current.meta.flywheelLive).toBe(true);
    expect(requestedUrls().filter((url) => url.includes('/api/flywheel'))).toEqual([]);
  });

  it('is false for a cached status that is not running, and follows a cache update', async () => {
    const client = queryClient();
    client.setQueryData(['flywheel', 'status'], { run: 'paused' });
    const { result } = renderMeta(client);
    expect(result.current.meta.flywheelLive).toBe(false);

    await act(async () => {
      client.setQueryData(['flywheel', 'status'], { run: 'running' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.meta.flywheelLive).toBe(true);
    expect(requestedUrls().filter((url) => url.includes('/api/flywheel'))).toEqual([]);
  });

  it('is false when no status is cached, and makes no request', async () => {
    const { result } = renderMeta(queryClient());
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    expect(result.current.meta.flywheelLive).toBe(false);
    expect(requestedUrls().filter((url) => url.includes('/api/flywheel'))).toEqual([]);
  });
});

describe('useConfluenceOrbs — parked cast (PAN-3490)', () => {
  it('synthesizes a Doldrums orb for a parked issue with no live agent', async () => {
    const parkedAt = new Date(NOW.getTime() - 16 * 60 * 60_000).toISOString();
    parkedPayload = {
      rows: [{
        issueId: 'PAN-77',
        orbit: 'stuck-flag',
        parkedAt,
        parkReason: 'stuck flag set (feedback_delivery_needs_you)',
        unparkCondition: 'resume the work agent',
      }],
      summary: { total: 1, byOrbit: { 'stuck-flag': 1 }, primaryByIssue: { 'PAN-77': 'stuck-flag' } },
    };
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PAN-77', identifier: 'PAN-77', title: 'Stuck thing', labels: [], state: 'open' }],
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const orb = result.current.find((candidate) => candidate.id === 'PAN-77');
    expect(orb).toBeDefined();
    expect(orb?.state).toBe('stale');
    expect(orb?.parkedOrbit).toBe('stuck-flag');
    expect(orb?.orbitReason).toContain('feedback_delivery_needs_you');
    expect(orb?.parkedAt).toBe(parkedAt);
    expect(orb?.title).toBe('Stuck thing');
  });

  it('a live orb on a parked issue carries the orbit without leaving the river', async () => {
    const parkedAt = new Date(NOW.getTime() - 4 * 60 * 60_000).toISOString();
    parkedPayload = {
      rows: [{
        issueId: 'PAN-3',
        orbit: 'conflicts',
        parkedAt,
        parkReason: 'branch invalidated',
        unparkCondition: 'resolve conflicts',
      }],
      summary: { total: 1, byOrbit: { conflicts: 1 }, primaryByIssue: { 'PAN-3': 'conflicts' } },
    };
    useDashboardStore.setState({
      agentsById: { 'agent-pan-3': agent({ id: 'agent-pan-3', issueId: 'PAN-3' }) },
      issuesRaw: [{ id: 'PAN-3', identifier: 'PAN-3', title: 'Conflicted', labels: [], state: 'open' }],
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const orb = result.current.find((candidate) => candidate.id === 'PAN-3');
    expect(orb?.state).toBe('active');
    expect(orb?.parkedOrbit).toBe('conflicts');
    expect(orb?.parkedAt).toBe(parkedAt);
  });

  it('closed parked issues never render (residue is not cast)', async () => {
    parkedPayload = {
      rows: [{
        issueId: 'PAN-78',
        orbit: 'stuck-flag',
        parkedAt: new Date(NOW.getTime() - 60_000).toISOString(),
        parkReason: 'stuck',
        unparkCondition: 'unstick',
      }],
      summary: { total: 1, byOrbit: { 'stuck-flag': 1 }, primaryByIssue: { 'PAN-78': 'stuck-flag' } },
    };
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PAN-78', identifier: 'PAN-78', title: 'Done thing', labels: [], state: 'closed' }],
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.find((candidate) => candidate.id === 'PAN-78')).toBeUndefined();
  });
});

describe('event-driven liveness (operator directive: event-based, not polling)', () => {
  it('an agent with a stale snapshot stamp but fresh runtime events is NOT stale', async () => {
    const staleSnap = new Date(NOW.getTime() - 3 * 60 * 60_000).toISOString();
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-5': agent({ id: 'agent-pan-5', issueId: 'PAN-5', lastActivity: staleSnap }),
      },
      agentRuntimeById: {
        // A tool beat 40 seconds ago — the event stream says WORKING.
        'agent-pan-5': { activity: 'working', lastActivity: new Date(NOW.getTime() - 40_000).toISOString(), updatedAtSequence: 99 } as never,
      },
      issuesRaw: [{ id: 'PAN-5', identifier: 'PAN-5', title: 'Live work', labels: [], state: 'open' }],
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const orb = result.current.find((candidate) => candidate.id === 'PAN-5');
    expect(orb?.state).toBe('active');
    expect(orbIdleMinutes(orb!, Date.now())).toBeLessThan(1);
  });

  it('an agent with fresh snapshot stamps but NO runtime events goes stale on evidence', async () => {
    const freshSnap = new Date(NOW.getTime() - 45 * 60_000).toISOString();
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-6': agent({ id: 'agent-pan-6', issueId: 'PAN-6', lastActivity: freshSnap }),
      },
      agentRuntimeById: {},
      issuesRaw: [{ id: 'PAN-6', identifier: 'PAN-6', title: 'Quiet', labels: [], state: 'open' }],
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const orb = result.current.find((candidate) => candidate.id === 'PAN-6');
    expect(orb?.state).toBe('stale');
  });

  it('keeps a working orb active across a snapshot from a freshly restarted server (PAN-4522)', async () => {
    const spawnStamp = new Date(NOW.getTime() - 71 * 60_000).toISOString();
    const row = agent({ id: 'agent-pan-7', issueId: 'PAN-7', startedAt: spawnStamp, lastActivity: spawnStamp });
    useDashboardStore.setState({
      agentsById: { 'agent-pan-7': row },
      agentRuntimeById: {
        'agent-pan-7': { id: 'agent-pan-7', activity: 'working', lastActivity: new Date(NOW.getTime() - 20_000).toISOString(), updatedAtSequence: 99 } as never,
      },
      issuesRaw: [{ id: 'PAN-7', identifier: 'PAN-7', title: 'Busy', labels: [], state: 'open' }],
    });
    // The restarted server serves an empty runtime map.
    act(() => {
      useDashboardStore.getState().syncSnapshot({
        sequence: 100, agents: [row], specialists: [], agentRuntimeById: {},
        backendPanes: [pane('agent-pan-7')],
        issues: [{ id: 'PAN-7', identifier: 'PAN-7', title: 'Busy', labels: [], state: 'open' }],
        timestamp: NOW.toISOString(),
      } as never);
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const orb = result.current.find((candidate) => candidate.id === 'PAN-7');
    expect(orb?.state).toBe('active');
    expect(orbIdleMinutes(orb!, Date.now())).toBeLessThan(1);
  });
});

describe('backend-observed liveness (PAN-3540)', () => {
  beforeEach(() => {
    hostEveryAgent = false;
  });

  function phantomFleet() {
    useDashboardStore.setState({
      agentsById: {
        // Stored `running`, but the terminal backend hosts no pane for it.
        'planning-pan-7': agent({ id: 'planning-pan-7', issueId: 'PAN-7', role: 'plan' }),
        'agent-pan-7-review': agent({ id: 'agent-pan-7-review', issueId: 'PAN-7', role: 'review' }),
        // Stored `running` and hosted.
        'agent-pan-8': agent({ id: 'agent-pan-8', issueId: 'PAN-8', role: 'work' }),
        // Its pane is still listed, but exited.
        'agent-pan-9': agent({ id: 'agent-pan-9', issueId: 'PAN-9', role: 'test' }),
      },
      backendPanesById: {
        'w1:p1': pane('agent-pan-8'),
        'w1:p2': pane('agent-pan-9', 'exited'),
      },
      issuesRaw: [
        { id: 'PAN-7', identifier: 'PAN-7', title: 'Phantom', labels: [], state: 'open' },
        { id: 'PAN-8', identifier: 'PAN-8', title: 'Hosted', labels: [], state: 'open' },
        { id: 'PAN-9', identifier: 'PAN-9', title: 'Exited', labels: [], state: 'open' },
      ],
    });
  }

  it('draws no orb for a stored running row the terminal backend does not host', async () => {
    phantomFleet();
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.map((orb) => orb.id)).toEqual(['PAN-8']);
  });

  it('counts only backend-hosted agents in the census', () => {
    phantomFleet();
    const client = queryClient();
    client.setQueryData(['agents-fleet-cost-summary'], {});
    client.setQueryData(['conversations', 'local'], []);
    const { result } = renderHook(() => useConfluenceData(), { wrapper: wrapper(client) });

    expect(result.current.meta.total).toBe(1);
    expect(result.current.meta.active).toBe(1);
    expect(result.current.meta.roleCounts).toEqual({ work: 1 });
  });

  it('brings the orb back when the backend reports the pane', async () => {
    phantomFleet();
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.find((orb) => orb.id === 'PAN-7')).toBeUndefined();

    act(() => {
      useDashboardStore.setState((state) => ({
        backendPanesById: { ...state.backendPanesById, 'w1:p3': pane('planning-pan-7') },
      }));
    });
    expect(result.current.find((orb) => orb.id === 'PAN-7')).toMatchObject({ stage: 'PLAN', state: 'active' });
  });

  it('keeps an operator-paused issue on the shelf with no live pane', async () => {
    useDashboardStore.setState({
      agentsById: {
        'agent-pan-10': agent({ id: 'agent-pan-10', issueId: 'PAN-10', paused: true, pausedReason: 'operator pause' }),
      },
      issuesRaw: [{ id: 'PAN-10', identifier: 'PAN-10', title: 'Parked by hand', labels: [], state: 'open' }],
    });
    const client = queryClient();
    const { result } = renderHook(() => useConfluenceOrbs(), { wrapper: wrapper(client) });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(result.current.find((orb) => orb.id === 'PAN-10')?.state).toBe('shelf');
  });
});

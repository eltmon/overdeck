import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { terminalHandle, type AgentSnapshot, type BackendPane, type SessionNode } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import {
  useActivityQuery,
  useIssueCostsQuery,
  useWorkspaceQuery,
  type ActivityResponse,
  type WorkspaceData,
} from '../CommandDeck/ZoneCOverviewTabs/queries';
import { useBackendPanes, useDashboardStore, useDerivedIssueState } from '../../lib/store';
import { buildIssueViewModel, useIssueView } from './useIssueView';
import { isAgentRunning, isReadyToMerge, stuckReason } from './index';
import type { DerivedIssueState, DerivedIssueStateName } from '../../types';

vi.mock('../CommandDeck/ZoneCOverviewTabs/queries');
vi.mock('../../lib/store');

function wrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

function makeSession(overrides: Partial<SessionNode> & { sessionId: string; type: SessionNode['type'] }): SessionNode {
  return {
    type: overrides.type,
    sessionId: overrides.sessionId,
    model: overrides.model ?? 'claude-sonnet-5',
    startedAt: overrides.startedAt ?? new Date().toISOString(),
    duration: overrides.duration ?? null,
    status: overrides.status ?? 'running',
    presence: overrides.presence ?? 'active',
    role: overrides.role,
    harness: overrides.harness,
    tmuxSession: overrides.tmuxSession,
    roundMetadata: overrides.roundMetadata,
    awaitingInput: overrides.awaitingInput,
    paused: overrides.paused,
    pausedReason: overrides.pausedReason,
  };
}

function makeActivity(sections: SessionNode[]): ActivityResponse {
  return {
    issueId: 'PAN-2499',
    sections: sections.map((s) => ({
      type: s.type,
      sessionId: s.sessionId,
      model: s.model,
      startedAt: s.startedAt,
      duration: s.duration,
      status: s.status,
      tmuxSession: s.tmuxSession,
      role: s.role,
      roundMetadata: s.roundMetadata,
    })),
    totalCost: 0,
    aggregateCost: null,
  };
}

function makeAgent(overrides: Partial<AgentSnapshot> & { id: string }): AgentSnapshot {
  return {
    id: overrides.id,
    issueId: overrides.issueId ?? 'PAN-2499',
    status: overrides.status ?? 'running',
    sessionId: overrides.sessionId,
    model: overrides.model,
    runtime: overrides.runtime,
    role: overrides.role,
    paused: overrides.paused,
    pausedReason: overrides.pausedReason,
    hasPendingQuestion: overrides.hasPendingQuestion,
    pendingInputCount: overrides.pendingInputCount,
    pendingAskUserQuestion: overrides.pendingAskUserQuestion,
    pendingProposedPlan: overrides.pendingProposedPlan,
  } as AgentSnapshot;
}

function makeDerived(state: DerivedIssueStateName, overrides: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return { issueId: 'PAN-2499', state, ...overrides };
}

const GREEN_PR = { url: 'https://example.test/pr/2499', number: 2499, reviewState: 'approved', checks: 'green' as const, mergeable: true };

const STOPPED_WORK_AGENT = { 'agent-pan-2499': makeAgent({ id: 'agent-pan-2499', role: 'work', status: 'stopped' }) };

describe('buildIssueViewModel', () => {
  it('exports the canonical issue-view derivations from the component family', () => {
    expect(isAgentRunning).toBeTypeOf('function');
    expect(isReadyToMerge).toBeTypeOf('function');
    expect(stuckReason).toBeTypeOf('function');
  });

  it('produces all ten sub-objects', () => {
    const model = buildIssueViewModel('PAN-2499', 'Title', 'feature/pan-2499', 'overdeck', undefined, undefined, undefined, undefined, {});
    expect(model.header).toBeDefined();
    expect(model.narrative).toBeDefined();
    expect(model.pipeline).toBeDefined();
    expect(model.agents).toBeDefined();
    expect(model.verification).toBeDefined();
    expect(model.ship).toBeDefined();
    expect(model.activity).toBeDefined();
    expect(model.resources).toBeDefined();
    expect(model.operator).toBeDefined();
  });

  it('populates header from options and the derived state', () => {
    const model = buildIssueViewModel(
      'PAN-2499',
      'Unified issue view',
      'feature/pan-2499',
      'overdeck',
      makeDerived('ready', { pr: GREEN_PR }),
      { issueId: 'PAN-2499', totalCost: 4.56, totalTokens: 9000, sessions: [], byModel: {} },
      undefined,
      undefined,
      {},
    );
    expect(model.header.issueId).toBe('PAN-2499');
    expect(model.header.title).toBe('Unified issue view');
    expect(model.header.branch).toBe('feature/pan-2499');
    expect(model.header.projectName).toBe('overdeck');
    expect(model.header.cost).toBe('$4.56');
    expect(model.header.phase).toBe('ready');
  });

  it('maps activity sections to AgentRowModel with active detection', () => {
    const sessions = [
      makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'running', presence: 'active' }),
      makeSession({ type: 'reviewer', sessionId: 'agent-pan-2499-review-correctness', status: 'stopped', presence: 'ended', role: 'correctness' }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makeActivity(sessions),
      {
        'agent-pan-2499-slot-2': makeAgent({ id: 'agent-pan-2499-slot-2', sessionId: 'agent-pan-2499-slot-2', status: 'running' }),
      },
    );
    expect(model.agents).toHaveLength(2);
    const work = model.agents[0]!;
    expect(work.type).toBe('work');
    expect(work.label).toBe('Slot 2');
    expect(work.status).toBe('running');
    expect(work.active).toBe(true);
    const reviewer = model.agents[1]!;
    expect(reviewer.type).toBe('reviewer');
    expect(reviewer.label).toBe('Correctness');
    expect(reviewer.icon).toBe('reviewer-correctness');
    expect(reviewer.active).toBe(false);
  });

  it('detects a running agent from snapshot status even when session is idle', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'stopped', presence: 'ended' })];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makeActivity(sessions),
      {
        'agent-pan-2499-slot-2': makeAgent({ id: 'agent-pan-2499-slot-2', sessionId: 'agent-pan-2499-slot-2', status: 'starting' }),
      },
    );
    expect(model.agents[0]!.active).toBe(true);
  });

  it('flags pending input from agent snapshot', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'running', presence: 'active' })];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makeActivity(sessions),
      {
        'agent-pan-2499-slot-2': makeAgent({
          id: 'agent-pan-2499-slot-2',
          sessionId: 'agent-pan-2499-slot-2',
          pendingInputCount: 1,
          pendingAskUserQuestion: { toolUseId: 'q1', askedAt: new Date().toISOString(), questions: [] },
        }),
      },
    );
    expect(model.agents[0]!.pendingInput).toBe(true);
  });

  it('formats reviewer verdict approved/changes_requested', () => {
    const sessions = [
      makeSession({
        type: 'reviewer',
        sessionId: 'agent-pan-2499-review-correctness',
        status: 'stopped',
        presence: 'ended',
        role: 'correctness',
        roundMetadata: { roundCount: 1, latestRound: 1, latestReviewResult: 'APPROVED', history: [] },
      }),
      makeSession({
        type: 'reviewer',
        sessionId: 'agent-pan-2499-review-security',
        status: 'stopped',
        presence: 'ended',
        role: 'security',
        roundMetadata: { roundCount: 1, latestRound: 1, latestReviewResult: 'CHANGES_REQUESTED', history: [] },
      }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makeActivity(sessions),
      {},
    );
    expect(model.agents[0]!.verdict).toBe('approved');
    expect(model.agents[1]!.verdict).toBe('changes_requested');
  });

  it('says of a planned issue that nobody started it (PAN-8011)', () => {
    const now = (state: DerivedIssueState['state']) => buildIssueViewModel('PAN-2499', undefined, undefined, undefined, makeDerived(state), undefined, undefined, undefined, {}).narrative.now;
    expect(now('planned')).toBe('Planned, not started');
    expect(now('backlog')).toBe('Not started');
  });

  it('derives merged ship status', () => {
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('merged', { pr: GREEN_PR }),
      undefined, undefined, undefined, {},
    );
    expect(model.ship.status).toBe('merged');
    expect(model.ship.prUrl).toBe(GREEN_PR.url);
    expect(model.ship.blockerReason).toBeUndefined();
    expect(model.header.phase).toBe('merged');
  });

  // PAN-7108 (WI-14, issue-page-both-facts): a kept, merged ticket's now/next text.
  it('names the ticket and says nothing more is needed once Overdeck closed it out', () => {
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('merged', { pr: GREEN_PR, ticket: { tracker: 'jira', status: 'QA', closedOut: true } }),
      undefined, undefined, undefined, {},
    );
    expect(model.narrative.now).toBe('Merged. Ticket: QA in Jira');
    expect(model.narrative.nextAction).toBe('nothing — the tracker closes the ticket');
  });

  it('says of a merged issue without a ticket what the issue lists say (PAN-7616)', () => {
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('merged', { pr: GREEN_PR }),
      undefined, undefined, undefined, {},
    );
    expect(model.narrative.now).toBe('Merged');
    expect(model.narrative.nextAction).toBe('merged — close out');
  });

  // PAN-3420: `pan close` closes the tracker issue, and `closed` outranks
  // `merged`, so a closed-out issue must still render as shipped with its history.
  it('renders a closed-out issue with a merged PR as shipped, not pending or stopped', () => {
    const sessions = [
      makeSession({ type: 'planning', sessionId: 'planning-pan-2499', status: 'stopped', presence: 'ended' }),
      makeSession({ type: 'work', sessionId: 'agent-pan-2499', status: 'stopped', presence: 'ended' }),
      makeSession({ type: 'review', sessionId: 'agent-pan-2499-review', status: 'stopped', presence: 'ended' }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('closed', { pr: { ...GREEN_PR, mergeable: null, merged: true } }),
      undefined, undefined, makeActivity(sessions), STOPPED_WORK_AGENT,
    );
    expect(model.ship.status).toBe('merged');
    expect(model.ship.blockerReason).toBeUndefined();
    expect(model.pipeline.plan.done).toBe(true);
    expect(model.pipeline.work.done).toBe(true);
    expect(model.pipeline.review.done).toBe(true);
    expect(model.pipeline.test.done).toBe(true);
    expect(model.pipeline.ship).toMatchObject({ status: 'merged', done: true });
    expect(model.narrative.now).toBe('Closed');
    expect(model.agents.map((agent) => agent.label)).toEqual(['Plan', 'Work', 'Review']);
    expect(model.operator.needsYouItems).toEqual([]);
  });

  it('asks to recover a stopped work agent, but not before the state is known, and never for a lint run (PAN-7324)', () => {
    const kinds = (type: 'work' | 'lint', derived: DerivedIssueState | undefined) => buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined, derived, undefined, undefined,
      makeActivity([makeSession({ type, sessionId: type === 'work' ? 'agent-pan-2499' : 'lint-pan-2499', status: 'stopped', presence: 'ended' })]),
      type === 'work' ? STOPPED_WORK_AGENT : {},
    ).operator.needsYouItems.map((item) => item.kind);
    expect(kinds('work', makeDerived('working'))).toEqual(['stopped']);
    expect(kinds('work', undefined)).toEqual([]);
    // An issue that a conversation built has a lint run and no work agent.
    expect(kinds('lint', makeDerived('in-review'))).toEqual([]);
  });

  // PAN-5310: a closed issue with no PR at all gets its own `closed` ship
  // status, not the misleading `pending` ("No pull request yet").
  it('does not report a cancelled issue (closed, no PR) as shipped', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499', status: 'stopped', presence: 'ended' })];
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('closed'),
      undefined, undefined, makeActivity(sessions), STOPPED_WORK_AGENT,
    );
    expect(model.ship.status).toBe('closed');
    expect(model.pipeline.ship.done).toBe(false);
    expect(model.narrative.now).toBe('Closed');
    expect(model.operator.needsYouItems).toEqual([]);
  });

  it('has the word of the table in the Now text for a closed issue with an open pull request (PAN-8028)', () => {
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('closed', { pr: { ...GREEN_PR, number: 614, mergeable: false } }),
      undefined, undefined, undefined, {},
    );
    expect(model.narrative.now).toBe('Closed');
  });

  // PAN-5310 (ac2, ac3): a closed issue's plan can never be "waiting for
  // release" — the issue is done, not pending pickup.
  it('drops the pickup_gate needs-you item once the tracker reports the issue closed', () => {
    const issue = {
      id: 'issue-1', identifier: 'PAN-2499', title: 'x', status: 'Done', state: 'done' as const,
      priority: 0, labels: ['ready'], url: '', createdAt: '', updatedAt: '', hasPlan: true,
    };
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {}, issue,
    );
    expect(model.operator.needsYouItems.some((item) => item.kind === 'pickup_gate')).toBe(false);
  });

  it('keeps the pickup_gate needs-you item while the tracker still shows the issue in progress', () => {
    const issue = {
      id: 'issue-1', identifier: 'PAN-2499', title: 'x', status: 'In Progress', state: 'in_progress' as const,
      priority: 0, labels: ['ready'], url: '', createdAt: '', updatedAt: '', hasPlan: true,
    };
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {}, issue,
    );
    expect(model.operator.needsYouItems.some((item) => item.kind === 'pickup_gate')).toBe(true);
  });

  it('derives the blocker reason from the forge when the PR is not mergeable', () => {
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('in-review', { pr: { ...GREEN_PR, checks: 'red', mergeable: true } }),
      undefined, undefined, undefined, {},
    );
    expect(model.ship.status).toBe('pending');
    expect(model.ship.checks).toBe('red');
    expect(model.ship.blockerReason).toBe('Checks are red');
  });

  it('reports operator paused state from agent snapshot', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'stopped', presence: 'ended' })];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makeActivity(sessions),
      {
        'agent-pan-2499-slot-2': makeAgent({
          id: 'agent-pan-2499-slot-2',
          sessionId: 'agent-pan-2499-slot-2',
          paused: true,
          pausedReason: 'operator pause',
        }),
      },
    );
    expect(model.operator.needsYou?.kind).toBe('paused');
    expect(model.operator.needsYou?.reason).toBe('operator pause');
  });

  it('reports operator stopped state when work is not running and not merged', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'stopped', presence: 'ended' })];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      makeDerived('working'),
      undefined,
      undefined,
      makeActivity(sessions),
      STOPPED_WORK_AGENT,
    );
    expect(model.operator.needsYou?.kind).toBe('stopped');
    expect(model.operator.needsYou?.sessionId).toBe('agent-pan-2499');
    expect(model.operator.needsYouItems).toEqual([
      { kind: 'stopped', sessionId: 'agent-pan-2499' },
    ]);
  });

  it('prefers ready_for_merge operator state over stopped', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'stopped', presence: 'ended' })];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      makeDerived('ready', { pr: GREEN_PR }),
      undefined,
      undefined,
      makeActivity(sessions),
      STOPPED_WORK_AGENT,
    );
    expect(model.operator.needsYou?.kind).toBe('ready_for_merge');
    expect(model.operator.needsYouItems.map((item) => item.kind)).toEqual([
      'ready_for_merge',
      'stopped',
    ]);
  });

  it('does not classify an active review convoy as stale', () => {
    const sessions = [
      makeSession({ type: 'review', sessionId: 'review-parent', status: 'running', presence: 'active' }),
      makeSession({ type: 'reviewer', sessionId: 'review-security', status: 'running', presence: 'active', role: 'security' }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      makeDerived('in-review', { pr: { ...GREEN_PR, reviewState: 'review-requested', checks: 'pending' } }),
      undefined,
      undefined,
      makeActivity(sessions),
      {},
    );

    expect(model.operator.needsYouItems).toEqual([]);
    expect(model.operator.needsYou).toBeNull();
  });

  it('marks pipeline steps done/active based on sessions and review status', () => {
    const sessions = [
      makeSession({ type: 'planning', sessionId: 'plan-1', status: 'stopped', presence: 'ended' }),
      makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'running', presence: 'active' }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makeActivity(sessions),
      {},
    );
    expect(model.pipeline.plan.done).toBe(true);
    expect(model.pipeline.work.active).toBe(true);
    expect(model.pipeline.review.status).toBe('pending');
    expect(model.pipeline.ship.status).toBe('pending');
  });

  it('reads the review step off the derived state, not off historical sessions', () => {
    const sessions = [
      makeSession({ type: 'review', sessionId: 'review-old', status: 'stopped', presence: 'ended' }),
      makeSession({ type: 'test', sessionId: 'test-old', status: 'stopped', presence: 'ended' }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('changes-requested', { pr: { ...GREEN_PR, reviewState: 'changes-requested', checks: 'red' } }),
      undefined, undefined, makeActivity(sessions), {},
    );

    expect(model.pipeline.review).toEqual({ status: 'failed', active: false, done: false });
    expect(model.pipeline.test).toEqual({ status: 'failed', active: false, done: false });
  });

  it('uses live reviewer sessions only to mark the review step active', () => {
    const sessions = [
      makeSession({ type: 'review', sessionId: 'review-live', status: 'running', presence: 'active' }),
    ];
    const model = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('in-review', { pr: { ...GREEN_PR, reviewState: 'review-requested', checks: 'pending' } }),
      undefined, undefined, makeActivity(sessions), {},
    );

    expect(model.pipeline.review).toEqual({ status: 'passed', active: true, done: true });
    expect(model.pipeline.test).toEqual({ status: 'pending', active: true, done: false });
  });

  it('renders the PR check runs as the one verification gate (FR-8)', () => {
    const failing = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('in-review', { pr: { ...GREEN_PR, checks: 'red' } }),
      undefined, undefined, undefined, {},
    );
    expect(failing.verification.status).toBe('failed');
    expect(failing.verification.gates.map((g) => `${g.id}:${g.status}`)).toEqual(['checks:failed']);

    const green = buildIssueViewModel(
      'PAN-2499', undefined, undefined, undefined,
      makeDerived('ready', { pr: GREEN_PR }),
      undefined, undefined, undefined, {},
    );
    expect(green.verification.gates.map((g) => `${g.id}:${g.status}`)).toEqual(['checks:passed']);
  });

  it('exposes resources from workspace query', () => {
    const workspace: WorkspaceData = { exists: true, issueId: 'PAN-2499', path: '/workspaces/feature-pan-2499' };
    const model = buildIssueViewModel('PAN-2499', undefined, undefined, undefined, undefined, undefined, workspace, undefined, {});
    expect(model.resources.exists).toBe(true);
    expect(model.resources.workspace?.path).toBe('/workspaces/feature-pan-2499');
  });

  it('includes activity sections unchanged', () => {
    const sessions = [makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'running', presence: 'active' })];
    const activity = makeActivity(sessions);
    const model = buildIssueViewModel('PAN-2499', undefined, undefined, undefined, undefined, undefined, undefined, activity, {});
    expect(model.activity.sections).toHaveLength(1);
    expect(model.activity.sections[0]!.sessionId).toBe('agent-pan-2499-slot-2');
  });
});

describe('the needs that come from the store (PAN-8092)', () => {
  const needs = (
    agents: AgentSnapshot[],
    { sections = [], panes = [] }: { sections?: SessionNode[]; panes?: BackendPane[] } = {},
  ) => buildIssueViewModel(
    'PAN-2499', undefined, undefined, undefined, makeDerived('working'), undefined, undefined,
    makeActivity(sections), Object.fromEntries(agents.map((agent) => [agent.id, agent])), undefined, panes,
  ).operator.needsYouItems;

  const stopped = makeAgent({ id: 'agent-pan-2499', role: 'work', status: 'stopped' });
  const pane = (state: BackendPane['state']): BackendPane => ({
    terminalId: terminalHandle('w1:p1'),
    id: 'w1:p1',
    agentId: 'agent-pan-2499',
    issue: 'PAN-2499',
    role: 'work',
    state,
  }) as BackendPane;

  it('has a stopped work agent without any activity', () => {
    expect(needs([stopped])).toEqual([{ kind: 'stopped', sessionId: 'agent-pan-2499' }]);
  });

  it('has a stopped strike agent', () => {
    expect(needs([makeAgent({ id: 'strike-pan-2499', role: 'strike', status: 'error' })]))
      .toEqual([{ kind: 'stopped', sessionId: 'strike-pan-2499' }]);
  });

  it('does not let a session that says running take the need away', () => {
    const running = makeSession({ type: 'work', sessionId: 'agent-pan-2499', status: 'running', presence: 'active' });
    expect(needs([stopped], { sections: [running] })).toEqual([{ kind: 'stopped', sessionId: 'agent-pan-2499' }]);
  });

  it('keeps the need beside a pane that has exited', () => {
    expect(needs([stopped], { panes: [pane('exited')] })).toEqual([{ kind: 'stopped', sessionId: 'agent-pan-2499' }]);
  });

  it('has none with a live pane, an unknown status, a planning agent or a stopped slot', () => {
    expect(needs([stopped], { panes: [pane('idle')] })).toEqual([]);
    expect(needs([makeAgent({ id: 'agent-pan-2499', role: 'work', status: 'unknown' })])).toEqual([]);
    expect(needs([makeAgent({ id: 'agent-pan-2499', role: 'plan', status: 'stopped' })])).toEqual([]);
    expect(needs([makeAgent({ id: 'agent-pan-2499-slot-2', role: 'work', status: 'stopped' })])).toEqual([]);
  });

  it('has one need for a waiting reviewer, without its session and with it', () => {
    const reviewer = makeAgent({
      id: 'agent-pan-2499-review',
      role: 'review',
      pendingAskUserQuestion: { toolUseId: 't1', askedAt: '2026-12-31T00:00:00.000Z', questions: [{ question: 'Which?', options: [] }] },
    });
    const session = makeSession({ type: 'review', sessionId: 'agent-pan-2499-review' });
    const one = [{ kind: 'awaiting_input', sessionId: 'agent-pan-2499-review', prompt: 'Which?' }];
    expect(needs([reviewer])).toEqual(one);
    expect(needs([reviewer], { sections: [session] })).toEqual(one);
  });

  it('leaves out an agent of another issue', () => {
    expect(needs([makeAgent({ id: 'agent-pan-1', issueId: 'PAN-1', hasPendingQuestion: true })])).toEqual([]);
  });
});

describe('useIssueView hook', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.resetAllMocks();
  });

  it('reads the derived state and the backend panes alongside the artifact queries', () => {
    vi.mocked(useDerivedIssueState).mockReturnValue(makeDerived('working'));
    vi.mocked(useBackendPanes).mockReturnValue([]);
    vi.mocked(useIssueCostsQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useIssueCostsQuery>);
    vi.mocked(useWorkspaceQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useWorkspaceQuery>);
    vi.mocked(useActivityQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useActivityQuery>);
    vi.mocked(useDashboardStore).mockImplementation((selector) => selector({ agentsById: {} } as never));

    const { result } = renderHook(() => useIssueView('PAN-2499'), { wrapper: wrapper(queryClient) });

    expect(useDerivedIssueState).toHaveBeenCalledWith('PAN-2499');
    expect(useBackendPanes).toHaveBeenCalledWith('PAN-2499');
    expect(useIssueCostsQuery).toHaveBeenCalledWith('PAN-2499');
    expect(useWorkspaceQuery).toHaveBeenCalledWith('PAN-2499');
    expect(useActivityQuery).toHaveBeenCalledWith('PAN-2499');
    expect(result.current.header.issueId).toBe('PAN-2499');
    expect(result.current.header.phase).toBe('working');
  });

  it('sums the cost and tokens of every session an agent owns (PAN-7320)', () => {
    const activity = makeActivity([makeSession({ type: 'work', sessionId: 'agent-pan-2499' })]);
    const costs = {
      issueId: 'PAN-2499',
      totalCost: 1.5,
      sessions: [
        { sessionId: '0f4c1a52-1d7e-4a52-9a1c-6f2b7d9e0a11', agentId: 'agent-pan-2499', cost: 1, tokenCount: 400_000 },
        { sessionId: '7b9d2c30-5e6f-4b0a-8c3d-2a1f9e8d7c22', agentId: 'agent-pan-2499', cost: 0.5, tokenCount: 200_000 },
      ],
    };
    vi.mocked(useDerivedIssueState).mockReturnValue(makeDerived('working'));
    vi.mocked(useBackendPanes).mockReturnValue([]);
    vi.mocked(useIssueCostsQuery).mockReturnValue({ data: costs } as unknown as ReturnType<typeof useIssueCostsQuery>);
    vi.mocked(useWorkspaceQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useWorkspaceQuery>);
    vi.mocked(useActivityQuery).mockReturnValue({ data: activity } as ReturnType<typeof useActivityQuery>);
    vi.mocked(useDashboardStore).mockImplementation((selector) => selector({ agentsById: {} } as never));

    const { result } = renderHook(() => useIssueView('PAN-2499'), { wrapper: wrapper(queryClient) });

    expect(result.current.agents[0]!.cost).toBe('$1.50 · 600k tok');
  });

  it('passes store agents into the model', () => {
    const agent = makeAgent({ id: 'agent-pan-2499-slot-2', sessionId: 'agent-pan-2499-slot-2', status: 'running' });
    const activity = makeActivity([makeSession({ type: 'work', sessionId: 'agent-pan-2499-slot-2', status: 'running', presence: 'active' })]);
    vi.mocked(useDerivedIssueState).mockReturnValue(makeDerived('working'));
    vi.mocked(useBackendPanes).mockReturnValue([]);
    vi.mocked(useIssueCostsQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useIssueCostsQuery>);
    vi.mocked(useWorkspaceQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useWorkspaceQuery>);
    vi.mocked(useActivityQuery).mockReturnValue({ data: activity } as ReturnType<typeof useActivityQuery>);
    vi.mocked(useDashboardStore).mockImplementation((selector) => selector({ agentsById: { 'agent-pan-2499-slot-2': agent } } as never));

    const { result } = renderHook(() => useIssueView('PAN-2499'), { wrapper: wrapper(queryClient) });

    expect(result.current.agents[0]!.active).toBe(true);
  });

  describe('PAN-7454: a review row finds its pane by agent id', () => {
    const agentId = 'agent-pan-7431-review';
    const base = { agentId, issue: 'PAN-2499', role: 'review' as const, model: 'claude-opus-5-6' };
    it.each<[string, BackendPane[]]>([
      ['Herdr, an exited pane first', [
        { ...base, id: 'w1:p1', harness: 'codex', model: 'gpt-5.6', state: 'exited', terminalId: terminalHandle('term_65c6f40babca233') },
        { ...base, id: 'w1:p2', harness: 'pi', state: 'working', terminalId: terminalHandle('term_66390d8e1e6bbb2') },
      ]],
      ['tmux', [{ ...base, id: agentId, harness: 'pi', state: 'working', terminalId: terminalHandle(agentId) }]],
    ])('%s', (_label, panes) => {
      vi.mocked(useDerivedIssueState).mockReturnValue(makeDerived('working'));
      vi.mocked(useWorkspaceQuery).mockReturnValue({ data: undefined } as ReturnType<typeof useWorkspaceQuery>);
      vi.mocked(useDashboardStore).mockImplementation((selector) => selector({ agentsById: {} } as never));
      vi.mocked(useBackendPanes).mockReturnValue(panes);
      vi.mocked(useIssueCostsQuery).mockReturnValue({
        data: { issueId: 'PAN-2499', totalCost: 1.5, totalTokens: 10, sessions: [{ sessionId: agentId, agentId, cost: 1.5 }], byModel: {} },
      } as unknown as ReturnType<typeof useIssueCostsQuery>);
      vi.mocked(useActivityQuery).mockReturnValue({
        data: makeActivity([makeSession({ type: 'review', sessionId: agentId, tmuxSession: agentId, model: '' })]),
      } as ReturnType<typeof useActivityQuery>);

      const { result } = renderHook(() => useIssueView('PAN-2499'), { wrapper: wrapper(queryClient) });
      const row = result.current.agents.find((candidate) => candidate.sessionId === agentId);
      expect(row?.harness).toBe('pi');
      expect(row?.cost).toContain('$1.50');
      expect(row?.model?.toLowerCase()).toContain('opus');
    });
  });
});

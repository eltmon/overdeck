import { describe, it, expect } from 'vitest';

import {
  PHASE_BY_DERIVED_STATE,
  agentActivityByIssue,
  agentPhaseVerb,
  comparePipelineIssues,
  derivedForIssue,
  firstAgentByIssueId,
  getPipelineIssuePhase,
  groupPipelineIssues,
  hasReleasedLabel,
  isIssueStuck,
  isPipelineReady,
  issueIdsWithLiveReviewer,
  issueNeedsYou,
  reviewPhaseVerb,
  shipRowStatus,
  workAgentByIssue,
} from './pipeline-state';
import type { Agent, BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../types';

const issue = (over: { labels?: string[]; stateType?: string } = {}) => ({
  labels: over.labels ?? [],
  stateType: over.stateType,
});

const derived = (state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}): DerivedIssueState => ({
  issueId: 'PAN-1',
  state,
  ...over,
});

describe('Definition of Ready (PAN-1966)', () => {
  it('isPipelineReady: a `ready` label marks an issue ready (GitHub/GitLab)', () => {
    expect(isPipelineReady({ labels: ['ready'], stateType: undefined })).toBe(true);
  });

  it('isPipelineReady: Linear Todo (stateType "unstarted") marks an issue ready', () => {
    expect(isPipelineReady({ labels: [], stateType: 'unstarted' })).toBe(true);
  });

  it('isPipelineReady: a raw open/backlog issue is NOT ready', () => {
    expect(isPipelineReady({ labels: ['enhancement'], stateType: 'backlog' })).toBe(false);
    expect(isPipelineReady({ labels: [], stateType: undefined })).toBe(false);
  });

  it('a derived-backlog issue with the `ready` label lands in the ready lane', () => {
    expect(getPipelineIssuePhase(derived('backlog'), issue({ labels: ['ready'] }))).toBe('ready');
  });

  it('a derived-backlog issue with no ready signal is hidden in todo', () => {
    expect(getPipelineIssuePhase(derived('backlog'), issue())).toBe('todo');
  });

  it('falls back to the Definition of Ready when nothing is derived yet', () => {
    expect(getPipelineIssuePhase(undefined, issue({ labels: ['ready'] }))).toBe('ready');
    expect(getPipelineIssuePhase(undefined, issue())).toBe('todo');
  });
});

describe('derived state → lane (PAN-3917 FR-6)', () => {
  it('maps every one of the nine derived states to a lane', () => {
    const states: DerivedIssueStateName[] = [
      'backlog', 'parked', 'planned', 'working', 'in-review', 'changes-requested', 'ready', 'merged', 'closed',
    ];
    for (const state of states) {
      expect(PHASE_BY_DERIVED_STATE[state]).toBeDefined();
      expect(getPipelineIssuePhase(derived(state))).toBe(PHASE_BY_DERIVED_STATE[state]);
    }
  });

  it('puts work, review and ship states in their lanes', () => {
    expect(getPipelineIssuePhase(derived('planned'))).toBe('plan');
    expect(getPipelineIssuePhase(derived('working'))).toBe('work');
    expect(getPipelineIssuePhase(derived('in-review'))).toBe('review');
    expect(getPipelineIssuePhase(derived('changes-requested'))).toBe('review');
    expect(getPipelineIssuePhase(derived('ready'))).toBe('ship');
    expect(getPipelineIssuePhase(derived('merged'))).toBe('ship');
  });
});

describe('shipRowStatus (PAN-6349)', () => {
  it('reads ready, merged and closed derived states into their row statuses', () => {
    expect(shipRowStatus(derived('ready'))).toBe('ready-to-merge');
    expect(shipRowStatus(derived('merged'))).toBe('merged');
    expect(shipRowStatus(derived('closed'))).toBe('closed');
  });

  it('post_merge_limbo membership forces merged regardless of derived state', () => {
    const limbo = { available: true as const, inPipeline: true, bucket: 'post_merge_limbo' as const, labelDrift: null };
    expect(shipRowStatus(derived('working'), { pipelineMembership: limbo })).toBe('merged');
    expect(shipRowStatus(derived('ready'), { pipelineMembership: limbo })).toBe('merged');
  });

  it('non-limbo membership falls through to the derived state', () => {
    const notLimbo = { available: false, inPipeline: true, bucket: 'in_flight' as const, labelDrift: null };
    expect(shipRowStatus(derived('ready'), { pipelineMembership: notLimbo })).toBe('ready-to-merge');
  });
});

describe('attention signals', () => {
  it('reads stuck and api-error as stuck, needs-you separately', () => {
    expect(isIssueStuck(derived('working', { attention: 'stuck' }))).toBe(true);
    expect(isIssueStuck(derived('working', { attention: 'api-error' }))).toBe(true);
    expect(isIssueStuck(derived('working', { attention: 'needs-you' }))).toBe(false);
    expect(isIssueStuck(derived('working'))).toBe(false);
    expect(issueNeedsYou(derived('working', { attention: 'needs-you' }))).toBe(true);
    expect(issueNeedsYou(derived('working', { attention: 'stuck' }))).toBe(false);
  });
});

function fullIssue(over: Partial<Issue> = {}): Issue {
  return {
    id: over.identifier ?? 'PAN-0',
    identifier: over.identifier ?? 'PAN-0',
    title: over.title ?? 'Issue title',
    status: over.status ?? 'Todo',
    priority: over.priority ?? 4,
    labels: over.labels ?? [],
    url: `https://example.com/${over.identifier ?? 'PAN-0'}`,
    createdAt: '2026-05-18T00:00:00.000Z',
    updatedAt: '2026-05-18T00:00:00.000Z',
    ...over,
  };
}

function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: over.id ?? 'agent-1',
    runtime: 'claude-code',
    model: 'opus',
    status: 'running',
    startedAt: '2026-05-18T00:00:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...over,
  };
}

describe('pipeline board grouping', () => {
  it('drops an issue outside the pipeline membership, a closed issue and a todo-phase issue', () => {
    const groups = groupPipelineIssues(
      [
        fullIssue({ identifier: 'PAN-10', pipelineMembership: { available: true, inPipeline: false } }),
        fullIssue({ identifier: 'PAN-11', stateType: 'completed' }),
        fullIssue({ identifier: 'PAN-12', labels: [] }),
      ],
      {},
    );
    for (const phase of ['ship', 'review', 'work', 'plan', 'ready'] as const) {
      expect(groups[phase].map((issue) => issue.identifier)).not.toContain('PAN-10');
      expect(groups[phase].map((issue) => issue.identifier)).not.toContain('PAN-11');
      expect(groups[phase].map((issue) => issue.identifier)).not.toContain('PAN-12');
    }
  });

  it('places working, in-review, ready and planned issues, and a ready-labelled issue without derived state', () => {
    const groups = groupPipelineIssues(
      [
        fullIssue({ identifier: 'PAN-20' }),
        fullIssue({ identifier: 'PAN-21' }),
        fullIssue({ identifier: 'PAN-22' }),
        fullIssue({ identifier: 'PAN-23' }),
        fullIssue({ identifier: 'PAN-24', labels: ['ready'] }),
      ],
      {
        'PAN-20': derived('working', { issueId: 'PAN-20' }),
        'PAN-21': derived('in-review', { issueId: 'PAN-21' }),
        'PAN-22': derived('ready', { issueId: 'PAN-22' }),
        'PAN-23': derived('planned', { issueId: 'PAN-23' }),
      },
    );
    expect(groups.work.map((issue) => issue.identifier)).toEqual(['PAN-20']);
    expect(groups.review.map((issue) => issue.identifier)).toEqual(['PAN-21']);
    expect(groups.ship.map((issue) => issue.identifier)).toEqual(['PAN-22']);
    expect(groups.plan.map((issue) => issue.identifier)).toEqual(['PAN-23']);
    expect(groups.ready.map((issue) => issue.identifier)).toEqual(['PAN-24']);
  });

  it('sorts within a phase by priority then newest updatedAt first', () => {
    const groups = groupPipelineIssues(
      [
        fullIssue({ identifier: 'PAN-30', priority: 3, updatedAt: '2026-05-18T00:00:00.000Z' }),
        fullIssue({ identifier: 'PAN-31', priority: 1, updatedAt: '2026-05-18T00:00:00.000Z' }),
        fullIssue({ identifier: 'PAN-32', priority: 1, updatedAt: '2026-05-18T02:00:00.000Z' }),
      ],
      {
        'PAN-30': derived('working', { issueId: 'PAN-30' }),
        'PAN-31': derived('working', { issueId: 'PAN-31' }),
        'PAN-32': derived('working', { issueId: 'PAN-32' }),
      },
    );
    expect(groups.work.map((issue) => issue.identifier)).toEqual(['PAN-32', 'PAN-31', 'PAN-30']);
  });

  it('comparePipelineIssues sorts priority 1 before priority 3', () => {
    const higher = fullIssue({ identifier: 'PAN-40', priority: 1 });
    const lower = fullIssue({ identifier: 'PAN-41', priority: 3 });
    expect(comparePipelineIssues(higher, lower)).toBeLessThan(0);
  });

  it('derivedForIssue finds an entry keyed by the upper-case identifier when the issue identifier is lower case', () => {
    const derivedByIssueId = { 'PAN-50': derived('working', { issueId: 'PAN-50' }) };
    expect(derivedForIssue(derivedByIssueId, { identifier: 'pan-50' })).toBe(derivedByIssueId['PAN-50']);
  });

  it('firstAgentByIssueId keys by lowercase issueId and keeps the first agent for an issue', () => {
    const first = agent({ id: 'agent-1', issueId: 'PAN-60' });
    const second = agent({ id: 'agent-2', issueId: 'pan-60' });
    const map = firstAgentByIssueId([first, second]);
    expect(map.get('pan-60')).toBe(first);
    expect(map.size).toBe(1);
  });
});

function pane(over: Partial<BackendPane> = {}): BackendPane {
  return {
    id: 'w1:p1',
    harness: 'claude-code',
    model: 'claude-sonnet-5',
    state: 'working',
    ...over,
  };
}

describe('reviewPhaseVerb (PAN-5934 FR-3)', () => {
  it('REVIEW RUNNING beats changes-requested and a draft PR when a reviewer is live', () => {
    expect(reviewPhaseVerb(derived('changes-requested', { pr: { url: 'https://x', number: 1, reviewState: 'none', checks: 'green', mergeable: true, isDraft: true } }), true)).toBe('REVIEW RUNNING');
  });

  it('CHANGES REQUESTED beats a draft PR when no reviewer is running', () => {
    expect(reviewPhaseVerb(derived('changes-requested', { pr: { url: 'https://x', number: 1, reviewState: 'none', checks: 'green', mergeable: true, isDraft: true } }), false)).toBe('CHANGES REQUESTED');
  });

  it('says nothing of changes requested while the next review is on its way (PAN-7616)', () => {
    expect(reviewPhaseVerb(derived('changes-requested', { times: { spans: [{ step: 'build', from: 1, to: 2 }, { step: 'review', from: 2 }] } }), false)).toBe('AWAITING REVIEW');
    expect(reviewPhaseVerb(derived('changes-requested', { times: { spans: [{ step: 'review', from: 1, to: 2 }, { step: 'build', from: 2 }] } }), false)).toBe('CHANGES REQUESTED');
  });

  it('DRAFT PR for a draft PR with no reviewer and not changes-requested', () => {
    expect(reviewPhaseVerb(derived('in-review', { pr: { url: 'https://x', number: 1, reviewState: 'none', checks: 'green', mergeable: true, isDraft: true } }), false)).toBe('DRAFT PR');
  });

  it('PR OUTSIDE PIPELINE when prOutsidePipeline is present', () => {
    expect(reviewPhaseVerb(derived('in-review', { prOutsidePipeline: { prNumber: 5, fix: 'Run `pan review request PAN-1`.' } }), false)).toBe('PR OUTSIDE PIPELINE');
  });

  it('AWAITING REVIEW for a plain open PR or an undefined derived state', () => {
    expect(reviewPhaseVerb(derived('in-review', { pr: { url: 'https://x', number: 1, reviewState: 'none', checks: 'green', mergeable: true } }), false)).toBe('AWAITING REVIEW');
    expect(reviewPhaseVerb(undefined, false)).toBe('AWAITING REVIEW');
  });
});

describe('issueIdsWithLiveReviewer (PAN-5934)', () => {
  it('upper-cases a working review pane\'s issue id', () => {
    const ids = issueIdsWithLiveReviewer([pane({ issue: 'pan-4', role: 'review', state: 'working' })]);
    expect(ids).toEqual(new Set(['PAN-4']));
  });

  it('excludes done, idle and exited review panes, work panes and panes without an issue', () => {
    const ids = issueIdsWithLiveReviewer([
      pane({ issue: 'pan-5', role: 'review', state: 'done' }),
      pane({ issue: 'pan-6', role: 'review', state: 'idle' }),
      pane({ issue: 'pan-7', role: 'review', state: 'exited' }),
      pane({ issue: 'pan-8', role: 'work', state: 'working' }),
      pane({ issue: undefined, role: 'review', state: 'working' }),
    ]);
    expect(ids.size).toBe(0);
  });
});

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

describe('agentActivityByIssue (PAN-6067)', () => {
  it('a working work pane sets workActive true under the upper-cased issue key', () => {
    const activity = agentActivityByIssue([pane({ issue: 'pan-1', role: 'work', state: 'working' })]);
    expect(activity.get('PAN-1')).toEqual({ workActive: true, planActive: false, idle: false });
  });

  it('blocked worker and strike panes also set workActive true', () => {
    const activity = agentActivityByIssue([
      pane({ issue: 'pan-1', role: 'worker', state: 'blocked' }),
      pane({ issue: 'pan-2', role: 'strike', state: 'blocked' }),
    ]);
    expect(activity.get('PAN-1')?.workActive).toBe(true);
    expect(activity.get('PAN-2')?.workActive).toBe(true);
  });

  it('a working plan pane sets planActive true', () => {
    const activity = agentActivityByIssue([pane({ issue: 'pan-1', role: 'plan', state: 'working' })]);
    expect(activity.get('PAN-1')).toEqual({ workActive: false, planActive: true, idle: false });
  });

  it('idle, done and unknown work panes set idle true, not workActive', () => {
    for (const state of ['idle', 'done', 'unknown'] as const) {
      const activity = agentActivityByIssue([pane({ issue: 'pan-1', role: 'work', state })]);
      expect(activity.get('PAN-1')).toEqual({ workActive: false, planActive: false, idle: true });
    }
  });

  it('excludes an exited work pane, a review pane, a conversation pane and a pane with no issue', () => {
    const activity = agentActivityByIssue([
      pane({ issue: 'pan-1', role: 'work', state: 'exited' }),
      pane({ issue: 'pan-2', role: 'review', state: 'working' }),
      pane({ issue: 'pan-3', role: 'conversation', state: 'working' }),
      pane({ issue: undefined, role: 'work', state: 'working' }),
    ]);
    expect(activity.size).toBe(0);
  });
});

describe('workAgentByIssue (PAN-6067)', () => {
  it('a stopped work record reads \'ran\' under the upper-cased issue key', () => {
    const byIssue = workAgentByIssue([agent({ issueId: 'pan-1', role: 'work', status: 'stopped' })], NOW);
    expect(byIssue.get('PAN-1')).toBe('ran');
  });

  it('a starting work record 1 minute old reads \'launching\'', () => {
    const byIssue = workAgentByIssue([
      agent({ issueId: 'pan-1', role: 'work', status: 'starting', startedAt: new Date(NOW - 60_000).toISOString() }),
    ], NOW);
    expect(byIssue.get('PAN-1')).toBe('launching');
  });

  it('a starting work record 34 hours old reads \'ran\'', () => {
    const byIssue = workAgentByIssue([
      agent({ issueId: 'pan-1', role: 'work', status: 'starting', startedAt: new Date(NOW - 34 * 60 * 60_000).toISOString() }),
    ], NOW);
    expect(byIssue.get('PAN-1')).toBe('ran');
  });

  it('a strike record is included like a work record', () => {
    const byIssue = workAgentByIssue([agent({ issueId: 'pan-1', role: 'strike', status: 'stopped' })], NOW);
    expect(byIssue.get('PAN-1')).toBe('ran');
  });

  it('excludes a worker record, a plan record and a record with no issueId', () => {
    const byIssue = workAgentByIssue([
      agent({ issueId: 'pan-1', role: 'worker', status: 'running' }),
      agent({ issueId: 'pan-2', role: 'plan', status: 'running' }),
      agent({ issueId: undefined, role: 'work', status: 'running' }),
    ], NOW);
    expect(byIssue.size).toBe(0);
  });

  it('a stopped record and a young starting record for the same issue read \'launching\' in either order', () => {
    const stopped = agent({ issueId: 'pan-1', role: 'work', status: 'stopped' });
    const launching = agent({ issueId: 'pan-1', role: 'work', status: 'starting', startedAt: new Date(NOW - 60_000).toISOString() });
    expect(workAgentByIssue([stopped, launching], NOW).get('PAN-1')).toBe('launching');
    expect(workAgentByIssue([launching, stopped], NOW).get('PAN-1')).toBe('launching');
  });
});

describe('hasReleasedLabel (PAN-6067)', () => {
  it('a `released` label, any case, reads true', () => {
    expect(hasReleasedLabel({ labels: ['Released'] })).toBe(true);
  });

  it('a different label reads false', () => {
    expect(hasReleasedLabel({ labels: ['ready'] })).toBe(false);
  });

  it('no labels reads false', () => {
    expect(hasReleasedLabel({ labels: [] })).toBe(false);
  });
});

describe('agentPhaseVerb (PAN-6067 FR-4)', () => {
  it('workActive beats planActive and idle: WORK RUNNING', () => {
    expect(agentPhaseVerb('work', { activity: { workActive: true, planActive: true, idle: true }, planComplete: false, released: false })).toBe('WORK RUNNING');
  });

  it('planActive beats idle: PLANNING', () => {
    expect(agentPhaseVerb('plan', { activity: { workActive: false, planActive: true, idle: true }, planComplete: false, released: false })).toBe('PLANNING');
  });

  it('idle beats workAgent launching: AGENT IDLE', () => {
    expect(agentPhaseVerb('work', { activity: { workActive: false, planActive: false, idle: true }, workAgent: 'launching', planComplete: false, released: false })).toBe('AGENT IDLE');
  });

  it('no activity, workAgent launching: WORK STARTING (work lane)', () => {
    expect(agentPhaseVerb('work', { workAgent: 'launching', planComplete: false, released: false })).toBe('WORK STARTING');
  });

  it('no activity, workAgent launching: WORK STARTING (plan lane)', () => {
    expect(agentPhaseVerb('plan', { workAgent: 'launching', planComplete: false, released: false })).toBe('WORK STARTING');
  });

  it('work lane, workAgent ran, planComplete true: WORK STOPPED', () => {
    expect(agentPhaseVerb('work', { workAgent: 'ran', planComplete: true, released: false })).toBe('WORK STOPPED');
  });

  it('work lane, no record, planComplete true: PLAN READY, or PLAN RELEASED when released', () => {
    expect(agentPhaseVerb('work', { planComplete: true, released: false })).toBe('PLAN READY');
    expect(agentPhaseVerb('work', { planComplete: true, released: true })).toBe('PLAN RELEASED');
  });

  it('work lane, no record, planComplete false: NO AGENT', () => {
    expect(agentPhaseVerb('work', { planComplete: false, released: false })).toBe('NO AGENT');
  });

  it('plan lane, workAgent ran, planComplete false: PLAN READY (the lane alone is enough)', () => {
    expect(agentPhaseVerb('plan', { workAgent: 'ran', planComplete: false, released: false })).toBe('PLAN READY');
  });
});

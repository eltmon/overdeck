/**
 * PAN-6143 (WI-1, AC-6) — groupLoopIssues (D-3) and groupLoopPrs (D-7).
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { DerivedIssueState, DerivedIssueStateName, Issue } from '../../../types';
import type { PipelineState } from '../../issuePipelineState';
import type { NeedsYouItem } from '../../selectors/needsYou';
import type { SimpleIssueDerivation } from '../../simple/derive';
import { groupLoopIssues, groupLoopPrs, type LoopIssueGroup, type LoopPrStage } from '../groups';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'PAN-1',
    identifier: 'PAN-1',
    title: 'Do the thing',
    status: 'Todo',
    priority: 3,
    labels: [],
    url: '',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  } as Issue;
}

function deriv(
  issue: Partial<Issue> = {},
  over: { pipelineState?: PipelineState; agents?: AgentSnapshot[]; activityAt?: string | null; prUrl?: string | null } = {},
): SimpleIssueDerivation {
  return {
    issue: makeIssue(issue),
    pipelineState: over.pipelineState ?? 'generic',
    display: { title: 'Not started' },
    agents: over.agents ?? [],
    activityAt: over.activityAt ?? null,
    prUrl: over.prUrl ?? null,
  } as unknown as SimpleIssueDerivation;
}

const agent = (overrides: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  id: 'planning-pan-1',
  issueId: 'PAN-1',
  status: 'running',
  role: 'plan',
  ...overrides,
} as AgentSnapshot);

function item(overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    key: 'agent:agent-pan-1',
    kind: 'pending-input',
    title: 'Do the thing',
    ask: 'Which database should I use?',
    issueId: 'PAN-1',
    open: vi.fn(),
    ...overrides,
  };
}

const projectOf = (id: string) => (id.startsWith('PAN-') ? 'overdeck' : undefined);

function issueGroups(derivations: SimpleIssueDerivation[], needsItems: NeedsYouItem[] = []) {
  return groupLoopIssues({ derivations, needsItems, projectOf });
}

function groupOf(groups: Record<LoopIssueGroup, { derivation: SimpleIssueDerivation }[]>, id: string): LoopIssueGroup | undefined {
  return (Object.keys(groups) as LoopIssueGroup[]).find((g) => groups[g].some((r) => r.derivation.issue.identifier === id));
}

function ids(rows: { derivation: SimpleIssueDerivation }[]): string[] {
  return rows.map((r) => r.derivation.issue.identifier);
}

describe('groupLoopIssues (D-3)', () => {
  it('drops closed issues and merged, done or canceled pipeline states', () => {
    const groups = issueGroups([
      deriv({ identifier: 'PAN-1', state: 'done' }),
      deriv({ identifier: 'PAN-2', stateType: 'canceled' }),
      deriv({ identifier: 'PAN-3' }, { pipelineState: 'merged' }),
      deriv({ identifier: 'PAN-4' }, { pipelineState: 'done' }),
      deriv({ identifier: 'PAN-5' }, { pipelineState: 'canceled' }),
      deriv({ identifier: 'PAN-6' }),
    ]);
    for (const id of ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5']) expect(groupOf(groups, id)).toBeUndefined();
    expect(groupOf(groups, 'PAN-6')).toBe('backlog');
  });

  it('puts an issue a Needs-you item names in Needs you even while work runs, with that item\'s ask and key', () => {
    const groups = issueGroups(
      [deriv({ identifier: 'PAN-1' }, { pipelineState: 'in_progress_work_running', agents: [agent({ role: 'work' })] })],
      [item({ issueId: 'pan-1', key: 'agent:agent-pan-1', ask: 'Which database should I use?' })],
    );
    expect(groups.needs).toHaveLength(1);
    expect(groups.needs[0]).toMatchObject({ group: 'needs', ask: 'Which database should I use?', queueKey: 'agent:agent-pan-1', projectKey: 'overdeck' });
    expect(groups.progress).toHaveLength(0);
  });

  it('does not treat a Flywheel item as covering an issue', () => {
    const groups = issueGroups([deriv({ identifier: 'PAN-1' })], [item({ kind: 'flywheel', key: 'flywheel:x' })]);
    expect(groupOf(groups, 'PAN-1')).toBe('backlog');
  });

  it('does not treat a question about an issue as covering it (PAN-7201)', () => {
    const asked = item({ kind: 'decision', key: 'decision:q-1', issueId: 'PAN-1', decision: { agentQuestion: { id: 'q-1' } } as never });
    expect(groupOf(issueGroups([deriv({ identifier: 'PAN-1' })], [asked]), 'PAN-1')).toBe('backlog');
  });

  it('sorts Needs you by the matching item\'s since, oldest first, items without since last', () => {
    const groups = issueGroups(
      [deriv({ identifier: 'PAN-1' }), deriv({ identifier: 'PAN-2' }), deriv({ identifier: 'PAN-3' })],
      [
        item({ issueId: 'PAN-1', key: 'a', since: undefined }),
        item({ issueId: 'PAN-2', key: 'b', since: '2026-12-05T10:00:00Z' }),
        item({ issueId: 'PAN-3', key: 'c', since: '2026-12-05T09:00:00Z' }),
      ],
    );
    expect(ids(groups.needs)).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
  });

  it.each([
    'planning_active',
    'in_progress_work_running',
    'in_progress_work_idle',
    'in_review_reviewers_running',
    'in_review_changes_requested',
    'in_review_approved',
    'ready_to_merge',
  ] as const)('puts pipeline state %s in In progress', (pipelineState) => {
    expect(groupOf(issueGroups([deriv({}, { pipelineState })]), 'PAN-1')).toBe('progress');
  });

  it('puts a generic issue with a running planner in In progress', () => {
    const groups = issueGroups([deriv({ hasPlan: true }, { pipelineState: 'generic', agents: [agent({ status: 'running' })] })]);
    expect(groupOf(groups, 'PAN-1')).toBe('progress');
  });

  it('sorts In progress by newest activity first', () => {
    const groups = issueGroups([
      deriv({ identifier: 'PAN-1' }, { pipelineState: 'in_progress_work_idle', activityAt: '2026-12-05T08:00:00Z' }),
      deriv({ identifier: 'PAN-2' }, { pipelineState: 'in_progress_work_idle', activityAt: null }),
      deriv({ identifier: 'PAN-3' }, { pipelineState: 'in_progress_work_idle', activityAt: '2026-12-05T11:00:00Z' }),
    ]);
    expect(ids(groups.progress)).toEqual(['PAN-3', 'PAN-1', 'PAN-2']);
  });

  it('puts an issue with hasPlan and no agent in Todo', () => {
    expect(groupOf(issueGroups([deriv({ hasPlan: true })]), 'PAN-1')).toBe('todo');
  });

  it('puts planning_done_awaiting_work in Todo', () => {
    expect(groupOf(issueGroups([deriv({}, { pipelineState: 'planning_done_awaiting_work' })]), 'PAN-1')).toBe('todo');
  });

  it('puts an issue labeled ready, or a Linear unstarted issue, in Todo', () => {
    const groups = issueGroups([
      deriv({ identifier: 'PAN-1', labels: ['ready'] }),
      deriv({ identifier: 'MIN-2', stateType: 'unstarted' }),
    ]);
    expect(groupOf(groups, 'PAN-1')).toBe('todo');
    expect(groupOf(groups, 'MIN-2')).toBe('todo');
    expect(groups.todo.find((r) => r.derivation.issue.identifier === 'MIN-2')?.projectKey).toBeUndefined();
  });

  it('puts every other open issue in Backlog', () => {
    const groups = issueGroups([deriv({ labels: ['bug'] }, { agents: [agent({ status: 'stopped' })] })]);
    expect(groupOf(groups, 'PAN-1')).toBe('backlog');
  });

  it('sorts Todo and Backlog by priority, then newest update', () => {
    const groups = issueGroups([
      deriv({ identifier: 'PAN-1', priority: 3, updatedAt: '2026-12-01T00:00:00Z' }),
      deriv({ identifier: 'PAN-2', priority: 1, updatedAt: '2026-11-01T00:00:00Z' }),
      deriv({ identifier: 'PAN-3', priority: 3, updatedAt: '2026-12-04T00:00:00Z' }),
      deriv({ identifier: 'PAN-4', priority: 3, updatedAt: '2026-12-02T00:00:00Z', hasPlan: true }),
      deriv({ identifier: 'PAN-5', priority: 2, updatedAt: '2026-11-02T00:00:00Z', hasPlan: true }),
    ]);
    expect(ids(groups.backlog)).toEqual(['PAN-2', 'PAN-3', 'PAN-1']);
    expect(ids(groups.todo)).toEqual(['PAN-5', 'PAN-4']);
  });
});

const pr = (over: Partial<NonNullable<DerivedIssueState['pr']>> = {}): NonNullable<DerivedIssueState['pr']> => ({
  url: 'https://github.com/eltmon/overdeck/pull/100',
  number: 100,
  reviewState: 'review-requested',
  checks: 'pending',
  mergeable: null,
  ...over,
});

const derived = (state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}, issueId = 'PAN-1'): DerivedIssueState => ({
  issueId,
  state,
  ...over,
});

function prGroups(entries: { issue?: Partial<Issue>; activityAt?: string | null; derived: DerivedIssueState }[]) {
  const derivations = entries.map((e) => deriv({ identifier: e.derived.issueId, ...e.issue }, { activityAt: e.activityAt }));
  const derivedByIssueId = Object.fromEntries(entries.map((e) => [e.derived.issueId, e.derived]));
  return groupLoopPrs({ derivations, derivedByIssueId, projectOf, now: NOW });
}

function stageOf(groups: Record<LoopPrStage, { derivation: SimpleIssueDerivation }[]>, id: string): LoopPrStage | undefined {
  return (Object.keys(groups) as LoopPrStage[]).find((s) => groups[s].some((r) => r.derivation.issue.identifier === id));
}

describe('groupLoopPrs (D-7)', () => {
  it('lists only issues with a PR, an outside-pipeline PR or a merged slice', () => {
    const groups = prGroups([
      { derived: derived('working', {}, 'PAN-1') },
      { derived: derived('working', { pr: pr() }, 'PAN-2') },
    ]);
    expect(stageOf(groups, 'PAN-1')).toBeUndefined();
    expect(stageOf(groups, 'PAN-2')).toBe('building');
    expect(groups.building[0].projectKey).toBe('overdeck');
  });

  it('puts a merged PR, a merged slice and the merged state in Merged this week', () => {
    const recent = { completedAt: new Date(NOW - 2 * DAY).toISOString() };
    const groups = prGroups([
      { issue: recent, derived: derived('closed', { pr: pr({ number: 1, merged: true }) }, 'PAN-1') },
      { issue: recent, derived: derived('working', { mergedSlice: { number: 2, url: 'https://github.com/eltmon/overdeck/pull/2' } }, 'PAN-2') },
      { issue: recent, derived: derived('merged', { pr: pr({ number: 3 }) }, 'PAN-3') },
    ]);
    expect(groups.merged.map((r) => r.number)).toEqual([3, 2, 1]);
    expect(groups.merged.find((r) => r.number === 2)).toMatchObject({ checks: null, review: '' });
  });

  it('ranks merged above ready', () => {
    const groups = prGroups([
      { issue: { completedAt: new Date(NOW - DAY).toISOString() }, derived: derived('ready', { pr: pr({ merged: true, reviewState: 'approved', checks: 'green' }) }) },
    ]);
    expect(stageOf(groups, 'PAN-1')).toBe('merged');
  });

  it('drops a merged PR whose issue completed 8 days ago', () => {
    const groups = prGroups([
      { issue: { completedAt: new Date(NOW - 8 * DAY).toISOString() }, derived: derived('merged', { pr: pr({ merged: true }) }) },
    ]);
    expect(stageOf(groups, 'PAN-1')).toBeUndefined();
  });

  it('dates a merged row by activityAt, then updatedAt, when the issue has no completedAt', () => {
    const groups = prGroups([
      { activityAt: new Date(NOW - DAY).toISOString(), issue: { updatedAt: new Date(NOW - 30 * DAY).toISOString() }, derived: derived('merged', { pr: pr({ merged: true }) }, 'PAN-1') },
      { issue: { updatedAt: new Date(NOW - 30 * DAY).toISOString() }, derived: derived('merged', { pr: pr({ merged: true }) }, 'PAN-2') },
    ]);
    expect(stageOf(groups, 'PAN-1')).toBe('merged');
    expect(stageOf(groups, 'PAN-2')).toBeUndefined();
  });

  it('puts an outside-pipeline PR in Outside the pipeline with its number and Never reviewed', () => {
    const groups = prGroups([{ derived: derived('backlog', { prOutsidePipeline: { prNumber: 77, fix: 'Adopt it.' } }) }]);
    expect(groups.outside).toHaveLength(1);
    expect(groups.outside[0]).toMatchObject({ number: 77, review: 'Never reviewed', checks: null, stage: 'outside' });
  });

  it('puts state ready in Ready to merge', () => {
    const groups = prGroups([{ derived: derived('ready', { pr: pr({ reviewState: 'approved', checks: 'green' }) }) }]);
    expect(groups.ready[0]).toMatchObject({ stage: 'ready', checks: 'passed', review: 'Approved' });
  });

  it('puts red checks on an in-review PR in Needs fixes', () => {
    const groups = prGroups([{ derived: derived('in-review', { pr: pr({ checks: 'red' }) }) }]);
    expect(groups.fixes[0]).toMatchObject({ stage: 'fixes', checks: 'failed' });
    expect(groups.review).toHaveLength(0);
  });

  it('puts changes-requested in Needs fixes', () => {
    const groups = prGroups([{ derived: derived('changes-requested', { pr: pr({ reviewState: 'changes-requested', checks: 'green' }) }) }]);
    expect(groups.fixes[0]).toMatchObject({ review: 'Changes requested', checks: 'passed' });
  });

  it('puts an in-review PR with passing or running checks in In review', () => {
    const groups = prGroups([{ derived: derived('in-review', { pr: pr({ checks: 'pending' }) }) }]);
    expect(groups.review[0]).toMatchObject({ stage: 'review', checks: 'running', review: 'Review requested' });
  });

  it('puts every other PR in Being built', () => {
    const groups = prGroups([{ derived: derived('planned', { pr: pr() }) }]);
    expect(stageOf(groups, 'PAN-1')).toBe('building');
  });

  it('sorts each stage by PR number, highest first', () => {
    const groups = prGroups([
      { derived: derived('working', { pr: pr({ number: 5 }) }, 'PAN-1') },
      { derived: derived('working', { pr: pr({ number: 50 }) }, 'PAN-2') },
      { derived: derived('working', { pr: pr({ number: 12 }) }, 'PAN-3') },
    ]);
    expect(groups.building.map((r) => r.number)).toEqual([50, 12, 5]);
  });

  it('marks a /merge_requests/ URL as a merge request with its number', () => {
    const groups = prGroups([
      { derived: derived('working', { pr: pr({ url: 'https://gitlab.com/myn/api/-/merge_requests/418', number: 418 }) }) },
    ]);
    expect(groups.building[0]).toMatchObject({ number: 418, isMergeRequest: true });
  });

  it('marks a GitHub pull URL as not a merge request', () => {
    const groups = prGroups([{ derived: derived('working', { pr: pr() }) }]);
    expect(groups.building[0].isMergeRequest).toBe(false);
  });

  it.each([
    ['approved', false, 'Approved'],
    ['changes-requested', false, 'Changes requested'],
    ['review-requested', false, 'Review requested'],
    ['commented', false, 'Commented'],
    ['none', true, 'Draft'],
    ['none', false, 'Not reviewed yet'],
  ] as const)('gives review state %s (draft %s) the review word %s', (reviewState, isDraft, word) => {
    const groups = prGroups([{ derived: derived('working', { pr: pr({ reviewState, isDraft: isDraft || undefined }) }) }]);
    expect(groups.building[0].review).toBe(word);
  });

  it('finds derived state keyed by an upper-case id for a lower-case identifier', () => {
    const derivations = [deriv({ identifier: 'pan-9' })];
    const groups = groupLoopPrs({ derivations, derivedByIssueId: { 'PAN-9': derived('working', { pr: pr() }, 'PAN-9') }, projectOf, now: NOW });
    expect(groups.building).toHaveLength(1);
  });
});

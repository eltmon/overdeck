import { ISSUE_WORDS, type BackendPane } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import type { DerivedIssueState, DerivedIssueStateName, Issue } from '../../types';
import { issueStateWords } from '../issueStateWords';
import { NO_WORK_FILTERS, WORK_GROUP_IDS, type WorkFilters } from './workFilters';
import { DONE_LIMIT, isBlockedFromMerge, isOpenMergeRequest, listOrder, sectionsBy, selectWorkIssues, type WorkSelection } from './workIssues';

function issue(id: string, over: Partial<Issue> = {}): Issue {
  return {
    id, identifier: id, title: `Title of ${id}`, status: 'Todo', priority: 3, labels: [], url: '#',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...over,
  };
}

function derived(id: string, state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return { issueId: id, state, ...over } as DerivedIssueState;
}

function pane(id: string, role: BackendPane['role'], state: BackendPane['state'] = 'working'): BackendPane {
  return { id: `${id}-${role}-${state}`, issue: id, role, state, harness: 'claude-code', model: 'm' };
}

interface Given { derived?: DerivedIssueState[]; panes?: BackendPane[]; filters?: Partial<WorkFilters>; project?: string | null; query?: string }

function select(issues: Issue[], given: Given = {}): WorkSelection {
  return selectWorkIssues({
    issues,
    derivedByIssueId: Object.fromEntries((given.derived ?? []).map((row) => [row.issueId, row])),
    panes: given.panes ?? [],
    filters: { ...NO_WORK_FILTERS, ...given.filters },
    project: given.project ?? null,
    query: given.query ?? '',
    resolver: { issue: (id) => id.split('-')[0]!.toLowerCase() },
  });
}

const idsOf = (selection: WorkSelection) => Object.fromEntries(
  selection.groups.filter((group) => group.issues.length > 0).map((group) => [group.id, group.issues.map((row) => row.identifier)]),
);
const pr = (over: object) => ({ pr: { number: 1, url: '#', merged: false, ...over } }) as unknown as Partial<DerivedIssueState>;
const LIMBO = { pipelineMembership: { available: true, inPipeline: true, bucket: 'post_merge_limbo' } } as unknown as Partial<Issue>;

describe('the group of an issue (PAN-8035)', () => {
  const rows: Array<[string, string | null, Partial<Issue>, DerivedIssueState | null, BackendPane[]?]> = [
    ['canceled in the tracker', null, { status: 'Canceled' }, derived('PAN-1', 'working')],
    ['canceled as its canonical state', null, { state: 'canceled' }, null],
    ['a duplicate', null, { status: 'Duplicate' }, null],
    ['merged, and the tracker is behind', 'done', { status: 'In Progress', ...LIMBO }, derived('PAN-1', 'working')],
    ['merged', 'done', { status: 'In Review' }, derived('PAN-1', 'merged')],
    ['closed', 'done', {}, derived('PAN-1', 'closed')],
    ['backlog with the label merged', 'done', { labels: ['Merged'] }, derived('PAN-1', 'backlog')],
    ['nothing derived and the tracker says done', 'done', { status: 'Done' }, null],
    ['ready', 'review', {}, derived('PAN-1', 'ready')],
    ['in review', 'review', {}, derived('PAN-1', 'in-review')],
    ['changes requested', 'review', {}, derived('PAN-1', 'changes-requested')],
    ['working with only a planner alive', 'planned', { status: 'In Progress' }, derived('PAN-1', 'working'), [pane('pan-1', 'plan'), pane('PAN-1', 'work', 'exited'), pane('PAN-1', undefined)]],
    ['working with a planner and a work agent', 'building', {}, derived('PAN-1', 'working'), [pane('PAN-1', 'plan', 'idle'), pane('PAN-1', 'work')]],
    ['working with no agent, in Todo', 'building', { status: 'Todo' }, derived('PAN-1', 'working')],
    ['planned', 'planned', { status: 'Todo' }, derived('PAN-1', 'planned')],
    ['backlog, and the tracker says in review', 'not-started', { status: 'In Review' }, derived('PAN-1', 'backlog')],
    ['backlog with a plan, and the tracker says in progress', 'planned', { status: 'In Progress', hasPlan: true }, derived('PAN-1', 'backlog')],
    ['nothing derived, and the tracker says in progress', 'not-started', { status: 'In Progress' }, null],
    ['nothing derived with a plan, and the tracker says in review', 'planned', { status: 'In Review', hasPlan: true }, null],
    ['nothing derived, and the children of a Rally feature are in progress', 'not-started', { derivedStatus: 'in_progress' }, null],
    ['nothing derived, and a person moved the card to review', 'not-started', { targetCanonicalState: 'in_review' }, null],
    ['nothing derived, and the shadow status is closed', 'done', { shadowStatus: 'closed', status: 'In Progress' }, null],
    ['backlog with a plan', 'planned', { hasPlan: true }, derived('PAN-1', 'backlog')],
    ['parked, also with a plan', 'not-started', { hasPlan: true, status: 'In Progress' }, derived('PAN-1', 'parked')],
    ['backlog', 'not-started', {}, derived('PAN-1', 'backlog')],
    ['nothing derived, and a status that Overdeck does not know', 'not-started', { status: 'Someday' }, null],
  ];

  it.each(rows)('%s: %s', (_fact, group, over, state, panes) => {
    const selection = select([issue('PAN-1', over)], { derived: state ? [state] : [], panes });
    expect(idsOf(selection)).toEqual(group === null ? {} : { [group]: ['PAN-1'] });
    expect(selection.total).toBe(group === null ? 0 : 1);
  });

  it('has no issue under Building or Review and merge whose row says "Not started"', () => {
    const states: Array<DerivedIssueStateName | null> = [null, 'backlog', 'parked', 'planned', 'working', 'in-review', 'changes-requested', 'ready'];
    const said = states.flatMap((state) => ['Backlog', 'Todo', 'In Progress', 'In Review', 'Someday'].flatMap((status) => [false, true].flatMap((hasPlan) => {
      const row = issue('PAN-1', { status, hasPlan });
      const known = state ? derived('PAN-1', state) : undefined;
      const group = select([row], { derived: known ? [known] : [] }).groups.find((one) => one.issues.length > 0)!.id;
      return group === 'building' || group === 'review' ? [issueStateWords({ derived: known, issue: row, standing: null, now: 0 }).text] : [];
    })));
    expect(said).toHaveLength(40);
    expect(said).not.toContain(ISSUE_WORDS.notStarted);
  });

  it('gives all five groups in the order of the Board, also empty ones, with their titles', () => {
    const { groups } = select([]);
    expect(groups.map((group) => group.id)).toEqual([...WORK_GROUP_IDS]);
    expect(groups.map((group) => group.title)).toEqual(['Not started', 'Planned', 'Building', 'Review and merge', 'Done']);
  });

  it('gives the List its own order', () => {
    expect(listOrder(select([]).groups).map((group) => group.id)).toEqual(['building', 'review', 'planned', 'not-started', 'done']);
  });
});

describe('the filters of Work', () => {
  const issues = [
    issue('PAN-1'),
    issue('PAN-2', { labels: ['ready'] }),
    issue('PAN-3'),
    issue('PAN-4'),
    issue('PAN-5'),
    issue('MIN-6', { title: 'Repair the board' }),
    issue('PAN-7', { status: 'Done', labels: ['closed-out'] }),
    issue('PAN-8', { labels: ['ready'] }),
  ];
  const states = [
    derived('PAN-3', 'working', pr({ checks: 'red' })),
    derived('PAN-4', 'in-review', pr({ checks: 'green', mergeable: false })),
    derived('PAN-5', 'ready', pr({ checks: 'green', mergeable: true })),
    derived('PAN-8', 'planned'),
  ];
  const run = (given: Omit<Given, 'derived'>) => select(issues, { ...given, derived: states });

  it('shows every issue but a closed-out one without a filter', () => {
    const selection = run({});
    expect(idsOf(selection)).toEqual({ 'not-started': ['PAN-1', 'PAN-2', 'MIN-6'], planned: ['PAN-8'], building: ['PAN-3'], review: ['PAN-4', 'PAN-5'] });
    expect(selection.counts).toEqual({ 'not-started': 3, planned: 1, building: 1, review: 2, done: 0 });
    expect(selection.total).toBe(7);
  });

  it('shows one group with `phase`, and counts the others as before', () => {
    const selection = run({ filters: { phase: 'review' } });
    expect(selection.groups.map((group) => group.id)).toEqual(['review']);
    expect(selection.counts).toEqual(run({}).counts);
    expect(selection.total).toBe(2);
  });

  it('takes "Blocked" and "Not ready to merge" in every group', () => {
    expect(idsOf(run({ filters: { blocked: true } }))).toEqual({ building: ['PAN-3'], review: ['PAN-4'] });
    expect(idsOf(run({ filters: { noPr: true } }))).toEqual({ building: ['PAN-3'], review: ['PAN-4'] });
    expect(run({ filters: { blocked: true, phase: 'review' } }).counts.building).toBe(1);
  });

  it('takes "Ready to start" only among what is not started', () => {
    expect(idsOf(run({ filters: { ready: true } }))).toEqual({ 'not-started': ['PAN-2'] });
  });

  it('shows closed-out issues with "Include closed-out"', () => {
    expect(idsOf(run({ filters: { closedOut: true } })).done).toEqual(['PAN-7']);
  });

  it('filters by project and by search', () => {
    expect(idsOf(run({ project: 'min' }))).toEqual({ 'not-started': ['MIN-6'] });
    expect(idsOf(run({ query: ' BOARD ' }))).toEqual({ 'not-started': ['MIN-6'] });
    expect(idsOf(run({ query: 'pan-4' }))).toEqual({ review: ['PAN-4'] });
  });

  it('shows all canceled issues by their kind, also without "Include closed-out", and ignores the group', () => {
    const canceled = [
      issue('PAN-10', { status: "Won't Do", labels: ['closed-out'] }), issue('PAN-11', { status: 'Canceled' }),
      issue('PAN-12', { status: 'Duplicate' }), issue('PAN-13', { status: 'Canceled', priority: 1 }),
    ];
    const selection = select(canceled, { filters: { show: 'canceled', phase: 'building' } });
    expect(idsOf(selection)).toEqual({ canceled: ['PAN-13', 'PAN-11'], duplicate: ['PAN-12'], 'won-t-do': ['PAN-10'] });
    expect(listOrder(selection.groups)).toEqual(selection.groups);
    expect(selection.total).toBe(4);
    expect(idsOf(select(canceled, { filters: { show: 'canceled' }, query: 'pan-12' }))).toEqual({ duplicate: ['PAN-12'] });
  });
});

describe('the order of Work', () => {
  it('sorts by priority and then by the last change, or by time with `sort`', () => {
    const issues = [
      issue('PAN-1', { priority: 3, updatedAt: '2026-12-02T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' }),
      issue('PAN-2', { priority: 3, updatedAt: '2026-12-03T00:00:00Z', createdAt: '2026-11-03T00:00:00Z' }),
      issue('PAN-3', { priority: 1, createdAt: '2026-11-02T00:00:00Z' }),
    ];
    expect(idsOf(select(issues))['not-started']).toEqual(['PAN-3', 'PAN-2', 'PAN-1']);
    expect(idsOf(select(issues, { filters: { sort: 'newest' } }))['not-started']).toEqual(['PAN-2', 'PAN-3', 'PAN-1']);
    expect(idsOf(select(issues, { filters: { sort: 'open' } }))['not-started']).toEqual(['PAN-1', 'PAN-3', 'PAN-2']);
  });

  it('puts what somebody does without Overdeck first in its group, but only by priority', () => {
    const issues = [
      issue('PAN-1', { priority: 1, createdAt: '2026-11-04T00:00:00Z' }),
      issue('MIN-2', { priority: 4, status: 'In Progress', createdAt: '2026-11-03T00:00:00Z' }),
      issue('MIN-3', { priority: 2, status: 'In Review', createdAt: '2026-11-02T00:00:00Z' }),
      issue('PAN-4', { priority: 1, hasPlan: true }), issue('MIN-5', { priority: 0, hasPlan: true, status: 'In Progress' }),
      issue('PAN-6', { priority: 2, status: 'In Progress' }), issue('PAN-7', { priority: 0 }),
    ];
    // Overdeck knows a plan of PAN-6, so its own state counts.
    const given = { derived: [derived('PAN-6', 'planned')] };
    expect(idsOf(select(issues, given))).toEqual({ 'not-started': ['MIN-3', 'MIN-2', 'PAN-1', 'PAN-7'], planned: ['MIN-5', 'PAN-4', 'PAN-6'] });
    expect(idsOf(select(issues, { ...given, filters: { sort: 'newest' } }))['not-started']).toEqual(['PAN-7', 'PAN-1', 'MIN-2', 'MIN-3']);
  });

  const finished = Array.from({ length: DONE_LIMIT + 3 }, (_, index) =>
    issue(`PAN-${100 + index}`, { status: 'Done', completedAt: `2026-12-${String(index + 1).padStart(2, '0')}T00:00:00Z` }));

  it('limits Done to the newest, and `done=all` shows the rest', () => {
    const limited = select(finished).groups.at(-1)!;
    expect(limited.issues).toHaveLength(DONE_LIMIT);
    expect(limited.issues[0]!.identifier).toBe(finished.at(-1)!.identifier);
    expect(limited.more).toBe(3);
    expect(select(finished).counts.done).toBe(DONE_LIMIT + 3);
    expect(select(finished).total).toBe(DONE_LIMIT + 3);
    expect(select(finished, { filters: { doneAll: true } }).groups.at(-1)).toMatchObject({ more: 0, issues: { length: DONE_LIMIT + 3 } });
  });

  it('puts merged issues that wait for their close-out first in Done, and never cuts them off', () => {
    const open = Array.from({ length: DONE_LIMIT + 1 }, (_, index) => issue(`PAN-${index + 1}`, { status: 'In Review' }));
    const states = [...open, finished[0]!].map((row) => derived(row.identifier, 'merged'));
    const one = select([...finished, open[0]!], { derived: states }).groups.at(-1)!;
    expect(one.issues[0]!.identifier).toBe('PAN-1');
    expect(one.issues).toHaveLength(DONE_LIMIT);
    const many = select([...finished, ...open], { derived: states }).groups.at(-1)!;
    expect(many.issues.map((row) => row.identifier).sort()).toEqual(open.map((row) => row.identifier).sort());
    expect(many.more).toBe(finished.length);
  });
});

describe('sections by project or by label', () => {
  const project = (id: string, name: string) => ({ project: { id, name } }) as Partial<Issue>;
  const { groups } = select([
    issue('PAN-1', { labels: ['ui', 'bug', 'ui'], ...project('b', 'Beta') }), issue('PAN-2', { labels: ['bug'], ...project('a', 'Alpha') }), issue('PAN-3', { hasPlan: true }),
  ]);
  const read = (by: 'project' | 'label') => sectionsBy(groups, by).map((section) => [section.id, section.title, section.issues.map((row) => row.identifier)]);

  it('puts an issue with two labels in both sections, and one without a label last', () => {
    expect(read('label')).toEqual([['label:bug', 'bug', ['PAN-1', 'PAN-2']], ['label:ui', 'ui', ['PAN-1']], ['label:', 'No label', ['PAN-3']]]);
  });

  it('puts each issue in the section of its project', () => {
    expect(read('project')).toEqual([['project:a', 'Alpha', ['PAN-2']], ['project:b', 'Beta', ['PAN-1']], ['project:', 'No project', ['PAN-3']]]);
  });
});

describe('the pull request of an issue', () => {
  it('is blocked with red checks or a conflict, and not after the merge', () => {
    expect(isBlockedFromMerge(derived('A-1', 'in-review', pr({ checks: 'red' })))).toBe(true);
    expect(isBlockedFromMerge(derived('A-1', 'ready', pr({ mergeable: false })))).toBe(true);
    expect(isBlockedFromMerge(derived('A-1', 'merged', pr({ checks: 'red' })))).toBe(false);
    expect(isBlockedFromMerge(derived('A-1', 'in-review'))).toBe(false);
  });

  it('is not ready to merge while it is open and the state is not ready', () => {
    expect(isOpenMergeRequest(derived('A-1', 'in-review', pr({})))).toBe(true);
    expect(isOpenMergeRequest(derived('A-1', 'ready', pr({})))).toBe(false);
    expect(isOpenMergeRequest(undefined)).toBe(false);
  });
});

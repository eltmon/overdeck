import { describe, expect, it } from 'vitest';
import { epicCounts, epicSignal, epicTicketState, isReadyToMerge, loosePullRequestState, type EpicTicketStateInput } from '../../../../src/lib/epics/epic-state.js';

type Pr = EpicTicketStateInput['pullRequests'][number];
type Tracker = NonNullable<EpicTicketStateInput['tracker']>;

const open = (over: Partial<Pr> = {}): Pr => ({ state: 'open', isDraft: false, checks: 'passing', review: 'none', mergeable: true, ...over });
const settled = (state: 'merged' | 'closed' | 'unknown'): Pr => ({ state, isDraft: false, checks: null, review: null, mergeable: null });
const tracker = (over: Partial<Tracker> = {}): Tracker => ({ done: false, cancelled: false, started: false, status: 'To Do', ...over });
const stateOf = (over: Partial<EpicTicketStateInput> = {}) =>
  epicTicketState({ trackerName: 'Jira', tracker: tracker(), pullRequests: [], agentLive: false, overdeckReady: false, ...over });

describe('isReadyToMerge', () => {
  it.each([
    ['approved on the forge', { review: 'approved' }, false, true],
    ['approved by the merge gate', { review: 'none' }, true, true],
    ['approved, and it waits for another one', { review: 'approved', waiting: true }, false, true],
    ['approved by nobody', { review: 'none' }, false, false],
    ['merged', { review: 'approved', state: 'merged' }, true, false],
    ['a draft', { review: 'approved', isDraft: true }, true, false],
    ['a conflict', { review: 'approved', mergeable: false }, true, false],
    ['unknown mergeability', { review: 'approved', mergeable: null }, true, false],
    ['failing checks', { review: 'approved', checks: 'failing' }, true, false],
    ['running checks', { review: 'approved', checks: 'running' }, true, false],
    ['unknown checks', { review: 'approved', checks: 'unknown' }, true, false],
  ] as Array<[string, Partial<Pr>, boolean, boolean]>)('%s', (_name, over, overdeckReady, expected) => {
    expect(isReadyToMerge(open(over), overdeckReady)).toBe(expected);
  });
});

describe('epicTicketState', () => {
  const rows: Array<[string, Partial<EpicTicketStateInput>, string, string]> = [
    ['1 tracker not read', { tracker: null, pullRequests: [open()], agentLive: true }, 'unknown', 'Status unknown: Jira did not answer'],
    ['2 done', { tracker: tracker({ done: true, status: 'Done' }), agentLive: true }, 'finished', 'Closed'],
    ['2 cancelled', { tracker: tracker({ done: true, cancelled: true }) }, 'finished', 'Closed'],
    ['0 replaced', { replacedBy: 'ABC-7', pullRequests: [open({ waiting: true })] }, 'finished', 'Replaced by ABC-7'],
    ['0 replaced, tracker not read', { replacedBy: 'ABC-7', tracker: null }, 'finished', 'Replaced by ABC-7'],
    ['2a an open pull request waits', { pullRequests: [open({ checks: 'failing', waiting: true })], attention: 'needs-you', agentLive: true }, 'blocked', 'Blocked'],
    ['2a done with one that waits', { tracker: tracker({ done: true }), pullRequests: [open({ waiting: true })] }, 'blocked', 'Blocked'],
    ['2a only a merged one waits', { pullRequests: [{ ...settled('merged'), waiting: true }] }, 'merged-not-finished', 'Merged, To Do'],
    ['3 an agent asks', { attention: 'needs-you', pullRequests: [open({ checks: 'failing' })] }, 'needs-you', 'Needs you'],
    ['4 checks failing', { pullRequests: [open({ checks: 'failing', review: 'changes-requested' })], agentLive: true }, 'needs-you', 'In review, a test failed'],
    ['5 changes requested', { pullRequests: [open({ review: 'changes-requested' })] }, 'needs-you', 'Changes requested'],
    ['6 approved on the forge', { pullRequests: [open({ review: 'approved' })] }, 'needs-you', 'Approved, waits for the merge'],
    ['6 approved by the merge gate', { pullRequests: [open()], overdeckReady: true }, 'needs-you', 'Approved, waits for the merge'],
    ['7 awaiting push', { attention: 'awaiting-push', agentLive: true }, 'needs-you', 'Ready, waiting for your push'],
    ['7 work not started', { attention: 'work-not-started' }, 'needs-you', 'Planned, not started'],
    ['7 no network in Docker', { attention: 'work-not-started', waitsForDockerRoom: true }, 'needs-you', 'Waits for room in Docker'],
    ['11 no network in Docker yet', { waitsForDockerRoom: true, tracker: tracker({ started: true }) }, 'not-started', 'Waits for room in Docker'],
    ['8 live agent', { agentLive: true, pullRequests: [open({ checks: 'running' })] }, 'in-progress', 'Building'],
    ['9 open, checks running', { pullRequests: [open(), open({ checks: 'running' })] }, 'in-progress', 'In review'],
    ['9 open', { pullRequests: [open()] }, 'in-progress', 'In review'],
    ['10 merged with a status', { pullRequests: [settled('merged')], tracker: tracker({ started: true, status: 'In QA' }) }, 'merged-not-finished', 'Merged, In QA'],
    ['10 merged without a status', { pullRequests: [settled('merged')], tracker: tracker({ status: null }) }, 'merged-not-finished', 'Merged, not finished'],
    ['11 started without a status', { tracker: tracker({ started: true, status: null }) }, 'in-progress', 'In progress in Jira'],
    ['12 nothing', {}, 'not-started', 'Not started'],
  ];

  it.each(rows)('row %s', (_name, input, state, text) => {
    expect(stateOf(input)).toEqual({ state, text });
  });

  it('a ticket "In QA" with no pull request and no agent is in progress', () => {
    expect(stateOf({ tracker: tracker({ started: true, status: 'In QA' }) })).toEqual({ state: 'in-progress', text: 'In QA in Jira' });
  });

  it('one merged and one open pull request is in progress, never merged', () => {
    expect(stateOf({ pullRequests: [settled('merged'), open()] }).state).toBe('in-progress');
  });

  it('a done ticket with an open pull request is not finished', () => {
    expect(stateOf({ tracker: tracker({ done: true }), pullRequests: [open()] })).toEqual({ state: 'in-progress', text: 'In review' });
  });

  it.each([
    ['unknown checks', { checks: 'unknown' }],
    ['running checks', { checks: 'running' }],
    ['a draft', { isDraft: true }],
    ['unknown mergeability', { mergeable: null }],
    ['a conflict', { mergeable: false }],
  ] as Array<[string, Partial<Pr>]>)('an approved pull request with %s is never ready to merge', (_name, over) => {
    const result = stateOf({ pullRequests: [open({ review: 'approved', ...over })], overdeckReady: true });
    expect(result.state).toBe('in-progress');
    expect(result.text).not.toBe('Approved, waits for the merge');
  });

  it.each(['closed', 'unknown'] as const)('only a pull request that is %s leaves an open ticket not started', (state) => {
    expect(stateOf({ pullRequests: [settled(state)] })).toEqual({ state: 'not-started', text: 'Not started' });
  });

  it.each(['stuck', 'api-error', 'pr-outside-pipeline'] as const)('attention %s does not ask for the operator', (attention) => {
    expect(stateOf({ attention, agentLive: true })).toEqual({ state: 'in-progress', text: 'Building' });
  });
});

describe('loosePullRequestState', () => {
  it.each<[string, Pr, string, string]>([
    ['unread', settled('unknown'), 'unknown', 'Could not be read'],
    ['merged', { ...settled('merged'), waiting: true }, 'finished', 'Merged'],
    ['closed', settled('closed'), 'finished', 'Closed without merging'],
    ['waiting', open({ waiting: true, checks: 'failing' }), 'blocked', 'Blocked'],
    ['failing', open({ checks: 'failing' }), 'needs-you', 'In review, a test failed'],
    ['sent back', open({ review: 'changes-requested' }), 'needs-you', 'Changes requested'],
    ['approved', open({ review: 'approved' }), 'needs-you', 'Approved, waits for the merge'],
    ['running', open({ checks: 'running' }), 'in-progress', 'In review'],
    ['approved, checks unknown', open({ review: 'approved', checks: 'unknown' }), 'in-progress', 'In review'],
  ])('%s', (_name, pr, state, text) => {
    expect(loosePullRequestState(pr)).toEqual({ state, text });
  });
});

describe('epicSignal', () => {
  const needed = epicCounts(['finished', 'finished']);
  const working = epicCounts(['finished', 'in-progress']);
  it.each<[string, Parameters<typeof epicSignal>[0], ReturnType<typeof epicSignal>]>([
    ['finished in the tracker', { finished: true, needed, states: ['needs-you'] }, { name: 'finished', count: 0 }],
    ['needs you before blocked', { finished: false, needed: working, states: ['blocked', 'needs-you', 'blocked'] }, { name: 'needs-you', count: 1 }],
    ['work finished before a blocked optional one', { finished: false, needed, states: ['finished', 'finished', 'blocked'] }, { name: 'work-finished', count: 0 }],
    ['blocked', { finished: false, needed: working, states: ['blocked', 'in-progress', 'blocked'] }, { name: 'blocked', count: 2 }],
    ['nothing needed', { finished: false, needed: epicCounts([]), states: [] }, { name: 'in-progress', count: 0 }],
  ])('%s', (_name, input, signal) => {
    expect(epicSignal(input)).toEqual(signal);
  });
});

describe('epicCounts', () => {
  it('counts every state, zeros included', () => {
    expect(epicCounts(['finished', 'finished', 'needs-you'])).toEqual({
      total: 3,
      byState: { unknown: 0, finished: 2, blocked: 0, 'needs-you': 1, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0 },
    });
  });
});

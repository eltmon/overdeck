import { describe, expect, it } from 'vitest';
import { epicCounts, epicTicketState, type EpicTicketStateInput } from '../../../../src/lib/epics/epic-state.js';

type Pr = EpicTicketStateInput['pullRequests'][number];
type Tracker = NonNullable<EpicTicketStateInput['tracker']>;

const open = (over: Partial<Pr> = {}): Pr => ({ state: 'open', isDraft: false, checks: 'passing', review: 'none', mergeable: true, ...over });
const settled = (state: 'merged' | 'closed' | 'unknown'): Pr => ({ state, isDraft: false, checks: null, review: null, mergeable: null });
const tracker = (over: Partial<Tracker> = {}): Tracker => ({ done: false, cancelled: false, started: false, status: 'To Do', ...over });
const stateOf = (over: Partial<EpicTicketStateInput> = {}) =>
  epicTicketState({ trackerName: 'Jira', tracker: tracker(), pullRequests: [], agentLive: false, overdeckReady: false, ...over });

describe('epicTicketState', () => {
  const rows: Array<[string, Partial<EpicTicketStateInput>, string, string]> = [
    ['1 tracker not read', { tracker: null, pullRequests: [open()], agentLive: true }, 'unknown', 'Status unknown: Jira did not answer'],
    ['2 done', { tracker: tracker({ done: true, status: 'Done' }), agentLive: true }, 'finished', 'Finished'],
    ['2 cancelled', { tracker: tracker({ done: true, cancelled: true }) }, 'finished', 'Closed'],
    ['3 an agent asks', { attention: 'needs-you', pullRequests: [open({ checks: 'failing' })] }, 'needs-you', 'Needs you'],
    ['4 checks failing', { pullRequests: [open({ checks: 'failing', review: 'changes-requested' })], agentLive: true }, 'needs-you', 'Checks failing'],
    ['5 changes requested', { pullRequests: [open({ review: 'changes-requested' })] }, 'needs-you', 'Changes requested'],
    ['6 approved on the forge', { pullRequests: [open({ review: 'approved' })] }, 'needs-you', 'Ready to merge'],
    ['6 approved by the merge gate', { pullRequests: [open()], overdeckReady: true }, 'needs-you', 'Ready to merge'],
    ['7 awaiting push', { attention: 'awaiting-push', agentLive: true }, 'needs-you', 'Waiting for your push'],
    ['7 work not started', { attention: 'work-not-started' }, 'needs-you', 'Work not started'],
    ['8 live agent', { agentLive: true, pullRequests: [open({ checks: 'running' })] }, 'in-progress', 'Agent working'],
    ['9 open, checks running', { pullRequests: [open(), open({ checks: 'running' })] }, 'in-progress', 'Checks running'],
    ['9 open', { pullRequests: [open()] }, 'in-progress', 'Pull request open'],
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
    expect(stateOf({ tracker: tracker({ done: true }), pullRequests: [open()] })).toEqual({ state: 'in-progress', text: 'Pull request open' });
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
    expect(result.text).not.toBe('Ready to merge');
  });

  it.each(['closed', 'unknown'] as const)('only a pull request that is %s leaves an open ticket not started', (state) => {
    expect(stateOf({ pullRequests: [settled(state)] })).toEqual({ state: 'not-started', text: 'Not started' });
  });

  it.each(['stuck', 'api-error', 'pr-outside-pipeline'] as const)('attention %s does not ask for the operator', (attention) => {
    expect(stateOf({ attention, agentLive: true })).toEqual({ state: 'in-progress', text: 'Agent working' });
  });
});

describe('epicCounts', () => {
  it('counts every state, zeros included', () => {
    expect(epicCounts(['finished', 'finished', 'needs-you'])).toEqual({
      total: 3,
      byState: { unknown: 0, finished: 2, 'needs-you': 1, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0 },
    });
  });
});

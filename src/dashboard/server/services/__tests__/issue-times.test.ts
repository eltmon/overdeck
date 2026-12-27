/** PAN-7616: the times of the derived states, from the event store that is read once. */
import type { DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StoredEvent } from '../../event-store.js';

const mocks = vi.hoisted(() => ({
  queryByTypesSince: vi.fn(),
  listeners: new Set<(event: unknown) => void>(),
  journal: vi.fn((_: string): unknown[] => []),
  starts: vi.fn((_: string): unknown[] => []),
  runGh: vi.fn(),
}));
vi.mock('../../event-store.js', () => ({
  getEventStore: () => ({
    queryByTypesSince: mocks.queryByTypesSince,
    subscribe: (listener: (event: unknown) => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
  }),
}));
vi.mock('../../../../lib/cloister/pipeline-journal.js', () => ({ readPipelineJournal: mocks.journal }));
vi.mock('../../../../lib/cloister/delivery-timelines.js', () => ({ deliveryStartsOfIssue: mocks.starts }));
vi.mock('../../../../lib/overdeck/issue-projects.js', () => ({
  getReviewWorkspacePath: (issueId: string) => { if (issueId === 'PAN-666') throw new Error('damaged record'); return `/w/${issueId}`; },
}));
vi.mock('../../../../lib/projects.js', () => ({ resolveProjectFromIssueSync: (issueId: string) => ({ projectKey: issueId.startsWith('PAN-') ? 'overdeck' : 'other' }) }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));

import { addIssueTimes, startIssueTimes } from '../issue-times.js';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const event = (type: string, minutes: number, payload: object): StoredEvent => ({ sequence: 1, type, timestamp: ago(minutes), payload });
const journaled = (issueId: string, minutes: number, type: string, data?: object) => event('pipeline.journal', minutes, { issueId, entry: { at: ago(minutes), type, issueId, data } });
const statesOf = (...states: DerivedIssueState[]) => new Map(states.map((state) => [state.issueId, state]));
const emit = (stored: StoredEvent) => { for (const listener of mocks.listeners) listener(stored); };

describe('the times of issues', () => {
  let stop: () => void = () => {};
  const onStep = vi.fn();
  const start = (events: StoredEvent[] = []) => { mocks.queryByTypesSince.mockReturnValue(events); stop = startIssueTimes(onStep); };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.clearAllMocks();
    mocks.journal.mockReturnValue([]);
    mocks.starts.mockReturnValue([]);
  });
  afterEach(() => { stop(); mocks.listeners.clear(); vi.useRealTimers(); });

  it('need one read of the event store for 100 states, and no call to GitHub', () => {
    start([journaled('PAN-1', 30, 'review.requested')]);
    for (let n = 0; n < 100; n += 1) {
      const issueId = `PAN-${n + 1}`;
      addIssueTimes(statesOf({ issueId, state: 'in-review' }), 'overdeck');
    }
    expect(mocks.queryByTypesSince).toHaveBeenCalledTimes(1);
    expect(mocks.runGh).not.toHaveBeenCalled();
    expect(addIssueTimes(statesOf({ issueId: 'PAN-1', state: 'in-review' }), 'overdeck').get('PAN-1')!.times)
      .toEqual({ spans: [{ step: 'review', from: NOW - 30 * 60_000 }] });
  });

  it('follow the events, each of which tells of the new step once', () => {
    start();
    emit(event('planning.started', 40, { issueId: 'PAN-2', sessionName: 's' }));
    expect(onStep.mock.calls).toEqual([['PAN-2']]);
    emit(journaled('PAN-1', 10, 'review.requested'));
    expect(onStep.mock.calls).toEqual([['PAN-2'], ['PAN-1']]);
    emit(journaled('PAN-1', 5, 'verification.failed'));
    emit(event('issue.statusChanged', 4, { issueId: 'PAN-1', canonicalStatus: 'todo' }));
    emit(event('agent.started', 4, { issueId: 'PAN-1' }));
    expect(onStep).toHaveBeenCalledTimes(2);
    const state: DerivedIssueState = { issueId: 'PAN-2', state: 'working', plan: 'planning' };
    expect(addIssueTimes(statesOf(state), 'overdeck').get('PAN-2')!.times!.spans).toEqual([{ step: 'plan', from: NOW - 40 * 60_000 }]);
  });

  it('ask again for an issue that was derived before the events were read', () => {
    const states = statesOf({ issueId: 'PAN-1', state: 'in-review' }, { issueId: 'PAN-3', state: 'in-review' });
    expect(addIssueTimes(states, 'overdeck')).toBe(states);
    start([journaled('PAN-1', 30, 'review.requested')]);
    expect(onStep.mock.calls).toEqual([['PAN-1']]);
  });

  it('leave the states as they are when the events cannot be read', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.queryByTypesSince.mockImplementation(() => { throw new Error('locked'); });
    stop = startIssueTimes(onStep);
    const states = statesOf({ issueId: 'PAN-1', state: 'in-review' });
    expect(addIssueTimes(states, 'overdeck')).toBe(states);
  });

  it('of one damaged issue do not hide the others', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    start();
    const damaged: DerivedIssueState = { issueId: 'PAN-666', state: 'in-review' };
    const added = addIssueTimes(statesOf(damaged, { issueId: 'PAN-1', state: 'in-review' }), 'overdeck');
    expect(added.get('PAN-666')).toEqual(damaged);
    expect(added.get('PAN-1')!.times).toEqual({ spans: [{ step: 'review', from: null }] });
  });

  it('take older steps from the workspace, and the build of a merged issue from its delivery timeline', () => {
    start([journaled('PAN-1', 30, 'review.requested'), journaled('PAN-1', 10, 'merge.completed')]);
    mocks.journal.mockReturnValue([{ at: ago(90), type: 'handoff.started' }, { at: ago(30), type: 'review.requested' }]);
    expect(addIssueTimes(statesOf({ issueId: 'PAN-1', state: 'merged' }), 'overdeck').get('PAN-1')!.times!.spans.map(({ step }) => step)).toEqual(['build', 'review', 'restart']);
    expect(mocks.starts).not.toHaveBeenCalled();
    mocks.journal.mockReturnValue([]);
    mocks.starts.mockReturnValue([{ way: 'conversation', startedAt: NOW - 100 * 60_000, workStartedAt: null, openedAt: NOW - 31 * 60_000 }]);
    expect(addIssueTimes(statesOf({ issueId: 'PAN-1', state: 'merged' }), 'overdeck').get('PAN-1')!.times!.spans[0])
      .toEqual({ step: 'build', from: NOW - 100 * 60_000, to: NOW - 31 * 60_000 });
  });

  it('never call a build a wait for a start, and take it from the delivery timeline once merged', () => {
    start([journaled('PAN-1', 90, 'planning.finalized'), journaled('PAN-1', 30, 'review.requested')]);
    const spansOf = (state: DerivedIssueState) => addIssueTimes(statesOf(state), 'overdeck').get('PAN-1')!.times!.spans;
    expect(spansOf({ issueId: 'PAN-1', state: 'in-review' })).toEqual([{ step: 'review', from: NOW - 30 * 60_000 }]);
    emit(journaled('PAN-1', 10, 'merge.completed'));
    mocks.starts.mockReturnValue([{ way: 'pipeline', startedAt: NOW - 95 * 60_000, workStartedAt: NOW - 80 * 60_000, openedAt: NOW - 31 * 60_000 }]);
    expect(spansOf({ issueId: 'PAN-1', state: 'merged' }).slice(0, 2)).toEqual([
      { step: 'plan', from: NOW - 95 * 60_000, to: NOW - 80 * 60_000 }, { step: 'build', from: NOW - 80 * 60_000, to: NOW - 31 * 60_000 },
    ]);
  });

  it('of a closed issue are kept for 24 hours, and an issue in the backlog has none', () => {
    const closed: DerivedIssueState = { issueId: 'PAN-1', state: 'closed' };
    const backlog: DerivedIssueState = { issueId: 'PAN-2', state: 'backlog' };
    start([journaled('PAN-1', 30, 'merge.completed'), event('issue.statusChanged', 10, { issueId: 'PAN-1', canonicalStatus: 'done' })]);
    const added = addIssueTimes(statesOf(closed, backlog), 'overdeck');
    expect(added.get('PAN-1')!.times!.spans).toEqual([{ step: 'closing', from: NOW - 30 * 60_000, to: NOW - 10 * 60_000 }]);
    expect(added.get('PAN-2')).toEqual(backlog);
    vi.setSystemTime(NOW + 24 * 60 * 60_000);
    expect(addIssueTimes(statesOf(closed), 'overdeck').get('PAN-1')).toEqual(closed);
  });

  it('say what is usual in the same project, computed again after an hour', () => {
    const finished = (project: string, count: number) => Array.from({ length: count }, (_, n) => [
      journaled(`${project}-${100 + n}`, 60, 'review.requested'), journaled(`${project}-${100 + n}`, 50 - n, 'merge.completed'),
    ]).flat();
    start([...finished('PAN', 5), ...finished('BOT', 4)]);
    const usual = (issueId: string, project: string) => addIssueTimes(statesOf({ issueId, state: 'in-review' }), project).get(issueId)!.times!.usual;
    expect(usual('PAN-1', 'overdeck')).toEqual({ review: 12 * 60_000 });
    expect(usual('BOT-1', 'other')).toBeUndefined();
    for (const stored of finished('BOT', 5).slice(8)) emit(stored);
    expect(usual('BOT-1', 'other')).toBeUndefined();
    vi.setSystemTime(NOW + 60 * 60_000);
    expect(usual('BOT-1', 'other')).toEqual({ review: 12 * 60_000 });
  });
});

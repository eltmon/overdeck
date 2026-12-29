/** PAN-7978: how the start of an issue went, from the event store into its derived state. */
import type { DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StoredEvent } from '../../event-store.js';

const mocks = vi.hoisted(() => ({
  queryByTypesSince: vi.fn(),
  listeners: new Set<(event: unknown) => void>(),
  agents: new Map<string, Record<string, unknown>>(),
}));
vi.mock('../../event-store.js', () => ({
  getEventStore: () => ({
    queryByTypesSince: mocks.queryByTypesSince,
    subscribe: (listener: (event: unknown) => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
  }),
}));
vi.mock('../../../../lib/agents/agent-state-read.js', () => ({ getAgentState: (id: string) => mocks.agents.get(id) ?? null }));

import { addIssueStart, startIssueStarts } from '../issue-start.js';

const RESTARTED = 'Overdeck restarted during the start.';
const at = (minute: number) => new Date(Date.parse('2026-12-29T12:00:00.000Z') + minute * 60_000).toISOString();
const event = (minute: number, payload: unknown): StoredEvent => ({ sequence: minute, type: 'issue.start', timestamp: at(minute), payload });
const start = (minute: number, phase: string, more: object = {}) => event(minute, { issueId: 'PAN-1', step: 'plan', phase, ...more });
const emit = (stored: StoredEvent) => { for (const listener of mocks.listeners) listener(stored); };
const startOf = (state: Partial<DerivedIssueState> = {}) => {
  const full: DerivedIssueState = { issueId: 'PAN-1', state: 'backlog', ...state };
  return addIssueStart(new Map([[full.issueId, full]])).get(full.issueId)!.start;
};

describe('the start of an issue', () => {
  let stop: () => void = () => {};
  const onChange = vi.fn();
  const run = (events: StoredEvent[] = []) => { mocks.queryByTypesSince.mockReturnValue(events); stop = startIssueStarts(onChange); };

  beforeEach(() => { vi.clearAllMocks(); mocks.agents.clear(); });
  afterEach(() => { stop(); mocks.listeners.clear(); });

  it('is "preparing" from the moment it is accepted, on its own issue only', () => {
    run();
    emit(start(1, 'accepted'));
    const states = new Map<string, DerivedIssueState>([
      ['PAN-1', { issueId: 'PAN-1', state: 'backlog' }],
      ['PAN-2', { issueId: 'PAN-2', state: 'backlog' }],
    ]);
    const added = addIssueStart(states);
    expect(added.get('PAN-1')!.start).toEqual({ phase: 'preparing', step: 'plan', at: at(1) });
    expect(added.get('PAN-2')).toEqual({ issueId: 'PAN-2', state: 'backlog' });
    expect(onChange.mock.calls).toEqual([['PAN-1']]);
  });

  it('is gone when it ended, and every record asks for a new state', () => {
    run();
    emit(start(1, 'accepted'));
    emit(start(2, 'ended'));
    expect(startOf()).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('is "failed" with the reason, and "preparing" again after a second start', () => {
    run();
    emit(start(1, 'accepted'));
    emit(start(2, 'failed', { reason: 'no model' }));
    expect(startOf()).toEqual({ phase: 'failed', step: 'plan', at: at(2), reason: 'no model' });
    emit(start(3, 'accepted'));
    expect(startOf()).toEqual({ phase: 'preparing', step: 'plan', at: at(3) });
  });

  it('that failed is read again after a restart, and its state is asked for', () => {
    run([start(1, 'accepted'), start(2, 'failed', { reason: 'no model' })]);
    expect(onChange.mock.calls).toEqual([['PAN-1']]);
    expect(startOf()).toEqual({ phase: 'failed', step: 'plan', at: at(2), reason: 'no model' });
  });

  it.each(['agent-pan-1', 'planning-pan-1'])('that failed is forgotten once %s started later', (id) => {
    run([start(2, 'failed', { reason: 'no model' })]);
    mocks.agents.set(id, { startedAt: at(1) });
    expect(startOf()).toMatchObject({ phase: 'failed' });
    mocks.agents.set(id, { startedAt: at(3) });
    expect(startOf()).toBeUndefined();
    // A crash of the agent long after its start does not bring the old failure back.
    mocks.agents.set(id, { startedAt: at(3), lastFailureAt: at(9) });
    expect(startOf()).toBeUndefined();
  });

  it('that failed is forgotten once its agent was resumed later', () => {
    run([start(2, 'failed', { step: 'work', reason: 'no model' })]);
    mocks.agents.set('agent-pan-1', { startedAt: at(1), lastResumeAt: at(3) });
    expect(startOf()).toBeUndefined();
  });

  it('that failed stays when the later start failed too', () => {
    run([start(2, 'failed', { reason: 'no model' })]);
    mocks.agents.set('agent-pan-1', { startedAt: at(3), lastFailureAt: at(4) });
    expect(startOf()).toMatchObject({ phase: 'failed', reason: 'no model' });
  });

  it('that was open when Overdeck stopped has failed', () => {
    run([start(1, 'accepted')]);
    // The planner's row is written before its launch, so its `startedAt` says nothing.
    mocks.agents.set('planning-pan-1', { startedAt: at(2), status: 'starting' });
    expect(startOf()).toEqual({ phase: 'failed', step: 'plan', at: at(1), reason: RESTARTED });
  });

  it('that was open when Overdeck stopped has not failed when its planner came up', () => {
    run([start(1, 'accepted')]);
    expect(startOf({ state: 'working', plan: 'planning' })).toBeUndefined();
    // Later the planner is gone and its plan is there.
    expect(startOf({ state: 'planned' })).toBeUndefined();
  });

  it('that was open when Overdeck stopped has not failed when its plan is there', () => {
    run([start(1, 'accepted')]);
    expect(startOf({ state: 'planned' })).toBeUndefined();
  });

  it('of the work that was open when Overdeck stopped has failed unless the work agent started after it', () => {
    run([start(2, 'accepted', { step: 'work' })]);
    mocks.agents.set('agent-pan-1', { startedAt: at(1) });
    expect(startOf({ state: 'planned' })).toEqual({ phase: 'failed', step: 'work', at: at(2), reason: RESTARTED });
    mocks.agents.set('agent-pan-1', { startedAt: at(3) });
    expect(startOf({ state: 'working' })).toBeUndefined();
  });

  it('shows while an idle planner is live, but on no issue that is past its start', () => {
    run();
    emit(start(1, 'accepted', { step: 'work' }));
    for (const state of ['backlog', 'parked', 'planned', 'working'] as const) expect(startOf({ state, agentLive: true })).toMatchObject({ phase: 'preparing' });
    for (const state of ['in-review', 'changes-requested', 'ready', 'merged', 'closed'] as const) expect(startOf({ state })).toBeUndefined();
  });

  it('ignores damaged records and other events', () => {
    run([event(1, null), event(1, { issueId: 7, step: 'plan', phase: 'accepted' }), start(1, 'exploded'), start(1, 'failed', { step: 'dance' })]);
    emit({ ...start(2, 'accepted'), type: 'pipeline.journal' });
    expect(startOf()).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('leaves the states as they are when the events cannot be read', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.queryByTypesSince.mockImplementation(() => { throw new Error('locked'); });
    stop = startIssueStarts(onChange);
    expect(startOf()).toBeUndefined();
  });

  it('of one issue whose agent cannot be read does not hide the others', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    run([start(1, 'failed', { reason: 'a' }), start(1, 'failed', { issueId: 'PAN-2', reason: 'b' })]);
    vi.spyOn(mocks.agents, 'get').mockImplementation((id) => { if (id.endsWith('pan-1')) throw new Error('damaged'); return undefined; });
    const added = addIssueStart(new Map<string, DerivedIssueState>([['PAN-1', { issueId: 'PAN-1', state: 'backlog' }], ['PAN-2', { issueId: 'PAN-2', state: 'backlog' }]]));
    vi.restoreAllMocks();
    expect(added.get('PAN-1')!.start).toBeUndefined();
    expect(added.get('PAN-2')!.start).toMatchObject({ reason: 'b' });
  });
});

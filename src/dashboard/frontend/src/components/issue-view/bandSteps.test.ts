import { describe, expect, it } from 'vitest';
import { bandSteps, type BandStepsInput } from './bandSteps';

// PAN-8026 (WI-3): one test per row of the button table, first match wins.

const steps = (over: Partial<BandStepsInput> = {}) => bandSteps({
  cardOpen: false, known: true, state: 'working', closed: false, pausedAgentId: undefined, top: undefined,
  phase: 'WORK_RUNNING', liveWorkAgentId: undefined, pickup: null, closeOut: undefined, now: 0, ...over,
});
const fill = (key: string) => ({ kind: 'action', key, style: 'fill' });
const outline = (key: string) => ({ kind: 'action', key, style: 'outline' });

describe('bandSteps', () => {
  it.each<[string, Partial<BandStepsInput>]>([
    ['a card is open', { cardOpen: true }], ['the state is not known', { known: false }],
  ])('has no button while %s, also with a paused agent', (_name, over) => {
    expect(steps({ phase: 'READY_TO_MERGE', pausedAgentId: 'agent-1', ...over })).toEqual([]);
  });

  it('unparks a parked issue, also with a paused agent (PAN-8032)', () => {
    expect(steps({ state: 'parked', phase: 'PLANNED_IDLE', pickup: 'parked', pausedAgentId: 'agent-1' })).toEqual([{ kind: 'unpark', style: 'fill' }]);
    expect(steps({ state: 'parked', cardOpen: true })).toEqual([]);
    // Just parked in the Actions menu, and the state of the issue has not followed yet.
    expect(steps({ state: 'planned', phase: 'PLANNED_IDLE', pickup: 'parked' })).toEqual([{ kind: 'unpark', style: 'fill' }]);
  });

  it('reopens a closed issue, whatever its agents do', () => {
    expect(steps({ state: 'closed', closed: true, pausedAgentId: 'agent-1' })).toEqual([outline('reopen')]);
  });

  it('lets a paused agent continue before anything else', () => {
    expect(steps({ pausedAgentId: 'agent-1', top: { kind: 'stuck' }, phase: 'READY_TO_MERGE' })).toEqual([{ kind: 'continue', agentId: 'agent-1', style: 'fill' }]);
  });

  it('opens the conversation of an agent that waits without a card', () => {
    expect(steps({ top: { kind: 'awaiting_input', agentId: 'agent-1' }, phase: 'INPUT' })).toEqual([{ kind: 'conversation', agentId: 'agent-1', style: 'fill' }]);
    expect(steps({ top: { kind: 'awaiting_input' }, phase: 'INPUT' })).toEqual([]);
  });

  it('recovers a stuck or stopped agent, then offers the restart', () => {
    expect(steps({ top: { kind: 'stuck' } })).toEqual([fill('recoverAgent'), fill('restartAgent')]);
    expect(steps({ top: { kind: 'stopped', agentId: 'agent-1' } })).toEqual([{ kind: 'recover', agentId: 'agent-1', style: 'fill' }, fill('restartAgent')]);
  });

  it('does not press for the recovery while a reviewer reads the change', () => {
    expect(steps({ state: 'in-review', top: { kind: 'stopped', agentId: 'agent-1' } }).map(({ style }) => style)).toEqual(['outline', 'outline']);
  });

  it('opens the pull request of a merge blocker', () => {
    expect(steps({ state: 'in-review', top: { kind: 'blocker' }, phase: 'REVIEW_RUNNING' })).toEqual([outline('viewPr')]);
  });

  it('tells a live agent to fix the findings, and resumes one that is not live', () => {
    const review: Partial<BandStepsInput> = { state: 'changes-requested', phase: 'CHANGES_REQUESTED' };
    expect(steps({ ...review, liveWorkAgentId: 'agent-1' })).toEqual([{ kind: 'fixFindings', agentId: 'agent-1', style: 'fill' }]);
    expect(steps(review)).toEqual([fill('resumeSession'), outline('restartAgent')]);
  });

  it('puts the filled steps of a phase before the outlined ones', () => {
    expect(steps({ state: 'ready', phase: 'READY_TO_MERGE', top: { kind: 'ready_for_merge' } })).toEqual([fill('merge'), outline('viewPr')]);
    expect(steps({ state: 'planned', phase: 'PLANNED_IDLE', pickup: 'needsrelease', top: { kind: 'pickup_gate' } })).toEqual([{ kind: 'release', style: 'fill' }, outline('startAgent')]);
    expect(steps()).toEqual([]);
  });
});

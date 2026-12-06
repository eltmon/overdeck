/** PAN-6033 WI-2 — selectActivePauses keeps the PAN-5466 rule. */
import { describe, expect, it } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { DerivedIssueState } from '../../types';
import { isActivePause, selectActivePauses } from './activePauses';

const agent = (over: Partial<AgentSnapshot>): AgentSnapshot => ({ id: 'a', status: 'stopped', role: 'work', ...over });

const derived: Record<string, DerivedIssueState> = {
  'PAN-10': { issueId: 'PAN-10', state: 'working' },
  'PAN-11': { issueId: 'PAN-11', state: 'merged' },
  'PAN-12': { issueId: 'PAN-12', state: 'closed' },
  'PAN-14': { issueId: 'PAN-14', state: 'in-review' },
  'PAN-9': { issueId: 'PAN-9', state: 'working' },
};

const agentsById: Record<string, AgentSnapshot> = {
  held: agent({ id: 'held', issueId: 'PAN-10', paused: true, pausedReason: 'operator hold' }),
  merged: agent({ id: 'merged', issueId: 'PAN-11', paused: true }),
  closed: agent({ id: 'closed', issueId: 'PAN-12', paused: true }),
  noDerivedState: agent({ id: 'noDerivedState', issueId: 'PAN-13', paused: true }),
  closeOut: agent({ id: 'closeOut', issueId: 'PAN-14', paused: true, pausedReason: 'awaiting close-out (verify on main)' }),
  notPaused: agent({ id: 'notPaused', issueId: 'PAN-10', status: 'running' }),
  earlier: agent({ id: 'earlier', issueId: 'pan-9', paused: true }),
};

describe('activePauses (PAN-5466)', () => {
  it('a pause on an in-progress issue is active', () => {
    expect(isActivePause(agentsById.held, derived)).toBe(true);
  });

  it('pauses on merged, closed and state-less issues, and the close-out pause, are not active', () => {
    for (const id of ['merged', 'closed', 'noDerivedState', 'closeOut', 'notPaused']) {
      expect(isActivePause(agentsById[id], derived)).toBe(false);
    }
  });

  it('selectActivePauses lists only active pauses, sorted by issue id', () => {
    expect(selectActivePauses(agentsById, derived).map((a) => a.id)).toEqual(['earlier', 'held']);
    expect(selectActivePauses(undefined, undefined)).toEqual([]);
  });
});

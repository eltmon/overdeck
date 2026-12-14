/**
 * PAN-6514: a UAT batch promote reads the merge gate for every member right
 * before it promotes, so the acceptance evidence decision the gate carries is
 * the batch path's immediate pre-merge check. A member without fresh evidence
 * is ineligible; the others still land.
 */
import { describe, expect, it, vi } from 'vitest';
import type { UatGeneration } from '../../../../lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../../lib/projects.js';

const REFUSAL = 'acceptance evidence is unsatisfied at 0123456789ab: item-1/item-1.ac1 missing (no-receipt)';

vi.mock('../../../../lib/cloister/merge-gate.js', () => ({
  evaluateIssueMergeGate: vi.fn(async (issueId: string) =>
    issueId === 'MIN-2' ? { ready: false, reason: REFUSAL, facts: {} } : { ready: true, facts: {} }),
}));

const { readPromoteMemberStates } = await import('../uat-promote-members.js');

function generation(): UatGeneration {
  return {
    name: 'uat/min-otter-1214', worktreePath: '/myn/workspaces/uat-min-otter-1214', projectRoot: '/myn',
    baseSha: 'base', status: 'ready',
    members: [
      { issueId: 'MIN-1', title: 'One', branch: 'feature/min-1', headSha: 'h1', mergeOrder: 1 },
      { issueId: 'MIN-2', title: 'Two', branch: 'feature/min-2', headSha: 'h2', mergeOrder: 2 },
    ],
    heldOut: [], resolutions: [], stackStartedAt: null, cleanedAt: null,
    createdAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T09:00:00.000Z',
  };
}

describe('readPromoteMemberStates — acceptance evidence (PAN-6514)', () => {
  it('a mixed batch keeps MIN-1 eligible and refuses MIN-2 with the gate reason', async () => {
    const project = { name: 'myn', path: '/myn' } as ProjectConfig;
    const states = await readPromoteMemberStates(generation(), '/myn', project);
    expect(states.get('MIN-1')).toEqual({ eligible: true });
    expect(states.get('MIN-2')).toEqual({ eligible: false, reason: `is not ready to merge: ${REFUSAL}` });
  });
});

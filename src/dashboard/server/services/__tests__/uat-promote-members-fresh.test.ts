/**
 * PAN-6908: the ready set is a batch promote's only check of a polyrepo
 * member's second and later MRs, so the promote asks for fresh facts of
 * exactly its members, and refuses a member the answer leaves out.
 */
import { describe, expect, it, vi } from 'vitest';
import type { UatGeneration } from '../../../../lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../../lib/projects.js';

const listReadyIssuesForProject = vi.hoisted(() => vi.fn());
vi.mock('../derived-issue-state.js', () => ({ listReadyIssuesForProject }));
vi.mock('../uat-reviewed-heads.js', () => ({ memberReviewedHeadsRefusal: async () => null }));
vi.mock('../../../../lib/cloister/merge-gate.js', () => ({
  evaluateIssueMergeGate: async () => ({ ready: true, facts: {} }),
}));

const { readPromoteMemberStates } = await import('../uat-promote-members.js');

const generation: UatGeneration = {
  name: 'uat/min-heron-1219', worktreePath: '/myn/workspaces/uat-min-heron-1219', projectRoot: '/myn',
  baseSha: 'base', status: 'ready',
  members: [
    { issueId: 'min-1', title: 'One', branch: 'feature/min-1', headSha: 'h1', mergeOrder: 1 },
    { issueId: 'MIN-2', title: 'Two', branch: 'feature/min-2', headSha: 'h2', mergeOrder: 2 },
  ],
  heldOut: [], resolutions: [], stackStartedAt: null, cleanedAt: null,
  createdAt: '2026-12-19T09:00:00.000Z', updatedAt: '2026-12-19T09:00:00.000Z',
};
const polyrepo = { name: 'myn', path: '/myn', workspace: { type: 'polyrepo' } } as ProjectConfig;

describe('readPromoteMemberStates — fresh member facts (PAN-6908)', () => {
  it("asks for exactly the members' fresh facts and refuses the member that is not ready", async () => {
    listReadyIssuesForProject.mockResolvedValue([{ issueId: 'MIN-1', title: 'One', pr: 1 }]);

    const states = await readPromoteMemberStates(generation, '/myn', polyrepo);

    expect(listReadyIssuesForProject).toHaveBeenCalledExactlyOnceWith('/myn', { freshFactsFor: new Set(['MIN-1', 'MIN-2']) });
    expect(states.get('MIN-1')).toEqual({ eligible: true });
    expect(states.get('MIN-2')).toEqual({
      eligible: false, reason: 'is not ready to merge: one of its member-repo PRs or MRs is not ready',
    });
  });
});

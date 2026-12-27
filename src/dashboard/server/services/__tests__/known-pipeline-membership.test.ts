/** PAN-7462: the membership that a telemetry report may use: what is held now, and null for what is not known. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ states: new Map<string, string>(), memberships: null as object[] | null, gather: vi.fn() }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ issueStates: (ids: string[]) => new Map(ids.map((id) => [id, mocks.states.get(id) ?? 'unknown'])) }) }));
vi.mock('../../../../lib/overdeck/issue-projects.js', async (original) => ({
  ...(await original<object>()), resolveProjectForIssue: (issueId: string) => (issueId.startsWith('PAN-') ? { name: 'x', path: '/x' } : null),
}));
vi.mock('../pipeline-membership.js', () => ({
  readPipelineMembershipSnapshotsForProjects: (projects: object[]) => projects.map((project) => (mocks.memberships ? { project, memberships: mocks.memberships } : { project, error: new Error('loading') })),
  getProjectPipelineMembership: mocks.gather,
}));

import { resolvePipelineMembership, type IssueLensSignals } from '../../../../lib/pipeline-membership.js';
import { readIssueStatesQuery } from '../../routes/issue-read.js';
import { knownPipelineMembership } from '../known-pipeline-membership.js';

const held = (number: number, signals: Partial<IssueLensSignals>) => resolvePipelineMembership({
  issueId: `PAN-${number}`, issueOpen: true, hasOpenPr: false, hasMergedPr: false, hasConventionBranch: true, branchUnmerged: true, phaseLabel: null, ...signals,
} as IssueLensSignals);

beforeEach(() => {
  mocks.states.clear();
  mocks.memberships = [held(1, { hasOpenPr: true }), held(2, { hasMergedPr: true }), held(3, { issueOpen: false }), held(4, { issueOpen: false, hasOpenPr: true })];
});

describe('knownPipelineMembership', () => {
  it.each([[1, true], [2, true], [3, false], [4, true], [99, false]])('PAN-%i: %s', (number, is) => {
    expect(knownPipelineMembership(`pan-${number}`, 'open')).toBe(is);
  });

  it('an issue that was closed after the snapshot is finished, unless its pull request is open', () => {
    expect([knownPipelineMembership('PAN-1', 'closed'), knownPipelineMembership('PAN-2', 'closed')]).toEqual([true, false]);
  });

  it('is null before the first gather after a start and for an issue of no project, and gathers nothing', () => {
    expect(knownPipelineMembership('OTHER-1', 'open')).toBeNull();
    mocks.memberships = null;
    expect(knownPipelineMembership('PAN-1', 'open')).toBeNull();
    expect(mocks.gather).not.toHaveBeenCalled();
  });
});

describe('GET /api/issues/states', () => {
  it('answers with the membership only when asked, and leaves out what is not known', () => {
    mocks.states.set('PAN-1', 'open');
    expect(readIssueStatesQuery('PAN-1')).toEqual({ status: 200, states: { 'PAN-1': 'open' } });
    expect(readIssueStatesQuery('pan-1,PAN-3,OTHER-1', true)).toMatchObject({ status: 200, inPipeline: { 'PAN-1': true, 'PAN-3': false } });
  });
});

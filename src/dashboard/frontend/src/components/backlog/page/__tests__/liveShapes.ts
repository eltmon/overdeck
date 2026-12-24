/**
 * The shapes the live server sends (read on 2026-12-24, PAN-6396), with invented
 * ids and names: one `/api/issues/resource-allocated` record, and the derived
 * states of a snapshot.
 */
import type { DerivedIssueState } from '../../../../types';
import type { ProjectFeature } from '../../../CommandDeck/ProjectTree/ProjectNode';

export const LIVE_FEATURE: ProjectFeature = {
  issueId: 'A-2', title: 'Title A-2', projectName: 'Demo', branch: 'feature/a-2', status: 'idle', stateLabel: 'In Review', agentStatus: null,
  hasPlanning: true, hasPrd: false, hasState: false, isShadow: false, isRally: false, state: 'in-review',
  resourceSources: ['branch', 'conversation', 'pr', 'tracker', 'workspace'],
  resourceDetails: {
    hasWorkspace: true, localBranchCount: 1, remoteBranchCount: 1, tmuxSessionCount: 0,
    prs: [{ number: 12, title: 'A-2: Title', state: 'open', isDraft: false }],
    hasXbrief: false, hasTasks: false, hasPrd: false, dockerContainerCount: 0, actualBranch: 'feature/a-2', branchDrifted: false,
    branchAheadOfMain: true, workspaceMissing: false, remoteAgent: null,
    conversations: [{ id: 1, name: '20260101-aaaa', title: 'A-2: Title', status: 'active' }],
  },
  taskTotals: null, pipelineBucket: 'in_flight', specOnlyPlanned: false, resourceDrift: false,
} as ProjectFeature;

const pr = (number: number, reviewState: string) => ({ url: `https://example.test/pull/${number}`, number, reviewState, checks: 'green', mergeable: true });
const branch = (id: string) => ({ name: `feature/${id.toLowerCase()}`, aheadOfMain: 2, pushed: true });

/** Four running issues of project A, one of another project, and three that do not run. */
export const LIVE_DERIVED = {
  'A-1': { issueId: 'A-1', state: 'working', branch: branch('A-1'), agentLive: true },
  'A-2': { issueId: 'A-2', state: 'in-review', branch: branch('A-2'), pr: pr(12, 'none') },
  'A-3': { issueId: 'A-3', state: 'changes-requested', branch: branch('A-3'), pr: pr(13, 'changes-requested') },
  'A-4': { issueId: 'A-4', state: 'ready', branch: branch('A-4'), pr: pr(14, 'approved') },
  'B-1': { issueId: 'B-1', state: 'working', branch: branch('B-1') },
  'A-5': { issueId: 'A-5', state: 'planned' },
  'A-6': { issueId: 'A-6', state: 'merged', branch: branch('A-6'), pr: { ...pr(16, 'approved'), merged: true } },
  'A-7': { issueId: 'A-7', state: 'backlog' },
} as unknown as Record<string, DerivedIssueState>;

/**
 * PAN-4384: the guarded review request is head-bound. GitHub does not dismiss
 * an approval on push in this repository, so an approval the forge proves
 * stale at the current head must not short-circuit a re-request.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

const routeMocks = vi.hoisted(() => ({
  getWorkspaceInfoForIssue: vi.fn(),
  completePendingOperation: vi.fn(),
  getDerivedIssueState: vi.fn(),
  spawnRun: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  readApprovalStandsAtHead: vi.fn(),
  shouldSkipDispatchAsMerged: vi.fn(),
  listProjectPullRequests: vi.fn(),
}));

vi.mock('../../../../../lib/overdeck/project-pr-listing.js', () => ({
  listProjectPullRequests: routeMocks.listProjectPullRequests,
}));

vi.mock('../../../../../lib/cloister/merge-verification.js', () => ({
  shouldSkipDispatchAsMerged: routeMocks.shouldSkipDispatchAsMerged,
}));

vi.mock('../../../../../lib/issue-project-path.js', () => ({ issueProjectPath: () => '/repo', issueProjectConfig: () => null }));
vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireStartableIssue: () => null, requireIssueProjectPath: () => '/repo' }));
vi.mock('../../workspaces.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspaces.js')>();
  return {
    ...actual,
    getWorkspaceInfoForIssue: routeMocks.getWorkspaceInfoForIssue,
    completePendingOperation: routeMocks.completePendingOperation,
  };
});

vi.mock('../../../services/derived-issue-state.js', () => ({
  getDerivedIssueState: routeMocks.getDerivedIssueState,
}));

vi.mock('../../../../../lib/cloister/conflict-gate.js', () => ({
  getCachedConflictGateMergeability: vi.fn(() => null),
}));

vi.mock('../../../../../lib/cloister/merge-gate.js', () => ({
  readApprovalStandsAtHead: routeMocks.readApprovalStandsAtHead,
}));

vi.mock('../../../../../lib/agents.js', () => ({
  transitionIssueToInReview: vi.fn(async () => undefined),
  spawnRun: routeMocks.spawnRun,
}));

vi.mock('../../../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: routeMocks.resolveProjectFromIssueSync,
}));

vi.mock('../../../../../lib/cloister/review-branch-push.js', () => ({
  pushLocalReviewBranches: vi.fn(),
}));

vi.mock('../../../../../lib/cloister/verification-runner.js', () => ({
  runVerificationForIssue: vi.fn(),
}));

vi.mock('../../../../../lib/cloister/review-agent.js', () => ({
  spawnReviewRoleForIssue: vi.fn(),
}));

// Same import-chain stubs as review-pipeline-route.test.ts.
vi.mock('../../../../../lib/remote-workspace.js', () => ({}));
vi.mock('../../../../../lib/remote/remote-agents.js', () => ({}));
vi.mock('../../../../../lib/overdeck/planning-promotion.js', () => ({}));
vi.mock('../../../../../lib/overdeck/conversation-retrospective.js', () => ({}));
vi.mock('../../../../../lib/cloister/flywheel.js', () => ({}));
vi.mock('../../../../../lib/agents/spawn.js', () => ({ spawnRun: vi.fn(), spawnAgent: vi.fn(), spawnRunPromise: vi.fn() }));

vi.mock('../../../../../lib/cloister/automatic-review-hold.js', () => ({
  automaticReviewHold: (_issueId: string, _workspace: string, source: string) => (source === 'pan-review-request' ? null : 'the same blocker again'),
}));

import { _resetAutoRequeueCountsForTests } from '../../../../../lib/cloister/review-request-breaker.js';
import { reviewRequestOutcomeFromRoute } from '../../../../../lib/agents/issue-pause.js';
import { guardedReviewResponse } from '../review-guarded-response.js';
import { requestReviewGuarded } from '../review-pipeline.js';

function approved(checks: 'green' | 'pending'): DerivedIssueState {
  return {
    issueId: 'PAN-4317',
    state: 'ready',
    pr: { url: 'https://github.com/eltmon/overdeck/pull/4317', number: 4317, reviewState: 'approved', checks, mergeable: true },
  };
}

beforeEach(() => {
  _resetAutoRequeueCountsForTests();
  for (const mock of Object.values(routeMocks)) mock.mockReset();
  // No workspace: a request that reaches the pipeline stops at its first check.
  routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: false, isRemote: false });
  routeMocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repo' });
  routeMocks.spawnRun.mockResolvedValue({ id: 'test-run' });
  routeMocks.listProjectPullRequests.mockResolvedValue([]);
});

describe('requestReviewGuarded — head-bound approval (PAN-4384)', () => {
  it('starts the review pipeline when the approval is stale at the head', async () => {
    const approvalStandsAtHead = vi.fn(async () => false);
    const outcome = await requestReviewGuarded('PAN-4317', {
      source: 'conflict-repair',
      derived: approved('green'),
      approvalStandsAtHead,
    });

    expect(approvalStandsAtHead).toHaveBeenCalledWith('PAN-4317', {}, { includeUnpushed: false });
    expect(routeMocks.getWorkspaceInfoForIssue).toHaveBeenCalledWith('PAN-4317');
    expect(outcome).toEqual({ kind: 'no-workspace' });
  });

  it('starts nothing while whether there is a pull request is not known (PAN-7396)', async () => {
    const outcome = await requestReviewGuarded('PAN-4317', {
      source: 'pan-done',
      derived: { issueId: 'PAN-4317', state: 'working', prUnknown: true },
    });

    expect(outcome).toMatchObject({ kind: 'pull-request-unreadable' });
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
    expect(routeMocks.spawnRun).not.toHaveBeenCalled();
  });

  it('stays a no-op when the approval stands at the head', async () => {
    const outcome = await requestReviewGuarded('PAN-4317', {
      source: 'pan-review-request',
      derived: approved('green'),
      approvalStandsAtHead: async () => true,
    });

    expect(outcome).toEqual({ kind: 'already-passed' });
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
  });

  it('stays a no-op when the approval at head cannot be read', async () => {
    const outcome = await requestReviewGuarded('PAN-4317', {
      source: 'pan-done',
      derived: approved('green'),
      approvalStandsAtHead: async () => undefined,
    });

    expect(outcome).toEqual({ kind: 'already-passed' });
  });

  it('re-queues the tests for a standing approval whose checks are not green', async () => {
    const outcome = await requestReviewGuarded('PAN-4317', {
      source: 'pan-review-request',
      derived: approved('pending'),
      approvalStandsAtHead: async () => true,
    });

    expect(outcome).toEqual({ kind: 'tests-requeued' });
    expect(routeMocks.spawnRun).toHaveBeenCalledWith('PAN-4317', 'test', expect.objectContaining({
      workspace: '/repo/workspaces/feature-pan-4317',
    }));
  });

  it('reads the approval through the merge gate by default', async () => {
    routeMocks.readApprovalStandsAtHead.mockResolvedValue(false);
    const outcome = await requestReviewGuarded('pan-4317', { source: 'api', derived: approved('green') });

    expect(routeMocks.readApprovalStandsAtHead).toHaveBeenCalledWith('PAN-4317', {}, { includeUnpushed: false });
    expect(outcome).toEqual({ kind: 'no-workspace' });
  });

  it('starts the pipeline instead of re-queuing tests when the approval is stale and checks are not green (PAN-6527)', async () => {
    const outcome = await requestReviewGuarded('PAN-4317', {
      source: 'pan-review-request',
      derived: approved('pending'),
      approvalStandsAtHead: async () => false,
    });

    expect(outcome).toEqual({ kind: 'no-workspace' });
    expect(routeMocks.spawnRun).not.toHaveBeenCalled();
  });

  it.each([
    ['pan-review-request', true],
    ['pan-done', true],
    ['stale-approval', false],
    ['webhook', false],
    ['deacon-lite', false],
    ['conflict-repair', false],
    ['pan-unpause', false],
  ] as const)('counts unpushed commits only for pan review request and pan done: %s -> includeUnpushed %s', async (source, includeUnpushed) => {
    const approvalStandsAtHead = vi.fn(async () => true);
    await requestReviewGuarded('PAN-4317', {
      source,
      derived: approved('green'),
      approvalStandsAtHead,
    });

    expect(approvalStandsAtHead).toHaveBeenCalledWith('PAN-4317', {}, { includeUnpushed });
  });
});

// PAN-5851: the derived state reads a cached PR listing that can predate a
// follow-up PR opened on the branch after its first PR merged.
describe('requestReviewGuarded — merged issue with a follow-up PR (PAN-5851)', () => {
  const mergedState: DerivedIssueState = {
    issueId: 'PAN-5805',
    state: 'merged',
    pr: { url: 'https://github.com/eltmon/overdeck/pull/5817', number: 5817, reviewState: 'approved', checks: 'green', mergeable: null },
  };

  it('starts the review pipeline when the forge reports an open follow-up PR, ignoring the merged PR approval', async () => {
    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: false, reason: 'follow-up open', followUpPr: 5827 });
    const approvalStandsAtHead = vi.fn(async () => true);

    const outcome = await requestReviewGuarded('PAN-5805', { source: 'pan-review-request', derived: mergedState, approvalStandsAtHead });

    expect(routeMocks.shouldSkipDispatchAsMerged).toHaveBeenCalledWith('PAN-5805');
    expect(approvalStandsAtHead).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: 'no-workspace' });
  });

  it('still refuses a merged issue with no follow-up PR', async () => {
    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: true, reason: 'GitHub PR #5817 is merged' });

    expect(await requestReviewGuarded('PAN-5805', { source: 'pan-review-request', derived: mergedState }))
      .toEqual({ kind: 'already-merged', message: 'PAN-5805 is already merged. Reopen the issue first.' });
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
  });

  it('refuses a follow-up PR on another branch, naming the PR and its branch (PAN-5868)', async () => {
    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: true, reason: 'GitHub PR #5817 is merged' });
    routeMocks.listProjectPullRequests.mockResolvedValue([
      {
        repo: { repoKey: 'overdeck', repoPath: '/repo', forge: 'github', branchPrefix: 'feature/' },
        branch: 'feature/pan-5805-followup', pr: { number: 5820, url: 'https://github.com/eltmon/overdeck/pull/5820' },
      },
    ]);

    const outcome = await requestReviewGuarded('PAN-5805', { source: 'pan-review-request', derived: mergedState });

    expect(outcome).toEqual({ kind: 'already-merged', message: expect.stringContaining('#5820') });
    expect(outcome).toEqual({ kind: 'already-merged', message: expect.stringContaining('feature/pan-5805-followup') });
    expect(outcome).toEqual({ kind: 'already-merged', message: expect.not.stringContaining('Reopen the issue') });
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
  });

  it('refuses with the reason when the forge cannot be read: only a positive follow-up lifts the refusal', async () => {
    routeMocks.shouldSkipDispatchAsMerged.mockResolvedValue({ skip: false, reason: 'Merged-PR guard error: rate limited', unreadable: true });

    expect(await requestReviewGuarded('PAN-5805', { source: 'pan-review-request', derived: mergedState }))
      .toEqual({ kind: 'follow-up-unreadable', error: expect.stringContaining('rate limited') });
    expect(routeMocks.getWorkspaceInfoForIssue).not.toHaveBeenCalled();
  });
});

describe('requestReviewGuarded — a loop that does not converge (PAN-7298)', () => {
  it('refuses the automatic round and lets the request of the author on', async () => {
    routeMocks.getWorkspaceInfoForIssue.mockReturnValue({ exists: true, isRemote: false, localPath: '/repo/workspaces/feature-pan-4317' });
    routeMocks.resolveProjectFromIssueSync.mockReturnValue(null); // a request that is let on stops here
    const derived = { ...approved('green'), pr: { ...approved('green').pr!, reviewState: 'changes-requested' as const } };

    const automatic = await requestReviewGuarded('PAN-4317', { source: 'webhook', derived });
    expect(automatic).toEqual({ kind: 'not-converging', error: 'the same blocker again' });
    const answer = guardedReviewResponse('PAN-4317', automatic);
    expect(answer.status).toBe(409);

    expect((await requestReviewGuarded('PAN-4317', { source: 'pan-review-request', derived })).kind).not.toBe('not-converging');
  });

  it('is not an error that the patrol retries', () => {
    expect(reviewRequestOutcomeFromRoute(false, 409, { success: false, notConverging: true, error: 'the same blocker again' }))
      .toEqual({ requested: false, noReviewNeeded: true, reason: 'the same blocker again' });
  });
});

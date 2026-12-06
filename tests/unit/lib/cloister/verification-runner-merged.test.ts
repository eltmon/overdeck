import { mkdirSync, rmSync } from 'node:fs';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetPrFacts,
  mockEmitActivity,
  mockPostCheckRun,
  mockRunQualityGates,
  mockWriteFeedbackFile,
  mockVerificationArtifactPath,
  mockWriteVerificationArtifact,
  mockRebuildWorkspaceStack,
  mockMarkRunningSkipped,
  mockSnapshotWorkspaceHeads,
  mockReadPrHeadIdentity,
  mockSurfaceNeedsYou,
} = vi.hoisted(() => ({
  mockReadPrHeadIdentity: vi.fn(async (): Promise<string | undefined> => undefined),
  mockSurfaceNeedsYou: vi.fn(async () => {}),
  mockSnapshotWorkspaceHeads: vi.fn(async (): Promise<string | undefined> => undefined),
  mockGetPrFacts: vi.fn(),
  mockEmitActivity: vi.fn(),
  mockPostCheckRun: vi.fn(async () => null),
  mockRunQualityGates: vi.fn(),
  mockWriteFeedbackFile: vi.fn(),
  mockVerificationArtifactPath: vi.fn((workspacePath: string) => `${workspacePath}/.overdeck/verification-latest.json`),
  mockWriteVerificationArtifact: vi.fn(),
  mockRebuildWorkspaceStack: vi.fn(),
  mockMarkRunningSkipped: vi.fn(() => null),
}));

// PAN-3917: the forge answers "has this merged?", not a stored merge status.
vi.mock('../../../../src/lib/cloister/pr-facts.js', () => ({
  getPrFacts: mockGetPrFacts,
}));

vi.mock('../../../../src/lib/cloister/verification-check-run.js', () => ({
  VERIFICATION_CHECK_RUN_NAME: 'overdeck/verification',
  postVerificationCheckRun: mockPostCheckRun,
}));

vi.mock('../../../../src/lib/activity-logger.js', () => ({
  emitActivityEntry: mockEmitActivity,
}));

vi.mock('../../../../src/lib/cloister/test-skip-gate.js', () => ({
  runTestSkipGate: vi.fn(async () => ({ passed: true, violations: [] })),
}));

vi.mock('../../../../src/lib/cloister/plan-integrity-run.js', () => ({
  evaluatePlanIntegrityGate: vi.fn(async () => ({ failed: false, evidence: '' })),
}));

vi.mock('../../../../src/lib/cloister/validation.js', () => ({
  DEFAULT_GATES: {},
  runQualityGates: async (...args: unknown[]) => mockRunQualityGates(...args),
}));

vi.mock('../../../../src/lib/cloister/verification-artifact.js', () => ({
  readVerificationArtifact: vi.fn(() => null),
  verificationArtifactPath: mockVerificationArtifactPath,
  writeVerificationArtifact: mockWriteVerificationArtifact,
  markRunningVerificationArtifactSkipped: mockMarkRunningSkipped,
}));

vi.mock('../../../../src/lib/git-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/git-utils.js')>()),
  snapshotWorkspaceHeads: mockSnapshotWorkspaceHeads,
}));

vi.mock('../../../../src/lib/cloister/workspace-pr-head-sync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/workspace-pr-head-sync.js')>()),
  readPrHeadIdentity: mockReadPrHeadIdentity,
}));

vi.mock('../../../../src/lib/cloister/feedback-target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/feedback-target.js')>()),
  surfaceIssueFeedbackNeedsYou: mockSurfaceNeedsYou,
}));

vi.mock('../../../../src/lib/workspace/rebuild-stack.js', () => ({
  rebuildWorkspaceStack: mockRebuildWorkspaceStack,
}));

vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: mockWriteFeedbackFile,
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  findProjectByPath: vi.fn(() => ({
    name: 'Overdeck',
    path: '/tmp/overdeck',
    workspace: { type: 'polyrepo', default_branch: 'main' },
    quality_gates: { test: { command: 'npm test' } },
  })),
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/xbrief/acceptance-criteria.js', () => ({
  getXBriefACStatus: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/work/done-preflight.js', () => ({
  checkIncompletePlanItems: vi.fn(async () => []),
}));

import { MERGED_VERIFICATION_REASON } from '../../../../src/lib/cloister/verification-escalation.js';
import { runVerificationForIssueInProcess } from '../../../../src/lib/cloister/verification-runner.js';
import { readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';
import { verificationDeferralNeedsYou } from '../../../../src/lib/cloister/deferred-verification.js';

const workspacePath = '/tmp/feature-pan-2901-verification-test';
const workspaceInfo = { isRemote: false };

function prFacts(overrides: Record<string, unknown> = {}) {
  return {
    issueId: 'PAN-2901', exists: true, open: true, merged: false, closed: false, draft: false,
    approved: true, changesRequested: false, checks: 'green', mergeable: true, ...overrides,
  };
}

describe('runVerificationForIssueInProcess merged issue guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRunQualityGates.mockReturnValue([]);
    mockGetPrFacts.mockResolvedValue(prFacts());
    mockWriteFeedbackFile.mockResolvedValue({ success: false, error: 'not written' });
    mockRebuildWorkspaceStack.mockReturnValue(Effect.succeed({ success: true }));
    mockSnapshotWorkspaceHeads.mockResolvedValue(undefined);
    mockReadPrHeadIdentity.mockResolvedValue(undefined);
    mkdirSync(`${workspacePath}/repo/.git`, { recursive: true });
  });

  afterEach(() => {
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('skips pre-merge verification when the forge says the PR merged', async () => {
    mockGetPrFacts.mockResolvedValue(prFacts({ merged: true, open: false }));

    const result = await runVerificationForIssueInProcess(
      'PAN-2901',
      workspacePath,
      workspaceInfo,
      'test',
      { syncTargetBranch: false },
    );

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'The pull request already merged; pre-merge verification no longer applies.',
      merged: true,
    });
    expect(mockRunQualityGates).not.toHaveBeenCalled();
    // PAN-4543: an early merged skip runs before this run writes anything, so the
    // latest artifact belongs to an earlier run and must not be relabelled.
    expect(mockMarkRunningSkipped).not.toHaveBeenCalled();
  });

  it('waits for an infrastructure-triggered stack rebuild before returning', async () => {
    mockRunQualityGates.mockReturnValue([{
      name: 'frontend-lint',
      passed: false,
      required: true,
      infraUnavailable: true,
      stackBroken: true,
      error: 'frontend container is stuck Created',
      output: '',
      durationMs: 10,
    }]);

    let markRebuildStarted!: () => void;
    const rebuildStarted = new Promise<void>((resolve) => { markRebuildStarted = resolve; });
    let finishRebuild!: (result: { success: boolean }) => void;
    const rebuildFinished = new Promise<{ success: boolean }>((resolve) => { finishRebuild = resolve; });
    mockRebuildWorkspaceStack.mockReturnValue(Effect.promise(async () => {
      markRebuildStarted();
      return rebuildFinished;
    }));

    let settled = false;
    const verification = runVerificationForIssueInProcess(
      'PAN-2901',
      workspacePath,
      workspaceInfo,
      'test',
      { syncTargetBranch: false },
    ).finally(() => { settled = true; });

    await rebuildStarted;
    expect(settled).toBe(false);

    finishRebuild({ success: true });
    // PAN-5760: a gate that could not run is a deferral, not a failure.
    await expect(verification).resolves.toEqual({
      outcome: 'deferred',
      reason: 'Verification deferred: frontend-lint could not run (frontend container is stuck Created)',
    });
    const types = readPipelineJournal(workspacePath).map((entry) => entry.type);
    expect(types).toContain('verification.deferred');
    expect(types).not.toContain('verification.failed');
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({
      type: 'verification.deferred',
      source: 'test',
      data: { failedCheck: 'frontend-lint', reason: 'frontend container is stuck Created', stackRebuild: 'rebuilding' },
    });
    // The Test/Lint node shows a run with no verdict, not a failed one.
    expect(mockWriteVerificationArtifact).toHaveBeenCalledWith(
      workspacePath, 'PAN-2901', expect.any(Array),
      { skipReason: 'Verification deferred: frontend container is stuck Created' },
    );
    expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
  });

  it('does not rebuild the stack when the gate only had to start a stopped container (PAN-5950)', async () => {
    mockRunQualityGates.mockReturnValue([{
      name: 'api-build', passed: false, required: true, infraUnavailable: true, stackBroken: false,
      error: 'workspace container myn-api-1 was stopped; it has been started; re-run the merge', output: '', durationMs: 25,
    }]);

    await expect(runVerificationForIssueInProcess('PAN-2901', workspacePath, workspaceInfo, 'test', { syncTargetBranch: false }))
      .resolves.toMatchObject({ outcome: 'deferred' });

    expect(mockRebuildWorkspaceStack).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({
      type: 'verification.deferred',
      data: { failedCheck: 'api-build', stackRebuild: 'not-needed' },
    });
  });

  it('counts deferrals at the PR head, so the cap trips on the third even as the workspace head moves; the worker only journals (PAN-5760, PAN-5762)', async () => {
    // Each deferred run leaves its unpushed merge of main in the workspace, so the
    // local head differs every round; only the agent's pushes move the PR head.
    mockReadPrHeadIdentity.mockResolvedValue('api@aaaaaaaa frontend@bbbbbbbb');
    mockRunQualityGates.mockReturnValue([{
      name: 'api-build', passed: false, required: true, infraUnavailable: true,
      error: 'container myn-api-1 is not running', output: '', durationMs: 25,
    }]);

    for (let round = 1; round <= 3; round += 1) {
      mockSnapshotWorkspaceHeads.mockResolvedValue(`api@${String(round).repeat(40)} frontend@${'b'.repeat(40)}`);
      await runVerificationForIssueInProcess('PAN-2901', workspacePath, workspaceInfo, 'request-review', { syncTargetBranch: false });
    }
    const journal = readPipelineJournal(workspacePath);
    expect(journal.at(-1)?.data).toMatchObject({ head: 'api@aaaaaaaa frontend@bbbbbbbb' });
    // The cap is reached: deacon-lite escalates it from the journal.
    expect(verificationDeferralNeedsYou(journal)).toBe(true);
    // PAN-5762: the worker has no activity store, so it raises nothing itself.
    expect(mockSurfaceNeedsYou).not.toHaveBeenCalled();
  });

  it('journals a merge-door deferral as deferred but still fails the merge (PAN-5760)', async () => {
    mockRunQualityGates.mockReturnValue([{
      name: 'api-build', passed: false, required: true, infraUnavailable: true,
      error: 'container myn-api-1 is not running', output: '', durationMs: 25,
    }]);

    const result = await runVerificationForIssueInProcess(
      'PAN-2901', workspacePath, workspaceInfo, 'merge-verify', { syncTargetBranch: false },
    );

    expect(result).toEqual({ outcome: 'failed', failedCheck: 'api-build', cycleCount: 0, maxCycles: 3 });
    const types = readPipelineJournal(workspacePath).map((entry) => entry.type);
    expect(types.at(-1)).toBe('verification.deferred');
    expect(types).not.toContain('verification.failed');
  });

  it('points failed-gate feedback at the complete verification artifact', async () => {
    mockRunQualityGates.mockReturnValue([{
      name: 'test',
      passed: false,
      required: true,
      output: `${'passing output\n'.repeat(20_000)}FAIL src/example.test.ts\nAssertionError: expected true to be false`,
      durationMs: 10,
    }]);

    await runVerificationForIssueInProcess(
      'PAN-2901',
      workspacePath,
      workspaceInfo,
      'test',
      { syncTargetBranch: false },
    );

    const fullOutputPath = `${workspacePath}/.overdeck/verification-latest.json`;
    // PAN-3847: terminal writes carry the run timestamp (and head8 when the
    // workspace HEAD resolves — it does not in this fixture, so the write falls
    // back to latest-only and feedback keeps pointing at verification-latest.json).
    expect(mockWriteVerificationArtifact).toHaveBeenCalledWith(
      workspacePath,
      'PAN-2901',
      expect.arrayContaining([expect.objectContaining({ name: 'test', passed: false })]),
      expect.objectContaining({ ranAt: expect.any(String) }),
    );
    // PAN-3917: the failure carries the artifact path; no status row.
    // PAN-5766: on the journal entry deacon-lite announces, never from this
    // worker, which has no activity store.
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({
      type: 'verification.failed',
      data: { failedCheck: 'test', summary: expect.stringContaining(fullOutputPath) },
    });
    expect(mockEmitActivity).not.toHaveBeenCalled();
    expect(mockWriteFeedbackFile).toHaveBeenCalledWith(expect.objectContaining({
      markdownBody: expect.stringContaining(`Read the complete gate output at \`${fullOutputPath}\``),
    }));
  });

  it('discards a failing gate verdict when the issue merges during verification', async () => {
    mockGetPrFacts
      .mockResolvedValueOnce(prFacts())
      .mockResolvedValueOnce(prFacts())
      .mockResolvedValue(prFacts({ merged: true, open: false }));
    mockRunQualityGates.mockReturnValue([{
      name: 'test',
      passed: false,
      required: true,
      output: 'failure after merge',
      durationMs: 10,
    }]);

    const result = await runVerificationForIssueInProcess(
      'PAN-2901',
      workspacePath,
      workspaceInfo,
      'test',
      { syncTargetBranch: false },
    );

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'The pull request already merged; pre-merge verification no longer applies.',
      merged: true,
    });
    expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
    // PAN-4543: the post-gate merged skip finalizes this run's own 'running' write.
    expect(mockMarkRunningSkipped).toHaveBeenCalledWith(workspacePath, MERGED_VERIFICATION_REASON);
  });
});

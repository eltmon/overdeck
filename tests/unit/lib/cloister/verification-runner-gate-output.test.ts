/**
 * The verification runner's gate outputs (PAN-3847 W12/W13, re-pointed PAN-3917).
 *
 * This file used to assert that a passing run cleared a `stuck` flag on the
 * review row and lifted the pause that flag implied. There is no row and no
 * flag any more: a failure is announced on the activity stream and posted as a
 * GitHub check run, and the operator signal is the agent pause itself. What
 * survives is what the gate produces — the immutable per-run artifact path that
 * feedback points at, and the test-skip gate's per-repo aggregation.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const {
  mockAppendPipelineEntry,
  mockGetPrFacts,
  mockEmitActivity,
  mockPostCheckRun,
  mockRunQualityGates,
  mockWriteArtifact,
  mockSnapshotHeads,
  mockCaptureStage,
  mockResolveWorkspaceRepoRootsSync,
  mockRunTestSkipGate,
} = vi.hoisted(() => ({
  mockAppendPipelineEntry: vi.fn(),
  mockGetPrFacts: vi.fn(),
  mockEmitActivity: vi.fn(),
  mockPostCheckRun: vi.fn(async () => null),
  mockResolveWorkspaceRepoRootsSync: vi.fn(),
  mockRunTestSkipGate: vi.fn(),
  mockRunQualityGates: vi.fn(),
  mockWriteArtifact: vi.fn(),
  mockSnapshotHeads: vi.fn(),
  mockCaptureStage: vi.fn(),
}));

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

const escalation = vi.hoisted(() => ({
  deliver: vi.fn(),
  escalateStuck: vi.fn(),
  shouldEscalate: vi.fn(),
  realShouldEscalate: undefined as unknown as (...args: never[]) => boolean,
}));

vi.mock('../../../../src/lib/cloister/verification-escalation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/cloister/verification-escalation.js')>();
  escalation.deliver.mockImplementation(actual.deliverVerificationFeedback);
  escalation.escalateStuck.mockImplementation(actual.escalateVerificationStuck);
  escalation.shouldEscalate.mockImplementation(actual.shouldEscalateVerificationFailure);
  escalation.realShouldEscalate = actual.shouldEscalateVerificationFailure;
  return {
    ...actual,
    deliverVerificationFeedback: escalation.deliver,
    escalateVerificationStuck: escalation.escalateStuck,
    shouldEscalateVerificationFailure: escalation.shouldEscalate,
  };
});

vi.mock('../../../../src/lib/cloister/pipeline-journal.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/pipeline-journal.js')>()),
  appendPipelineEntry: mockAppendPipelineEntry,
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  getAgentState: vi.fn(() => null),
  clearAgentPaused: vi.fn(() => Effect.succeed(null)),
  setAgentPaused: vi.fn(() => Effect.succeed(null)),
  messageAgent: vi.fn(),
  stopAgent: vi.fn(() => Effect.succeed(null)),
}));

vi.mock('../../../../src/lib/cloister/validation.js', () => ({
  DEFAULT_GATES: {},
  runQualityGates: mockRunQualityGates,
}));

vi.mock('../../../../src/lib/cloister/verification-artifact.js', () => ({
  readVerificationArtifact: vi.fn(() => null),
  writeVerificationArtifact: mockWriteArtifact,
  verificationArtifactPath: vi.fn(() => '/tmp/verification-latest.json'),
  markRunningVerificationArtifactSkipped: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: vi.fn(async () => ({ success: false, error: 'not written' })),
}));

vi.mock('../../../../src/lib/xbrief/acceptance-criteria.js', () => ({
  getXBriefACStatus: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/work/done-preflight.js', () => ({
  checkIncompletePlanItems: vi.fn(async () => []),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  findProjectByPath: vi.fn(() => ({ name: 'Overdeck', github_repo: 'eltmon/overdeck' })),
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/project-repos.js', () => ({
  resolveWorkspaceRepoRoots: mockResolveWorkspaceRepoRootsSync,
  resolveProjectReposForIssue: vi.fn(() => []),
}));

// PAN-6772: the trusted git dir is covered in tests/unit/lib/workspace-git-dir-observers.test.ts;
// this fake workspace runs with the plain environment.
vi.mock('../../../../src/lib/git/trusted-git-env.js', () => ({
  workspaceRootGitEnv: vi.fn(async () => ({ ...process.env })),
  workspacePathGitEnv: vi.fn(async () => undefined),
  resolveTrustedWorkspaceRepoRoots: vi.fn(async () => []),
}));

vi.mock('../../../../src/lib/cloister/test-skip-gate.js', () => ({
  runTestSkipGate: mockRunTestSkipGate,
}));

vi.mock('../../../../src/lib/cloister/plan-integrity-run.js', () => ({
  evaluatePlanIntegrityGate: vi.fn(async () => ({ failed: false, evidence: '' })),
}));

vi.mock('../../../../src/lib/cloister/test-skip-waiver.js', () => ({
  resolveActiveTestSkipWaiver: vi.fn(() => null),
}));

vi.mock('../../../../src/lib/git-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/git-utils.js')>();
  return { ...actual, snapshotWorkspaceHeads: mockSnapshotHeads };
});

vi.mock('../../../../src/lib/telemetry/pipeline.js', () => ({
  capturePipelineStageForIssue: mockCaptureStage,
}));

vi.mock('../../../../src/lib/cloister/verification-worker-supervisor.js', () => ({
  isVerificationWorkerActive: vi.fn(() => false),
  markVerificationWorkerAdmissionPhase: vi.fn(),
  runSupervisedVerification: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execMock = () => {
    throw new Error('exec without promisify.custom should not be called');
  };
  (execMock as any)[Symbol.for('nodejs.util.promisify.custom')] = async (cmd: string) => ({
    stdout: cmd.includes('git diff') ? 'src/foo.ts\n' : (cmd.includes('rev-parse') ? 'c'.repeat(40) : ''),
    stderr: '',
  });
  return { ...actual, exec: execMock };
});

const { mockSyncToPrHead, mockSyncSingleRepo } = vi.hoisted(() => ({
  mockSyncToPrHead: vi.fn(async (): Promise<unknown[]> => []),
  mockSyncSingleRepo: vi.fn(),
}));

vi.mock('../../../../src/lib/cloister/workspace-pr-head-sync.js', () => ({
  syncWorkspaceRootsToPrHead: mockSyncToPrHead,
  syncSingleRepo: mockSyncSingleRepo,
}));

import { JOURNAL_SUMMARY_MAX_CHARS, runVerificationForIssueInProcess } from '../../../../src/lib/cloister/verification-runner.js';
import { checkIncompletePlanItems } from '../../../../src/lib/work/done-preflight.js';
import { writeFeedbackFile } from '../../../../src/lib/cloister/feedback-writer.js';

const issueId = 'PAN-3847';
const workspacePath = '/tmp/feature-pan-3847';

function run() {
  return runVerificationForIssueInProcess(
    issueId,
    workspacePath,
    { isRemote: false },
    'test',
    { syncTargetBranch: false, skipPlanChecklist: true },
  );
}

describe('verification runner gate output (PAN-3847, re-pointed PAN-3917)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPrFacts.mockResolvedValue({
      issueId, exists: true, open: true, merged: false, closed: false, draft: false,
      approved: true, changesRequested: false, checks: 'green', mergeable: true,
    });
    mockResolveWorkspaceRepoRootsSync.mockReturnValue([
      { repoKey: 'main', dir: '/tmp/feature-pan-3847', isPolyrepo: false, targetBranch: 'main' },
    ]);
    mockRunTestSkipGate.mockResolvedValue({ passed: true, violations: [] });
    mockRunQualityGates.mockResolvedValue([
      { name: 'test', passed: true, required: true, durationMs: 1 },
    ]);
    mockSnapshotHeads.mockResolvedValue('a'.repeat(40));
    mockWriteArtifact.mockReturnValue({ path: '/tmp/verification-latest.json' });
  });

  it('a passing run announces nothing and posts a successful check run', async () => {
    const result = await run();

    expect(result.outcome).toBe('passed');
    expect(mockPostCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ conclusion: 'success' }),
    );
    expect(mockEmitActivity).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }));
  });

  it('failure feedback references the immutable per-run artifact path (PAN-3847 W13)', async () => {
    mockRunQualityGates.mockResolvedValue([
      { name: 'test', passed: false, required: true, durationMs: 5, output: 'boom' },
    ]);
    const perRunPath = `${workspacePath}/.overdeck/verification/2026-09-17T01-02-03-000Z-abcd1234.json`;
    mockWriteArtifact.mockReturnValue({ path: perRunPath });

    const result = await run();

    expect(result.outcome).toBe('failed');
    // PAN-3917: the failure replaces the `verificationNotes` row write and
    // carries the same evidence path. PAN-5766: on the journal entry, for
    // deacon-lite to announce; this worker has no activity store.
    expect(mockAppendPipelineEntry).toHaveBeenCalledWith(workspacePath, expect.objectContaining({
      type: 'verification.failed',
      issueId,
      data: expect.objectContaining({ failedCheck: 'test', summary: expect.stringContaining(perRunPath) }),
    }));
    expect(mockEmitActivity).not.toHaveBeenCalled();
    expect(mockPostCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ conclusion: 'failure', summary: expect.stringContaining(perRunPath) }),
    );
  });

  it('journals the stuck reason and an undelivered-feedback reason on the one failure entry, and emits nothing (PAN-5766)', async () => {
    mockRunQualityGates.mockResolvedValue([
      { name: 'lint', passed: false, required: true, durationMs: 5, output: 'boom' },
    ]);
    vi.mocked(writeFeedbackFile).mockResolvedValueOnce({ success: true, filePath: '/tmp/feedback.md' } as never);
    escalation.shouldEscalate.mockReturnValue(true);
    onTestFinished(() => { escalation.shouldEscalate.mockImplementation(escalation.realShouldEscalate); });
    escalation.escalateStuck.mockResolvedValueOnce('needs-you: verification stuck after 3/3 attempts (lint)');
    escalation.deliver.mockImplementationOnce(async (id: string, _message: string, details: Record<string, unknown>, _prefix: string, surface: (i: string, r: string, d: Record<string, unknown>) => Promise<void>) => {
      await surface(id, 'Feedback delivery to agent-pan-3847 failed: pane is gone', details);
      return false;
    });

    const result = await run();

    expect(result.outcome).toBe('failed');
    const failures = mockAppendPipelineEntry.mock.calls.filter(([, entry]) => entry.type === 'verification.failed');
    expect(failures).toEqual([[workspacePath, expect.objectContaining({
      data: expect.objectContaining({
        failedCheck: 'lint',
        stuck: 'needs-you: verification stuck after 3/3 attempts (lint)',
        undelivered: 'Feedback delivery to agent-pan-3847 failed: pane is gone',
      }),
    })]]);
    expect(mockEmitActivity).not.toHaveBeenCalled();
  });

  it('caps the journaled summary at JOURNAL_SUMMARY_MAX_CHARS; the feedback keeps the full list (PAN-5766)', async () => {
    const blockers = Array.from({ length: 200 }, (_, i) => `  - item-${i} ${'x'.repeat(40)}`);
    vi.mocked(checkIncompletePlanItems).mockResolvedValueOnce(blockers);

    const result = await runVerificationForIssueInProcess(issueId, workspacePath, { isRemote: false }, 'test', { syncTargetBranch: false });

    expect(result).toMatchObject({ outcome: 'failed', failedCheck: 'incomplete-plan-items' });
    const [[, entry]] = mockAppendPipelineEntry.mock.calls.filter(([, e]) => e.type === 'verification.failed');
    const summary = entry.data.summary as string;
    expect(summary).toHaveLength(JOURNAL_SUMMARY_MAX_CHARS);
    expect(summary.endsWith('…')).toBe(true);
    expect(summary.startsWith('Checklist completion check FAILED — 200 incomplete item(s) remain')).toBe(true);
  });

  it('journals a short summary whole', async () => {
    vi.mocked(checkIncompletePlanItems).mockResolvedValueOnce(['  - item-1 one']);

    await runVerificationForIssueInProcess(issueId, workspacePath, { isRemote: false }, 'test', { syncTargetBranch: false });

    const [[, entry]] = mockAppendPipelineEntry.mock.calls.filter(([, e]) => e.type === 'verification.failed');
    expect(entry.data.summary).toBe('Checklist completion check FAILED — 1 incomplete item(s) remain:\n\n  - item-1 one');
  });

  it('runs the test-skip gate once per repo root and aggregates violations (PR #3872 finding 6)', async () => {
    mockResolveWorkspaceRepoRootsSync.mockReturnValue([
      { repoKey: 'fe', dir: '/tmp/ws/fe', isPolyrepo: true, targetBranch: 'main' },
      { repoKey: 'api', dir: '/tmp/ws/api', isPolyrepo: true, targetBranch: 'develop' },
    ]);
    mockRunTestSkipGate.mockImplementation(async (dir: string) => (
      dir === '/tmp/ws/api'
        ? { passed: false, violations: [{ file: 'src/bar.test.ts', line: 'it.skip("x", () => {', kind: 'skip' }] }
        : { passed: true, violations: [] }
    ));

    const result = await run();

    expect(mockRunTestSkipGate).toHaveBeenCalledTimes(2);
    // PAN-3906: the third argument carries the operator-waiver decision.
    expect(mockRunTestSkipGate).toHaveBeenCalledWith('/tmp/ws/fe', 'origin/main', { waiveRemovedTests: false });
    expect(mockRunTestSkipGate).toHaveBeenCalledWith('/tmp/ws/api', 'origin/develop', { waiveRemovedTests: false });
    expect(result.outcome).toBe('failed');
    const gateWrites = mockWriteArtifact.mock.calls.map((call) => call[2]).flat();
    const skipGate = gateWrites.find((g: { name?: string }) => g?.name === 'test-skip');
    expect(skipGate).toBeDefined();
    expect(skipGate.output).toContain('api/src/bar.test.ts');
    expect(mockRunQualityGates).not.toHaveBeenCalled();
  });

  it('a diff failure in any repo fails the gate with the diagnostic (PR #3872 finding 4)', async () => {
    mockRunTestSkipGate.mockResolvedValue({
      passed: false,
      violations: [],
      diffUnavailable: true,
      error: 'Could not diff origin/main...HEAD: unknown revision',
    });

    const result = await run();

    expect(result.outcome).toBe('failed');
    const gateWrites = mockWriteArtifact.mock.calls.map((call) => call[2]).flat();
    const skipGate = gateWrites.find((g: { name?: string }) => g?.name === 'test-skip');
    expect(skipGate?.output ?? skipGate?.error).toContain('Could not diff origin/main...HEAD');
    expect(mockRunQualityGates).not.toHaveBeenCalled();
  });
});

describe('verification runner PR-head sync (PAN-4810)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPrFacts.mockResolvedValue({
      issueId, exists: true, open: true, merged: false, closed: false, draft: false,
      approved: true, changesRequested: false, checks: 'green', mergeable: true,
    });
    mockResolveWorkspaceRepoRootsSync.mockReturnValue([
      { repoKey: 'main', dir: workspacePath, isPolyrepo: false, sourceBranch: 'feature/pan-3847', targetBranch: 'main' },
    ]);
    mockRunTestSkipGate.mockResolvedValue({ passed: true, violations: [] });
    mockRunQualityGates.mockResolvedValue([]);
    mockSnapshotHeads.mockResolvedValue('a'.repeat(40));
    mockWriteArtifact.mockReturnValue({ path: '/tmp/verification-latest.json' });
  });

  it('fails the sync check, without merging the target branch, when the move to the PR head is refused', async () => {
    mockSyncToPrHead.mockResolvedValue([{
      repoDir: workspacePath,
      repoName: 'feature-pan-3847',
      targetBranch: 'feature/pan-3847',
      success: false,
      errorOutput: 'Verification checks the PR head, and the workspace is not at it (diverged): …',
    }]);

    const result = await runVerificationForIssueInProcess(issueId, workspacePath, { isRemote: false }, 'test', { skipPlanChecklist: true });

    expect(mockSyncToPrHead).toHaveBeenCalledWith(issueId, workspacePath, 'test');
    expect(result).toMatchObject({ outcome: 'failed', failedCheck: 'sync-target-branch' });
    expect(mockSyncSingleRepo).not.toHaveBeenCalled();
    expect(mockRunQualityGates).not.toHaveBeenCalled();
  });

  it('does not move the workspace when the run skips the target-branch sync', async () => {
    await run();

    expect(mockSyncToPrHead).not.toHaveBeenCalled();
  });
});

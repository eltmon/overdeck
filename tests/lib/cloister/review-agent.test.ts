/**
 * Tests for the surviving review-agent.ts surface area.
 *
 * PAN-1048 R7 retired every legacy convoy helper. The reviewer/dispatcher
 * behavior they used to model now lives inside the review role itself
 * (roles/review.md for synthesis, plus the four harness-agnostic sub-role
 * templates roles/review-<flavor>.md that the orchestrator inlines into
 * each convoy spawn message).
 *
 * What remains here:
 *   - killAllReviewSessions: pan-down review session reaper
 *   - pan-down integration: cli/index.ts wires the reaper at the right point
 *   - passed-state rerun: workspaces.ts rerun route uses spawnReviewRoleForIssue
 *   - dispatch failure / type-safety regressions on the rerun route
 *   - template/output contract for the four review sub-role prompt templates
 */

import { Effect } from 'effect';
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync as readTestFileSync, rmSync, writeFileSync } from 'fs';
import { dirname } from 'path';

import {
  buildConvoyPrompt,
  buildReviewRolePrompt,
  recoverMissingConvoyReviewers,
  isReviewSessionForIssue,
  killAllReviewerSessions,
  killAllReviewSessions,
  resolveReviewMode,
  isExtendedReviewEnabled,
  spawnReviewRoleForIssue,
  spawnReviewSubRoleForIssue,
} from '../../../src/lib/cloister/review-agent.js';
import {
  redispatchReviewSynthesis,
  __resetSynthesisRecoveryForTests,
} from '../../../src/lib/cloister/review-synthesis-recovery.js';
import { appendPipelineEntry } from '../../../src/lib/cloister/pipeline-journal.js';

const {
  mockKillSessionAsync,
  mockListSessionNames,
  mockAgentPaneExists,
  mockListSessionNamesEffect,
  mockSaveAgentStateAsync,
  mockSpawnRun,
  mockMessageAgent,
  mockNotifyPipeline,
  mockGetAgentState,
  mockResolveConflictGate,
  mockBuildRealConflictGateDeps,
  mockGetCachedConflictGateMergeability,
  mockSetReviewStatus,
  mockGetReviewStatus,
  mockClearFeedbackFiles,
  mockLoadConfigSync,
  mockGetLatestSessionIdSync,
  mockResumeAgent,
  mockStopAgent,
  mockWipeAgentStateDirs,
  mockMarkAgentStoppedState,
  mockConvergeRowFromVerdictOfRecord,
  mockCloseAgentPaneDetailed,
  mockIsAlive,
  mockRemoveAgentStateDir,
  mockResolveWorkspaceRepoRoots,
  mockSnapshotWorkspaceHeads,
} = vi.hoisted(() => ({
  mockKillSessionAsync: vi.fn().mockResolvedValue(undefined),
  mockListSessionNames: vi.fn().mockReturnValue([]),
  mockListSessionNamesEffect: vi.fn(),
  mockAgentPaneExists: vi.fn(),
  mockSaveAgentStateAsync: vi.fn().mockResolvedValue(undefined),
  mockSpawnRun: vi.fn().mockResolvedValue({ id: 'agent-pan-1059-review-security' }),
  mockMessageAgent: vi.fn().mockResolvedValue(undefined),
  mockNotifyPipeline: vi.fn(),
  mockGetAgentState: vi.fn(() => null),
  mockResolveConflictGate: vi.fn().mockResolvedValue({ gated: false }),
  mockBuildRealConflictGateDeps: vi.fn(() => ({ real: true })),
  mockGetCachedConflictGateMergeability: vi.fn(() => undefined),
  mockSetReviewStatus: vi.fn(),
  mockGetReviewStatus: vi.fn(() => null),
  mockClearFeedbackFiles: vi.fn(async () => undefined),
  mockLoadConfigSync: vi.fn(() => ({ config: {} })),
  mockGetLatestSessionIdSync: vi.fn(() => null),
  mockResumeAgent: vi.fn().mockResolvedValue({ success: false, error: 'no session' }),
  mockStopAgent: vi.fn().mockResolvedValue(undefined),
  mockWipeAgentStateDirs: vi.fn().mockResolvedValue(undefined),
  mockMarkAgentStoppedState: vi.fn((state: { id?: string; status?: string }) => ({ ...state, status: 'stopped' })),
  mockConvergeRowFromVerdictOfRecord: vi.fn(),
  mockCloseAgentPaneDetailed: vi.fn(),
  mockIsAlive: vi.fn(),
  mockRemoveAgentStateDir: vi.fn(),
  mockResolveWorkspaceRepoRoots: vi.fn(),
  mockSnapshotWorkspaceHeads: vi.fn(),
}));

vi.mock('../../../src/lib/terminal-backends/launch.js', () => ({
  agentPaneExists: (agentId: string) => mockAgentPaneExists(agentId),
  // PAN-3939: reviewer kills close through the terminal backend. By default the
  // close stands in for the tmux kill the assertions below count (see beforeEach);
  // like the real close, it never throws: a kill that fails is a `failed` outcome.
  closeAgentPaneDetailed: (agentId: string) => mockCloseAgentPaneDetailed(agentId),
  // The shutdown sweep lists Herdr panes only on Herdr; these tests run on tmux.
  resolveLaunchBackend: async () => ({ name: 'tmux' }),
}));

// PAN-3939: the synthesis dispatch guard asks the liveness oracle (mocked below
// through mockIsAlive, which defaults to no reviewer alive); the backend paths are
// covered end to end in src/lib/cloister/__tests__/review-agent-terminal-backend.test.ts.

vi.mock('../../../src/lib/overdeck/agents.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/lib/overdeck/agents.js')>(),
  listAgentIdsByPrefix: vi.fn(() => []),
}));

vi.mock('../../../src/lib/tmux.js', async () => {
  const actual = await vi.importActual('../../../src/lib/tmux.js');
  return {
    ...actual as object,
    listSessionNames: mockListSessionNamesEffect,
    sessionExists: vi.fn(() => Effect.succeed(false)),
    sessionExistsSync: vi.fn(() => Effect.succeed(false)),
    killSession: (...args: Parameters<typeof mockKillSessionAsync>) => Effect.promise(() => mockKillSessionAsync(...args)),
    killSessionSync: (...args: Parameters<typeof mockKillSessionAsync>) => Effect.promise(() => mockKillSessionAsync(...args)),
    setOption: vi.fn(() => Effect.void),
    isPaneDead: vi.fn(() => Effect.succeed(false)),
    listPaneValues: vi.fn(async () => []),
  };
});

vi.mock('../../../src/lib/agents.js', () => ({
  getAgentState: (...args: Parameters<typeof mockGetAgentState>) => mockGetAgentState(...args),
  messageAgent: mockMessageAgent,
  saveAgentState: (...args: Parameters<typeof mockSaveAgentStateAsync>) => Effect.promise(() => mockSaveAgentStateAsync(...args)),
  saveAgentStateSync: (...args: Parameters<typeof mockSaveAgentStateAsync>) => Effect.promise(() => mockSaveAgentStateAsync(...args)),
  saveAgentStateProgram: (...args: Parameters<typeof mockSaveAgentStateAsync>) => Effect.promise(() => mockSaveAgentStateAsync(...args)),
  spawnRun: mockSpawnRun,
  getLatestSessionId: mockGetLatestSessionIdSync,
  resumeAgent: mockResumeAgent,
  stopAgent: (...args: Parameters<typeof mockStopAgent>) => Effect.promise(() => mockStopAgent(...args)),
  wipeAgentStateDirs: mockWipeAgentStateDirs,
  getProviderAuthMode: vi.fn(async () => 'apikey'),
}));

vi.mock('../../../src/lib/agents/agent-state.js', async () => {
  // The resume-gate policy is pure: synthesis recovery runs the real one.
  const actual = await vi.importActual<typeof import('../../../src/lib/agents/agent-state.js')>('../../../src/lib/agents/agent-state.js');
  return {
    getAgentState: (...args: Parameters<typeof mockGetAgentState>) => mockGetAgentState(...args),
    saveAgentState: (...args: Parameters<typeof mockSaveAgentStateAsync>) => Effect.promise(() => mockSaveAgentStateAsync(...args)),
    markAgentStoppedState: (...args: Parameters<typeof mockMarkAgentStoppedState>) => mockMarkAgentStoppedState(...args),
    decideResumeGate: actual.decideResumeGate,
    getAgentResumeGateBlockReason: actual.getAgentResumeGateBlockReason,
  };
});

vi.mock('../../../src/lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/liveness.js')>()),
  isAlive: (agentId: string) => mockIsAlive(agentId),
}));

vi.mock('../../../src/lib/agents/state-dir-removal.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/state-dir-removal.js')>()),
  removeAgentStateDir: (dirPath: string) => mockRemoveAgentStateDir(dirPath),
}));

// The run id embeds the workspace head; these seams let a case pin that head.
vi.mock('../../../src/lib/project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/project-repos.js')>();
  return {
    ...actual,
    resolveWorkspaceRepoRoots: (...args: Parameters<typeof actual.resolveWorkspaceRepoRoots>) =>
      (mockResolveWorkspaceRepoRoots.getMockImplementation() ? mockResolveWorkspaceRepoRoots(...args) : actual.resolveWorkspaceRepoRoots(...args)),
  };
});

vi.mock('../../../src/lib/git-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/git-utils.js')>();
  return {
    ...actual,
    snapshotWorkspaceHeads: (...args: Parameters<typeof actual.snapshotWorkspaceHeads>) =>
      (mockSnapshotWorkspaceHeads.getMockImplementation() ? mockSnapshotWorkspaceHeads(...args) : actual.snapshotWorkspaceHeads(...args)),
  };
});

vi.mock('../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: mockLoadConfigSync,
  loadProjectConfigSync: mockLoadConfigSync,
  resolveModel: vi.fn(() => 'configured-reviewer-model'),
}));

vi.mock('../../../src/lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/paths.js')>();
  return {
    ...actual,
    AGENTS_DIR: '/tmp/pan-review-agent-test-agents',
  };
});

vi.mock('../../../src/lib/pipeline-notifier.js', () => ({
  notifyPipeline: mockNotifyPipeline,
}));

vi.mock('../../../src/lib/review-status.js', () => ({
  getReviewStatusSync: mockGetReviewStatus,
  setReviewStatusSync: mockSetReviewStatus,

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));

vi.mock('../../../src/lib/cloister/conflict-gate.js', () => ({
  buildRealConflictGateDeps: mockBuildRealConflictGateDeps,
  resolveConflictGate: mockResolveConflictGate,
  getCachedConflictGateMergeability: mockGetCachedConflictGateMergeability,
}));

vi.mock('../../../src/lib/cloister/feedback-writer.js', () => ({
  clearFeedbackFiles: mockClearFeedbackFiles,
}));

vi.mock('../../../src/lib/cloister/verdict-restore.js', () => ({
  convergeRowFromVerdictOfRecord: mockConvergeRowFromVerdictOfRecord,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockSpawnRun.mockResolvedValue({ id: 'agent-pan-1059-review-security' });
  mockKillSessionAsync.mockResolvedValue(undefined);
  mockListSessionNames.mockReturnValue([]);
  mockListSessionNamesEffect.mockImplementation(() => Effect.sync(() => mockListSessionNames()));
  // review-convoy asks the SELECTED backend per reviewer (agentPaneExists); by
  // default answer from the same session list the tmux mock serves, so a probe
  // failure configured on the tmux mock still surfaces as a thrown probe.
  mockAgentPaneExists.mockReset();
  mockAgentPaneExists.mockImplementation(async (agentId: string) => {
    const names = await Effect.runPromise(mockListSessionNamesEffect() as Effect.Effect<string[], Error>);
    return names.includes(agentId);
  });
  mockSaveAgentStateAsync.mockResolvedValue(undefined);
  mockMessageAgent.mockResolvedValue(undefined);
  mockGetAgentState.mockReturnValue(null);
  mockGetReviewStatus.mockReturnValue(null);
  mockLoadConfigSync.mockReturnValue({ config: {} });
  mockGetLatestSessionIdSync.mockReturnValue(null);
  mockResumeAgent.mockResolvedValue({ success: false, error: 'no session' });
  mockWipeAgentStateDirs.mockResolvedValue(undefined);
  mockBuildRealConflictGateDeps.mockReturnValue({ real: true });
  mockResolveConflictGate.mockResolvedValue({ gated: false });
  mockGetCachedConflictGateMergeability.mockReturnValue(undefined);
  mockClearFeedbackFiles.mockResolvedValue(undefined);
  mockConvergeRowFromVerdictOfRecord.mockResolvedValue({ converged: false });
  mockCloseAgentPaneDetailed.mockImplementation(async (agentId: string) => {
    try {
      await mockKillSessionAsync(agentId);
      return { outcome: 'closed' };
    } catch (err) {
      return { outcome: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
  });
  mockIsAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
  mockRemoveAgentStateDir.mockResolvedValue({ removedFiles: 0, preservedTranscripts: 0, removedDir: true });
});

const REVIEW_MODE_WORKSPACE = '/tmp/pan-review-mode';
const REVIEW_AGENT_DEFAULT_WORKSPACE = '/tmp/pan-review-agent-default';
const REVIEW_AGENT_SUBROLE_WORKSPACE = '/tmp/pan-review-agent-subrole';
const REVIEW_AGENT_RUN_ID = 'agent-pan-1059-review-abcdef12';

function minimalReviewContextManifest(manifestPath: string) {
  return {
    runId: REVIEW_AGENT_RUN_ID,
    issueId: 'PAN-1059',
    generatedAt: '2026-01-01T00:00:00.000Z',
    branch: 'feature/pan-1059',
    headSha: 'abcdef12',
    diff: { stat: 'src/example.ts | 1 +', truncated: true },
    changedFiles: [
      {
        path: 'src/example.ts',
        status: 'M',
        additions: 1,
        deletions: 0,
        riskScore: 3,
      },
    ],
    largeChangeset: { fileCount: 1, changedLines: 1, isLarge: false },
    acceptanceCriteria: ['Preserve review prompt wiring'],
    nonGoals: [],
    traces: [],
    policyNotes: [],
    stubUiFindings: [],
    manifestPath,
  };
}

function prepareWorkspace(path: string): void {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

function writeReviewManifest(workspace: string): string {
  const manifestPath = `${workspace}/.pan/review/${REVIEW_AGENT_RUN_ID}/context.json`;
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(
    manifestPath,
    JSON.stringify(minimalReviewContextManifest(manifestPath), null, 2),
    'utf-8',
  );
  return manifestPath;
}

describe('review mode resolution', () => {
  // PAN-3917: there is no per-issue record to override the config — review mode
  // is config only.
  it('defaults to quick when config sets no review mode', () => {
    expect(resolveReviewMode('PAN-1982')).toBe('quick');
    expect(isExtendedReviewEnabled('PAN-1982')).toBe(false);
    expect(mockLoadConfigSync).toHaveBeenCalled();
  });

  it('uses full mode from merged config when no per-issue override exists', () => {
    mockLoadConfigSync.mockReturnValue({
      config: { roles: { review: { model: 'workhorse:expensive', mode: 'full' } } },
    });

    expect(resolveReviewMode('PAN-1982')).toBe('full');
    expect(isExtendedReviewEnabled('PAN-1982')).toBe(true);
  });

  it("resolves mode 'none' from merged config (PAN-1862 FR-13)", () => {
    mockLoadConfigSync.mockReturnValue({
      config: { roles: { review: { model: 'workhorse:expensive', mode: 'none' } } },
    });

    expect(resolveReviewMode('PAN-1982')).toBe('none');
    expect(isExtendedReviewEnabled('PAN-1982')).toBe(false);
  });

});

// ── killAllReviewSessions ─────────────────────────────────────────────────────
// PAN-931: pan down must kill review sessions so they don't survive dashboard
// restart and block new review dispatch. The legacy coordinator naming pattern
// (review-coordinator-*) and reviewer naming patterns (canonical PAN-830 +
// legacy timestamp form) all need to be reaped.

describe('killAllReviewSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpawnRun.mockResolvedValue({ id: 'agent-pan-1059-review-security' });
    mockKillSessionAsync.mockResolvedValue(undefined);
  });

  it('kills current role-primitive review sessions', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'agent-pan-999-review',
      'agent-pan-999-review-security',
      'agent-pan-999-review-correctness',
      'agent-pan-999',
      'agent-pan-999-work',
    ]));

    const result = await killAllReviewSessions();

    expect(result.killed).toEqual(expect.arrayContaining([
      'agent-pan-999-review',
      'agent-pan-999-review-security',
      'agent-pan-999-review-correctness',
    ]));
    expect(result.killed).toHaveLength(3);
    expect(mockKillSessionAsync).toHaveBeenCalledTimes(3);
  });

  it('kills coordinator sessions', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'review-coordinator-PAN-999-1234567890000',
      'review-coordinator-PAN-888-1234567890001',
      'agent-pan-999',
    ]));

    const result = await killAllReviewSessions();

    expect(result.killed).toContain('review-coordinator-PAN-999-1234567890000');
    expect(result.killed).toContain('review-coordinator-PAN-888-1234567890001');
    expect(result.killed).toHaveLength(2);
    expect(mockKillSessionAsync).toHaveBeenCalledTimes(2);
  });

  it('kills canonical reviewer sessions (PAN-830 naming)', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'specialist-overdeck-PAN-999-review-correctness',
      'specialist-overdeck-PAN-999-review-security',
      'agent-pan-999',
    ]));

    const result = await killAllReviewSessions();

    expect(result.killed).toContain('specialist-overdeck-PAN-999-review-correctness');
    expect(result.killed).toContain('specialist-overdeck-PAN-999-review-security');
    expect(result.killed).toHaveLength(2);
  });

  it('kills legacy timestamp-based reviewer sessions', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'review-PAN-999-1713456789000-correctness',
      'review-PAN-999-1713456789000-security',
    ]));

    const result = await killAllReviewSessions();

    expect(result.killed).toContain('review-PAN-999-1713456789000-correctness');
    expect(result.killed).toContain('review-PAN-999-1713456789000-security');
    expect(result.killed).toHaveLength(2);
  });

  it('returns empty when no review sessions exist', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'agent-pan-999',
      'overdeck-dashboard',
    ]));

    const result = await killAllReviewSessions();

    expect(result.killed).toHaveLength(0);
    expect(result.failed).toHaveLength(0);
    expect(mockKillSessionAsync).not.toHaveBeenCalled();
  });

  it('reports failed kills without throwing', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'review-coordinator-PAN-999-1234567890000',
    ]));
    mockKillSessionAsync.mockRejectedValueOnce(new Error('session not found'));

    const result = await killAllReviewSessions();

    expect(result.killed).toHaveLength(0);
    expect(result.failed).toContain('review-coordinator-PAN-999-1234567890000');
  });
});

// ── issue-scoped review abort/restart cleanup ─────────────────────────────────

describe('killAllReviewerSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKillSessionAsync.mockResolvedValue(undefined);
  });

  it('kills the parent review orchestrator before convoy sessions exist', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'agent-pan-1080-review',
      'agent-pan-1080',
      'agent-pan-999-review',
    ]));

    const result = await killAllReviewerSessions('overdeck', 'PAN-1080');

    expect(result.killed).toEqual(['agent-pan-1080-review']);
    expect(mockKillSessionAsync).toHaveBeenCalledWith('agent-pan-1080-review');
  });

  it('kills the parent review orchestrator and full convoy sessions', async () => {
    const { listSessionNames } = await import('../../../src/lib/tmux.js');
    vi.mocked(listSessionNames).mockReturnValue(Effect.succeed([
      'agent-pan-1080-review',
      'agent-pan-1080-review-security',
      'agent-pan-1080-review-correctness',
      'specialist-overdeck-pan-1080-review-performance',
      'specialist-overdeck-pan-1080-review-requirements',
      'review-coordinator-pan-1080-1234567890',
      'agent-pan-1080',
    ]));

    const result = await killAllReviewerSessions('overdeck', 'PAN-1080');

    expect(result.killed).toEqual(expect.arrayContaining([
      'agent-pan-1080-review',
      'agent-pan-1080-review-security',
      'agent-pan-1080-review-correctness',
      'specialist-overdeck-pan-1080-review-performance',
      'specialist-overdeck-pan-1080-review-requirements',
      'review-coordinator-pan-1080-1234567890',
    ]));
    expect(result.killed).toHaveLength(6);
    expect(mockKillSessionAsync).toHaveBeenCalledTimes(6);
  });

  it('matches only review sessions for the requested issue', () => {
    expect(isReviewSessionForIssue('agent-pan-1080-review', 'overdeck', 'PAN-1080')).toBe(true);
    expect(isReviewSessionForIssue('agent-pan-1080-review-security', 'overdeck', 'PAN-1080')).toBe(true);
    expect(isReviewSessionForIssue('agent-pan-1080', 'overdeck', 'PAN-1080')).toBe(false);
    expect(isReviewSessionForIssue('agent-pan-1081-review', 'overdeck', 'PAN-1080')).toBe(false);
  });
});

// ── review mode fan-out dispatch ─────────────────────────────────────────────

describe('spawnReviewRoleForIssue review mode fan-out', () => {
  const reviewOpts = {
    issueId: 'PAN-1982',
    workspace: REVIEW_MODE_WORKSPACE,
    branch: 'feature/pan-1982',
    force: true,
  };

  beforeEach(() => {
    prepareWorkspace(REVIEW_MODE_WORKSPACE);
    mockSpawnRun.mockImplementation(async (issueId: string, _role: string, options: { subRole?: string }) => ({
      id: options.subRole
        ? `agent-${issueId.toLowerCase()}-review-${options.subRole}`
        : `agent-${issueId.toLowerCase()}-review`,
    }));
  });

  it('quick mode spawns only the parent self-review session', async () => {
    const result = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

    expect(result).toEqual({
      success: true,
      message: 'Self-review spawned: agent-pan-1982-review',
    });
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    const [_issueId, _role, parentOptions] = mockSpawnRun.mock.calls[0];
    expect(parentOptions).not.toHaveProperty('subRole');
    expect(parentOptions.prompt).toContain('you are the sole reviewer');
    expect(parentOptions.prompt).not.toContain('STANDBY');
    const runId = parentOptions.prompt.match(/Run ID: (\S+)/)?.[1];
    expect(runId).toBeTruthy();
    expect(parentOptions.prompt).toContain(`--run-id "${runId}"`);
  });

  it('full mode branches to synthesis prompt and fans out every sub-reviewer lane', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const agentSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/lib/cloister/review-agent.ts'),
      'utf-8',
    );

    const dispatchBlock = agentSrc.match(
      /const fullReview = reviewMode === 'full';[\s\S]*?Review role \(self-review\) spawned/,
    );
    expect(dispatchBlock).not.toBeNull();
    const block = dispatchBlock![0];

    expect(block).toContain('buildReviewRolePrompt');
    expect(block).toContain('buildSelfReviewPrompt');
    // The fan-out itself lives in review-convoy.ts and always launches the four
    // independent convoy lanes for a new review run.
    expect(block).toContain('launchConvoyReviewers');
    expect(block).toContain('...(opts.model ? { model: opts.model } : {})');
    expect(block).toContain('...(opts.harness ? { harness: opts.harness } : {})');
    expect(block).not.toContain('discoveryForkMode');
    expect(block).not.toContain('markDiscoveryPending');
    expect(block).not.toContain('return []');
    expect(block).toContain('message: `Convoy review spawned: ${run.id}`');
    // The fan-out itself (params.inScope.map -> spawnReviewSubRoleForIssue) lives in
    // review-convoy.ts and is exercised behaviorally by the review-rerun-scope and
    // convoy tests — no extra source introspection here (lint:source-introspection).
  });

  // #4118: the dashboard's Request review menu passes a mode for THIS run. It
  // wins over roles.review.mode for that run and is never written anywhere, so
  // the next dispatch without a mode resolves config again.
  it('a requested full mode runs the convoy parent even when config says quick', async () => {
    await Effect.runPromise(spawnReviewRoleForIssue({ ...reviewOpts, reviewMode: 'full' }));

    const parentCall = mockSpawnRun.mock.calls.find(([, , options]) => !options.subRole);
    expect(parentCall).toBeDefined();
    expect(parentCall![2].prompt).toContain('STANDBY — REVIEW SYNTHESIS for PAN-1982');
    expect(parentCall![2].prompt).not.toContain('you are the sole reviewer');

    // Config is unchanged: resolution still says quick, and a dispatch with no
    // requested mode takes the quick self-review path.
    expect(resolveReviewMode('PAN-1982')).toBe('quick');
    expect(isExtendedReviewEnabled('PAN-1982')).toBe(false);
    mockSpawnRun.mockClear();
    const next = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));
    expect(next).toEqual({ success: true, message: 'Self-review spawned: agent-pan-1982-review' });
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    expect(mockSpawnRun.mock.calls[0][2].prompt).toContain('you are the sole reviewer');
  });

  it('a requested quick mode runs a single self-review even when config says full', async () => {
    const fullConfig = { config: { roles: { review: { mode: 'full' as const } } } };
    mockLoadConfigSync.mockReturnValue(fullConfig);

    const result = await Effect.runPromise(spawnReviewRoleForIssue({ ...reviewOpts, reviewMode: 'quick' }));

    expect(result).toEqual({ success: true, message: 'Self-review spawned: agent-pan-1982-review' });
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    expect(mockSpawnRun.mock.calls[0][2].prompt).toContain('you are the sole reviewer');
    expect(fullConfig).toEqual({ config: { roles: { review: { mode: 'full' } } } });
    expect(resolveReviewMode('PAN-1982')).toBe('full');
  });

  it('a requested none mode skips the AI review for this run only', async () => {
    const result = await Effect.runPromise(spawnReviewRoleForIssue({ ...reviewOpts, reviewMode: 'none' }));

    expect(result.success).toBe(true);
    expect(result.message).toContain('(mode=none)');
    expect(result.message).toContain('by request');
    expect(mockSpawnRun).not.toHaveBeenCalled();
    expect(resolveReviewMode('PAN-1982')).toBe('quick');

    const next = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));
    expect(next).toEqual({ success: true, message: 'Self-review spawned: agent-pan-1982-review' });
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
  });

  // #3853: the verdict guard lets an operator-requested run block an approved
  // head. The request rides the parent's state and every dispatch rewrites it,
  // so an automatic cycle never inherits it.
  it('records an operator request on a fresh parent and clears it on the next plain dispatch', async () => {
    await Effect.runPromise(spawnReviewRoleForIssue({ ...reviewOpts, operatorRequested: true }));
    const saved = mockSaveAgentStateAsync.mock.calls.map(([state]) => state)
      .filter((state) => state.id === 'agent-pan-1982-review');
    expect(saved.at(-1)).toMatchObject({ reviewOperatorRequested: true });

    mockSaveAgentStateAsync.mockClear();
    await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));
    const next = mockSaveAgentStateAsync.mock.calls.map(([state]) => state)
      .filter((state) => state.id === 'agent-pan-1982-review');
    expect(next.length).toBeGreaterThan(0);
    expect(next.at(-1)?.reviewOperatorRequested).toBeUndefined();
  });

  it('rewrites the operator request on a resumed parent', async () => {
    const saved = { id: 'agent-pan-1982-review', status: 'running', reviewOperatorRequested: true } as Record<string, unknown>;
    mockGetAgentState.mockImplementation((id: string) => (id === 'agent-pan-1982-review' ? saved : null));
    mockGetLatestSessionIdSync.mockReturnValue('session-1');
    mockResumeAgent.mockResolvedValue({ success: true });

    const result = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

    expect(result.message).toContain('Review resumed');
    expect(mockSpawnRun).not.toHaveBeenCalled();
    const resumedSave = mockSaveAgentStateAsync.mock.calls.map(([state]) => state)
      .find((state) => state.id === 'agent-pan-1982-review');
    expect(resumedSave).toBeDefined();
    expect(resumedSave!.reviewOperatorRequested).toBeUndefined();

    mockSaveAgentStateAsync.mockClear();
    await Effect.runPromise(spawnReviewRoleForIssue({ ...reviewOpts, operatorRequested: true }));
    const operatorSave = mockSaveAgentStateAsync.mock.calls.map(([state]) => state)
      .find((state) => state.id === 'agent-pan-1982-review');
    expect(operatorSave).toMatchObject({ reviewOperatorRequested: true });
  });

  // PAN-4433: the silent-reviewer clock starts before the dispatch call, so a
  // slow spawn or resume cannot push the stamp past the reviewer's first write.
  it('stamps reviewDispatchedAt on a fresh parent before spawnRun', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dispatchTime = new Date('2026-09-30T12:00:00.000Z');
      vi.setSystemTime(dispatchTime);
      mockSpawnRun.mockImplementation(async (issueId: string) => {
        vi.setSystemTime(dispatchTime.getTime() + 5_000);
        return { id: `agent-${issueId.toLowerCase()}-review` };
      });

      await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

      const saved = mockSaveAgentStateAsync.mock.calls.map(([state]) => state)
        .filter((state) => state.id === 'agent-pan-1982-review');
      expect(saved.at(-1)?.reviewDispatchedAt).toBe(dispatchTime.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves roles.review.effort for a fresh spawn (PAN-4256)', async () => {
    mockLoadConfigSync.mockReturnValue({
      config: { roles: { review: { effort: 'medium' } }, tieredExecution: { tiers: {} } },
    });

    await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    const [, , options] = mockSpawnRun.mock.calls[0] as [string, string, { effort?: string; effortSource?: string }];
    expect(options.effort).toBe('medium');
    expect(options.effortSource).toBe('role');
  });

  it('skips resolveEffort on the resumeAgent branch (PAN-4256)', async () => {
    mockLoadConfigSync.mockReturnValue({
      config: { roles: { review: { effort: 'medium' } }, tieredExecution: { tiers: {} } },
    });
    mockGetAgentState.mockImplementation((id: string) => (id === 'agent-pan-1982-review' ? { id, status: 'running' } : null));
    mockGetLatestSessionIdSync.mockReturnValue('session-1');
    mockResumeAgent.mockResolvedValue({ success: true });

    const result = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

    expect(result.message).toContain('Review resumed');
    expect(mockSpawnRun).not.toHaveBeenCalled();
  });

  it('rewrites reviewDispatchedAt on a resumed parent with the time before resumeAgent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dispatchTime = new Date('2026-09-30T12:00:00.000Z');
      vi.setSystemTime(dispatchTime);
      const saved = { id: 'agent-pan-1982-review', status: 'running', reviewDispatchedAt: '2026-09-29T00:00:00.000Z' } as Record<string, unknown>;
      mockGetAgentState.mockImplementation((id: string) => (id === 'agent-pan-1982-review' ? saved : null));
      mockGetLatestSessionIdSync.mockReturnValue('session-1');
      mockResumeAgent.mockImplementation(async () => {
        vi.setSystemTime(dispatchTime.getTime() + 5_000);
        return { success: true };
      });

      const result = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

      expect(result.message).toContain('Review resumed');
      const resumedSave = mockSaveAgentStateAsync.mock.calls.map(([state]) => state)
        .find((state) => state.id === 'agent-pan-1982-review');
      expect(resumedSave?.reviewDispatchedAt).toBe(dispatchTime.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  // PAN-4433: a resumed parent whose kickoff never landed is live, idle and
  // transcript-less; stop it and fresh-spawn, as convoy lanes already do.
  it('stops the parent and fresh-spawns when a warm resume did not deliver the prompt', async () => {
    mockGetAgentState.mockImplementation((id: string) => (id === 'agent-pan-1982-review' ? { id, status: 'running' } : null));
    mockGetLatestSessionIdSync.mockReturnValue('session-1');
    mockResumeAgent.mockResolvedValue({ success: true, messageDelivered: false });

    const result = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

    expect(result).toEqual({ success: true, message: 'Self-review spawned: agent-pan-1982-review' });
    expect(mockStopAgent).toHaveBeenCalledWith('agent-pan-1982-review');
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    expect(mockStopAgent.mock.invocationCallOrder[0]).toBeLessThan(mockSpawnRun.mock.invocationCallOrder[0]);
  });

  it('keeps a resumed parent when the resume reports no delivery flag', async () => {
    mockGetAgentState.mockImplementation((id: string) => (id === 'agent-pan-1982-review' ? { id, status: 'running' } : null));
    mockGetLatestSessionIdSync.mockReturnValue('session-1');
    mockResumeAgent.mockResolvedValue({ success: true });

    const result = await Effect.runPromise(spawnReviewRoleForIssue(reviewOpts));

    expect(result.message).toContain('Review resumed');
    expect(mockStopAgent).not.toHaveBeenCalled();
    expect(mockSpawnRun).not.toHaveBeenCalled();
  });

  it('full mode re-review resumes the parent before reusing the convoy fan-out path', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const agentSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/lib/cloister/review-agent.ts'),
      'utf-8',
    );

    const resumeBlock = agentSrc.match(
      /if \(canResumeReview\) \{[\s\S]*?falling back to a fresh session/,
    );
    expect(resumeBlock).not.toBeNull();
    const block = resumeBlock![0];

    expect(block).toContain('resumeAgent(reviewAgentId, prompt)');
    expect(block).toContain('if (fullReview)');
    expect(block).toContain('savedReview?.reviewRunId === runId');
    expect(block).toContain('recoverMissingConvoyReviewers(opts.issueId');
    expect(block).toContain("source: 'same-run parent resume'");
    expect(block).toContain('missing reviewer recovery failed');
    expect(block).toContain('await spawnConvoyReviewers(reviewAgentId)');
    expect(block).toContain('Convoy review resumed (session preserved)');
  });
});

// pan down integration (PAN-931) moved with the `pan down` body to
// src/cli/commands/down.ts (PAN-5342); src/cli/commands/__tests__/down.test.ts
// checks the stop order by behaviour.

// ── passed-state rerun uses spawnReviewRoleForIssue ──────────────────────────
// Regression: the passed-state rerun path in /api/review/:issueId/request must
// use the role-primitive review spawner (PAN-1048 R3) so role-routed model
// resolution and the unified spawnRun pipeline are applied consistently.
// Replaces the dispatchParallelReview pin from the legacy `pan review run`
// coordinator era.

describe('request-review fresh convoy regression', () => {
  it('forces review respawn so stale synthesis sessions cannot short-circuit re-review', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const routeSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/dashboard/server/routes/workspaces/review-pipeline.ts'),
      'utf-8',
    );
    const requestReviewMatch = routeSrc.match(
      /const postWorkspaceRequestReviewRoute[\s\S]*?export const reviewPipelineRouteLayer/,
    );
    expect(requestReviewMatch).not.toBeNull();
    const requestReviewBlock = requestReviewMatch![0];

    expect(requestReviewBlock).toContain('spawnReviewRoleForIssue');
    expect(requestReviewBlock).toMatch(/force:\s*true/);
  });
});

// ── stale synthesis session detection (PAN-1131) ─────────────────────────────
// The synthesis agent never self-terminates (it runs `Bash(exit)`, a subshell
// exit — the Claude process stays idle-alive with a live pane). The
// spawnReviewRoleForIssue idempotency guard must therefore NOT treat
// "pane alive" alone as "actively reviewing": it must compare the existing
// synthesis session's persisted reviewRunId against the current HEAD and kill
// the convoy when they differ. Otherwise non-force re-dispatch (the
// onIssueStateChange path after a work agent's `pan done`) jams forever.

describe('stale synthesis session detection (PAN-1131)', () => {
  it('idempotency guard compares persisted reviewRunId to current HEAD before skipping', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const agentSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/lib/cloister/review-agent.ts'),
      'utf-8',
    );

    const guardMatch = agentSrc.match(
      /async function spawnReviewRoleForIssueBody[\s\S]*?clearFeedbackFiles/,
    );
    expect(guardMatch).not.toBeNull();
    const guardBlock = guardMatch![0];

    // The guard must consult the existing session's reviewRunId …
    expect(guardBlock).toContain('reviewRunId');
    // … derived from the same composite-aware helper as runId construction.
    expect(guardBlock).toMatch(/staleRunId/);
    expect(guardBlock).toContain('deriveReviewRunHead8(opts.issueId, opts.workspace)');
    // … and the "skip" path must require NOT-stale, not just pane-alive.
    expect(guardBlock).toMatch(/!paneDead && !opts\.force && !staleRunId/);
  });

  it('persists reviewRunId onto the synthesis agent state after spawn', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const agentSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/lib/cloister/review-agent.ts'),
      'utf-8',
    );

    const spawnMatch = agentSrc.match(
      /const run = await spawnRun\(opts\.issueId, 'review'[\s\S]*?Review role \(self-review\) spawned/,
    );
    expect(spawnMatch).not.toBeNull();
    const spawnBlock = spawnMatch![0];

    expect(spawnBlock).toMatch(/run\.reviewRunId = runId/);
    expect(spawnBlock).toContain('saveAgentState(run)');
  });
});

// ── template/output contract ──────────────────────────────────────────────────
// Convoy sub-role prompts are harness-agnostic templates owned by Overdeck.
// They live in roles/review-<sub-role>.md and are inlined into each convoy
// spawn message by the orchestrator. Each template tells one reviewer to read
// the shared context manifest and write one report to its assigned output
// file, which synthesis polls and consumes.

import { readFileSync } from 'fs';
import { resolve } from 'path';

function readTemplate(subRole: string): string {
  const templatePath = resolve(
    import.meta.dirname,
    '../../../roles',
    `review-${subRole}.md`,
  );
  return readFileSync(templatePath, 'utf-8');
}

describe('template/output contract', () => {
  const reviewerSubRoles = ['correctness', 'security', 'performance', 'requirements'];

  describe('sub-role templates are harness-agnostic prompts (no Claude frontmatter)', () => {
    for (const role of reviewerSubRoles) {
      it(`${role}: has no YAML frontmatter (orchestrator inlines the body, no --agent load)`, () => {
        const content = readTemplate(role);
        expect(content.startsWith('---')).toBe(false);
      });
    }
  });

  describe('sub-role templates write one manifest-scoped report', () => {
    for (const role of reviewerSubRoles) {
      it(`${role}: does NOT hardcode .claude/reviews/ path`, () => {
        const content = readTemplate(role);
        expect(content).not.toContain('.claude/reviews/');
      });

      it(`${role}: instructs writing to an assigned output file`, () => {
        const content = readTemplate(role);
        expect(content).toMatch(/output file/i);
      });

      it(`${role}: reads the context manifest before review`, () => {
        const content = readTemplate(role);
        expect(content).toMatch(/Context manifest/i);
        expect(content).toMatch(/read on demand/i);
        expect(content).not.toMatch(/complete 3 review passes/i);
        expect(content).not.toMatch(/changed file for context/i);
      });

      it(`${role}: instructs exactly one final output-file report, launcher owns the signal (PAN-977)`, () => {
        const content = readTemplate(role);
        expect(content).toMatch(/Write exactly one final report to the output file/i);
        // PAN-977: the launcher signals synthesis on process exit — the
        // template must NOT tell the agent to run `pan tell` or exit itself.
        expect(content).not.toMatch(/pan tell/i);
        expect(content).not.toMatch(/exit Claude Code cleanly/i);
        expect(content).toMatch(/launcher .* signals the synthesis agent/i);
      });
    }
  });
});

// ── convoy orchestration ──────────────────────────────────────────────────────

describe('convoy orchestration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAgentState.mockReturnValue(null);
    mockGetLatestSessionIdSync.mockReturnValue(null);
    mockResumeAgent.mockResolvedValue({ success: false, error: 'no session' });
    mockStopAgent.mockResolvedValue(undefined);
    mockSpawnRun.mockResolvedValue({ id: 'agent-pan-1059-review-security' });
    mockGetAgentState.mockReturnValue(null);
    prepareWorkspace(REVIEW_AGENT_DEFAULT_WORKSPACE);
    prepareWorkspace(REVIEW_AGENT_SUBROLE_WORKSPACE);
    writeReviewManifest(REVIEW_AGENT_DEFAULT_WORKSPACE);
    writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE);
  });

  it('builds a manifest-scoped convoy prompt for one sub-role', async () => {
    const prompt = await buildConvoyPrompt({
      issueId: 'PAN-1059',
      subRole: 'security',
      outputPath: '/home/test/.overdeck/agents/agent-pan-1059-review-security/review-security.md',
      synthesisAgentId: 'agent-pan-1059-review',
      contextManifestPath: '/workspace/.pan/review/run-1/context.json',
    });

    expect(prompt).toContain('REVIEW TASK for PAN-1059 — SECURITY REVIEW');
    expect(prompt).toContain('/home/test/.overdeck/agents/agent-pan-1059-review-security/review-security.md');
    expect(prompt).toContain('/workspace/.pan/review/run-1/context.json');
    // PAN-977: the reviewer no longer signals synthesis itself — the launcher
    // owns REVIEWER_READY/FAILED/TIMEOUT on process exit. The prompt must not
    // tell the agent to run `pan tell`.
    expect(prompt).not.toContain('pan tell');
    expect(prompt).toContain('launcher that started you detects your completion');
    expect(prompt).toContain('Write exactly one final report to the output file');
    expect(prompt).not.toContain('.claude/reviews/');
  });

  it('uses run-scoped output paths by default', async () => {
    const manifestPath = writeReviewManifest(REVIEW_AGENT_DEFAULT_WORKSPACE);

    const result = await spawnReviewSubRoleForIssue({
      issueId: 'PAN-1059',
      workspace: REVIEW_AGENT_DEFAULT_WORKSPACE,
      subRole: 'security',
      runId: REVIEW_AGENT_RUN_ID,
      contextManifestPath: manifestPath,
    });

    expect(result.success).toBe(true);
    const expectedOutput = `${REVIEW_AGENT_DEFAULT_WORKSPACE}/.pan/review/${REVIEW_AGENT_RUN_ID}/security.md`;
    expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
      allowHost: false,
      reviewOutputPath: expectedOutput,
    }));
    expect(mockSaveAgentStateAsync).not.toHaveBeenCalled();
  });

  it('spawns a reviewer as a review sub-role session with the resolved model', async () => {
    const manifestPath = writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE);

    const result = await spawnReviewSubRoleForIssue({
      issueId: 'PAN-1059',
      workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
      subRole: 'security',
      runId: REVIEW_AGENT_RUN_ID,
      outputPath: '/tmp/pan-review-agent-test-security.md',
      contextManifestPath: manifestPath,
    });

    expect(result).toMatchObject({
      success: true,
      sessionId: 'agent-pan-1059-review-security',
    });
    expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
      workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
      subRole: 'security',
      model: 'configured-reviewer-model',
      allowHost: false,
      prompt: expect.stringContaining('REVIEW TASK for PAN-1059 — SECURITY REVIEW'),
      reviewRunId: REVIEW_AGENT_RUN_ID,
      reviewOutputPath: '/tmp/pan-review-agent-test-security.md',
      reviewSynthesisAgentId: 'agent-pan-1059-review',
      reviewDeadlineAt: expect.any(String),
      reviewDispatchedAt: expect.any(String),
    }));
    expect(mockSaveAgentStateAsync).not.toHaveBeenCalled();
    expect(mockNotifyPipeline).toHaveBeenCalledWith({
      type: 'reviewer_started',
      issueId: 'PAN-1059',
      role: 'security',
      sessionName: 'agent-pan-1059-review-security',
    });
  });

  it('keeps a live reviewer eligible after a transient agents DB lock', async () => {
    const reviewerId = 'agent-pan-1059-review-security';
    mockSpawnRun.mockRejectedValueOnce(
      new Error(`write failed for agents-db:${reviewerId}: database is locked`),
    );
    mockListSessionNames.mockReturnValue([reviewerId]);

    const result = await spawnReviewSubRoleForIssue({
      issueId: 'PAN-1059',
      workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
      subRole: 'security',
      runId: REVIEW_AGENT_RUN_ID,
      outputPath: '/tmp/pan-review-agent-test-security.md',
      contextManifestPath: writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE),
    });

    expect(result).toEqual({
      success: true,
      message: `Review security launched with deferred cache reconciliation: ${reviewerId}`,
      sessionId: reviewerId,
    });
    expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
      reviewRunId: REVIEW_AGENT_RUN_ID,
      reviewSynthesisAgentId: 'agent-pan-1059-review',
      reviewOutputPath: '/tmp/pan-review-agent-test-security.md',
      reviewDeadlineAt: expect.any(String),
      reviewDispatchedAt: expect.any(String),
    }));
    expect(mockMessageAgent).not.toHaveBeenCalled();
  });

  it('retries a pre-launch agents DB lock without emitting reviewer failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const reviewerId = 'agent-pan-1059-review-security';
      mockSpawnRun
        .mockRejectedValueOnce(new Error(`write failed for agents-db:${reviewerId}: SQLITE_BUSY`))
        .mockResolvedValueOnce({ id: reviewerId });

      const resultPromise = spawnReviewSubRoleForIssue({
        issueId: 'PAN-1059',
        workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
        subRole: 'security',
        runId: REVIEW_AGENT_RUN_ID,
        outputPath: '/tmp/pan-review-agent-test-security.md',
      });
      while (mockSpawnRun.mock.calls.length === 0) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
      await vi.advanceTimersByTimeAsync(100);

      await expect(resultPromise).resolves.toMatchObject({
        success: true,
        sessionId: reviewerId,
      });
      expect(mockSpawnRun).toHaveBeenCalledTimes(2);
      expect(mockMessageAgent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops an idle-alive reviewer before fresh-spawning the new prompt', async () => {
    const reviewerId = 'agent-pan-1059-review-security';
    mockGetAgentState.mockReturnValue({
      id: reviewerId,
      model: 'configured-reviewer-model',
      harness: 'codex',
    });
    mockGetLatestSessionIdSync.mockReturnValue('saved-session');
    mockResumeAgent.mockResolvedValue({
      success: false,
      error: `Cannot resume ${reviewerId}: it appears healthy (tmux session up, harness process alive) — there is nothing to resume. Stop it first if you intend to restart it.`,
    });

    const result = await spawnReviewSubRoleForIssue({
      issueId: 'PAN-1059',
      workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
      subRole: 'security',
      runId: REVIEW_AGENT_RUN_ID,
      contextManifestPath: writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE),
    });

    expect(result.success).toBe(true);
    expect(mockStopAgent).toHaveBeenCalledWith(reviewerId);
    expect(mockStopAgent.mock.invocationCallOrder[0]).toBeLessThan(mockSpawnRun.mock.invocationCallOrder[0]);
    expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
      prompt: expect.stringContaining('REVIEW TASK for PAN-1059 — SECURITY REVIEW'),
    }));
  });

  it('clears prior-cycle monitor state when a reviewer warm-resumes', async () => {
    const reviewerId = 'agent-pan-1059-review-security';
    const savedReviewer = {
      id: reviewerId,
      model: 'configured-reviewer-model',
      harness: 'claude-code',
      reviewMonitorSignaled: 'ready',
      reviewRetryAttempt: 1,
    };
    mockGetAgentState.mockReturnValue(savedReviewer);
    mockGetLatestSessionIdSync.mockReturnValue('saved-session');
    mockResumeAgent.mockResolvedValue({ success: true, messageDelivered: true });

    const result = await spawnReviewSubRoleForIssue({
      issueId: 'PAN-1059',
      workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
      subRole: 'security',
      runId: REVIEW_AGENT_RUN_ID,
      contextManifestPath: writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE),
    });

    expect(result.success).toBe(true);
    expect(mockSpawnRun).not.toHaveBeenCalled();
    expect(savedReviewer).not.toHaveProperty('reviewMonitorSignaled');
    expect(savedReviewer).not.toHaveProperty('reviewRetryAttempt');
    expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({
      reviewRunId: REVIEW_AGENT_RUN_ID,
      reviewDeadlineAt: expect.any(String),
      reviewDispatchedAt: expect.any(String),
    }));
  });

  it('rewrites reviewDispatchedAt on a warm-resumed lane with the time before resumeAgent (PAN-4433)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dispatchTime = new Date('2026-09-30T12:00:00.000Z');
      vi.setSystemTime(dispatchTime);
      const savedReviewer = {
        id: 'agent-pan-1059-review-security',
        model: 'configured-reviewer-model',
        harness: 'claude-code',
        reviewDispatchedAt: '2026-09-29T00:00:00.000Z',
      };
      mockGetAgentState.mockReturnValue(savedReviewer);
      mockGetLatestSessionIdSync.mockReturnValue('saved-session');
      mockResumeAgent.mockImplementation(async () => {
        vi.setSystemTime(dispatchTime.getTime() + 5_000);
        return { success: true, messageDelivered: true };
      });

      const result = await spawnReviewSubRoleForIssue({
        issueId: 'PAN-1059',
        workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
        subRole: 'security',
        runId: REVIEW_AGENT_RUN_ID,
        contextManifestPath: writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE),
      });

      expect(result.success).toBe(true);
      expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({
        id: 'agent-pan-1059-review-security',
        reviewDispatchedAt: dispatchTime.toISOString(),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('fresh-spawns when a warm resume cannot confirm its prompt landed', async () => {
    const reviewerId = 'agent-pan-1059-review-security';
    mockGetAgentState.mockReturnValue({
      id: reviewerId,
      model: 'configured-reviewer-model',
      harness: 'claude-code',
    });
    mockGetLatestSessionIdSync.mockReturnValue('saved-session');
    mockResumeAgent.mockResolvedValue({ success: true, messageDelivered: false });

    const result = await spawnReviewSubRoleForIssue({
      issueId: 'PAN-1059',
      workspace: REVIEW_AGENT_SUBROLE_WORKSPACE,
      subRole: 'security',
      runId: REVIEW_AGENT_RUN_ID,
      contextManifestPath: writeReviewManifest(REVIEW_AGENT_SUBROLE_WORKSPACE),
    });

    expect(result.success).toBe(true);
    expect(mockStopAgent).toHaveBeenCalledWith(reviewerId);
    expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
      prompt: expect.stringContaining('REVIEW TASK for PAN-1059 — SECURITY REVIEW'),
    }));
  });

  it('repairs and persists missing parent run metadata before recovering reviewers', async () => {
    const workspace = REVIEW_AGENT_DEFAULT_WORKSPACE;
    const manifestPath = writeReviewManifest(workspace);
    const reviewDir = dirname(manifestPath);
    for (const role of ['security', 'performance', 'requirements']) {
      writeFileSync(`${reviewDir}/${role}.md`, `${role} complete`, 'utf-8');
    }
    const parent = {
      id: 'agent-pan-1059-review',
      issueId: 'PAN-1059',
      workspace,
      role: 'review',
      model: 'review-model',
      status: 'starting',
      startedAt: '2000-01-01T00:00:00.000Z',
    };
    mockGetAgentState.mockImplementation((agentId: string) =>
      agentId === parent.id ? parent : null,
    );
    mockSpawnRun.mockImplementation(async (issueId: string, _role: string, options: { subRole?: string }) => ({
      id: `agent-${issueId.toLowerCase()}-review-${options.subRole}`,
    }));

    const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

    expect(result).toMatchObject({ success: true, launched: 1 });
    expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({
      reviewRunId: REVIEW_AGENT_RUN_ID,
      reviewContextManifestPath: manifestPath,
    }));
  });

  it('fails reviewer recovery before launch when repaired parent state cannot be persisted', async () => {
    const workspace = REVIEW_AGENT_DEFAULT_WORKSPACE;
    writeReviewManifest(workspace);
    mockGetAgentState.mockImplementation((agentId: string) =>
      agentId === 'agent-pan-1059-review'
        ? {
            id: agentId,
            issueId: 'PAN-1059',
            workspace,
            role: 'review',
            model: 'review-model',
            status: 'starting',
            startedAt: '2000-01-01T00:00:00.000Z',
          }
        : null,
    );
    mockSaveAgentStateAsync.mockRejectedValueOnce(new Error('database unavailable'));

    const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

    expect(result).toEqual({
      success: false,
      message: 'Could not persist active review run state for PAN-1059: database unavailable',
    });
    expect(mockSpawnRun).not.toHaveBeenCalled();
  });

  it('re-dispatches only the missing reviewer when sibling reports already exist', async () => {
    const workspace = REVIEW_AGENT_DEFAULT_WORKSPACE;
    const manifestPath = writeReviewManifest(workspace);
    const reviewDir = dirname(manifestPath);
    for (const role of ['security', 'performance', 'requirements']) {
      writeFileSync(`${reviewDir}/${role}.md`, `${role} complete`, 'utf-8');
    }
    mockGetAgentState.mockImplementation((agentId: string) => agentId === 'agent-pan-1059-review'
      ? {
          id: agentId,
          workspace,
          reviewRunId: REVIEW_AGENT_RUN_ID,
          reviewContextManifestPath: manifestPath,
        }
      : null);
    mockSpawnRun.mockImplementation(async (issueId: string, _role: string, options: { subRole?: string }) => ({
      id: `agent-${issueId.toLowerCase()}-review-${options.subRole}`,
    }));

    const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

    expect(result).toMatchObject({ success: true, launched: 1 });
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
      subRole: 'correctness',
      reviewOutputPath: `${reviewDir}/correctness.md`,
    }));
    expect(readTestFileSync(`${reviewDir}/security.md`, 'utf-8')).toBe('security complete');
    expect(readTestFileSync(`${reviewDir}/performance.md`, 'utf-8')).toBe('performance complete');
    expect(readTestFileSync(`${reviewDir}/requirements.md`, 'utf-8')).toBe('requirements complete');
  });

  // PAN-3545: the per-lane filter must treat tmux as the liveness oracle. A
  // state.json row still claiming 'running' after its session died (deacon
  // freeze, boot --no-resume, missed stopped event) must not block the launch —
  // trusting it no-oped the convoy and stranded the synthesis parent (PAN-3511
  // cycle 3, 2026-08-04). The stale row is healed to stopped at the signal.
  it('launches every lane despite stale running rows when the tmux probe says no sessions', async () => {
    const workspace = REVIEW_AGENT_DEFAULT_WORKSPACE;
    const manifestPath = writeReviewManifest(workspace);
    const staleReviewer = (id: string) => ({
      id,
      issueId: 'PAN-1059',
      role: 'review',
      status: 'running',
      startedAt: '2000-01-01T00:00:00.000Z',
    });
    mockGetAgentState.mockImplementation((agentId: string) =>
      agentId === 'agent-pan-1059-review'
        ? {
            id: agentId,
            workspace,
            reviewRunId: REVIEW_AGENT_RUN_ID,
            reviewContextManifestPath: manifestPath,
          }
        : staleReviewer(agentId),
    );
    mockSpawnRun.mockImplementation(async (issueId: string, _role: string, options: { subRole?: string }) => ({
      id: `agent-${issueId.toLowerCase()}-review-${options.subRole}`,
    }));

    const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

    // The filter's output is the message denominator: 4 lanes selected despite
    // four stale 'running' rows. (The per-lane spawn outcomes themselves are
    // not asserted — four parallel dynamic imports of the mocked agents.js
    // barrel resolve nondeterministically under vitest; the deterministic
    // regression signal is the filter decision plus the heal calls below.)
    expect(result.message).toMatch(/launched \d+\/4 missing reviewer/);
    expect(result.message).not.toContain('already launched');
    expect(mockMarkAgentStoppedState).toHaveBeenCalledTimes(4);
    expect(mockMarkAgentStoppedState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agent-pan-1059-review-security', status: 'running' }),
      'system',
    );
    expect(mockMarkAgentStoppedState.mock.calls.every(([, cause]) => cause === 'system')).toBe(true);
    expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agent-pan-1059-review-correctness', status: 'stopped' }),
    );
  });

  // PAN-3545: when the tmux probe itself fails, the state row keeps its
  // conservative vote — a skipped launch beats a duplicate reviewer.
  it('keeps the state row vote and skips the launch when the tmux probe fails', async () => {
    const workspace = REVIEW_AGENT_DEFAULT_WORKSPACE;
    const manifestPath = writeReviewManifest(workspace);
    mockListSessionNamesEffect.mockImplementation(() => Effect.fail(new Error('tmux down')) as never);
    mockGetAgentState.mockImplementation((agentId: string) =>
      agentId === 'agent-pan-1059-review'
        ? {
            id: agentId,
            workspace,
            reviewRunId: REVIEW_AGENT_RUN_ID,
            reviewContextManifestPath: manifestPath,
          }
        : {
            id: agentId,
            issueId: 'PAN-1059',
            role: 'review',
            status: 'running',
            startedAt: '2000-01-01T00:00:00.000Z',
          },
    );

    const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

    expect(result.success).toBe(true);
    expect(result.message).toContain('already launched');
    expect(result.allReported).toBe(false);
    expect(mockSpawnRun).not.toHaveBeenCalled();
    expect(mockMarkAgentStoppedState).not.toHaveBeenCalled();
  });

  // #4134: the no-op answer says whether every lane's report is on disk, so
  // deacon-lite can tell "all reported, synthesis missing" from "lanes live".
  it('reports allReported and the run when every lane already wrote its report', async () => {
    const workspace = REVIEW_AGENT_DEFAULT_WORKSPACE;
    prepareWorkspace(workspace);
    const manifestPath = writeReviewManifest(workspace);
    const reviewDir = dirname(manifestPath);
    for (const role of ['security', 'correctness', 'performance', 'requirements']) {
      writeFileSync(`${reviewDir}/${role}.md`, `${role} complete`, 'utf-8');
    }
    mockGetAgentState.mockImplementation((agentId: string) => agentId === 'agent-pan-1059-review'
      ? { id: agentId, workspace, reviewRunId: REVIEW_AGENT_RUN_ID, reviewContextManifestPath: manifestPath }
      : null);

    const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

    expect(result).toMatchObject({ success: true, runId: REVIEW_AGENT_RUN_ID, allReported: true });
    expect(result.launched).toBeUndefined();
    expect(mockSpawnRun).not.toHaveBeenCalled();
  });

  // PAN-5519: recovery once relaunched reviewers into a run approved for an
  // earlier head, so they reviewed a commit the PR had moved past.
  describe('stale saved run (PAN-5519)', () => {
    const ANCHOR = 'pan-1059-current-heads';
    const CURRENT_RUN_ID = `agent-pan-1059-review-${createHash('sha1').update(ANCHOR).digest('hex').substring(0, 8)}`;

    function withSavedRun(runId: string): string {
      const manifestPath = `${REVIEW_AGENT_DEFAULT_WORKSPACE}/.pan/review/${runId}/context.json`;
      mkdirSync(dirname(manifestPath), { recursive: true });
      writeFileSync(manifestPath, JSON.stringify(minimalReviewContextManifest(manifestPath)), 'utf-8');
      mockGetAgentState.mockImplementation((agentId: string) => agentId === 'agent-pan-1059-review'
        ? { id: agentId, workspace: REVIEW_AGENT_DEFAULT_WORKSPACE, reviewRunId: runId, reviewContextManifestPath: manifestPath }
        : null);
      return dirname(manifestPath);
    }

    function pinHead(): void {
      mockResolveWorkspaceRepoRoots.mockReturnValue([{ isPolyrepo: true }]);
      mockSnapshotWorkspaceHeads.mockResolvedValue(ANCHOR);
    }

    afterEach(() => {
      mockResolveWorkspaceRepoRoots.mockReset();
      mockSnapshotWorkspaceHeads.mockReset();
    });

    it('relaunches no reviewer into a run whose head is not the workspace head', async () => {
      pinHead();
      withSavedRun(REVIEW_AGENT_RUN_ID);

      const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

      expect(result).toMatchObject({ success: true, stale: true });
      expect(result.message).toContain(`${REVIEW_AGENT_RUN_ID} for PAN-1059 is stale`);
      expect(result.launched).toBeUndefined();
      expect(result.runId).toBeUndefined();
      expect(mockSpawnRun).not.toHaveBeenCalled();
    });

    it('relaunches no reviewer into a run whose verdict is already journalled', async () => {
      pinHead();
      withSavedRun(CURRENT_RUN_ID);
      appendPipelineEntry(REVIEW_AGENT_DEFAULT_WORKSPACE, {
        type: 'review.verdict',
        issueId: 'PAN-1059',
        source: 'pan-specialists-done',
        data: { verdict: 'APPROVED', runId: CURRENT_RUN_ID },
      });

      const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

      expect(result).toMatchObject({ success: true, stale: true });
      expect(result.message).toContain('verdict is already in the pipeline journal');
      expect(mockSpawnRun).not.toHaveBeenCalled();
    });

    it('relaunches missing reviewers when the review door reopens a verdicted run on the same head', async () => {
      pinHead();
      const reviewDir = withSavedRun(CURRENT_RUN_ID);
      for (const role of ['security', 'performance', 'requirements']) {
        writeFileSync(`${reviewDir}/${role}.md`, `${role} complete`, 'utf-8');
      }
      appendPipelineEntry(REVIEW_AGENT_DEFAULT_WORKSPACE, {
        type: 'review.verdict',
        issueId: 'PAN-1059',
        data: { verdict: 'APPROVED', runId: CURRENT_RUN_ID },
      });
      mockSpawnRun.mockImplementation(async (issueId: string, _role: string, options: { subRole?: string }) => ({
        id: `agent-${issueId.toLowerCase()}-review-${options.subRole}`,
      }));

      const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery', reopenedByRequest: true });

      expect(result).toMatchObject({ success: true, launched: 1, runId: CURRENT_RUN_ID });
      expect(result.stale).toBeUndefined();
    });

    it('still relaunches missing reviewers into a current run with no verdict', async () => {
      pinHead();
      const reviewDir = withSavedRun(CURRENT_RUN_ID);
      for (const role of ['security', 'performance', 'requirements']) {
        writeFileSync(`${reviewDir}/${role}.md`, `${role} complete`, 'utf-8');
      }
      mockSpawnRun.mockImplementation(async (issueId: string, _role: string, options: { subRole?: string }) => ({
        id: `agent-${issueId.toLowerCase()}-review-${options.subRole}`,
      }));

      const result = await recoverMissingConvoyReviewers('PAN-1059', { source: 'test recovery' });

      expect(result).toMatchObject({ success: true, launched: 1, runId: CURRENT_RUN_ID });
      expect(result.stale).toBeUndefined();
      expect(mockSpawnRun).toHaveBeenCalledTimes(1);
      expect(mockSpawnRun).toHaveBeenCalledWith('PAN-1059', 'review', expect.objectContaining({
        subRole: 'correctness',
        reviewOutputPath: `${reviewDir}/correctness.md`,
      }));
    });
  });
});

// #4134: re-running the synthesis step of a convoy whose lanes all reported.
describe('redispatchReviewSynthesis', () => {
  const PARENT_ID = 'agent-pan-1059-review';
  const WORKSPACE = REVIEW_AGENT_DEFAULT_WORKSPACE;
  const ANCHOR = 'pan-1059-heads-anchor';
  const HEAD8 = createHash('sha1').update(ANCHOR).digest('hex').substring(0, 8);
  const RUN_ID = `agent-pan-1059-review-${HEAD8}`;
  const REVIEW_DIR = `${WORKSPACE}/.pan/review/${RUN_ID}`;

  function savedParent(overrides: Record<string, unknown> = {}) {
    return {
      id: PARENT_ID,
      issueId: 'PAN-1059',
      workspace: WORKSPACE,
      role: 'review',
      model: 'review-model',
      harness: 'claude-code',
      status: 'stopped',
      reviewRunId: RUN_ID,
      startedAt: '2000-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  function withParent(overrides: Record<string, unknown> = {}): void {
    mockGetAgentState.mockImplementation((agentId: string) => (agentId === PARENT_ID ? savedParent(overrides) : null) as never);
  }

  function withSession(): void {
    mockGetLatestSessionIdSync.mockReturnValue('saved-session' as never);
  }

  const redispatch = () => redispatchReviewSynthesis('PAN-1059', { workspace: WORKSPACE, runId: RUN_ID, source: 'test' });

  function expectNothingLaunched(): void {
    expect(mockResumeAgent).not.toHaveBeenCalled();
    expect(mockCloseAgentPaneDetailed).not.toHaveBeenCalled();
    expect(mockRemoveAgentStateDir).not.toHaveBeenCalled();
    expect(mockWipeAgentStateDirs).not.toHaveBeenCalled();
    expect(mockSpawnRun).not.toHaveBeenCalled();
  }

  beforeEach(async () => {
    __resetSynthesisRecoveryForTests();
    prepareWorkspace(WORKSPACE);
    mkdirSync(REVIEW_DIR, { recursive: true });
    writeFileSync(`${REVIEW_DIR}/context.json`, '{}', 'utf-8');
    // Pin the workspace head: the run id names it.
    mockResolveWorkspaceRepoRoots.mockReturnValue([{ isPolyrepo: true }]);
    mockSnapshotWorkspaceHeads.mockResolvedValue(ANCHOR);
    mockSpawnRun.mockResolvedValue({ id: PARENT_ID });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    // Back to the real head probes for the rest of the file.
    mockResolveWorkspaceRepoRoots.mockReset();
    mockSnapshotWorkspaceHeads.mockReset();
    vi.mocked(console.warn).mockRestore();
  });

  it('resumes the saved parent with a prompt that starts synthesis now, and launches no reviewer', async () => {
    withParent();
    withSession();
    mockResumeAgent.mockResolvedValue({ success: true });

    const result = await redispatch();

    expect(result.success).toBe(true);
    expect(result.message).toContain(`resumed ${PARENT_ID} for run ${RUN_ID}`);
    expect(mockResumeAgent).toHaveBeenCalledTimes(1);
    const [resumedId, prompt] = mockResumeAgent.mock.calls[0] as [string, string];
    expect(resumedId).toBe(PARENT_ID);
    expect(prompt).toContain('RECOVERY');
    expect(prompt).toContain('No REVIEWER_* signals will arrive');
    expect(prompt).toContain(`${REVIEW_DIR}/correctness.md`);
    expect(prompt).toContain(`--run-id "${RUN_ID}"`);
    expect(mockSpawnRun).not.toHaveBeenCalled();
    expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({
      id: PARENT_ID,
      reviewRunId: RUN_ID,
      reviewDeadlineAt: expect.any(String),
      reviewDispatchedAt: expect.any(String),
    }));
  });

  it('rewrites reviewDispatchedAt on the recovered parent with the time before resumeAgent (PAN-4433)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dispatchTime = new Date('2026-09-30T12:00:00.000Z');
      vi.setSystemTime(dispatchTime);
      withParent({ reviewDispatchedAt: '2026-09-29T00:00:00.000Z' });
      withSession();
      mockResumeAgent.mockImplementation(async () => {
        vi.setSystemTime(dispatchTime.getTime() + 5_000);
        return { success: true };
      });

      const result = await redispatch();

      expect(result.success).toBe(true);
      expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({
        id: PARENT_ID,
        reviewDispatchedAt: dispatchTime.toISOString(),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the dead pane, resets only the parent state dir, and spawns a fresh parent when there is no session to resume', async () => {
    withParent();
    mockCloseAgentPaneDetailed.mockResolvedValue({ outcome: 'closed' });

    const result = await redispatch();

    expect(result.success).toBe(true);
    expect(mockResumeAgent).not.toHaveBeenCalled();
    expect(mockCloseAgentPaneDetailed).toHaveBeenCalledWith(PARENT_ID);
    // The lanes already reported: their state dirs and session indexes stay.
    expect(mockWipeAgentStateDirs).not.toHaveBeenCalled();
    expect(mockRemoveAgentStateDir).toHaveBeenCalledTimes(1);
    expect(mockRemoveAgentStateDir).toHaveBeenCalledWith(`/tmp/pan-review-agent-test-agents/${PARENT_ID}`);
    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    const [issueId, role, options] = mockSpawnRun.mock.calls[0] as [string, string, { prompt: string; subRole?: string }];
    expect([issueId, role]).toEqual(['PAN-1059', 'review']);
    expect(options.subRole).toBeUndefined();
    expect(options.prompt).toContain('RECOVERY');
    expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({ id: PARENT_ID, reviewRunId: RUN_ID }));
  });

  it('spawns nothing when the dead parent pane cannot be closed', async () => {
    withParent();
    mockCloseAgentPaneDetailed.mockResolvedValue({ outcome: 'failed', reason: 'herdr could not close pane p1' });

    const result = await redispatch();

    expect(result.success).toBe(false);
    expect(result.message).toContain('herdr could not close pane p1');
    expect(mockSpawnRun).not.toHaveBeenCalled();
  });

  // Finding 1: a refused resume is final — "appears healthy" means someone
  // else already relaunched the parent, and it must not be killed and wiped.
  it('treats a refused resume as final: a "healthy" refusal closes, wipes and spawns nothing', async () => {
    withParent();
    withSession();
    mockResumeAgent.mockResolvedValue({
      success: false,
      error: `Cannot resume ${PARENT_ID}: it appears healthy (its pane is up and the harness process is alive) — there is nothing to resume.`,
    });

    const result = await redispatch();

    expect(result.success).toBe(false);
    expect(result.message).toContain('appears healthy');
    expect(mockResumeAgent).toHaveBeenCalledTimes(1);
    expect(mockCloseAgentPaneDetailed).not.toHaveBeenCalled();
    expect(mockRemoveAgentStateDir).not.toHaveBeenCalled();
    expect(mockWipeAgentStateDirs).not.toHaveBeenCalled();
    expect(mockSpawnRun).not.toHaveBeenCalled();
  });

  it('lets exactly one of two overlapping callers relaunch the parent', async () => {
    withParent();
    withSession();
    let finishResume: (value: { success: boolean }) => void = () => {};
    mockResumeAgent.mockImplementation(() => new Promise((resolve) => { finishResume = resolve; }));

    const first = redispatch();
    const second = await redispatch();
    await vi.waitFor(() => expect(mockResumeAgent).toHaveBeenCalledTimes(1));
    finishResume({ success: true });

    expect((await first).success).toBe(true);
    expect(second).toMatchObject({ success: false, held: true });
    expect(second.message).toContain('already in flight');
    expect(mockResumeAgent).toHaveBeenCalledTimes(1);
  });

  it('does nothing when a later caller finds the parent alive again under the lock', async () => {
    withParent();
    withSession();
    mockIsAlive.mockResolvedValue({ alive: true, paneAlive: true });

    const result = await redispatch();

    expect(result).toMatchObject({ success: false, held: true });
    expect(mockIsAlive).toHaveBeenCalledWith(PARENT_ID);
    expectNothingLaunched();
  });

  it('does nothing while the parent liveness is indeterminate', async () => {
    withParent();
    mockIsAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });

    expect((await redispatch()).success).toBe(false);
    expectNothingLaunched();
  });

  it('does nothing when the parent now holds a different run', async () => {
    withParent({ reviewRunId: 'agent-pan-1059-review-99999999' });
    withSession();

    const result = await redispatch();

    expect(result.success).toBe(false);
    expect(result.message).toContain('agent-pan-1059-review-99999999');
    expectNothingLaunched();
  });

  // Finding 2: a patrol never overrides an operator hold.
  it.each([
    ['stoppedByUser', { stoppedByUser: true }],
    ['paused', { paused: true, pausedReason: 'operator hold' }],
    ['troubled', { troubled: true, consecutiveFailures: 3 }],
  ])('holds a parent that is %s, and logs the hold once', async (_gate, gate) => {
    withParent(gate);
    withSession();
    mockResumeAgent.mockResolvedValue({ success: true });

    const first = await redispatch();
    const second = await redispatch();

    expect(first).toMatchObject({ success: false, held: true });
    expect(second).toMatchObject({ success: false, held: true });
    expectNothingLaunched();
    expect(vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes('held'))).toHaveLength(1);
  });

  it('holds a review the operator aborted after its dispatch, and acts once it is dispatched again', async () => {
    withParent();
    withSession();
    mockResumeAgent.mockResolvedValue({ success: true });
    appendPipelineEntry(WORKSPACE, { type: 'review.dispatched', issueId: 'PAN-1059', data: { runId: RUN_ID } });
    appendPipelineEntry(WORKSPACE, { type: 'review.aborted', issueId: 'PAN-1059', source: 'review-abort' });

    const held = await redispatch();
    expect(held).toMatchObject({ success: false, held: true });
    expect(held.message).toContain('aborted');
    expectNothingLaunched();

    appendPipelineEntry(WORKSPACE, { type: 'review.dispatched', issueId: 'PAN-1059', data: { runId: RUN_ID } });
    expect((await redispatch()).success).toBe(true);
  });

  // Finding 3: a run for a head that moved is never synthesized.
  it('does not synthesize a run whose head is no longer the workspace HEAD', async () => {
    withParent();
    withSession();
    mockSnapshotWorkspaceHeads.mockResolvedValue('pan-1059-heads-after-a-push');

    const result = await redispatch();

    expect(result).toMatchObject({ success: false, held: true });
    expect(result.message).toContain('stale');
    expectNothingLaunched();
  });

  it('does not synthesize when the workspace HEAD cannot be read', async () => {
    withParent();
    withSession();
    mockSnapshotWorkspaceHeads.mockResolvedValue(null);

    expect((await redispatch()).success).toBe(false);
    expectNothingLaunched();
  });

  // Finding 5 (#4139): recovery finishes the same run, so an operator's
  // request survives a fresh spawn.
  it('carries reviewOperatorRequested onto the fresh parent for the same run', async () => {
    withParent({ reviewOperatorRequested: true });

    expect((await redispatch()).success).toBe(true);

    expect(mockSpawnRun).toHaveBeenCalledTimes(1);
    expect(mockSaveAgentStateAsync).toHaveBeenCalledWith(expect.objectContaining({
      id: PARENT_ID, reviewRunId: RUN_ID, reviewOperatorRequested: true,
    }));
  });

  it('writes no reviewOperatorRequested when the old state has none', async () => {
    withParent();

    expect((await redispatch()).success).toBe(true);

    const saved = mockSaveAgentStateAsync.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(saved).not.toHaveProperty('reviewOperatorRequested');
  });
});

// ── dispatch failure sets 'pending' not 'failed' ─────────────────────────────
// Regression: dispatch failures must set reviewStatus='pending' so the deacon
// can retry. The deacon at deacon.ts only re-dispatches when reviewStatus===
// 'pending'; setting 'failed' leaves reviews permanently stuck after a transient
// dispatch error (e.g., tmux not ready, file-system issue).

describe('dispatch failure reviewStatus regression', () => {
  it('review-pipeline.ts startRequestReviewPipeline blocks dirty worktrees before verification', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const routeSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/dashboard/server/routes/workspaces/review-pipeline.ts'),
      'utf-8',
    );
    const requestReviewMatch = routeSrc.match(
      /export async function startRequestReviewPipeline[\s\S]*?registerRequestReviewStarter\(withWebhookBreaker\(startRequestReviewPipeline\)\)/,
    );
    expect(requestReviewMatch).not.toBeNull();
    const requestReviewBlock = requestReviewMatch![0];

    const dirtyIdx = requestReviewBlock.indexOf('getDirtyWorkspaceErrorForReviewRequest(issueId, workspacePath, treeStatusReader(workspaceInfo)');
    const verifyIdx = requestReviewBlock.indexOf('runVerificationForIssue(');
    expect(dirtyIdx).toBeGreaterThanOrEqual(0);
    expect(verifyIdx).toBeGreaterThanOrEqual(0);
    expect(dirtyIdx).toBeLessThan(verifyIdx);
    expect(requestReviewBlock).toContain('dirtyWorkspaceError');
    expect(requestReviewBlock).not.toContain('Effect.promise(() => runVerificationForIssue(');
    expect(requestReviewBlock).not.toContain('Effect.promise(() => getWorkspaceGitInfo(');
  });

  it('review-pipeline.ts startRequestReviewPipeline starts guarded background verification', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const routeSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/dashboard/server/routes/workspaces/review-pipeline.ts'),
      'utf-8',
    );
    const requestReviewMatch = routeSrc.match(
      /export async function startRequestReviewPipeline[\s\S]*?registerRequestReviewStarter\(withWebhookBreaker\(startRequestReviewPipeline\)\)/,
    );
    expect(requestReviewMatch).not.toBeNull();
    const requestReviewBlock = requestReviewMatch![0];

    expect(requestReviewBlock).toContain('requestReviewPipeline.isInFlight(canonicalIssueId)');
    expect(requestReviewBlock).toContain('requestReviewPipeline.start(canonicalIssueId');
    expect(requestReviewBlock).toContain('Effect.runPromise(runVerificationForIssue(');
    expect(requestReviewBlock).not.toContain('yield* runVerificationForIssue(');
  });

  it('specialists review restart route returns 409 for gated dispatches', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const routeSrc = readFileSync(
      resolve(import.meta.dirname, '../../../src/dashboard/server/routes/specialists/project-routes.ts'),
      'utf-8',
    );

    const restartMatch = routeSrc.match(
      /postProjectReviewRestartRoute[\s\S]*?postProjectReviewerRoleRestartRoute/,
    );
    expect(restartMatch).not.toBeNull();
    const restartBlock = restartMatch![0];

    expect(restartBlock).toContain('if (result.gated)');
    expect(restartBlock).toContain('gated: true');
    expect(restartBlock).toContain('message: result.message');
    expect(restartBlock).toContain('{ status: 409 }');
  });

});

describe('buildReviewRolePrompt — stale-signal guard (PAN-3549)', () => {
  it('teaches the synthesis parent to discard replayed signals from dead attempts', () => {
    const prompt = buildReviewRolePrompt({
      issueId: 'PAN-1059',
      branch: 'feature/pan-1059',
      workspace: '/tmp/ws',
      reviewDir: '/tmp/ws/.pan/review/agent-pan-1059-review-deadbeef',
      runId: 'agent-pan-1059-review-deadbeef',
      contextManifestPath: '/tmp/ws/.pan/review/agent-pan-1059-review-deadbeef/context.json',
    });
    expect(prompt).toContain('STANDBY — REVIEW SYNTHESIS for PAN-1059');
    expect(prompt).not.toContain('PHASE 1 — SHARED DISCOVERY');
    expect(prompt).toContain('STALE-SIGNAL GUARD (PAN-3549)');
    expect(prompt).toContain('stat -c %y <manifest path>');
    expect(prompt).toContain('discard any signal whose deadline is older');
    expect(prompt).toContain('Run ID: agent-pan-1059-review-deadbeef');
  });
});


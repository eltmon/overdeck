import { currentGitHubEvent } from '../../../../../lib/github-quota/event.js';
import { currentNetworkLane } from '../../../../../lib/network/network-call.js';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState, IssueState } from '@overdeck/contracts';
import type { GitHubPullRequestState } from '../../../../../lib/github-app.js';

const PR_URL = 'https://github.com/eltmon/overdeck/pull/3102';
const HEAD_SHA = 'a'.repeat(40);

const mocks = vi.hoisted(() => ({
  // PAN-5153: the App covers the PR's repository unless a test says otherwise.
  appCoversRepo: vi.fn(async (..._args: unknown[]) => true),
  completePendingOperation: vi.fn(),
  ensureAgentReadyForMerge: vi.fn(),
  exec: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  execFile: vi.fn<[string, string[], any?], Promise<{ stdout: string; stderr: string }>>(),
  getPullRequestState: vi.fn(),
  /** Before the marks (PAN-7523). The same GitHub, unless a test says otherwise. */
  getPullRequestHead: vi.fn(async (...args: unknown[]): Promise<string> => (await mocks.getPullRequestState(...args)).headSha),
  mergeReviewArtifact: vi.fn(),
  postMergeLifecycle: vi.fn(),
  derivedState: 'ready' as IssueState,
  runVerificationForIssue: vi.fn(),
  setMergeRun: vi.fn(),
  mergeRun: null as { phase: string; step?: string } | null,
  clearMergeRun: vi.fn(),
  appendPipelineEntry: vi.fn(),
  issueWorkspacePath: null as string | null,
  journal: [] as Array<{ type: string; data?: Record<string, unknown> }>,
  mergeGate: vi.fn(),
  // PAN-6514: the door's acceptance evidence re-check; null (no refusal) unless a test says otherwise.
  acceptanceMergeRefusal: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
  getCurrentMerge: vi.fn((..._args: unknown[]): string | null => null),
  enqueueMerge: vi.fn(() => 1),
  markMergeProcessing: vi.fn(),
  clearManualQueueRun: vi.fn(),
  advanceMergeQueue: vi.fn(async () => {}),
  queues: [] as Array<{ projectKey: string; queue: string[] }>,
  journalQueueDrop: vi.fn(),
  validateStrikeMergeRequest: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
  ciGreen: true,
  reportCommitStatus: vi.fn(async (..._args: unknown[]) => undefined),
  carryApproval: vi.fn(async (..._args: unknown[]) => true),
  redMainHold: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
  /** PAN-8279: nothing to set aside, unless a test says otherwise. The real one is in workspace-notes.test.ts. */
  setNotesAside: vi.fn(async (..._args: unknown[]): Promise<(() => Promise<void>) | null> => null),
  workflowFilesRefused: vi.fn(async (..._args: unknown[]): Promise<string[] | null> => null),
  getCiCheckRunsState: vi.fn(async (..._args: unknown[]) => ({
    green: mocks.ciGreen,
    total: 2,
    successCount: mocks.ciGreen ? 2 : 1,
    verdict: mocks.ciGreen ? 'success' : 'pending',
  })),
}));

// PAN-6735: these fakes have no registered checkout to resolve a trusted git dir from; the real
// resolution is tested in tests/unit/lib/merge-workspace-git-dir.test.ts.
vi.mock('../../../../../lib/git/trusted-git-env.js', () => ({
  workspaceRootGitEnv: async () => ({ ...process.env }),
  workspaceGitEnvFor: () => async () => ({ ...process.env }),
}));
// `existsSync` is mocked, so the real lookup would read a config file that is not there.
vi.mock('../../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'eltmon', repo: 'overdeck' }),
}));
vi.mock('../../../../../lib/git-activity.js', () => ({ listGitOperations: vi.fn(() => []) }));
vi.mock('../../../../../lib/agents.js', () => ({
  getAgentState: vi.fn(),
  messageAgent: vi.fn(),
  spawnAgent: vi.fn(),
}));
// config-yaml's defaults import lib/agents/tier-table, which still
// reaches the record plane W3 is deleting. Stub the one constant it needs.
vi.mock('../../../../../lib/agents/tier-table.js', () => ({
  DEFAULT_TIERED_EXECUTION_CONFIG: { enabled: false, tiers: [], subscription: 'all' },
}));

vi.mock('node:child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  function exec(cmd: string, optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    mocks.exec(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((error: any) => callback(error, error.stdout || '', error.stderr || ''));
  }
  function execFile(file: string, args: string[], optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    mocks.execFile(file, args, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((error: any) => callback(error, error.stdout || '', error.stderr || ''));
  }
  (exec as any)[kCustom] = mocks.exec;
  (execFile as any)[kCustom] = mocks.execFile;
  return { exec, execFile };
});

vi.mock('node:fs', () => ({ existsSync: vi.fn(() => true) }));

vi.mock('../../../../../lib/cloister/merge-agent.js', () => ({
  postMergeLifecycle: mocks.postMergeLifecycle,
  syncMainIntoWorkspace: vi.fn(),
}));

vi.mock('../../../../../lib/cloister/ship-log.js', () => ({
  appendShipLog: vi.fn(),
  beginShipLog: vi.fn(),
}));

vi.mock('../../../../../lib/cloister/verification-runner.js', () => ({
  runVerificationForIssue: (...args: unknown[]) => mocks.runVerificationForIssue(...args),
}));

vi.mock('../../../../../lib/github-app-installations.js', () => ({
  appCoversRepo: (...args: unknown[]) => mocks.appCoversRepo(...args),
}));
vi.mock('../../../../../lib/cloister/workflow-merge-check.js', () => ({ workflowFilesRefused: (...args: unknown[]) => mocks.workflowFilesRefused(...args) }));
vi.mock('../../../services/red-main.js', () => ({ redMainHold: (...args: unknown[]) => mocks.redMainHold(...args) }));
vi.mock('../../../../../lib/cloister/merge-approval-carry.js', () => ({
  carryApprovalAcrossCatchUp: (...args: unknown[]) => mocks.carryApproval(...args),
}));
vi.mock('../../../../../lib/github-app.js', () => ({
  getCiCheckRunsState: (...args: unknown[]) => mocks.getCiCheckRunsState(...args),
  getPullRequestHead: (...args: unknown[]) => mocks.getPullRequestHead(...args),
  getPullRequestState: (...args: unknown[]) => mocks.getPullRequestState(...args),
  isGitHubAppConfigured: vi.fn(() => true),
  isIntegrationPermissionError: vi.fn(() => false),
  parsePullRequestRef: vi.fn(() => ({ owner: 'eltmon', repo: 'overdeck', number: 3102 })),
  reportCommitStatus: (...args: unknown[]) => mocks.reportCommitStatus(...args),
  verifyAppCanMerge: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../../../../../lib/merge-set.js', () => ({
  // PAN-6944: these tests have no membership record, so only the umbrella half of the merge-set predicate applies.
  requiresMergeSet: (_issueId: string, config?: { workspace?: { type?: string; repos?: unknown } } | null) => config?.workspace?.type === 'polyrepo' && !!config.workspace.repos,
  ensureMergeSetForIssue: vi.fn(() => ({
    repos: [{ targetBranch: 'main', forge: 'github', artifactUrl: PR_URL }],
  })),
  getMergeSet: vi.fn(() => ({
    repos: [{ targetBranch: 'main', forge: 'github', artifactUrl: PR_URL }],
  })),
}));

vi.mock('../../../../../lib/overdeck/merge.js', () => ({
  dequeueMerge: vi.fn(() => null),
  enqueueMerge: (...args: unknown[]) => mocks.enqueueMerge(...args),
  getAllActiveQueues: () => mocks.queues,
  getCurrentMerge: (...args: unknown[]) => mocks.getCurrentMerge(...args),
  markMergeProcessing: (...args: unknown[]) => mocks.markMergeProcessing(...args),
}));

vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => '/project' }));
vi.mock('../../../../../lib/issue-project-path.js', () => ({
  issueProjectPath: vi.fn(() => '/project'),
  issueProjectConfig: vi.fn(() => ({ workspace: { type: 'monorepo' }, quality_gates: {} })),
}));
vi.mock('../../../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => null),
}));

// PAN-3917: readiness is derived from the forge, not read off a record.
vi.mock('../../../services/derived-issue-state.js', () => ({
  getDerivedIssueState: vi.fn(async (issueId: string): Promise<DerivedIssueState> => ({
    issueId,
    state: mocks.derivedState,
    pr: { url: PR_URL, number: 3102, reviewState: 'approved', checks: 'green', mergeable: true },
  })),
}));

vi.mock('../../../../../lib/tmux.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  sessionExists: vi.fn(() => Effect.succeed(false)),
}));

vi.mock('../../../../../lib/forge.js', async (importOriginal) => ({
  getForgeAdapter: vi.fn(() => ({
    commentOnArtifact: vi.fn(),
    mergeReviewArtifact: mocks.mergeReviewArtifact,
  })),
  parseArtifactRef: (await importOriginal<typeof import('../../../../../lib/forge.js')>()).parseArtifactRef,
}));

vi.mock('../../workspaces.js', () => ({
  completePendingOperation: mocks.completePendingOperation,
  getPendingOperation: vi.fn(() => null),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: '/workspace/feature-pan-3110' })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));

// #3983: the Merge button's readiness is the real merge door — the real
// `normalMergeEligibility` and `forgeMergeGateRefusal` — over a stubbed gate.
vi.mock('../../../../../lib/cloister/merge-gate.js', () => ({
  evaluateIssueMergeGate: (...args: unknown[]) => mocks.mergeGate(...args),
}));
// It reads the membership of the issue from disk, and there is none here.
vi.mock('../../../../../lib/workspace-manager/issue-members.js', async (importOriginal) => ({ ...(await importOriginal<object>()), externalMergeRefusal: () => null }));
vi.mock('../../../../../lib/agents/agent-state.js', () => ({
  clearYieldForResume: vi.fn(),
  decideResumeGate: vi.fn(() => ({ decision: 'proceed' })),
  getAgentResumeGateBlockReason: vi.fn(() => null),
  getAgentState: vi.fn(() => null),
  saveAgentStateSync: vi.fn(),
}));
vi.mock('../../../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: vi.fn(() => ({ hasLiveTmuxSession: false, canResumeSession: false, canStartFresh: false })),
}));

vi.mock('../merge-strike.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../merge-strike.js')>();
  return {
  // The real gate binding, pin and start checks (#3983, #4066 review).
  normalMergeEligibility: actual.normalMergeEligibility,
  forgeMergeGate: actual.forgeMergeGate,
  forgeMergeGateRefusal: actual.forgeMergeGateRefusal,
  mergeTargetRefusal: actual.mergeTargetRefusal,
  automaticMergeHead: actual.automaticMergeHead,
  automaticMergePin: actual.automaticMergePin,
  manualMergeHeadMoved: actual.manualMergeHeadMoved,
  mergeHeadPin: actual.mergeHeadPin,
  automaticMergeStartRefusal: actual.automaticMergeStartRefusal,
  busyMergeRefusal: actual.busyMergeRefusal,
  activeStrikeMerge: vi.fn(() => false),
  advanceMergeQueue: (...args: unknown[]) => mocks.advanceMergeQueue(...args),
  journalQueueDrop: (...args: unknown[]) => mocks.journalQueueDrop(...args),
  ensureAgentReadyForMerge: mocks.ensureAgentReadyForMerge,
  mergeVerificationOptions: vi.fn(() => ({})),
  rebaseWithAgentFallback: vi.fn(async () => {
    try {
      await mocks.ensureAgentReadyForMerge();
      return { success: true, newHead: HEAD_SHA };
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : String(error), retryable: true };
    }
  }),
  validateStrikeMergeRequest: (...args: unknown[]) => mocks.validateStrikeMergeRequest(...args),
  };
});

vi.mock('../workspace-notes.js', () => ({ setNotesAside: (...args: unknown[]) => mocks.setNotesAside(...args) }));
vi.mock('../../specialists.js', () => ({ _serverManagedMerges: new Set<string>() }));
vi.mock('../../../services/merge-queue-service.js', () => ({
  setMergeQueueAdvanceHandler: vi.fn(),
  setMergeRun: (issueId: string, patch: Record<string, unknown>) => mocks.setMergeRun(issueId, patch),
  getMergeRun: () => mocks.mergeRun,
  clearMergeRun: (...args: unknown[]) => mocks.clearMergeRun(...args),
  mergeRunInFlight: (run: { phase: string } | null) => run?.phase === 'queued' || run?.phase === 'merging' || run?.phase === 'verifying',
  clearManualQueueRun: (...args: unknown[]) => mocks.clearManualQueueRun(...args),
}));
vi.mock('../../../../../lib/cloister/pipeline-journal.js', () => ({
  appendPipelineEntry: (...args: unknown[]) => mocks.appendPipelineEntry(...args),
  readPipelineJournal: () => mocks.journal,
}));
vi.mock('../../../../../lib/overdeck/issue-projects.js', () => ({
  getIssueWorkspacePath: () => mocks.issueWorkspacePath,
}));
vi.mock('../../../../../lib/cloister/factory-proof-load.js', () => ({
  acceptanceMergeRefusal: (...args: unknown[]) => mocks.acceptanceMergeRefusal(...args),
}));

import { endQueuedMergeRun, reconcileGitHubMergeStatus, triggerMerge } from '../merge-ops.js';
import { WORKSPACE_REMEDY } from '../merge-target.js';
import { openMergeRefusal, passingReason } from '../../../../../lib/cloister/merge-refusal.js';
import { resetMergeRetriesForTests } from '../../../../../lib/cloister/merge-retry.js';

// PAN-5776: a manual merge starts from the workspace HEAD and the freshly
// fetched pushed branch, which must both be the PR head the gate passed.
function gitHeads(workspace: string, pushed = HEAD_SHA) {
  return async (command: string) => ({
    stdout: command.includes('git rev-parse HEAD') ? `${workspace}\n` : command.includes('git rev-parse origin/') ? `${pushed}\n` : '',
    stderr: '',
  });
}

function pullRequestState(overrides: Partial<GitHubPullRequestState> = {}): GitHubPullRequestState {
  return {
    owner: 'eltmon',
    repo: 'overdeck',
    number: 3102,
    url: PR_URL,
    state: 'OPEN',
    merged: false,
    mergeable: true,
    mergeableState: 'clean',
    draft: false,
    headSha: HEAD_SHA,
    baseBranch: 'main',
    checksPending: false,
    checksFailed: false,
    ...overrides,
  };
}

describe('triggerMerge clean PR direct merge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    mocks.ciGreen = true;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.ensureAgentReadyForMerge.mockRejectedValue(new Error('rebase flow reached'));
    mocks.exec.mockImplementation(gitHeads(HEAD_SHA));
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      }
      if (file === 'git' && args[0] === 'merge-base') throw new Error('not rebased');
      return { stdout: '', stderr: '' };
    });
  });

  it('is one event of the merge, from its gate on, in the lane of a person who waits (PAN-7520)', async () => {
    const seen: string[] = [];
    const passes = mocks.mergeGate.getMockImplementation()!;
    mocks.mergeGate.mockImplementation(async (...args: unknown[]) => {
      seen.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject} ${currentNetworkLane()}`);
      return passes(...args);
    });
    await triggerMerge('pan-3110');
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(['merge PAN-3110 foreground']));
    mocks.mergeGate.mockImplementation(passes);
  });

  it('starts the next merge of the queue outside its own event, and each issue there is a merge of its own (PAN-7520)', async () => {
    const around = () => { const event = currentGitHubEvent(); return event ? `${event.kind} ${event.subject}` : 'none'; };
    const seen: string[] = [];
    const walks: Array<Promise<unknown>> = [];
    mocks.redMainHold.mockImplementation(async () => { seen.push(`hold: ${around()}`); return null; });
    mocks.advanceMergeQueue.mockImplementation(async (deps: { hold: (issueId: string, verdict: object) => Promise<unknown> }) => {
      seen.push(`walk: ${around()}`);
      const walk = deps.hold('pan-9', {});
      walks.push(walk);
      await walk;
    });
    await triggerMerge('PAN-3110');
    await Promise.all(walks);
    expect(new Set(seen)).toEqual(new Set(['walk: none', 'hold: merge PAN-9']));
    mocks.advanceMergeQueue.mockImplementation(async () => undefined);
    mocks.redMainHold.mockImplementation(async () => null);
  });

  it('merges a clean PR without a work agent or rebase probe', async () => {
    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.ensureAgentReadyForMerge).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['merge-base']),
      expect.anything(),
    );
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({
      url: PR_URL,
      method: 'squash',
    }));
    // #4066 review: a manual merge is pinned to the head the merge gate passed.
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
  });

  describe('when the reason passes by itself (PAN-7580)', () => {
    const automatic = { kind: 'normal' as const, expectedHeadSha: HEAD_SHA };
    const types = () => mocks.journal.map(({ type }) => type);
    type QueueDeps = { hold: (issueId: string, verdict: object) => Promise<string | null>; waiting: (issueId: string, verdict: object, unanswered?: string) => void };
    const queueDeps = () => (mocks.advanceMergeQueue.mock.calls.at(-1) as unknown as [QueueDeps, string, string | undefined]);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 27, 10) });
      mocks.issueWorkspacePath = '/workspace/feature-pan-3110';
      mocks.journal = [];
      mocks.appendPipelineEntry.mockImplementation((_path: string, entry: { type: string }) => { mocks.journal.push({ at: new Date().toISOString(), ...entry } as never); });
      resetMergeRetriesForTests();
    });
    afterEach(() => {
      vi.useRealTimers();
      mocks.issueWorkspacePath = null;
      mocks.journal = [];
      mocks.appendPipelineEntry.mockReset();
    });

    it.each([
      ['no-answer', 'GitHub merge failed: 502 Bad Gateway'],
      ['no-answer', 'fetch failed'],
      ['rate-limit', 'GitHub merge failed: 403 {"message":"API rate limit exceeded"}'],
      ['not-yet', 'Timed out waiting for GitHub PR #3102 to become mergeable'],
    ])('tries an automatic merge again for as long as it lasts, and journals one wait: %s, %s', async (passing, answer) => {
      mocks.mergeReviewArtifact.mockRejectedValue(new Error(answer));
      for (let tries = 0; tries < 12; tries += 1) {
        expect(await triggerMerge('PAN-3110', automatic)).toMatchObject({ success: false, deferred: true, outcome: 'queued', retryAfterMs: 5 * 60_000 });
        vi.setSystemTime(Date.now() + 5 * 60_000);
        if (tries === 5) resetMergeRetriesForTests(); // a restart in between
      }
      expect(types().filter((type) => type !== 'merge.attempted')).toEqual(['merge.retrying']);
      expect(mocks.journal[1]!.data).toEqual({ reason: `github merge failed: ${answer}`, head: 'aaaaaaaa', prUrl: PR_URL, passing, since: '2026-12-27T10:00:00.000Z', where: 'merge' });

      mocks.mergeReviewArtifact.mockResolvedValue(undefined);
      expect(await triggerMerge('PAN-3110', automatic)).toMatchObject({ success: true, outcome: 'merged' });
    });

    it('keeps a manual merge in the queue, lets others go on, and holds its next try for 5 minutes', async () => {
      mocks.mergeReviewArtifact.mockRejectedValue(new Error('fetch failed'));
      expect(await triggerMerge('PAN-3110')).toEqual({ success: true, statusCode: 200, outcome: 'queued', message: 'Queued for merge: github merge failed: fetch failed; it is tried again in 5 minutes' });
      expect(mocks.markMergeProcessing).toHaveBeenLastCalledWith('pan', 'PAN-3110', false);
      const [deps, project, completed] = queueDeps();
      expect([project, completed]).toEqual(['pan', undefined]); // nothing leaves the queue, and it goes on
      expect(await deps.hold('PAN-3110', { ready: true })).toMatch(/^is tried again in 5 min/);
      expect(await deps.hold('PAN-9', { ready: true })).toBeNull();
      vi.setSystemTime(Date.now() + 5 * 60_000);
      expect(await deps.hold('PAN-3110', { ready: true })).toBeNull();
    });

    it('a click of the operator does not wait for the 5 minutes', async () => {
      mocks.mergeReviewArtifact.mockRejectedValueOnce(new Error('fetch failed'));
      await triggerMerge('PAN-3110');
      expect(await triggerMerge('PAN-3110')).toMatchObject({ success: true, outcome: 'merged' });
    });

    it('never puts a merged pull request back when only the work after the merge fails', async () => {
      mocks.postMergeLifecycle.mockRejectedValueOnce(new Error('fetch failed'));
      const error = await triggerMerge('PAN-3110').then(() => null, (reason: Error) => reason.message);
      expect(error).toBe('The pull request is merged, but the work after it failed: fetch failed');
      expect(passingReason(error!)).toBeNull(); // so the automatic merge does not try it again either
      expect(types()).not.toContain('merge.retrying');
      expect(mocks.markMergeProcessing).not.toHaveBeenCalledWith('pan', 'PAN-3110', false);
    });

    it('a wait for the gate ends when the gate answers, one for the merge itself does not', async () => {
      await triggerMerge('PAN-3110');
      const [deps] = queueDeps();
      mocks.journal = [];
      resetMergeRetriesForTests();
      const unanswered = { ready: false, facts: { headBranch: null, headSha: HEAD_SHA, error: 'fetch failed' } };
      deps.waiting('PAN-9', unanswered, 'fetch failed');
      deps.waiting('PAN-9', unanswered, 'fetch failed');
      expect(types()).toEqual(['merge.retrying']);
      expect(mocks.journal[0]!.data).toMatchObject({ passing: 'no-answer', where: 'gate', head: 'aaaaaaaa' });
      // GitHub answers: the checks still run. Nobody may read later that GitHub does not answer.
      deps.waiting('PAN-9', { ready: false, facts: { headBranch: null, headSha: HEAD_SHA, checks: 'pending' } });
      expect(mocks.journal.at(-1)).toMatchObject({ type: 'merge.retrying', data: { settled: true } });

      mocks.journal = [{ type: 'merge.retrying', data: { passing: 'no-answer', where: 'merge', since: 'x' } }];
      resetMergeRetriesForTests();
      deps.waiting('PAN-9', { ready: false, facts: { headBranch: null, headSha: HEAD_SHA, checks: 'pending' } });
      expect(types()).toEqual(['merge.retrying']);
    });

    it('a cancelled merge waits for nothing any more, so nobody hears of it after 45 minutes', async () => {
      mocks.mergeReviewArtifact.mockRejectedValue(new Error('fetch failed'));
      await triggerMerge('PAN-3110', automatic);
      endQueuedMergeRun('PAN-3110', { cleared: true });
      endQueuedMergeRun('PAN-3110', { cleared: true });
      expect(types()).toEqual(['merge.attempted', 'merge.retrying', 'merge.retrying']);
      expect(mocks.journal.at(-1)!.data).toEqual({ settled: true });
      expect(openMergeRefusal(mocks.journal as never)).toBeNull();
    });

    it('marks the end of a blocked row, which is armed again by itself', () => {
      mocks.mergeRun = { phase: 'queued', step: 'verifying' };
      endQueuedMergeRun('PAN-3110', { failed: 'PAN-3110 is not ready to merge: the head moved', rearmed: true });
      expect(mocks.journal.at(-1)).toMatchObject({ type: 'merge.failed', data: { rearmed: true } });
    });

    it('waits for a red main and for checks without any entry of a failure', async () => {
      mocks.redMainHold.mockResolvedValueOnce('main is red');
      expect(await triggerMerge('PAN-3110', { kind: 'normal', byAgent: true })).toMatchObject({ success: true, outcome: 'queued' });
      expect(types()).toEqual([]);
    });
  });

  // PAN-7580: a merge that would write a new version of a workflow file.
  describe('when GitHub refuses the merge (PAN-7580)', () => {
    const journaled = () => mocks.appendPipelineEntry.mock.calls.map(([, entry]) => entry).filter((entry) => entry.type === 'merge.failed');
    beforeEach(() => { mocks.issueWorkspacePath = '/workspace/feature-pan-3110'; });
    afterEach(() => { mocks.issueWorkspacePath = null; });

    it.each([
      ['app', 'GitHub merge failed: 403 {"message":"refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"}'],
      ['gh', 'GraphQL: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope (mergePullRequest)'],
    ])('says in plain words what a workflow file did, and journals it with the head (%s)', async (refusedTo, answer) => {
      mocks.mergeReviewArtifact.mockRejectedValue(new Error(answer));
      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });
      expect(result).toMatchObject({ success: false, statusCode: 403, error: expect.stringMatching(/^GitHub does not let Overdeck merge PR #3102, because main and the pull request both changed ci\.yml\./) });
      // Neither mark: the automatic merge would try the same head again.
      expect(result).not.toHaveProperty('refused');
      expect(result).not.toHaveProperty('retryable');
      expect(journaled()).toEqual([expect.objectContaining({
        data: { reason: result.error, head: 'aaaaaaaa', prUrl: PR_URL, refusal: 'workflow-files', refusedTo, files: ['ci.yml'] },
      })]);
    });

    it('does not ask GitHub to merge what the check before it foresees', async () => {
      mocks.workflowFilesRefused.mockResolvedValueOnce(['ci.yml']);
      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });
      expect(mocks.workflowFilesRefused).toHaveBeenCalledWith(expect.objectContaining({ owner: 'eltmon', repo: 'overdeck', head: HEAD_SHA, targetBranch: 'main' }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.runVerificationForIssue).not.toHaveBeenCalled();
      expect(result).toEqual({ success: false, statusCode: 409, error: expect.stringMatching(/^GitHub does not let Overdeck merge PR #3102/) });
      expect(journaled()).toEqual([expect.objectContaining({ data: expect.objectContaining({ refusal: 'workflow-files', refusedTo: 'app', files: ['ci.yml'], head: 'aaaaaaaa' }) })]);
    });

    it('goes on when the check before the merge fails inside', async () => {
      const { workflowFilesRefused } = await vi.importActual<typeof import('../../../../../lib/cloister/workflow-merge-check.js')>('../../../../../lib/cloister/workflow-merge-check.js');
      const log = vi.fn();
      mocks.workflowFilesRefused.mockImplementationOnce((input) => workflowFilesRefused({ ...input as Parameters<typeof workflowFilesRefused>[0], git: async () => { throw new Error('bad object'); }, log }));
      expect(await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA })).toMatchObject({ success: true, outcome: 'merged' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('bad object'));
    });

    it('journals another refusal with its own reason, the head and the pull request', async () => {
      mocks.mergeReviewArtifact.mockRejectedValue(new Error('GitHub PR #3102 is still marked as draft'));
      await triggerMerge('PAN-3110');
      expect(journaled()).toEqual([expect.objectContaining({ data: { reason: 'github merge failed: GitHub PR #3102 is still marked as draft', head: 'aaaaaaaa', prUrl: PR_URL } })]);
    });
  });

  // #4066 review: the Merge button's gate passed one head; a push landed
  // before the merge. The manual merge refuses instead of landing it unseen.
  it('refuses a manual merge when the PR head moved after the merge gate passed', async () => {
    const pushed = 'c'.repeat(40);
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ headSha: pushed }));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: `Cannot merge: the PR head moved to ${pushed.slice(0, 12)} after the merge gate passed ${HEAD_SHA.slice(0, 12)}; merge again to check the new head`,
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('pins an automatic merge to the verified head commit (#3983)', async () => {
    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({
      url: PR_URL,
      matchHeadCommit: HEAD_SHA,
    }));
  });

  // PAN-4801: the auto-merge executor's merge (`{ kind: 'normal', expectedHeadSha }`)
  // reaches the post-merge lifecycle once; the lifecycle rolls the merge train.
  it('runs the post-merge lifecycle once after an automatic merge', async () => {
    await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(mocks.postMergeLifecycle).toHaveBeenCalledOnce();
    expect(mocks.postMergeLifecycle).toHaveBeenCalledWith('PAN-3110', '/project', 'feature/pan-3110');
  });

  // #4066 review: the live PR head moved after the approval. The direct path
  // merges only the approved head, never the newer push.
  it('refuses an automatic direct merge when the live PR head is not the approved head', async () => {
    const pushed = 'c'.repeat(40);
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ headSha: pushed }));

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: `Cannot merge automatically: the PR head is ${pushed.slice(0, 12)}, not the approved head ${HEAD_SHA.slice(0, 12)}`,
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('pins the approved head, never a worktree HEAD the work agent moved', async () => {
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('git rev-parse HEAD') ? `${'d'.repeat(40)}\n` : '',
      stderr: '',
    }));

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
  });

  // #4066 review: the gate must be tied to the PR the merge lands.
  it('refuses when the PR the gate passed is not the PR the merge would land', async () => {
    mocks.mergeGate.mockResolvedValue({
      ready: true,
      facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: 'https://github.com/eltmon/overdeck/pull/9999' },
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
    expect(result.error).toContain('the merge gate passed https://github.com/eltmon/overdeck/pull/9999');
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('refuses a gate that passed a strike PR for a normal merge', async () => {
    mocks.mergeGate.mockResolvedValue({
      ready: true,
      facts: { headBranch: 'strike/pan-3110', headSha: HEAD_SHA, url: PR_URL },
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: 'Cannot merge: the open pull request is on strike/pan-3110, not feature/pan-3110',
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // #4066 review: a queued automatic merge would later start with no pin and
  // no policy re-check. It is deferred to the executor instead.
  it('defers an automatic merge while another merge holds the slot, without queueing it', async () => {
    mocks.getCurrentMerge.mockReturnValue('PAN-1');

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual(expect.objectContaining({ success: false, deferred: true, statusCode: 409 }));
    expect(mocks.enqueueMerge).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('still queues a manual merge while another merge holds the slot', async () => {
    mocks.getCurrentMerge.mockReturnValue('PAN-1');

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'queued' }));
    expect(mocks.enqueueMerge).toHaveBeenCalledWith('pan', 'PAN-3110');
  });

  // PAN-5917: the queue walk, the Merge button and the auto-merge executor can
  // overlap on one issue before any of them claims the project's merge slot.
  describe('two overlapping merges of one issue (PAN-5917)', () => {
    const attempts = () => mocks.appendPipelineEntry.mock.calls.filter(([, entry]) => (entry as { type: string }).type === 'merge.attempted');
    const inProgress = { success: false, statusCode: 400, error: 'Merge already in progress', outcome: 'merging', deferred: true };

    it.each([
      { name: 'manual', request: undefined },
      { name: 'automatic', request: { kind: 'normal' as const, expectedHeadSha: HEAD_SHA } },
    ])('runs once, and a second $name call runs nothing', async ({ request }) => {
      const [first, second] = await Promise.all([triggerMerge('PAN-3110'), triggerMerge('pan-3110', request)]);

      expect(first).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(second).toEqual(inProgress);
      expect(attempts()).toHaveLength(1);
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledOnce();
      // The refused call must not advance the queue: that deletes the live merge's entry.
      expect(mocks.advanceMergeQueue).toHaveBeenCalledOnce();
    });

    it('answers a strike that overlaps as already in progress, like one that finds the slot taken', async () => {
      const [, second] = await Promise.all([
        triggerMerge('PAN-3110'),
        triggerMerge('PAN-3110', { kind: 'strike', markerHead: HEAD_SHA, workspacePath: '/w', branchName: 'strike/pan-3110', recoveryTarget: 'strike-pan-3110' }),
      ]);

      expect(second).toEqual({ success: true, statusCode: 200, message: 'Strike merge already in progress', outcome: 'merging' });
      expect(attempts()).toHaveLength(1);
    });

    it('merges two different issues independently', async () => {
      const [, other] = await Promise.all([triggerMerge('PAN-3110'), triggerMerge('PAN-3111')]);

      expect(other.error).not.toBe('Merge already in progress');
    });

    it.each([
      { name: 'a gate refusal', fail: () => mocks.mergeGate.mockResolvedValueOnce({ ready: false, reason: 'PR is a draft' }) },
      { name: 'a throw before the merge starts', fail: () => mocks.mergeGate.mockRejectedValueOnce(new Error('gate crashed')) },
    ])('lets the next call through after $name', async ({ fail }) => {
      fail();
      await triggerMerge('PAN-3110').catch(() => undefined);

      await expect(triggerMerge('PAN-3110')).resolves.toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    });
  });

  it('uses the rebase flow when GitHub reports the PR behind', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeableState: 'behind' }));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, error: 'rebase flow reached' }));
    expect(mocks.ensureAgentReadyForMerge).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('uses the rebase flow while clean PR checks are pending', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ checksPending: true }));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, error: 'rebase flow reached' }));
    expect(mocks.ensureAgentReadyForMerge).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('falls back to the rebase flow when the PR-state fetch fails', async () => {
    mocks.getPullRequestState.mockRejectedValue(new Error('GitHub unavailable'));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, error: 'rebase flow reached' }));
    expect(mocks.ensureAgentReadyForMerge).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // #3983: the derived state reads approval only from GitHub's reviewDecision,
  // which is empty without branch protection, so a PR approved by a verdict
  // marker naming its head derives `in-review`. The Merge button merges it on
  // the gate's word.
  it('merges from the Merge button when the gate proves a head approval the derived state cannot see', async () => {
    mocks.derivedState = 'in-review';

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    // #4066 review: bound to the feature PR, which also skips the facts cache.
    expect(mocks.mergeGate).toHaveBeenCalledWith('PAN-3110', {}, { preferBranch: 'feature/pan-3110' });
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledOnce();
  });

  it('refuses from the Merge button when the approval does not name the head', async () => {
    mocks.derivedState = 'in-review';
    mocks.mergeGate.mockResolvedValue({
      ready: false,
      reason: `PR is not approved at PR HEAD ${HEAD_SHA}`,
      facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL },
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 400,
      error: `Cannot merge: PR is not approved at PR HEAD ${HEAD_SHA}`,
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('still refuses an already merged issue from the derived state', async () => {
    mocks.derivedState = 'merged';

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, error: 'Already merged' }));
    expect(mocks.mergeGate).not.toHaveBeenCalled();
  });
});

// PAN-5771: only an explicit `passed` post-rebase verification merges. Any
// other outcome stops before the success commit statuses and the squash-merge.
describe('triggerMerge acceptance evidence re-check (PAN-6514)', () => {
  const REFUSAL = `Cannot merge: acceptance evidence is unsatisfied at ${HEAD_SHA.slice(0, 12)}: item-1/item-1.ac1 missing (no-receipt)`;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    mocks.ciGreen = true;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.exec.mockImplementation(gitHeads(HEAD_SHA));
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      }
      if (file === 'git' && args[0] === 'merge-base') throw new Error('not rebased');
      return { stdout: '', stderr: '' };
    });
  });

  it('a refusal stops a clean direct merge before the forge merge, marked refused', async () => {
    mocks.acceptanceMergeRefusal.mockResolvedValueOnce(REFUSAL);
    const result = await triggerMerge('PAN-3110');
    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, refused: true, error: REFUSAL }));
    expect(mocks.acceptanceMergeRefusal).toHaveBeenCalledWith('PAN-3110', [{ repoKey: null, sha: HEAD_SHA }], { strike: false });
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('an automatic merge is checked at its approved head', async () => {
    mocks.acceptanceMergeRefusal.mockResolvedValueOnce(REFUSAL);
    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });
    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, refused: true, error: REFUSAL }));
    expect(mocks.acceptanceMergeRefusal).toHaveBeenCalledWith('PAN-3110', [{ repoKey: null, sha: HEAD_SHA }], { strike: false });
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('no refusal keeps the existing merged result', async () => {
    const result = await triggerMerge('PAN-3110');
    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.acceptanceMergeRefusal).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledOnce();
  });
});

describe('triggerMerge post-rebase verification outcomes (PAN-5771)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    // CI not green on the rebased tip, so the merge runs local verification.
    mocks.ciGreen = false;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeableState: 'behind' }));
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.ensureAgentReadyForMerge.mockResolvedValue(undefined);
    mocks.exec.mockImplementation(gitHeads(HEAD_SHA));
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      }
      if (file === 'git' && args[0] === 'merge-base') throw new Error('not rebased');
      return { stdout: '', stderr: '' };
    });
  });

  const successStamps = () => mocks.reportCommitStatus.mock.calls.filter(call => call[3] === 'success');

  it('merges and stamps success statuses when verification passed', async () => {
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));

    const result = await triggerMerge('PAN-3110');

    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(successStamps().map(call => call[4])).toEqual(['overdeck/review', 'overdeck/test']);
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: 'error',
      outcome: { outcome: 'error', message: 'verification worker exited without a result' },
      error: 'Merge verification could not run: verification worker exited without a result',
      // A manual merge: nothing retries it, so it ends `failed` now.
      retryable: undefined,
      phase: 'failed',
    },
    {
      name: 'skipped',
      outcome: { outcome: 'skipped', reason: 'Circuit breaker: 3/3 cycles exceeded on this commit — skipping verification' },
      error: 'Merge verification could not run: Circuit breaker: 3/3 cycles exceeded on this commit — skipping verification',
      retryable: undefined,
      phase: 'failed',
    },
    {
      name: 'an unknown value',
      outcome: { outcome: 'bogus' },
      error: 'Merge verification could not run: unknown verification outcome "bogus"',
      retryable: undefined,
      phase: 'failed',
    },
  ])('stops the merge and writes no success status when verification ends in $name', async ({ outcome, error, retryable, phase }) => {
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed(outcome));

    const result = await triggerMerge('PAN-3110');

    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(result).toEqual({ success: false, statusCode: 503, error, ...(retryable ? { retryable } : {}) });
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.postMergeLifecycle).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', { phase, notes: error });
    expect(mocks.completePendingOperation).toHaveBeenCalledWith('PAN-3110', error);
  });

  // An automatic merge's `error` is retryable: the run stays `queued` while the
  // executor retries (no `merge.failed` entry, so no failure push per attempt).
  it('leaves an automatic merge queued and retryable when verification ends in error', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'error', message: 'verification worker timed out' }));
    const error = 'Merge verification could not run: verification worker timed out';

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(result).toEqual({ success: false, statusCode: 503, error, retryable: true });
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', { phase: 'queued', notes: error });
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-3110', expect.objectContaining({ phase: 'failed' }));
  });

  // Review of #5772: `skipMergedVerification` returns `skipped` when the PR merged
  // while verification ran. That merge happened, so the route finishes it.
  it('finishes as merged, with no stamps and no second merge, when the PR merged during verification', async () => {
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'skipped', reason: 'The pull request already merged; pre-merge verification no longer applies.', merged: true }));

    const result = await triggerMerge('PAN-3110');

    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(result).toEqual(expect.objectContaining({ success: true, statusCode: 200, outcome: 'merged' }));
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.postMergeLifecycle).toHaveBeenCalledWith('PAN-3110', '/project', 'feature/pan-3110');
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', expect.objectContaining({ phase: 'merged' }));
    expect(mocks.completePendingOperation).toHaveBeenCalledWith('PAN-3110', null);
  });
  // Only the typed flag finishes a merge: a `skipped` that merely carries the
  // merged reason text, without `merged: true`, stops like any other skip.
  it('stops a skipped verification that lacks the merged flag, even with the merged reason text', async () => {
    const reason = 'The pull request already merged; pre-merge verification no longer applies.';
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'skipped', reason }));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual({ success: false, statusCode: 503, error: `Merge verification could not run: ${reason}` });
    expect(mocks.postMergeLifecycle).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });
});

// PAN-5773: a merge CI-checks, verifies, stamps and pins one SHA. A manual
// merge's SHA is the workspace HEAD (local verification runs there); a PR
// head elsewhere refuses with no stamp and no merge.
describe('triggerMerge verifies, stamps and merges one SHA (PAN-5773)', () => {
  const MOVED = 'c'.repeat(40);
  const WORKSPACE = 'd'.repeat(40);
  const workspaceHead = (sha: string) => mocks.exec.mockImplementation(gitHeads(sha));
  const stamps = () => mocks.reportCommitStatus.mock.calls.map(call => [call[2], call[4]]);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    mocks.ciGreen = true;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.ensureAgentReadyForMerge.mockRejectedValue(new Error('rebase flow reached'));
    workspaceHead(HEAD_SHA);
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  });

  it('stamps and pins the verified SHA when the workspace HEAD is the PR head', async () => {
    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.getCiCheckRunsState).toHaveBeenCalledWith('eltmon', 'overdeck', HEAD_SHA);
    expect(stamps()).toEqual([[HEAD_SHA, 'overdeck/review'], [HEAD_SHA, 'overdeck/test']]);
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
  });

  it('refuses a clean-direct merge whose workspace HEAD is not the PR head, before verifying anything', async () => {
    workspaceHead(WORKSPACE);

    const result = await triggerMerge('PAN-3110');

    // PAN-5776: the manual start check refuses it before anything is pushed or verified.
    const error = `Cannot merge: the workspace HEAD ${WORKSPACE.slice(0, 12)} is not the PR head ${HEAD_SHA.slice(0, 12)}, `
      + `so the merge would push or verify commits nobody reviewed. ${WORKSPACE_REMEDY}`;
    expect(result).toEqual({ success: false, statusCode: 409, error });
    expect(mocks.getCiCheckRunsState).not.toHaveBeenCalled();
    expect(mocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', { phase: 'failed', notes: error });
    expect(mocks.completePendingOperation).toHaveBeenCalledWith('PAN-3110', error);
  });

  it('refuses with no stamp and no merge when the PR head moves between verification and stamping', async () => {
    mocks.ciGreen = false;
    mocks.runVerificationForIssue.mockImplementation(() => {
      // A push lands while local verification runs.
      mocks.getPullRequestState.mockResolvedValue(pullRequestState({ headSha: MOVED }));
      return Effect.succeed({ outcome: 'passed' });
    });

    const result = await triggerMerge('PAN-3110');

    const error = `PR head moved since verification; retry the merge (verified ${HEAD_SHA.slice(0, 12)}, the PR head is now ${MOVED.slice(0, 12)})`;
    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(result).toEqual({ success: false, statusCode: 409, error });
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.postMergeLifecycle).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', { phase: 'failed', notes: error });
    expect(mocks.completePendingOperation).toHaveBeenCalledWith('PAN-3110', error);
  });

  it('refuses with no stamp and no merge when the workspace HEAD moves during verification', async () => {
    mocks.ciGreen = false;
    mocks.runVerificationForIssue.mockImplementation(() => {
      workspaceHead(WORKSPACE);
      return Effect.succeed({ outcome: 'passed' });
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: `Cannot merge: the workspace HEAD moved to ${WORKSPACE.slice(0, 12)} while verification ran on ${HEAD_SHA.slice(0, 12)}; merge again`,
    }));
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('reads the head alone before the marks, without its statuses and check runs (PAN-7523)', async () => {
    await triggerMerge('PAN-3110');
    expect(mocks.getPullRequestHead).toHaveBeenCalledOnce();
    // The one before: whether it is open, green and without a conflict. The one of the merge itself is in `forge.ts`.
    expect(mocks.getPullRequestState.mock.calls.length - mocks.getPullRequestHead.mock.calls.length).toBe(1);
    expect(stamps()).toHaveLength(2);
  });

  it.each([['another head', MOVED, false], ['no head', '', true]])('GitHub names %s right before the marks: no mark (PAN-7523)', async (_what, head, isMerged) => {
    mocks.getPullRequestHead.mockResolvedValueOnce(head);
    expect(await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA })).toMatchObject({ success: isMerged });
    expect(stamps()).toEqual([]);
    expect(mocks.mergeReviewArtifact.mock.calls.map(([input]) => input.matchHeadCommit)).toEqual(isMerged ? [HEAD_SHA] : []);
  });

  // The first look of the automatic merge passed. What happens on GitHub after it has to stop the merge at the last one.
  describe('between the first look and the last one (PAN-7523)', () => {
    const bot = (state: string, id: number, oid = HEAD_SHA) => ({ id: `R${id}`, fullDatabaseId: String(id), state, submittedAt: '2026-12-28T10:00:00Z', authorAssociation: 'CONTRIBUTOR', author: { __typename: 'Bot', login: 'overdeck-agent' }, commit: { oid } });
    let github: { head: string; checks: string; reviews: object[]; total?: number };
    const look = async () => {
      const { evaluateIssueMergeGate } = await vi.importActual<typeof import('../../../../../lib/cloister/merge-gate.js')>('../../../../../lib/cloister/merge-gate.js');
      const { emptyPrFacts } = await import('../../../../../lib/cloister/pr-facts.js');
      return (issueId: string, _deps: unknown, options: object) => evaluateIssueMergeGate(issueId, {
        getFacts: async () => ({
          ...emptyPrFacts(issueId), forge: 'github', url: PR_URL, number: 3102, exists: true, open: true, headBranch: 'feature/pan-3110', headSha: github.head,
          checks: github.checks as 'green', testChecks: github.checks as 'green', mergeable: true,
        }),
        overdeckLogins: async () => ['overdeck-agent[bot]'], ciTestsRequired: () => false, isDeftPipeline: async () => false, repoGuards: async () => ({ ok: true }),
        acceptanceEvidence: async () => ({ mode: 'disabled' }) as never,
      }, options);
    };
    const automatic = { kind: 'normal' as const, expectedHeadSha: HEAD_SHA };

    beforeEach(async () => {
      github = { head: HEAD_SHA, checks: 'green', reviews: [bot('APPROVED', 1)] };
      const gate = await look();
      mocks.mergeGate.mockImplementation(gate);
      mocks.getPullRequestState.mockImplementation(async () => pullRequestState({ headSha: github.head, checksFailed: github.checks === 'red' }));
      const others = mocks.execFile.getMockImplementation()!;
      mocks.execFile.mockImplementation(async (file, args, options) => {
        if (file !== 'gh' || args[1] !== 'graphql') return others(file, args, options);
        const reviews = { totalCount: github.total ?? github.reviews.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: github.reviews };
        return { stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: github.head, reviews } } } }), stderr: '' };
      });
      expect(await gate('PAN-3110', {}, {})).toMatchObject({ ready: true });
    });

    it('nothing happens: the approved head is merged, by its name in the merge itself', async () => {
      expect(await triggerMerge('PAN-3110', automatic)).toMatchObject({ success: true, outcome: 'merged' });
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
    });

    it.each<[string, () => void]>([
      ['a push', () => { github.head = MOVED; }],
      ['a push that the same review approves', () => { github.head = MOVED; github.reviews.push(bot('APPROVED', 2, MOVED)); }],
      ['a check that turns red', () => { github.checks = 'red'; }],
      ['a dismissed approval', () => { github.reviews = [bot('DISMISSED', 1)]; }],
      ['changes requested', () => { github.reviews.push(bot('CHANGES_REQUESTED', 2)); }],
      ['an answer that is cut off', () => { github.total = 2; }],
      ['the approval of a stranger alone', () => { github.reviews = [{ ...bot('APPROVED', 2), author: { __typename: 'User', login: 'overdeck-agent' } }]; }],
    ])('%s stops the merge', async (_what, happens) => {
      happens();
      expect(await triggerMerge('PAN-3110', automatic)).toMatchObject({ success: false });
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    });
  });

  it('writes no stamp but still merges pinned to the verified SHA when the live PR head cannot be read', async () => {
    mocks.ciGreen = false;
    mocks.runVerificationForIssue.mockImplementation(() => {
      mocks.getPullRequestState.mockRejectedValue(new Error('GitHub unavailable'));
      return Effect.succeed({ outcome: 'passed' });
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
  });

  // PAN-5776: uncommitted changes can make local verification pass on code the
  // merge never lands. Overdeck's own files do not count.
  describe('a dirty working tree', () => {
    const withStatus = (status: string) => {
      const heads = gitHeads(HEAD_SHA);
      mocks.exec.mockImplementation(async (command) => (command === 'git status --porcelain' ? { stdout: status, stderr: '' } : heads(command)));
    };
    const dirtyError = 'Cannot merge: the workspace has uncommitted changes (src/foo.ts, notes.txt), which local verification would check but the merge would not land; '
      + 'commit and push them (they need a new review) or discard them, then merge again';

    it.each([
      { kind: 'a manual merge', request: undefined },
      { kind: 'an automatic merge', request: { kind: 'normal' as const, expectedHeadSha: HEAD_SHA } },
    ])('refuses $kind before local verification, with no stamp and no merge', async ({ request }) => {
      mocks.ciGreen = false;
      withStatus(' M src/foo.ts\n?? notes.txt\n M .pan/continues/PAN-3110.xbrief.json\n');

      const result = await triggerMerge('PAN-3110', request);

      expect(result).toEqual({ success: false, statusCode: 409, error: dirtyError });
      expect(mocks.runVerificationForIssue).not.toHaveBeenCalled();
      expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'failed', notes: dirtyError });
    });

    it('verifies and merges when the only changes are Overdeck-owned files', async () => {
      mocks.ciGreen = false;
      withStatus(' M .pan/continues/PAN-3110.xbrief.json\n?? .pan/drafts/pan-3110.md\n');

      const result = await triggerMerge('PAN-3110');

      expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    });

    it('does not read the tree when CI is green on the target and no local verification runs', async () => {
      withStatus(' M src/foo.ts\n');

      const result = await triggerMerge('PAN-3110');

      expect(mocks.runVerificationForIssue).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    });
  });

  describe('an automatic merge', () => {
    it('stamps and pins the approved head, as before, when every head agrees', async () => {
      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(stamps()).toEqual([[HEAD_SHA, 'overdeck/review'], [HEAD_SHA, 'overdeck/test']]);
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
    });

    it('refuses, non-retryable, with no stamp when the PR head moves between verification and stamping', async () => {
      mocks.ciGreen = false;
      mocks.runVerificationForIssue.mockImplementation(() => {
        mocks.getPullRequestState.mockResolvedValue(pullRequestState({ headSha: MOVED }));
        return Effect.succeed({ outcome: 'passed' });
      });

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      const error = `PR head moved since verification; retry the merge (verified ${HEAD_SHA.slice(0, 12)}, the PR head is now ${MOVED.slice(0, 12)})`;
      expect(result).toEqual({ success: false, statusCode: 409, error });
      expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', { phase: 'failed', notes: error });
    });

    // The direct path checked only the PR head, so local verification could
    // run on a worktree the agent had moved and stamp the approved head.
    it('refuses before local verification when the worktree is not the approved head', async () => {
      mocks.ciGreen = false;
      workspaceHead(WORKSPACE);

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toEqual({
        success: false,
        statusCode: 409,
        error: `Cannot merge: the workspace HEAD ${WORKSPACE.slice(0, 12)} is not ${HEAD_SHA.slice(0, 12)}, the commit this merge lands, so local verification would check other code. ${WORKSPACE_REMEDY}`,
      });
      expect(mocks.runVerificationForIssue).not.toHaveBeenCalled();
      expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });
  });
});

describe('triggerMerge sets planning notes aside (PAN-8279)', () => {
  const NOTES = '9'.repeat(40);
  const putBack = vi.fn(async () => { mocks.exec.mockImplementation(gitHeads(NOTES)); });
  const pushes = () => [
    ...mocks.exec.mock.calls.map(([command]) => command),
    ...mocks.execFile.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`),
  ].filter(command => /git push\b/.test(command));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    mocks.ciGreen = false;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    // The workspace is ahead by notes until they are set aside.
    mocks.exec.mockImplementation(gitHeads(NOTES));
    mocks.setNotesAside.mockImplementation(async () => {
      mocks.exec.mockImplementation(gitHeads(HEAD_SHA));
      return putBack;
    });
    mocks.execFile.mockImplementation(async (file, args) => (file === 'gh' && args[0] === 'pr' && args[1] === 'list'
      ? { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' }
      : { stdout: '', stderr: '' }));
  });
  afterEach(() => { mocks.setNotesAside.mockReset().mockResolvedValue(null); });

  it.each([
    { kind: 'a manual merge', request: undefined },
    { kind: 'an automatic merge', request: { kind: 'normal' as const, expectedHeadSha: HEAD_SHA } },
  ])('merges the PR head when only notes are ahead: $kind', async ({ request }) => {
    const result = await triggerMerge('PAN-3110', request);

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.setNotesAside).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      issueId: 'PAN-3110', dir: '/workspace/feature-pan-3110', branch: 'feature/pan-3110', targetBranch: 'main', prHead: HEAD_SHA,
    }));
    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
    expect(pushes()).toEqual([]);
    expect(putBack).toHaveBeenCalledOnce();
    expect(putBack.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.mergeReviewArtifact.mock.invocationCallOrder[0]!);
    expect(putBack.mock.invocationCallOrder[0]).toBeLessThan(mocks.postMergeLifecycle.mock.invocationCallOrder[0]!);
  });

  it('puts the notes back after a refusal', async () => {
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'failed', failedCheck: 'typecheck' }));
    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ success: false });
    expect(putBack).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('puts the notes back after an error', async () => {
    mocks.runVerificationForIssue.mockImplementation(() => { throw new Error('the worker is gone'); });
    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ success: false, error: 'the worker is gone' });
    expect(putBack).toHaveBeenCalledOnce();
  });
});

// PAN-5774: once triggerMerge returns, its merge run is in flight only while
// something will carry it on: the auto-merge executor for an automatic merge,
// or the project merge queue for a manual one. Every other stop is terminal.
describe('triggerMerge leaves no merge run in flight once it stops (PAN-5774)', () => {
  const lastRun = () => mocks.setMergeRun.mock.calls.at(-1);
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    mocks.ciGreen = false;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.validateStrikeMergeRequest.mockResolvedValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.exec.mockImplementation(gitHeads(HEAD_SHA));
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  });

  const deferred = { outcome: 'deferred', reason: 'HEAD moved during verification' };
  const deferralNote = 'Post-rebase verification deferred: HEAD moved during verification — the merge is retried.';

  it('an automatic merge deferred by verification keeps its step and leaves the merge queue to the executor', async () => {
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed(deferred));

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual(expect.objectContaining({ success: false, deferred: true, outcome: 'queued' }));
    // Not step `queued`, so the executor's sweep may end it once its row ends.
    expect(lastRun()).toEqual(['PAN-3110', { phase: 'queued', notes: deferralNote }]);
    // #4066 review: never left on the queue, which would replay it unpinned.
    expect(mocks.markMergeProcessing).not.toHaveBeenCalledWith('pan', 'PAN-3110', false);
    expect(mocks.advanceMergeQueue).toHaveBeenCalledWith(expect.anything(), 'pan', 'PAN-3110');
  });

  it('a manual merge deferred by verification waits in the merge queue, which replays it', async () => {
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed(deferred));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, deferred: true, outcome: 'queued' }));
    expect(lastRun()).toEqual(['PAN-3110', { phase: 'queued', step: 'queued', notes: deferralNote }]);
    expect(mocks.markMergeProcessing).toHaveBeenCalledWith('pan', 'PAN-3110', false);
    expect(mocks.advanceMergeQueue).not.toHaveBeenCalled();
  });

  it('the queue drop hook clears the run that waited on a dropped entry', async () => {
    await triggerMerge('PAN-3110');

    const advanceDeps = mocks.advanceMergeQueue.mock.calls[0]?.[0] as { dropped?: (issueId: string, reason: string, merged: boolean) => void };
    advanceDeps.dropped?.('PAN-9', 'Cannot merge: CI checks failing on PR HEAD abc', false);
    expect(mocks.clearManualQueueRun).toHaveBeenCalledWith('PAN-9');
    // PAN-5876: the drop ends the merge request, so it is journaled.
    expect(mocks.journalQueueDrop).toHaveBeenCalledWith('PAN-9', 'Cannot merge: CI checks failing on PR HEAD abc', false, undefined, undefined);
  });

  it('a transient merge error the forge confirms did not merge ends the attempt, not the merge (PAN-7580)', async () => {
    mocks.ciGreen = true;
    mocks.mergeReviewArtifact.mockRejectedValue(new Error('Timed out waiting for GitHub PR to merge'));
    const error = 'github merge failed: Timed out waiting for GitHub PR to merge';

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual({ success: false, statusCode: 409, error: `${error}; it is tried again in 5 minutes`, deferred: true, outcome: 'queued', retryAfterMs: 5 * 60_000 });
    expect(lastRun()).toEqual(['PAN-3110', { phase: 'queued', notes: `${error}; it is tried again in 5 minutes` }]);
    expect(mocks.completePendingOperation).toHaveBeenLastCalledWith('PAN-3110', null);
  });

  describe('an earlier merged pull request of the issue, and a new one that the local GitHub state does not know yet (PAN-7396)', () => {
    const EARLIER = 'https://github.com/eltmon/overdeck/pull/11';
    const derived = async () => vi.mocked((await import('../../../services/derived-issue-state.js')).getDerivedIssueState);
    const knows = (state: 'merged' | 'ready', url: string) => ({ issueId: 'PAN-3110', state, pr: { url, number: 1, reviewState: 'approved', checks: 'green', mergeable: true } }) as DerivedIssueState;
    let usual: Parameters<Awaited<ReturnType<typeof derived>>['mockImplementation']>[0];

    beforeEach(async () => {
      const read = await derived();
      usual = read.getMockImplementation()!;
      read.mockImplementation(async (_issueId, deps) => (deps?.readMemberPullRequests ? knows('ready', PR_URL) : knows('merged', EARLIER)));
    });
    afterEach(async () => { (await derived()).mockImplementation(usual); });

    it('a merge whose connection was lost asks about its own pull request, and is tried again', async () => {
      mocks.ciGreen = true;
      mocks.mergeReviewArtifact.mockRejectedValue(new Error('read ECONNRESET'));
      mocks.getPullRequestState.mockImplementation(async (_owner: string, _repo: string, number: number) => ({ ...pullRequestState(), merged: number === 11 }));

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toMatchObject({ success: false, deferred: true, error: 'github merge failed: read ECONNRESET; it is tried again in 5 minutes' });
      expect(mocks.getPullRequestState).not.toHaveBeenCalledWith('eltmon', 'overdeck', 11);
      expect(lastRun()).toEqual(['PAN-3110', expect.objectContaining({ phase: 'queued' })]);
    });

    it('the merge queue is told what GitHub says now, so it does not drop the entry as merged', async () => {
      mocks.ciGreen = true;
      const result = await triggerMerge('PAN-3110');
      expect(result).toMatchObject({ success: true });
      const queue = mocks.advanceMergeQueue.mock.calls[0]?.[0] as { getDerivedState: (issueId: string) => Promise<DerivedIssueState> };
      await expect(queue.getDerivedState('PAN-3110')).resolves.toMatchObject({ state: 'ready' });
    });
  });

  const strike = {
    kind: 'strike' as const, markerHead: HEAD_SHA, workspacePath: '/workspace/feature-pan-3110-strike',
    branchName: 'strike/pan-3110', recoveryTarget: 'agent-pan-3110-strike', operatorStarted: true as const,
  };

  // Like a gate refusal, a refused request ran nothing: no run (which would
  // default to `merging`) and no journaled failure.
  it.each([
    { name: 'no run', run: null },
    { name: 'an ended run', run: { phase: 'failed' } },
  ])('a refused strike request with $name writes no run', async ({ run }) => {
    mocks.mergeRun = run;
    mocks.issueWorkspacePath = '/workspace/feature-pan-3110';
    mocks.validateStrikeMergeRequest.mockResolvedValue('strike/pan-3110 moved since the marker');

    const result = await triggerMerge('PAN-3110', strike);

    expect(result).toEqual({ success: false, statusCode: 409, error: 'strike/pan-3110 moved since the marker' });
    expect(mocks.setMergeRun).not.toHaveBeenCalled();
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
  });

  // The queue would replay a deferred strike as a feature merge (PAN-4750),
  // so a manual strike deferral ends failed and leaves the queue.
  it('a manual strike deferred by verification ends failed and leaves the merge queue', async () => {
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'strike/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed(deferred));
    const error = 'Post-rebase verification deferred: HEAD moved during verification — merge the strike again.';

    const result = await triggerMerge('PAN-3110', strike);

    expect(result).toEqual({ success: false, statusCode: 409, error });
    expect(lastRun()).toEqual(['PAN-3110', { phase: 'failed', notes: error }]);
    expect(mocks.markMergeProcessing).not.toHaveBeenCalledWith('pan', 'PAN-3110', false);
    expect(mocks.advanceMergeQueue).toHaveBeenCalledWith(expect.anything(), 'pan', 'PAN-3110');
  });

  // A cancel during validation clears the queued run; the stale snapshot
  // must not recreate it (CodeRabbit on #5777).
  it('a refused strike request reads the run after validation, not before', async () => {
    mocks.mergeRun = { phase: 'queued', step: 'queued' };
    mocks.validateStrikeMergeRequest.mockImplementation(async () => {
      mocks.mergeRun = null;
      return 'strike/pan-3110 moved since the marker';
    });

    await triggerMerge('PAN-3110', strike);

    expect(mocks.setMergeRun).not.toHaveBeenCalled();
  });

  it('a refused strike request only notes a merge already in flight', async () => {
    mocks.mergeRun = { phase: 'merging', step: 'rebasing' };
    mocks.validateStrikeMergeRequest.mockResolvedValue('strike/pan-3110 moved since the marker');

    await triggerMerge('PAN-3110', strike);

    expect(lastRun()).toEqual(['PAN-3110', { notes: 'strike/pan-3110 moved since the marker' }]);
  });
});

// PAN-5771: the auto-merge executor ends a merge run it left `queued` once
// its row ends; nothing else is its to end.
describe('endQueuedMergeRun (PAN-5771)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.issueWorkspacePath = '/workspace/feature-pan-3110';
  });

  it('ends a queued run as failed and journals merge.failed', () => {
    mocks.mergeRun = { phase: 'queued', step: 'verifying' };

    expect(endQueuedMergeRun('PAN-3110', { failed: 'PAN-3110 PR head moved' })).toBe(true);

    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', { phase: 'failed', notes: 'PAN-3110 PR head moved' });
    expect(mocks.appendPipelineEntry).toHaveBeenCalledWith('/workspace/feature-pan-3110', expect.objectContaining({
      type: 'merge.failed',
      issueId: 'PAN-3110',
      data: expect.objectContaining({ reason: 'PAN-3110 PR head moved' }),
    }));
    expect(mocks.clearMergeRun).not.toHaveBeenCalled();
  });

  it('clears a queued run on a cancel without journaling a failure', () => {
    mocks.mergeRun = { phase: 'queued', step: 'verifying' };

    expect(endQueuedMergeRun('PAN-3110', { cleared: true })).toBe(true);

    expect(mocks.clearMergeRun).toHaveBeenCalledWith('PAN-3110');
    expect(mocks.setMergeRun).not.toHaveBeenCalled();
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'a run waiting in the manual merge queue', run: { phase: 'queued', step: 'queued' } },
    { name: 'a run in another phase', run: { phase: 'verifying', step: 'verifying' } },
    { name: 'no run', run: null },
  ])('leaves $name alone', ({ run }) => {
    mocks.mergeRun = run;

    expect(endQueuedMergeRun('PAN-3110', { failed: 'ended' })).toBe(false);

    expect(mocks.setMergeRun).not.toHaveBeenCalled();
    expect(mocks.clearMergeRun).not.toHaveBeenCalled();
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
  });
});

// PAN-5153: on a repository the App does not cover, reconciliation asks
// nothing of the App and reports "not merged".
describe('reconcileGitHubMergeStatus on an uncovered repository (PAN-5153)', () => {
  it('returns false without reading the PR through the App', async () => {
    mocks.getPullRequestState.mockClear();
    mocks.appCoversRepo.mockResolvedValueOnce(false);
    await expect(reconcileGitHubMergeStatus('PAN-3102', PR_URL)).resolves.toBe(false);
    expect(mocks.appCoversRepo).toHaveBeenCalledWith('eltmon', 'overdeck');
    expect(mocks.getPullRequestState).not.toHaveBeenCalled();
  });
});

// PAN-5780: the .planning/ strip pushes a new head from the workspace, and that head is what merges.
describe('triggerMerge .planning/ strip (PAN-5780)', () => {
  // Not HEAD_SHA, so a merge pinned to the pre-strip head fails the assertions (CodeRabbit on #5781).
  const STRIPPED = '5'.repeat(40);
  let stripped = false;
  let staged = '';
  const commands = () => mocks.exec.mock.calls.map(([command]) => command as string);

  beforeEach(() => {
    vi.clearAllMocks();
    stripped = false;
    staged = '';
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    // CI is not green on the strip commit, so local verification runs and reads the tree.
    mocks.ciGreen = false;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockImplementation(async () => pullRequestState(stripped ? { headSha: STRIPPED } : {}));
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.ensureAgentReadyForMerge.mockRejectedValue(new Error('rebase flow reached'));
    mocks.exec.mockImplementation(async (command: string) => {
      if (command.startsWith('git commit')) stripped = true;
      const head = stripped ? STRIPPED : HEAD_SHA;
      return {
        stdout: command.includes('git rev-parse HEAD') || command.includes('git rev-parse origin/') ? `${head}\n`
          : command.includes('git ls-files -- .planning/') ? (stripped ? '' : '.planning/STATE.md\n')
            : command === 'git diff --cached --name-only' ? staged
              // `git rm --cached` leaves the stripped files in the tree, untracked.
              : command === 'git status --porcelain' ? (stripped ? '?? .planning/\n' : '') : '',
        stderr: '',
      };
    });
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      return { stdout: '', stderr: '' };
    });
  });

  it('strips, verifies and merges the strip commit, though it leaves .planning/ untracked', async () => {
    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(commands()).toEqual(expect.arrayContaining(['git rm -r --cached .planning/', `git push --force-with-lease origin HEAD:feature/pan-3110`]));
    expect(mocks.runVerificationForIssue).toHaveBeenCalledOnce();
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: STRIPPED }));
  });

  it('refuses a staged Overdeck-owned file before the strip commit would take it', async () => {
    staged = '.pan/specs/new.json\n';

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: 'Cannot merge: the workspace has staged changes (.pan/specs/new.json), which the .planning/ strip commit would land unreviewed; unstage them, then merge again',
    }));
    expect(commands().filter(command => /git (rm|commit|push)\b/.test(command))).toEqual([]);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });
});

/**
 * PAN-7238: a merge that needs a new CI run gives the project's slot back. It never
 * starts one that it does not need.
 */
describe('triggerMerge waits for CI outside the merge slot (PAN-7238)', () => {
  const NEW_HEAD = 'd'.repeat(40);
  const facts = { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL, checks: 'green', approvedAtHead: true };

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.derivedState = 'ready';
    mocks.mergeRun = null;
    mocks.ciGreen = true;
    mocks.getCurrentMerge.mockReturnValue(null);
    mocks.mergeGate.mockResolvedValue({ ready: true, facts });
    mocks.runVerificationForIssue.mockReturnValue(Effect.succeed({ outcome: 'passed' }));
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeableState: 'unknown' }));
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.carryApproval.mockResolvedValue(true);
    mocks.execFile.mockResolvedValue({ stdout: '', stderr: '' });
    mocks.execFile.mockImplementation(async (file, args) => (file === 'gh' && args[1] === 'list'
      ? { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' }
      : file === 'git' && args[0] === 'merge-base' ? Promise.reject(new Error('not rebased'))
        : { stdout: file === 'git' && args[0] === 'rev-parse' ? HEAD_SHA : '', stderr: '' }));
    const { rebaseWithAgentFallback } = await import('../merge-strike.js');
    vi.mocked(rebaseWithAgentFallback).mockReset().mockImplementationOnce(async () => {
      mocks.exec.mockImplementation(gitHeads(NEW_HEAD));
      mocks.getPullRequestState.mockResolvedValue(pullRequestState({ headSha: NEW_HEAD }));
      return { success: true, newHead: NEW_HEAD };
    });
    mocks.exec.mockImplementation(gitHeads(HEAD_SHA));
  });

  it('ends without a merge and without local verification once it pushed a new head', async () => {
    const result = await triggerMerge('PAN-3110');

    expect(mocks.carryApproval).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-3110', from: HEAD_SHA, to: NEW_HEAD }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.runVerificationForIssue).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, outcome: 'queued', message: 'Queued for merge: waits for the checks of #3102' });
  });

  it('keeps the place of a manual merge and lets the queue go on', async () => {
    await triggerMerge('PAN-3110');

    expect(mocks.markMergeProcessing).toHaveBeenLastCalledWith('pan', 'PAN-3110', false);
    // The advance removes no entry: its completed issue is undefined.
    expect(mocks.advanceMergeQueue).toHaveBeenCalledTimes(1);
    expect(mocks.advanceMergeQueue).toHaveBeenCalledWith(expect.anything(), 'pan', undefined);
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', expect.objectContaining({ phase: 'queued', step: 'queued', notes: 'waits for the checks of #3102' }));
  });

  it('hands an automatic merge its new head, and leaves nothing in the queue', async () => {
    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toMatchObject({ success: false, deferred: true, outcome: 'queued', rebasedHead: NEW_HEAD });
    expect(mocks.advanceMergeQueue).toHaveBeenCalledWith(expect.anything(), 'pan', 'PAN-3110');
    // Step `queued` belongs to the manual queue; the executor ends every other queued run.
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', expect.not.objectContaining({ step: 'queued' }));
  });

  it('waits in place, pinned to the pushed head, when the approval cannot be carried', async () => {
    mocks.carryApproval.mockResolvedValue(false);

    const result = await triggerMerge('PAN-3110');

    expect(result).toMatchObject({ success: true, outcome: 'merged' });
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: NEW_HEAD }));
  });

  // Review of #7271: each of these tries would push again, or be refused, after a whole CI run.
  it.each([
    ['no GitHub App covers the repository', () => { mocks.appCoversRepo.mockResolvedValue(false); }],
    ['this merge request gave its slot back before', () => { mocks.mergeRun = { phase: 'queued', step: 'queued', gaveSlotBack: true } as never; }],
    ['acceptance evidence is enforced at the reviewed head', () => { mocks.mergeGate.mockResolvedValue({ ready: true, facts, acceptance: { mode: 'enforce' } }); }],
  ])('waits in place and merges when %s', async (_name, arrange) => {
    arrange();
    try {
      await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ success: true, outcome: 'merged' });
      expect(mocks.carryApproval).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: NEW_HEAD }));
      // PAN-6514: the evidence is judged at the reviewed head, never at the pushed one.
      expect(mocks.acceptanceMergeRefusal).toHaveBeenCalledWith('PAN-3110', [{ repoKey: null, sha: HEAD_SHA }], expect.anything());
    } finally {
      mocks.appCoversRepo.mockResolvedValue(true);
    }
  });

  it('says which merge a queued one waits for, not why its last merge failed', async () => {
    mocks.mergeRun = { phase: 'failed', notes: 'Rebase conflicts' } as never;
    mocks.getCurrentMerge.mockReturnValue('PAN-9');
    await triggerMerge('PAN-3110');
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'queued', step: 'queued', notes: 'waits for the merge of PAN-9' });
  });

  it('queues a merge that an agent asks for while main is red, and says why (PAN-7272)', async () => {
    mocks.redMainHold.mockResolvedValueOnce('waits because main is red since 9a780ad2f');
    await expect(triggerMerge('PAN-3110', { kind: 'normal', byAgent: true })).resolves.toMatchObject({
      success: true, outcome: 'queued', message: 'Queued for merge: waits because main is red since 9a780ad2f',
    });
    expect(mocks.enqueueMerge).toHaveBeenCalledWith('pan', 'PAN-3110');
    expect(mocks.markMergeProcessing).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('never holds the operator while main is red (PAN-7272)', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.redMainHold.mockClear();
    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ outcome: 'merged' });
    expect(mocks.redMainHold).not.toHaveBeenCalled();
  });

  it('lets the operator take over a merge that an agent queued and whose checks still run (PAN-7272)', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.advanceMergeQueue.mockClear();
    await triggerMerge('PAN-3110');
    const { hold } = (mocks.advanceMergeQueue.mock.calls[0] as unknown[])[0] as { hold: (issueId: string, verdict: unknown) => Promise<string | null> };
    mocks.redMainHold.mockResolvedValue('waits because main is red');
    try {
      await triggerMerge('PAN-3110', { kind: 'normal', byAgent: true });
      expect(await hold('PAN-3110', { facts })).toBe('waits because main is red');

      mocks.mergeRun = { phase: 'queued', step: 'queued', notes: 'waits for 20 checks of #3102' } as never;
      mocks.mergeGate.mockResolvedValue({ ready: false, reason: 'CI checks still pending on PR HEAD', facts });
      await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ message: 'Already queued for merge: waits for 20 checks of #3102' });
      expect(await hold('PAN-3110', { facts })).toBeNull();

      // The entry of the operator waits, so an agent that asks again does not take it back.
      mocks.mergeRun = null as never;
      mocks.mergeGate.mockResolvedValue({ ready: true, facts });
      mocks.getCurrentMerge.mockReturnValue('PAN-9');
      mocks.queues = [{ projectKey: 'pan', queue: ['PAN-3110'] }];
      await triggerMerge('PAN-3110', { kind: 'normal', byAgent: true });
      expect(await hold('PAN-3110', { facts })).toBeNull();
    } finally {
      mocks.queues = [];
      mocks.redMainHold.mockReset();
      mocks.redMainHold.mockResolvedValue(null);
    }
  });

  it('merges a clean pull request at once', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());

    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ success: true, outcome: 'merged' });
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
    expect(mocks.carryApproval).not.toHaveBeenCalled();
  });

  // An optional check that failed must not cost a CI run per try: main moves meanwhile, so it would never end.
  it.each(['unstable', 'blocked'])('merges a pull request the forge calls %s without a new head', async (mergeableState) => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeableState }));

    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ outcome: 'merged' });
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
  });

  it('keeps the slot when the forge demands the newest main, so no other merge sends it back', async () => {
    mocks.getPullRequestState.mockResolvedValueOnce(pullRequestState({ mergeableState: 'behind' }));

    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ outcome: 'merged' });
    expect(mocks.carryApproval).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: NEW_HEAD }));
  });

  it('reads mergeability again instead of starting a CI run while GitHub still computes it', async () => {
    vi.useFakeTimers();
    try {
        mocks.getPullRequestState.mockResolvedValue(pullRequestState());
      mocks.getPullRequestState.mockResolvedValueOnce(pullRequestState({ mergeable: null, mergeableState: 'unknown' }));
      const merge = triggerMerge('PAN-3110');
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(merge).resolves.toMatchObject({ outcome: 'merged' });
      expect(mocks.carryApproval).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a second request for a waiting merge with what it waits for', async () => {
    mocks.mergeRun = { phase: 'queued', step: 'queued', notes: 'waits for 20 checks of #3102' } as never;
    mocks.mergeGate.mockResolvedValue({ ready: false, reason: 'CI checks still pending on PR HEAD', facts });

    await expect(triggerMerge('PAN-3110')).resolves.toMatchObject({ success: true, outcome: 'queued', message: 'Already queued for merge: waits for 20 checks of #3102' });
  });
});

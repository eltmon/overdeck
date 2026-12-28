import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubPullRequestState } from '../../../../../lib/github-app.js';

const PR_URL = 'https://github.com/eltmon/overdeck/pull/3102';
const HEAD_SHA = 'b'.repeat(40);

const mocks = vi.hoisted(() => ({
  // PAN-5153: the App covers the PR's repository unless a test says otherwise.
  appCoversRepo: vi.fn(async (..._args: unknown[]) => true),
  completePendingOperation: vi.fn(),
  evaluateIssueMergeGate: vi.fn(),
  // PAN-6514: the door's acceptance evidence re-check; null (no refusal) unless a test says otherwise.
  acceptanceMergeRefusal: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
  exec: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  execFile: vi.fn<[string, string[], any?], Promise<{ stdout: string; stderr: string }>>(),
  existsSync: vi.fn(() => true),
  getPullRequestState: vi.fn(),
  mergeReviewArtifact: vi.fn(),
  messageAgent: vi.fn(),
  postMergeLifecycle: vi.fn(),
  rebaseFeatureBranch: vi.fn(),
  reportCommitStatus: vi.fn(async () => undefined),
  sessionExists: vi.fn(),
  isAlive: vi.fn(),
  setMergeRun: vi.fn(),
  getMergeRun: vi.fn((): { phase: string } | null => null),
  getPendingOperation: vi.fn((): { type: string; status: string } | null => null),
  getCiCheckRunsState: vi.fn(async (..._args: unknown[]) => ({ green: true, total: 2, successCount: 2, verdict: 'success' })),
  agentPushRefusal: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
}));

// PAN-3917: config-yaml's defaults import lib/agents/tier-table, which still
// reaches the record plane W3 is deleting. Stub the one constant it needs.
// PAN-6735: these fakes have no registered checkout to resolve a trusted git dir from; the real
// resolution is tested in tests/unit/lib/merge-workspace-git-dir.test.ts.
vi.mock('../../../../../lib/git/trusted-git-env.js', () => ({
  workspaceRootGitEnv: async () => ({ ...process.env }),
  workspaceGitEnvFor: () => async () => ({ ...process.env }),
}));
// `existsSync` is always true here, so the real lookup would read a config file that is not there.
vi.mock('../../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'eltmon', repo: 'overdeck' }),
}));
vi.mock('../../../../../lib/git-activity.js', () => ({ listGitOperations: vi.fn(() => []) }));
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

vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  existsSync: mocks.existsSync,
}));
vi.mock('../../../../../lib/agents.js', () => ({
  getAgentState: vi.fn(() => null),
  messageAgent: mocks.messageAgent,
  spawnAgent: vi.fn(),
}));
vi.mock('../../../../../lib/agents/agent-state.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../lib/agents/agent-state.js')>(),
  getAgentState: vi.fn(() => null),
}));
vi.mock('../../../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: vi.fn(() => ({
    hasLiveTmuxSession: true,
    canStartFresh: false,
    canResumeSession: false,
  })),
}));
vi.mock('../../../../../lib/cloister/merge-rebase.js', () => ({
  rebaseFeatureBranch: (...args: unknown[]) => mocks.rebaseFeatureBranch(...args),
}));
vi.mock('../../../../../lib/cloister/merge-agent.js', () => ({
  postMergeLifecycle: mocks.postMergeLifecycle,
  syncMainIntoWorkspace: vi.fn(),
}));
vi.mock('../../../../../lib/cloister/ship-log.js', () => ({ appendShipLog: vi.fn(), beginShipLog: vi.fn() }));
vi.mock('../../../../../lib/github-app-installations.js', () => ({
  appCoversRepo: (...args: unknown[]) => mocks.appCoversRepo(...args),
}));
vi.mock('../../../../../lib/github-app.js', () => ({
  getCiCheckRunsState: (...args: unknown[]) => mocks.getCiCheckRunsState(...args),
  getPullRequestHead: async (...args: unknown[]) => (await mocks.getPullRequestState(...args)).headSha,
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
  ensureMergeSetForIssue: vi.fn(() => ({ repos: [{ targetBranch: 'main', forge: 'github', artifactUrl: PR_URL }] })),
  getMergeSet: vi.fn(() => ({ repos: [{ targetBranch: 'main', forge: 'github', artifactUrl: PR_URL }] })),
}));
vi.mock('../../../../../lib/overdeck/merge.js', () => ({
  dequeueMerge: vi.fn(() => null),
  enqueueMerge: vi.fn(() => 1),
  getAllActiveQueues: vi.fn(() => []),
  getCurrentMerge: vi.fn(() => null),
  markMergeProcessing: vi.fn(),
}));
vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => '/project' }));
vi.mock('../../../../../lib/issue-project-path.js', () => ({
  issueProjectPath: vi.fn(() => '/project'),
  issueProjectConfig: vi.fn(() => ({ workspace: { type: 'monorepo' }, quality_gates: {} })),
}));
vi.mock('../../../../../lib/projects.js', () => ({
  findProjectByPath: vi.fn(() => null),
  listProjectsSync: vi.fn(() => []),
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/project' })),
}));
// PAN-3917: merge readiness is the forge's answer, not a review-status record.
vi.mock('../../../services/derived-issue-state.js', () => ({
  getDerivedIssueState: vi.fn(async (issueId: string) => ({
    issueId,
    state: 'ready',
    pr: { url: PR_URL, number: 3102, reviewState: 'approved', checks: 'green', mergeable: true },
  })),
}));
vi.mock('../../../../../lib/tmux.js', () => ({  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
 sessionExists: mocks.sessionExists }));
// PAN-5652: the rebase wait asks the liveness oracle, never tmux has-session.
vi.mock('../../../../../lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/agents/liveness.js')>()),
  isAlive: mocks.isAlive,
}));
vi.mock('../../../../../lib/forge.js', async (importOriginal) => ({
  getForgeAdapter: vi.fn(() => ({ commentOnArtifact: vi.fn(), mergeReviewArtifact: mocks.mergeReviewArtifact })),
  parseArtifactRef: (await importOriginal<typeof import('../../../../../lib/forge.js')>()).parseArtifactRef,
}));
// PAN-6130: ensure-pr.js now reads the plan title through a real Effect/fs
// path (findPlan → readFile). This fixture's workspace path doesn't exist on
// disk, and that real I/O under this file's fake timers (line ~177) hangs
// the rebase-escalation tests to their 5000ms timeout — stub it out, since
// PR titling is not what this file tests.
vi.mock('../../../../../lib/review-artifact-title.js', () => ({
  formatReviewArtifactTitle: (issueId: string) => issueId,
  readPlanIssueTitle: async () => null,
}));
vi.mock('../../workspaces.js', () => ({
  completePendingOperation: mocks.completePendingOperation,
  getPendingOperation: (issueId: string) => mocks.getPendingOperation(issueId),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: '/workspace/feature-pan-3110' })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));
vi.mock('../../../services/merge-queue-service.js', () => ({
  setMergeQueueAdvanceHandler: vi.fn(),
  setMergeRun: (issueId: string, patch: Record<string, unknown>) => mocks.setMergeRun(issueId, patch),
  getMergeRun: (issueId: string) => mocks.getMergeRun(issueId),
  clearMergeRun: vi.fn(),
}));

// #4016/#4021/#4036: the forge-facts merge gate is exercised by its own tests
// (pr-facts, merge-gate, merge-queue-advance); here it lets the merge through.
vi.mock('../../../../../lib/cloister/merge-gate.js', () => ({
  evaluateIssueMergeGate: mocks.evaluateIssueMergeGate,
}));

vi.mock('../../../../../lib/cloister/factory-proof-load.js', () => ({
  acceptanceMergeRefusal: (...args: unknown[]) => mocks.acceptanceMergeRefusal(...args),
}));

vi.mock('../../specialists.js', () => ({ _serverManagedMerges: new Set<string>() }));
// PAN-5780: the push check itself runs against real repositories in merge-agent-push.test.ts.
vi.mock('../merge-agent-push.js', () => ({ agentPushRefusal: mocks.agentPushRefusal }));

import { triggerMerge } from '../merge-ops.js';
import { WORKSPACE_REMEDY } from '../merge-target.js';
import { issueProjectConfig } from '../../../../../lib/issue-project-path.js';

function pullRequestState(overrides: Partial<GitHubPullRequestState> = {}): GitHubPullRequestState {
  return {
    owner: 'eltmon', repo: 'overdeck', number: 3102, url: PR_URL, state: 'OPEN', merged: false,
    mergeable: true, mergeableState: 'behind', draft: false, headSha: HEAD_SHA, baseBranch: 'main',
    checksPending: false, checksFailed: false, ...overrides,
  };
}

describe('triggerMerge server rebase escalation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.existsSync.mockReturnValue(true);
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', url: PR_URL } });
    mocks.getPullRequestState.mockResolvedValue(pullRequestState());
    mocks.rebaseFeatureBranch.mockReturnValue(Effect.succeed({ success: true, newHead: HEAD_SHA }));
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.messageAgent.mockResolvedValue({ delivered: true });
    mocks.agentPushRefusal.mockResolvedValue(null);
    mocks.sessionExists.mockReturnValue(Effect.succeed(false));
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
    // PAN-5776: a manual merge starts only where the workspace HEAD and the
    // pushed branch are both the PR head.
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('git rev-parse HEAD') || command.includes('git rev-parse origin/') ? `${HEAD_SHA}\n` : '',
      stderr: '',
    }));
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      if (file === 'git' && args[0] === 'merge-base') throw new Error('branch is behind');
      return { stdout: '', stderr: '' };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses before claiming the merge slot when the forge-facts merge gate says no (#4021/#4036)', async () => {
    mocks.evaluateIssueMergeGate.mockResolvedValue({
      ready: false,
      reason: `no CI test job reported on PR HEAD ${HEAD_SHA} (verification.tests: ci)`,
      facts: { headBranch: 'feature/pan-3110' },
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual({
      success: false,
      statusCode: 400,
      error: `Cannot merge: no CI test job reported on PR HEAD ${HEAD_SHA} (verification.tests: ci)`,
      state: 'ready',
      // PAN-4540: a gate refusal ran no merge, so auto-merge records it as blocked.
      refused: true,
    });
    expect(mocks.setMergeRun).not.toHaveBeenCalled();
    expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // PAN-5774: only the auto-merge executor retries, so a manual merge's
  // retryable stop ends `failed`, never `queued` with nothing to retry it.
  it('fails a manual merge whose local workspace is missing', async () => {
    mocks.existsSync.mockReturnValue(false);

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual({
      success: false,
      statusCode: 500,
      error: 'Workspace does not exist',
      retryable: true,
    });
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', {
      phase: 'failed',
      notes: 'Workspace does not exist',
    });
    expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
  });

  it('fails a polyrepo merge whose workspace is missing, which nothing retries', async () => {
    vi.mocked(issueProjectConfig).mockReturnValueOnce({ workspace: { type: 'polyrepo' }, quality_gates: {} } as never);
    mocks.existsSync.mockReturnValue(false);

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual({ success: false, statusCode: 400, error: 'Workspace does not exist' });
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'failed', notes: 'Workspace does not exist' });
  });

  it('queues a retry when an automatic merge finds the local workspace missing', async () => {
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.existsSync.mockReturnValue(false);

    const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

    expect(result).toEqual(expect.objectContaining({ success: false, error: 'Workspace does not exist', retryable: true }));
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', {
      phase: 'queued',
      notes: 'Workspace does not exist',
    });
  });

  it('uses the server-side rebase for a behind branch without engaging the stopped agent', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await triggerMerge('PAN-3110');
      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      // PAN-5776: the server rebases the reviewed PR head in its own worktree.
      expect(mocks.rebaseFeatureBranch).toHaveBeenCalledWith('/workspace/feature-pan-3110', 'feature/pan-3110', 'main', 'PAN-3110', { expectedHead: HEAD_SHA, gitEnvFor: expect.any(Function) });
      expect(mocks.messageAgent).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Could not determine whether feature/pan-3110 contains origin/main'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // PAN-5773 review: green CI on the pre-rebase head says nothing about the
  // rebase. The CI check that may skip local verification reads the rebase.
  it('reads CI on the rebased commit, never the pre-rebase PR head, after a manual server rebase', async () => {
    const REBASED = 'c'.repeat(40);
    mocks.rebaseFeatureBranch.mockReturnValue(Effect.succeed({ success: true, newHead: REBASED }));
    const rebased = () => mocks.rebaseFeatureBranch.mock.calls.length > 0;
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('git rev-parse HEAD') ? `${rebased() ? REBASED : HEAD_SHA}\n` : command.includes('git rev-parse origin/') ? `${HEAD_SHA}\n` : '',
      stderr: '',
    }));
    mocks.getPullRequestState.mockImplementation(async () => pullRequestState(mocks.rebaseFeatureBranch.mock.calls.length > 0 ? { headSha: REBASED } : {}));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await triggerMerge('PAN-3110');

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.getCiCheckRunsState).toHaveBeenCalledWith('eltmon', 'overdeck', REBASED);
      expect(mocks.getCiCheckRunsState).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), HEAD_SHA);
      expect(mocks.reportCommitStatus).toHaveBeenCalledWith('eltmon', 'overdeck', REBASED, 'success', 'overdeck/review', 'Review passed');
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: REBASED }));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // #4066 review: a manual merge of an up-to-date branch lands the branch as
  // it is, so it must still be the head the merge gate passed.
  it('refuses a manual merge when the up-to-date branch moved after the merge gate passed', async () => {
    const PUSHED = 'd'.repeat(40);
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      if (file === 'git' && args[0] === 'rev-parse') return { stdout: `${PUSHED}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
    expect(result.error).toContain(`the PR head moved to ${PUSHED.slice(0, 12)}`);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('journals a refusal with the head that was refused, not the one the gate had approved before the server pushed (PAN-7580)', async () => {
    const REBASED = 'c'.repeat(40);
    const rebased = () => mocks.rebaseFeatureBranch.mock.calls.length > 0;
    mocks.rebaseFeatureBranch.mockReturnValue(Effect.succeed({ success: true, newHead: REBASED }));
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('git rev-parse HEAD') ? `${rebased() ? REBASED : HEAD_SHA}\n` : command.includes('git rev-parse origin/') ? `${HEAD_SHA}\n` : '',
      stderr: '',
    }));
    mocks.getPullRequestState.mockImplementation(async () => pullRequestState(rebased() ? { headSha: REBASED } : {}));
    mocks.mergeReviewArtifact.mockRejectedValueOnce(new Error('GitHub PR #3102 is still marked as draft'));
    const workspace = vi.spyOn(await import('../../../../../lib/overdeck/issue-projects.js'), 'getIssueWorkspacePath').mockReturnValue('/workspace/feature-pan-3110');
    const journal = vi.spyOn(await import('../../../../../lib/cloister/pipeline-journal.js'), 'appendPipelineEntry').mockImplementation((_path, entry) => ({ at: '', ...entry }));
    try {
      await triggerMerge('PAN-3110');
      expect(journal.mock.calls.map(([, entry]) => entry).filter(({ type }) => type === 'merge.failed').map(({ data }) => data?.['head'])).toEqual(['cccccccc']);
    } finally {
      workspace.mockRestore();
      journal.mockRestore();
    }
  });

  it('pins a manual up-to-date merge to the head the merge gate passed', async () => {
    mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
    mocks.execFile.mockImplementation(async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
      if (file === 'git' && args[0] === 'rev-parse') return { stdout: `${HEAD_SHA}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
  });

  it('engages the work agent after a server-side conflict', async () => {
    mocks.rebaseFeatureBranch.mockReturnValue(Effect.fail({
      message: 'conflict',
      conflictedFiles: ['src/conflict.ts'],
    }));

    const resultPromise = triggerMerge('PAN-3110');
    await vi.advanceTimersByTimeAsync(5000);
    const result = await resultPromise;

    // PAN-5776: the server rebase is pinned to the reviewed head; a conflict still goes to the agent.
    expect(mocks.rebaseFeatureBranch).toHaveBeenCalledWith(expect.any(String), 'feature/pan-3110', 'main', 'PAN-3110', { expectedHead: HEAD_SHA, gitEnvFor: expect.any(Function) });
    expect(mocks.messageAgent).toHaveBeenCalledWith('agent-pan-3110', expect.stringContaining('MERGE REQUESTED'));
    // PAN-6383: the agent git guard refuses `git rebase` and force pushes, so the request names `pan sync-main` and a plain push.
    const request = String(mocks.messageAgent.mock.calls.find(([agentId]) => agentId === 'agent-pan-3110')?.[1]);
    expect(request).toContain('pan sync-main PAN-3110');
    expect(request).toContain('git merge origin/main');
    expect(request).toContain('git push origin HEAD');
    expect(request).not.toMatch(/git rebase origin|rebase --continue|force-with-lease/);
    expect(result).toEqual(expect.objectContaining({ success: false }));
    expect(result).not.toHaveProperty('retryable');
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', expect.objectContaining({ phase: 'failed' }));
  });

  // PAN-5776: a manual merge pushed the workspace HEAD, so a local commit the
  // PR never had (a `pan sync-main` merge, a commit after the review) merged
  // unreviewed. It now refuses before anything is pushed or sent to the agent.
  describe('a manual merge whose workspace is ahead of the reviewed PR head', () => {
    const AHEAD = 'e'.repeat(40);
    const pushes = () => [
      ...mocks.exec.mock.calls.map(([command]) => command),
      ...mocks.execFile.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`),
    ].filter(command => /git (push|commit)\b/.test(command));

    beforeEach(() => {
      mocks.evaluateIssueMergeGate.mockResolvedValue({ ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL } });
      mocks.exec.mockImplementation(async (command) => ({
        stdout: command.includes('git rev-parse HEAD') ? `${AHEAD}\n`
          : command.includes('git rev-parse origin/') ? `${HEAD_SHA}\n`
            // The `.planning/` strip pushes the workspace HEAD on every manual path.
            : command.includes('git ls-files -- .planning/') ? '.planning/STATE.md\n' : '',
        stderr: '',
      }));
    });

    it.each([
      { path: 'the server rebase', mergeableState: 'behind' as const },
      { path: 'the clean-direct merge and its .planning/ strip', mergeableState: 'clean' as const },
    ])('refuses on $path, pushes nothing, engages no agent and ends the run failed', async ({ mergeableState }) => {
      mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeableState }));

      const result = await triggerMerge('PAN-3110');

      const error = `Cannot merge: the workspace HEAD ${AHEAD.slice(0, 12)} is not the PR head ${HEAD_SHA.slice(0, 12)}, `
        + `so the merge would push or verify commits nobody reviewed. ${WORKSPACE_REMEDY}`;
      expect(result).toEqual({ success: false, statusCode: 409, error });
      expect(pushes()).toEqual([]);
      expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
      expect(mocks.messageAgent).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'failed', notes: error });
      expect(mocks.completePendingOperation).toHaveBeenCalledWith('PAN-3110', error);
    });

    it('rebases and merges as before once the workspace is back at the PR head', async () => {
      mocks.exec.mockImplementation(async (command) => ({
        stdout: command.includes('git rev-parse HEAD') || command.includes('git rev-parse origin/') ? `${HEAD_SHA}\n` : '',
        stderr: '',
      }));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await triggerMerge('PAN-3110');

        expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
        expect(mocks.rebaseFeatureBranch).toHaveBeenCalledWith('/workspace/feature-pan-3110', 'feature/pan-3110', 'main', 'PAN-3110', { expectedHead: HEAD_SHA, gitEnvFor: expect.any(Function) });
        expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
      } finally {
        warnSpy.mockRestore();
      }
    });

    // The agent's push is merged as it is, so a workspace that moved off the
    // reviewed head after the start check never reaches the agent.
    it('engages no agent when the workspace moved off the reviewed head during the server rebase', async () => {
      const MOVED = 'f'.repeat(40);
      mocks.rebaseFeatureBranch.mockReturnValue(Effect.fail(new Error(`the worktree moved to ${MOVED.slice(0, 12)} during the rebase; nothing was pushed`)));
      mocks.exec.mockImplementation(async (command) => ({
        stdout: command.includes('git rev-parse HEAD') ? `${mocks.rebaseFeatureBranch.mock.calls.length > 0 ? MOVED : HEAD_SHA}\n`
          : command.includes('git rev-parse origin/') ? `${HEAD_SHA}\n` : '',
        stderr: '',
      }));

      const result = await triggerMerge('PAN-3110');

      const error = `Cannot merge: the workspace HEAD moved to ${MOVED.slice(0, 12)} from the reviewed PR head ${HEAD_SHA.slice(0, 12)} `
        + `during the merge, so the work agent would push commits nobody reviewed. ${WORKSPACE_REMEDY}`;
      expect(result).toEqual({ success: false, statusCode: 500, error });
      expect(mocks.messageAgent).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(pushes()).toEqual([]);
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'failed', notes: error });
    });

    it('refuses, pushing nothing, when the pushed branch cannot be fetched', async () => {
      mocks.exec.mockImplementation(async (command) => {
        if (command === 'git fetch origin feature/pan-3110') throw Object.assign(new Error('network down'), { stdout: '', stderr: '' });
        return { stdout: command.includes('git rev-parse') ? `${HEAD_SHA}\n` : '', stderr: '' };
      });

      const result = await triggerMerge('PAN-3110');

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, error: expect.stringContaining('could not read the pushed branch feature/pan-3110') }));
      expect(pushes()).toEqual([]);
      expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
      expect(mocks.messageAgent).not.toHaveBeenCalled();
    });
  });

  // #4066 review: an automatic merge rebases exactly the approved head, on
  // the server, and merges the commit that rebase produced.
  describe('an automatic merge', () => {
    const REBASED = 'c'.repeat(40);
    const gitHeads = (worktree: string, remote: string) => {
      mocks.evaluateIssueMergeGate.mockResolvedValue({
        ready: true, facts: { headBranch: 'feature/pan-3110', headSha: HEAD_SHA, url: PR_URL },
      });
      mocks.execFile.mockImplementation(async (file, args) => {
        if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
        if (file === 'git' && args[0] === 'merge-base') throw new Error('branch is behind');
        if (file === 'git' && args[0] === 'rev-parse') return { stdout: `${args[1] === 'HEAD' ? worktree : remote}\n`, stderr: '' };
        return { stdout: '', stderr: '' };
      });
    };

    it('rebases the approved head on the server and pins the merge to the rebase', async () => {
      gitHeads(HEAD_SHA, HEAD_SHA);
      mocks.rebaseFeatureBranch.mockReturnValue(Effect.succeed({ success: true, newHead: REBASED }));
      // PAN-5773: the server's rebase push moves the PR head to the rebase.
      mocks.getPullRequestState.mockImplementation(async () => pullRequestState(mocks.rebaseFeatureBranch.mock.calls.length > 0 ? { headSha: REBASED } : {}));

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.rebaseFeatureBranch).toHaveBeenCalledWith(
        expect.any(String), 'feature/pan-3110', 'main', 'PAN-3110', { expectedHead: HEAD_SHA, gitEnvFor: expect.any(Function) },
      );
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: REBASED }));
      // PAN-5773 review: CI is read on the rebase, never the approved pre-rebase head.
      expect(mocks.getCiCheckRunsState).toHaveBeenCalledWith('eltmon', 'overdeck', REBASED);
      expect(mocks.getCiCheckRunsState).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), HEAD_SHA);
      // PAN-5153: a covered repository gets the review and test statuses as before.
      expect(mocks.appCoversRepo).toHaveBeenCalledWith('eltmon', 'overdeck');
      expect(mocks.reportCommitStatus).toHaveBeenCalledWith('eltmon', 'overdeck', REBASED, 'success', 'overdeck/review', 'Review passed');
      expect(mocks.reportCommitStatus).toHaveBeenCalledWith('eltmon', 'overdeck', REBASED, 'success', 'overdeck/test', 'Merge path: CI green');
    });

    // PAN-6514 (D-1): evidence is judged at the approved head, never at the server's rebase.
    it('re-checks acceptance evidence at the approved head and stops a refused merge before the forge merge', async () => {
      gitHeads(HEAD_SHA, HEAD_SHA);
      mocks.rebaseFeatureBranch.mockReturnValue(Effect.succeed({ success: true, newHead: REBASED }));
      mocks.getPullRequestState.mockImplementation(async () => pullRequestState(mocks.rebaseFeatureBranch.mock.calls.length > 0 ? { headSha: REBASED } : {}));
      const refusal = `Cannot merge: acceptance evidence is unsatisfied at ${HEAD_SHA.slice(0, 12)}: item-1/item-1.ac1 stale (other-head)`;
      mocks.acceptanceMergeRefusal.mockResolvedValueOnce(refusal);

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, refused: true, error: refusal }));
      expect(mocks.acceptanceMergeRefusal).toHaveBeenCalledWith('PAN-3110', [{ repoKey: null, sha: HEAD_SHA }], { strike: false });
      expect(mocks.acceptanceMergeRefusal).not.toHaveBeenCalledWith('PAN-3110', [{ repoKey: null, sha: REBASED }], expect.anything());
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('never verifies or pins a push that lands after the start check on an up-to-date branch (#4066 review, R3-1)', async () => {
      // The approved head already contains main, so `merge-base` succeeds. The
      // start check reads the PR branch at the approved head; the agent then
      // pushes X, a child of it, and every later read of the branch sees X.
      const PUSHED = 'd'.repeat(40);
      gitHeads(HEAD_SHA, HEAD_SHA);
      let remoteReads = 0;
      mocks.execFile.mockImplementation(async (file, args) => {
        if (file === 'gh' && args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify([{ url: PR_URL, state: 'OPEN', isCrossRepository: false }]), stderr: '' };
        if (file === 'git' && args[0] === 'merge-base') return { stdout: '', stderr: '' };
        if (file === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${HEAD_SHA}\n`, stderr: '' };
        if (file === 'git' && args[0] === 'rev-parse') {
          remoteReads += 1;
          return { stdout: `${remoteReads === 1 ? HEAD_SHA : PUSHED}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      });
      mocks.rebaseFeatureBranch.mockReturnValue(Effect.succeed({ success: true, skipped: true, newHead: HEAD_SHA }));

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: PUSHED }));
      expect(mocks.reportCommitStatus).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), PUSHED, expect.anything(), expect.anything(), expect.anything());
      expect(mocks.rebaseFeatureBranch).toHaveBeenCalledWith(
        expect.any(String), 'feature/pan-3110', 'main', 'PAN-3110', { expectedHead: HEAD_SHA, gitEnvFor: expect.any(Function) },
      );
      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: HEAD_SHA }));
    });

    it('refuses to start when a push landed on the PR branch after the approval', async () => {
      gitHeads(HEAD_SHA, 'e'.repeat(40));

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
      expect(result.error).toContain('the PR branch is at');
      expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('retries, never fails for good, when the start check cannot read git (#4066 review, F1)', async () => {
      gitHeads(HEAD_SHA, HEAD_SHA);
      const heads = mocks.execFile.getMockImplementation()!;
      mocks.execFile.mockImplementation(async (file, args, options) => {
        if (file === 'git' && args[0] === 'fetch') throw new Error('Could not resolve host: github.com');
        return heads(file, args, options);
      });

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      // PAN-7580: `deferred` costs none of the row's three retries, which would be over after three minutes.
      expect(result).toEqual(expect.objectContaining({ success: false, deferred: true, retryAfterMs: 5 * 60_000 }));
      expect(result).not.toHaveProperty('retryable');
      expect(result.error).toContain('Could not resolve host');
      // PAN-5774: the executor retries it, so the run waits `queued`.
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'queued', notes: result.error });
      expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('refuses to start when the worktree holds a commit past the approved head', async () => {
      gitHeads('f'.repeat(40), HEAD_SHA);

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
      expect(result.error).toContain('worktree HEAD');
      expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
    });

    it('never hands a failed rebase to the work agent, whose push would merge unreviewed', async () => {
      gitHeads(HEAD_SHA, HEAD_SHA);
      mocks.rebaseFeatureBranch.mockReturnValue(Effect.fail({ message: 'conflict', conflictedFiles: ['src/conflict.ts'] }));

      const result = await triggerMerge('PAN-3110', { kind: 'normal', expectedHeadSha: HEAD_SHA });

      expect(mocks.messageAgent).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ success: false }));
      expect(result).not.toHaveProperty('retryable');
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });
  });

  it('fails a manual merge when the agent stops after a non-conflict failure (PAN-5774)', async () => {
    mocks.rebaseFeatureBranch.mockReturnValue(Effect.fail(new Error('git fetch failed')));

    const resultPromise = triggerMerge('PAN-3110');
    await vi.advanceTimersByTimeAsync(5000);
    const result = await resultPromise;

    expect(result).toEqual(expect.objectContaining({ success: false, retryable: true }));
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', expect.objectContaining({
      phase: 'failed',
      notes: expect.stringContaining('stopped before completing the rebase'),
    }));
  });

  it('fails a manual merge when a non-conflict rebase times out with the agent still running (PAN-5774)', async () => {
    mocks.rebaseFeatureBranch.mockReturnValue(Effect.fail(new Error('git fetch failed')));
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

    const resultPromise = triggerMerge('PAN-3110');
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    const result = await resultPromise;

    expect(result).toEqual(expect.objectContaining({ success: false, retryable: true }));
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', expect.objectContaining({
      phase: 'failed',
      notes: expect.stringContaining('did not push the rebased branch within 30 minutes'),
    }));
  });

  it('keeps failing CI as a non-retryable content failure', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ checksFailed: true }));

    const result = await triggerMerge('PAN-3110');

    // PAN-4540: no merge ran, so auto-merge blocks the row and re-arms it once CI is green.
    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, refused: true }));
    expect(result).not.toHaveProperty('retryable');
    expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-3110', expect.objectContaining({ phase: 'failed' }));
  });

  it('defers, never fails, a merge call while a merge of the same issue is already running (PAN-4540)', async () => {
    mocks.getMergeRun.mockReturnValueOnce({ phase: 'merging' });
    mocks.getPendingOperation.mockReturnValueOnce({ type: 'merge', status: 'running' });

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, outcome: 'merging', deferred: true }));
    expect(mocks.evaluateIssueMergeGate).not.toHaveBeenCalled();
  });

  it('refuses a CONFLICTING PR before any merge command, as a refusal (PAN-4540)', async () => {
    mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeable: false, mergeableState: 'dirty' }));

    const result = await triggerMerge('PAN-3110');

    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, refused: true }));
    expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
  });

  // PAN-5780: what reaches the work agent, and what the merge lands of its push.
  describe('a manual merge that hands its rebase to the work agent', () => {
    const PUSHED = '9'.repeat(40);
    let pushed = false;
    /** The agent pushes from this clone, so the ref moves here at once; or from another one, which only a fetch shows. */
    let pushesFromHere = true;
    const branchFetches = () => mocks.exec.mock.calls.filter(([command]) => command === 'git fetch origin feature/pan-3110').length;
    const commands = () => [
      ...mocks.exec.mock.calls.map(([command]) => command),
      ...mocks.execFile.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`),
    ];
    const pushes = () => commands().filter(command => /git (push|commit)\b/.test(command));

    beforeEach(() => {
      pushed = false;
      pushesFromHere = true;
      mocks.rebaseFeatureBranch.mockReturnValue(Effect.fail({ message: 'conflict', conflictedFiles: ['src/conflict.ts'] }));
      mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });
      // The agent pushes its resolution by the wait's first poll.
      mocks.exec.mockImplementation(async (command) => {
        const asked = mocks.messageAgent.mock.calls.length > 0;
        if (asked && command === (pushesFromHere ? 'git rev-parse origin/feature/pan-3110' : 'git fetch origin feature/pan-3110')) pushed = true;
        return { stdout: /git rev-parse (HEAD|origin\/)/.test(command) ? `${pushed ? PUSHED : HEAD_SHA}\n` : '', stderr: '' };
      });
      mocks.getPullRequestState.mockImplementation(async () => pullRequestState(pushed ? { headSha: PUSHED } : {}));
    });

    it('merges a clean conflict resolution, pinned to the push', async () => {
      const resultPromise = triggerMerge('PAN-3110');
      await vi.advanceTimersByTimeAsync(5000);
      const result = await resultPromise;

      expect(mocks.agentPushRefusal).toHaveBeenCalledWith(expect.any(Function), { reviewedHead: HEAD_SHA, newHead: PUSHED, targetBranch: 'main' });
      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: PUSHED }));
    });

    it('asks the remote once a minute for a push made in another clone (PAN-7396)', async () => {
      pushesFromHere = false;
      const resultPromise = triggerMerge('PAN-3110');
      await vi.advanceTimersByTimeAsync(5000);
      const before = branchFetches();
      await vi.advanceTimersByTimeAsync(50_000);
      expect(branchFetches()).toBe(before);
      await vi.advanceTimersByTimeAsync(5000);

      expect(await resultPromise).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    });

    it('sees a push made in another clone just before the agent stopped (PAN-7396)', async () => {
      pushesFromHere = false;
      const resultPromise = triggerMerge('PAN-3110');
      await vi.advanceTimersByTimeAsync(4000);
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'session-missing' });
      await vi.advanceTimersByTimeAsync(1000);

      expect(await resultPromise).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    });

    it('refuses a push that is more than the reviewed head rebased: no stamp, no merge, the run fails', async () => {
      const refusal = `Cannot merge: the work agent's push ${PUSHED.slice(0, 12)} is not only the reviewed PR head ${HEAD_SHA.slice(0, 12)} rebased onto main: it has 2 commit(s) where the review had 1`;
      mocks.agentPushRefusal.mockResolvedValue(refusal);

      const resultPromise = triggerMerge('PAN-3110');
      await vi.advanceTimersByTimeAsync(5000);
      const result = await resultPromise;

      expect(result).toEqual({ success: false, statusCode: 500, error: refusal });
      expect(mocks.reportCommitStatus).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-3110', { phase: 'failed', notes: refusal });
      expect(mocks.completePendingOperation).toHaveBeenCalledWith('PAN-3110', refusal);
    });

    it('reads the working tree before the rebase pushes, and refuses a dirty one without rebasing', async () => {
      const base = mocks.exec.getMockImplementation()!;
      mocks.exec.mockImplementation(async (command, options) => (
        command === 'git status --porcelain' ? { stdout: ' M src/local.ts\n', stderr: '' } : base(command, options)
      ));

      const result = await triggerMerge('PAN-3110');

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, error: expect.stringContaining('the workspace has uncommitted changes (src/local.ts)') }));
      expect(mocks.rebaseFeatureBranch).not.toHaveBeenCalled();
      expect(mocks.messageAgent).not.toHaveBeenCalled();
      expect(pushes()).toEqual([]);
    });

    it('refuses to strip .planning/ from a workspace with staged changes, which the strip commit would take', async () => {
      mocks.getPullRequestState.mockResolvedValue(pullRequestState({ mergeableState: 'clean' }));
      const base = mocks.exec.getMockImplementation()!;
      mocks.exec.mockImplementation(async (command, options) => (
        command === 'git status --porcelain' ? { stdout: 'M  src/staged.ts\n', stderr: '' }
          : command.includes('git ls-files -- .planning/') ? { stdout: '.planning/STATE.md\n', stderr: '' }
            : base(command, options)
      ));

      const result = await triggerMerge('PAN-3110');

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, error: expect.stringContaining('uncommitted changes (src/staged.ts)') }));
      expect(pushes()).toEqual([]);
      expect(commands().filter(command => command.includes('git rm'))).toEqual([]);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });
  });
});

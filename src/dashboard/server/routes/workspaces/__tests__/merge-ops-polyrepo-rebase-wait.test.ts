/**
 * PAN-5652: the polyrepo rebase wait asks the liveness oracle whether the work
 * agent is still there. It used tmux `has-session`, which is false for every
 * Herdr agent, so the wait gave up after its first 5-second poll while the
 * agent was alive and rebasing.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  completePendingOperation: vi.fn(),
  discoverArtifact: vi.fn(),
  exec: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  findMergedArtifact: vi.fn(),
  mergeReviewArtifact: vi.fn(),
  readMergeReadiness: vi.fn(),
  cancelAutoMerge: vi.fn(),
  mergeSet: null as any,
  postMergeLifecycle: vi.fn(),
  setMergeRun: vi.fn(),
  upsertMergeSet: vi.fn(),
  isAlive: vi.fn(),
  prepareWorkAgentForRebase: vi.fn(),
  tmuxSessionExists: vi.fn(),
  heads: new Map<string, string>(),
  workspaceHeads: new Map<string, string>(),
  polyrepoPushRefusal: vi.fn(),
  reviewedHeadsForMerge: vi.fn(),
}));

// PAN-5782, PAN-5786: the reviewed head of each repo, as the server recorded it for the newest approval.
vi.mock('../../../../../lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: mocks.reviewedHeadsForMerge,
}));

// PAN-5780: the push check itself runs against real repositories in merge-agent-push.test.ts.
vi.mock('../merge-agent-push.js', () => ({ polyrepoPushRefusal: mocks.polyrepoPushRefusal }));

// PAN-3917: config-yaml's defaults import lib/agents/tier-table, which still
// reaches the record plane W3 is deleting. Stub the one constant it needs.
// lib/agents pulls agents/spawn, which imports the removed `state-home`.
vi.mock('../../../../../lib/agents.js', () => ({
  getAgentState: vi.fn(),
  messageAgent: vi.fn(),
  spawnAgent: vi.fn(),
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
      .catch((err: any) => callback(err, err.stdout || '', err.stderr || ''));
  }

  (exec as any)[kCustom] = mocks.exec;
  return {
    exec,
    execFile: vi.fn(),
  };
});

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
}));

vi.mock('../../../../../lib/cloister/merge-agent.js', () => ({
  postMergeLifecycle: mocks.postMergeLifecycle,
  syncMainIntoWorkspace: vi.fn(),
}));

vi.mock('../../../../../lib/overdeck/merge.js', () => ({
  dequeueMerge: vi.fn(() => null),
  enqueueMerge: vi.fn(() => 1),
  getAllActiveQueues: vi.fn(() => []),
  getCurrentMerge: vi.fn(() => null),
  markMergeProcessing: vi.fn(),
}));

vi.mock('../../../../../lib/projects.js', () => ({
  findProjectByTeam: vi.fn(() => ({
    workspace: {
      type: 'polyrepo',
      repos: [
        { name: 'repo-a', path: 'repo-a' },
        { name: 'repo-b', path: 'repo-b' },
      ],
    },
    quality_gates: {},
  })),
  findProjectByPath: vi.fn(() => null),
  listProjectsSync: vi.fn(() => []),
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/project' })),
}));

// PAN-3917: merge readiness is the forge's answer, not a review-status record.
vi.mock('../../../services/derived-issue-state.js', () => ({
  getDerivedIssueState: vi.fn(async (issueId: string) => ({
    issueId,
    state: 'ready',
    pr: { url: 'https://github.com/eltmon/overdeck/pull/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
  })),
}));

vi.mock('../../../../../lib/tmux.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  sessionExists: mocks.tmuxSessionExists,
}));

vi.mock('../../../../../lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/agents/liveness.js')>()),
  isAlive: mocks.isAlive,
}));

// Both repos have an open PR with unmerged commits, so both need the rebase.
vi.mock('../../../../../lib/cloister/merge-completeness.js', () => ({
  assessRepoMergeCompleteness: vi.fn(async () => ({ repoKey: 'repo', state: 'unmerged', reason: 'unmerged' })),
}));

vi.mock('../../workspaces.js', () => ({
  completePendingOperation: mocks.completePendingOperation,
  getPendingOperation: vi.fn(() => null),
  getProjectPath: vi.fn(() => '/project'),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: '/workspace' })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));

vi.mock('../merge-strike.js', () => ({
  activeStrikeMerge: vi.fn(() => false),
  advanceMergeQueue: vi.fn(async () => {}),
  ensureAgentReadyForMerge: vi.fn(),
  prepareWorkAgentForRebase: mocks.prepareWorkAgentForRebase,
  automaticMergeHead: vi.fn(() => null),
  automaticMergePin: vi.fn(() => ({})),
  manualMergeHeadMoved: vi.fn(() => null),
  mergeHeadPin: vi.fn(() => ({})),
  automaticMergeStartRefusal: vi.fn(async () => null),
  busyMergeRefusal: vi.fn(() => null),
  forgeMergeGate: vi.fn(async () => ({ refusal: null, facts: { headBranch: 'feature/pan-1', url: null } })),
  forgeMergeGateRefusal: vi.fn(async () => null),
  mergeTargetRefusal: vi.fn(() => null),
  mergeVerificationOptions: vi.fn(() => ({})),
  normalMergeEligibility: vi.fn(() => null),
  validateStrikeMergeRequest: vi.fn(() => null),
}));

vi.mock('../../specialists.js', () => ({
  _serverManagedMerges: new Set<string>(),
}));

vi.mock('../../../services/merge-queue-service.js', () => ({
  setMergeQueueAdvanceHandler: vi.fn(),
  setMergeRun: (issueId: string, patch: Record<string, unknown>) => mocks.setMergeRun(issueId, patch),
  getMergeRun: () => null,
  clearMergeRun: vi.fn(),
}));

vi.mock('../../../../../lib/merge-set.js', () => ({
  ensureMergeSetForIssue: vi.fn(() => mocks.mergeSet),
  getMergeSet: vi.fn(() => mocks.mergeSet),
  upsertMergeSet: (mergeSet: any) => {
    mocks.mergeSet = mergeSet;
    mocks.upsertMergeSet(mergeSet);
  },
  withRepoArtifactUrl: vi.fn((mergeSet: any, repoKey: string, artifactUrl: string, artifactId?: string) => ({
    ...mergeSet,
    repos: mergeSet.repos.map((repo: any) => (
      repo.repoKey === repoKey ? { ...repo, artifactUrl, artifactId } : repo
    )),
  })),
  withRepoState: vi.fn((mergeSet: any, repoKey: string, patch: Record<string, unknown>) => ({
    ...mergeSet,
    repos: mergeSet.repos.map((repo: any) => (
      repo.repoKey === repoKey ? { ...repo, ...patch } : repo
    )),
  })),
}));

vi.mock('../../../../../lib/forge.js', () => ({
  getForgeAdapter: vi.fn(() => ({
    discoverArtifact: mocks.discoverArtifact,
    findMergedArtifact: mocks.findMergedArtifact,
    mergeReviewArtifact: mocks.mergeReviewArtifact,
    readMergeReadiness: mocks.readMergeReadiness,
    cancelAutoMerge: mocks.cancelAutoMerge,
  })),
}));

import { triggerMerge } from '../merge-ops.js';
import { serverReviewedHeads } from '../../../../../lib/cloister/reviewed-heads.js';

const POLL_MS = 5_000;
const REBASE_TIMEOUT_MS = 30 * 60 * 1000;

function repo(repoKey: string) {
  return {
    repoKey,
    repoPath: `/project/${repoKey}`,
    forge: 'github',
    sourceBranch: 'feature/pan-5652',
    targetBranch: 'main',
    artifactUrl: `https://github.com/org/${repoKey}/pull/1`,
    artifactId: '1',
    repoReview: 'passed',
    repoTests: 'passed',
    rebaseStatus: 'pending',
    repoVerification: 'pending',
    repoMerge: 'pending',
    mergeOrder: repoKey === 'repo-a' ? 0 : 1,
    required: true,
  };
}

function cwdRepo(options: { cwd?: string } | undefined): string {
  return options?.cwd?.endsWith('repo-b') ? 'repo-b' : 'repo-a';
}

/** Resolves once the merge has asked the work agent to rebase and entered the wait. */
function waitEntered(): Promise<void> {
  return new Promise((resolve) => {
    mocks.prepareWorkAgentForRebase.mockImplementation(async () => {
      resolve();
      return { ok: true, detail: 'Work agent is running.' };
    });
  });
}

describe('polyrepo rebase wait on a Herdr-backed work agent (PAN-5652)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.mergeSet = {
      issueId: 'PAN-5652',
      projectKey: 'overdeck',
      projectPath: '/project',
      workspaceType: 'polyrepo',
      status: 'ready',
      createdAt: '2026-11-23T00:00:00Z',
      updatedAt: '2026-11-23T00:00:00Z',
      repos: [repo('repo-a'), repo('repo-b')],
    };
    mocks.heads = new Map([['repo-a', 'old-a'], ['repo-b', 'old-b']]);
    mocks.reviewedHeadsForMerge.mockReturnValue({ heads: { 'repo-a': 'old-a', 'repo-b': 'old-b' } });
    // Herdr host: tmux knows nothing about the agent.
    mocks.tmuxSessionExists.mockReturnValue(Effect.succeed(false));
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true, backendState: 'working' });
    mocks.discoverArtifact.mockResolvedValue(null);
    mocks.findMergedArtifact.mockResolvedValue(null);
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.readMergeReadiness.mockResolvedValue({ state: 'ready' });
    mocks.cancelAutoMerge.mockResolvedValue('not-armed');
    mocks.polyrepoPushRefusal.mockResolvedValue(null);
    mocks.exec.mockImplementation(async (command, options) => {
      // Neither branch contains origin/main yet, so both need the agent's rebase.
      if (command.includes('merge-base --is-ancestor')) throw Object.assign(new Error('not ancestor'), { stdout: '', stderr: '' });
      if (command.includes('rev-parse origin/')) return { stdout: `${mocks.heads.get(cwdRepo(options))}\n`, stderr: '' };
      // PAN-5773: the agent rebases in each repo's workspace and pushes it.
      if (command.includes('rev-parse HEAD')) return { stdout: `${mocks.workspaceHeads.get(cwdRepo(options)) ?? mocks.heads.get(cwdRepo(options))}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    mocks.workspaceHeads = new Map();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps polling a live agent that tmux cannot see, then proceeds once both branches move', async () => {
    const entered = waitEntered();
    let settled = false;
    const result = triggerMerge('PAN-5652').finally(() => { settled = true; });
    await entered;

    await vi.advanceTimersByTimeAsync(POLL_MS * 6);
    expect(settled).toBe(false);
    expect(mocks.isAlive).toHaveBeenCalledWith('agent-pan-5652');

    mocks.heads.set('repo-a', 'new-a');
    mocks.heads.set('repo-b', 'new-b');
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(mocks.mergeSet.repos).toEqual([
      expect.objectContaining({ repoKey: 'repo-a', rebaseStatus: 'passed' }),
      expect.objectContaining({ repoKey: 'repo-b', rebaseStatus: 'passed' }),
    ]);
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-5652', expect.objectContaining({ phase: 'verifying' }));
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-5652', expect.objectContaining({
      notes: expect.stringContaining('stopped before completing polyrepo rebases'),
    }));
    await vi.runAllTimersAsync();
    await result;
    // PAN-5773: each repo merges pinned to the workspace HEAD its gates verified.
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'new-a' }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'new-b' }));
  });

  // PAN-5773: a repo whose workspace is not at its pushed branch would verify
  // code that does not merge. Every repo is checked before any merges.
  it('merges no repo when one workspace HEAD is not its pushed branch', async () => {
    const entered = waitEntered();
    const result = triggerMerge('PAN-5652');
    await entered;

    mocks.heads.set('repo-a', 'new-a');
    mocks.heads.set('repo-b', 'new-b');
    mocks.workspaceHeads.set('repo-b', 'stale-b');
    await vi.advanceTimersByTimeAsync(POLL_MS);

    await expect(result).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining("repo-b's workspace HEAD stale-b is not its pushed branch new-b"),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-5652', expect.objectContaining({ phase: 'verifying' }));
  });

  // CodeRabbit on #5775: a failed fetch must not let a cached tracking ref pass.
  it('merges no repo when a pushed branch cannot be fetched', async () => {
    const entered = waitEntered();
    const result = triggerMerge('PAN-5652');
    await entered;
    const base = mocks.exec.getMockImplementation()!;
    mocks.exec.mockImplementation(async (command, options) => {
      if (command === 'git fetch origin feature/pan-5652' && cwdRepo(options) === 'repo-b') throw Object.assign(new Error('network down'), { stdout: '', stderr: '' });
      return base(command, options);
    });

    mocks.heads.set('repo-a', 'new-a');
    mocks.heads.set('repo-b', 'new-b');
    await vi.advanceTimersByTimeAsync(POLL_MS);

    await expect(result).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining("could not read repo-b's pushed branch (git fetch origin feature/pan-5652 failed: network down)"),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // CodeRabbit on #5775: a workspace HEAD that moves while the gates run is
  // not what the pinned merge lands. Nothing merges.
  it('merges no repo when a workspace HEAD moves while the gates run', async () => {
    const entered = waitEntered();
    const result = triggerMerge('PAN-5652');
    await entered;
    const base = mocks.exec.getMockImplementation()!;
    let repoAHeadReads = 0;
    mocks.exec.mockImplementation(async (command, options) => {
      if (command.includes('rev-parse HEAD') && cwdRepo(options) === 'repo-a' && ++repoAHeadReads > 1) return { stdout: 'moved-a\n', stderr: '' };
      return base(command, options);
    });

    mocks.heads.set('repo-a', 'new-a');
    mocks.heads.set('repo-b', 'new-b');
    await vi.advanceTimersByTimeAsync(POLL_MS);

    await expect(result).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: "Cannot merge: repo-a's workspace HEAD moved to moved-a while its gates ran on new-a; no repo was merged, merge again",
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // PAN-5776: uncommitted changes in any repo could pass its gates on code the merge never lands.
  it('merges no repo, and runs no gate, when a repo has uncommitted changes', async () => {
    const entered = waitEntered();
    const result = triggerMerge('PAN-5652');
    await entered;
    const base = mocks.exec.getMockImplementation()!;
    mocks.exec.mockImplementation(async (command, options) => {
      if (command === 'git status --porcelain' && cwdRepo(options) === 'repo-b') return { stdout: ' M src/b.ts\n', stderr: '' };
      return base(command, options);
    });

    mocks.heads.set('repo-a', 'new-a');
    mocks.heads.set('repo-b', 'new-b');
    await vi.advanceTimersByTimeAsync(POLL_MS);

    await expect(result).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining("Cannot merge: repo-b's workspace has uncommitted changes (src/b.ts)"),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-5652', expect.objectContaining({ phase: 'verifying' }));
  });

  it('waits the full 30 minutes for a live agent and reports the timeout, not a stop', async () => {
    const entered = waitEntered();
    let settled = false;
    const result = triggerMerge('PAN-5652').finally(() => { settled = true; });
    await entered;

    await vi.advanceTimersByTimeAsync(REBASE_TIMEOUT_MS - POLL_MS);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    await expect(result).resolves.toEqual(expect.objectContaining({
      success: false,
      error: 'Work agent did not push rebased branches for repo-a, repo-b within 30 minutes',
    }));
  });

  it('keeps waiting while the liveness probe is indeterminate', async () => {
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
    const entered = waitEntered();
    let settled = false;
    const result = triggerMerge('PAN-5652').finally(() => { settled = true; });
    await entered;

    await vi.advanceTimersByTimeAsync(POLL_MS * 6);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(REBASE_TIMEOUT_MS);
    await expect(result).resolves.toEqual(expect.objectContaining({
      error: expect.stringContaining('within 30 minutes'),
    }));
  });

  it('stops waiting and says so once the agent is confirmed gone', async () => {
    const entered = waitEntered();
    const result = triggerMerge('PAN-5652');
    await entered;

    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
    await vi.advanceTimersByTimeAsync(POLL_MS);

    await expect(result).resolves.toEqual(expect.objectContaining({
      success: false,
      error: 'Work agent agent-pan-5652 stopped before completing polyrepo rebases for repo-a, repo-b',
    }));
  });

  // PAN-5780: the agent rebases each repo's workspace and pushes it, so an
  // unpushed local commit would go along. Every repo is checked first.
  it('refuses a repo whose workspace is ahead of its pushed branch, with no agent message and no push', async () => {
    mocks.workspaceHeads.set('repo-b', 'ahead-b');

    const result = await triggerMerge('PAN-5652');

    const error = expect.stringContaining("repo-b: Cannot merge: repo-b's workspace HEAD ahead-b is not its reviewed head old-b");
    expect(result).toEqual({ success: false, statusCode: 409, error });
    expect(mocks.prepareWorkAgentForRebase).not.toHaveBeenCalled();
    expect(mocks.exec.mock.calls.map(([command]) => command).filter(command => /git (push|commit|rebase)\b/.test(command))).toEqual([]);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5652', { phase: 'failed', notes: error });
  });

  it('checks every merge head against its reviewed head and merges nothing when one is refused', async () => {
    const refusal = "Cannot merge: repo-b: the work agent's push new-b is not only the reviewed PR head old-b rebased onto main: it has 2 commit(s) where the review had 1";
    mocks.polyrepoPushRefusal.mockResolvedValue({ repoKeys: ['repo-b'], refusal });
    const entered = waitEntered();
    const result = triggerMerge('PAN-5652');
    await entered;

    mocks.heads.set('repo-a', 'new-a');
    mocks.heads.set('repo-b', 'new-b');
    await vi.advanceTimersByTimeAsync(POLL_MS);

    await expect(result).resolves.toEqual({ success: false, statusCode: 409, error: refusal });
    expect(mocks.polyrepoPushRefusal).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ repoKey: 'repo-a' }), expect.objectContaining({ repoKey: 'repo-b' })]),
      new Map([['repo-a', 'old-a'], ['repo-b', 'old-b']]),
      new Map([['repo-a', 'new-a'], ['repo-b', 'new-b']]),
      expect.any(Function),
    );
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-5652', expect.objectContaining({ phase: 'verifying' }));
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5652', { phase: 'failed', notes: refusal });
  });

  // Review of #5781: the check must read the heads that merge, not the first push the wait saw.
  describe('a push the wait did not see', () => {
    const refuseHead = (head: string) => mocks.polyrepoPushRefusal.mockImplementation(async (_repos: unknown, _reviewed: unknown, merging: Map<string, string>) => (
      merging.get('repo-a') === head ? { repoKeys: ['repo-a'], refusal: `Cannot merge: repo-a at ${head} is not its reviewed head rebased` } : null
    ));

    it('refuses a repo the agent pushed again after the wait recorded its first push', async () => {
      refuseHead('second-a');
      const entered = waitEntered();
      const result = triggerMerge('PAN-5652');
      await entered;

      mocks.heads.set('repo-a', 'new-a');
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(mocks.mergeSet.repos).toEqual(expect.arrayContaining([expect.objectContaining({ repoKey: 'repo-a', rebaseStatus: 'passed' })]));
      mocks.heads.set('repo-a', 'second-a');
      mocks.heads.set('repo-b', 'new-b');
      await vi.advanceTimersByTimeAsync(POLL_MS);

      await expect(result).resolves.toEqual(expect.objectContaining({ success: false, statusCode: 409, error: 'Cannot merge: repo-a at second-a is not its reviewed head rebased' }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('refuses an already-rebased repo the agent pushed during the wait', async () => {
      refuseHead('moved-a');
      const base = mocks.exec.getMockImplementation()!;
      mocks.exec.mockImplementation(async (command, options) => (
        command.includes('merge-base --is-ancestor') && cwdRepo(options) === 'repo-a' ? { stdout: '', stderr: '' } : base(command, options)
      ));
      const entered = waitEntered();
      const result = triggerMerge('PAN-5652');
      await entered;

      mocks.heads.set('repo-a', 'moved-a');
      mocks.heads.set('repo-b', 'new-b');
      await vi.advanceTimersByTimeAsync(POLL_MS);

      await expect(result).resolves.toEqual(expect.objectContaining({ success: false, statusCode: 409, error: 'Cannot merge: repo-a at moved-a is not its reviewed head rebased' }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });
  });
  // PAN-5782: every repo merges only the head its review approval recorded, never "the pushed branch".
  describe('recorded reviewed heads', () => {
    const pushesOrMerges = () => mocks.exec.mock.calls.map(([command]) => command).filter(command => /git (push|commit|rebase)\b/.test(command));

    it('refuses an approval that recorded no reviewed heads, before any agent message or push', async () => {
      const runId = 'agent-pan-5652-review-0123abcd';
      mocks.reviewedHeadsForMerge.mockImplementation(async (issueId: string) => serverReviewedHeads([
        { id: 1, issueId, runId, kind: 'dispatched', mode: 'quick', anchor: null, verdict: null, unproven: null, source: 'review-dispatch', recordedAt: 1 },
        { id: 2, issueId, runId, kind: 'verdict', mode: null, anchor: null, verdict: 'APPROVED', unproven: 'the workspace moved since the review read it', source: 'verdict-route', recordedAt: 2 },
      ], issueId));

      const result = await triggerMerge('PAN-5652');

      expect(result).toEqual({
        success: false,
        statusCode: 409,
        error: expect.stringContaining('the newest review approval recorded no reviewed heads: the workspace moved since the review read it. Re-request review (`pan review request PAN-5652`)'),
      });
      expect(mocks.reviewedHeadsForMerge).toHaveBeenCalledWith('PAN-5652');
      expect(mocks.prepareWorkAgentForRebase).not.toHaveBeenCalled();
      expect(pushesOrMerges()).toEqual([]);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('refuses a repo the gate does not judge whose pushed branch moved after the approval', async () => {
      // repo-b's workspace and pushed branch agree, so the old pushed-branch check passed this.
      mocks.heads.set('repo-b', 'moved-b');

      const result = await triggerMerge('PAN-5652');

      expect(result).toEqual({
        success: false,
        statusCode: 409,
        error: expect.stringContaining("repo-b: Cannot merge: repo-b's pushed branch is at moved-b, not its reviewed head old-b"),
      });
      expect((result as { error: string }).error).toContain('need a new review: push them and re-request review (`pan review request PAN-5652`)');
      expect(mocks.prepareWorkAgentForRebase).not.toHaveBeenCalled();
      expect(pushesOrMerges()).toEqual([]);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('merges every repo, pinned, when each is at its recorded reviewed head', async () => {
      const base = mocks.exec.getMockImplementation()!;
      // Both branches already contain main, so no agent rebase is needed.
      mocks.exec.mockImplementation(async (command, options) => (
        command.includes('merge-base --is-ancestor') ? { stdout: '', stderr: '' } : base(command, options)
      ));

      const result = await triggerMerge('PAN-5652');

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.polyrepoPushRefusal).toHaveBeenCalledWith(
        expect.any(Array),
        new Map([['repo-a', 'old-a'], ['repo-b', 'old-b']]),
        new Map([['repo-a', 'old-a'], ['repo-b', 'old-b']]),
        expect.any(Function),
      );
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-a' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-b' }));
    });
  });

  // PAN-5826: glab armed a GitLab auto-merge on a member whose pipeline still
  // ran, the run then failed on a later member, and the armed one landed alone.
  describe('GitLab auto-merge (PAN-5826)', () => {
    function branchesContainMain(): void {
      const base = mocks.exec.getMockImplementation()!;
      mocks.exec.mockImplementation(async (command, options) => (
        command.includes('merge-base --is-ancestor') ? { stdout: '', stderr: '' } : base(command, options)
      ));
    }
    const repoOf = (input: { cwd?: string }) => (input.cwd?.endsWith('repo-b') ? 'repo-b' : 'repo-a');

    it('merges no member while one member pipeline still runs, and leaves none armed', async () => {
      branchesContainMain();
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        repoOf(input) === 'repo-b' ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
      ));

      const result = triggerMerge('PAN-5652');
      await vi.advanceTimersByTimeAsync(16 * 60 * 1000);

      await expect(result).resolves.toEqual(expect.objectContaining({
        success: false,
        error: 'Cannot merge: after 15 minutes, repo-b pipeline is running; no repo was merged (merged: none; not merged: repo-a, repo-b)',
      }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.cancelAutoMerge.mock.calls.map(([input]) => repoOf(input))).toEqual(['repo-a', 'repo-b']);
    });

    it('cancels auto-merge on members that did not merge, never on one that landed, and reports both', async () => {
      branchesContainMain();
      mocks.mergeReviewArtifact.mockImplementation(async (input: { cwd?: string }) => {
        if (repoOf(input) === 'repo-b') throw new Error('405 Method Not Allowed');
      });
      mocks.cancelAutoMerge.mockResolvedValue('cancelled');

      const result = await triggerMerge('PAN-5652');

      expect(result).toEqual(expect.objectContaining({
        success: false,
        error: 'Polyrepo merge failed for: repo-b (405 Method Not Allowed). merged: repo-a; not merged: repo-b; auto-merge cancelled on: repo-b',
      }));
      expect(mocks.cancelAutoMerge.mock.calls.map(([input]) => repoOf(input))).toEqual(['repo-b']);
    });

    it('cancels auto-merge on a member never attempted after the first member fails', async () => {
      branchesContainMain();
      mocks.mergeReviewArtifact.mockRejectedValue(new Error('405 Method Not Allowed'));

      const result = await triggerMerge('PAN-5652');

      expect(mocks.mergeReviewArtifact).toHaveBeenCalledTimes(1);
      expect(mocks.cancelAutoMerge.mock.calls.map(([input]) => repoOf(input))).toEqual(['repo-a', 'repo-b']);
      expect((result as { error: string }).error).toContain('merged: none; not merged: repo-a, repo-b');
    });
  });
});

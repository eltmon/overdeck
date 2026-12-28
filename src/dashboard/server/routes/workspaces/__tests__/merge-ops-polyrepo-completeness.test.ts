import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  completePendingOperation: vi.fn(),
  discoverArtifact: vi.fn(),
  exec: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  findMergedArtifact: vi.fn(),
  mergeReviewArtifact: vi.fn(),
  mergeSet: null as any,
  /** The repos the review approved; null approves exactly the merge set's repos. */
  reviewedHeads: null as Record<string, string> | null,
  /** Answers for successive reads, used before `reviewedHeads`. */
  reviewedHeadsQueue: [] as Array<Record<string, string>>,
  postMergeLifecycle: vi.fn(),
  qualityGates: {} as Record<string, unknown>,
  restoreReclaimedStack: vi.fn(),
  runQualityGates: vi.fn(),
  setMergeRun: vi.fn(),
  upsertMergeSet: vi.fn(),
  /** PAN-6070: the reviewed anchor an automatic merge's merge-set head is the sha1 of. */
  anchor: undefined as string | undefined,
}));

// PAN-6070: an automatic polyrepo merge is gated on its whole merge set; it passes here.
// PAN-6735: these fakes have no registered checkout to resolve a trusted git dir from; the real
// resolution is tested in tests/unit/lib/merge-workspace-git-dir.test.ts.
vi.mock('../../../../../lib/git/trusted-git-env.js', () => ({
  workspaceRootGitEnv: async () => ({ ...process.env }),
  workspaceGitEnvFor: () => async () => ({ ...process.env }),
}));
vi.mock('../../../services/merge-set-gate.js', () => ({ mergeSetDoorGate: vi.fn(async () => ({ refusal: null })), vanishedReviewedChange: vi.fn(async () => null) }));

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

vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => '/project' }));
vi.mock('../../../../../lib/issue-project-path.js', () => ({
  issueProjectPath: vi.fn(() => '/project'),
  issueProjectConfig: vi.fn(() => ({
    workspace: {
      type: 'polyrepo',
      repos: [
        { name: 'repo-a', path: 'repo-a' },
        { name: 'repo-b', path: 'repo-b' },
      ],
    },
    get quality_gates() { return mocks.qualityGates; },
  })),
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
  sessionExists: vi.fn(),
}));

vi.mock('../../workspaces.js', () => ({
  completePendingOperation: mocks.completePendingOperation,
  getPendingOperation: vi.fn(() => null),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: '/workspace' })),
  readJsonBody: vi.fn(),
  setPendingOperation: vi.fn(),
}));

vi.mock('../merge-strike.js', () => ({
  activeStrikeMerge: vi.fn(() => false),
  advanceMergeQueue: vi.fn(async () => {}),
  ensureAgentReadyForMerge: vi.fn(),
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
  // PAN-6944: these tests have no membership record, so only the umbrella half of the merge-set predicate applies.
  requiresMergeSet: (_issueId: string, config?: { workspace?: { type?: string; repos?: unknown } } | null) => config?.workspace?.type === 'polyrepo' && !!config.workspace.repos,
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
    // PAN-5826: every member can merge now; nothing is armed.
    readMergeReadiness: async () => ({ state: 'ready' }),
    cancelAutoMerge: async () => 'not-armed',
  })),
}));

vi.mock('../../../../../lib/workspace/stack-restore.js', () => ({
  restoreReclaimedStack: mocks.restoreReclaimedStack,
}));

// PAN-5782, PAN-5786: each repo is at the reviewed head the server recorded for its approval.
vi.mock('../../../../../lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: vi.fn(() => ({
    heads: mocks.reviewedHeadsQueue.shift()
      ?? mocks.reviewedHeads
      ?? Object.fromEntries(mocks.mergeSet.repos.map((entry: { repoKey: string }) => [entry.repoKey, 'current-head-sha'])),
    ...(mocks.anchor ? { anchor: mocks.anchor } : {}),
  })),
}));

vi.mock('../../../../../lib/cloister/validation.js', () => ({
  runQualityGates: mocks.runQualityGates,
}));

import { triggerMerge } from '../merge-ops.js';
import { automaticMergeHead } from '../merge-strike.js';
import { mergeSetHead } from '../polyrepo-merge-members.js';

function repo(repoKey: string, patch: Record<string, unknown> = {}) {
  return {
    repoKey,
    repoPath: `/project/${repoKey}`,
    forge: 'github',
    sourceBranch: 'feature/pan-2467',
    targetBranch: 'main',
    artifactUrl: undefined,
    artifactId: undefined,
    repoReview: 'passed',
    repoTests: 'passed',
    rebaseStatus: 'passed',
    repoVerification: 'passed',
    repoMerge: 'pending',
    mergeOrder: repoKey === 'repo-a' ? 0 : 1,
    required: true,
    ...patch,
  };
}

function mergeSet(repos: ReturnType<typeof repo>[]) {
  return {
    issueId: 'PAN-2467',
    projectKey: 'overdeck',
    projectPath: '/project',
    workspaceType: 'polyrepo',
    status: 'ready',
    createdAt: '2026-07-25T00:00:00Z',
    updatedAt: '2026-07-25T00:00:00Z',
    repos,
  };
}

describe('coordinated polyrepo merge completeness gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityGates = {};
    mocks.reviewedHeads = null;
    mocks.reviewedHeadsQueue = [];
    mocks.restoreReclaimedStack.mockResolvedValue({ kind: 'none' });
    mocks.runQualityGates.mockResolvedValue([{ name: 'typecheck', passed: true }]);
    mocks.discoverArtifact.mockResolvedValue(null);
    mocks.findMergedArtifact.mockResolvedValue(null);
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('rev-list --count')
        ? '2\n'
        : command.includes('rev-parse') ? 'current-head-sha\n' : '',
      stderr: '',
    }));
  });

  it('blocks the merge before lifecycle when a required sibling is stranded', async () => {
    mocks.mergeSet = mergeSet([
      repo('repo-a', { artifactUrl: 'https://github.com/org/repo-a/pull/1' }),
      repo('repo-b'),
    ]);
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('rev-list --count')
        ? '2\n'
        : command.includes('rev-parse') ? 'current-head-sha\n' : '',
      stderr: '',
    }));

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining('repo-b has 2 commits'),
    }));
    // PAN-3917: the blocker is reported on the merge run and in the response,
    // not written to a record as `blockerReasons`.
    expect(mocks.setMergeRun).toHaveBeenCalledWith('PAN-2467', expect.objectContaining({
      phase: 'failed',
      notes: expect.stringContaining('repo-b'),
    }));
    expect(mocks.mergeSet.status).toBe('failed');
    expect(mocks.postMergeLifecycle).not.toHaveBeenCalled();
  });

  it('completes when the remaining required repo has no changes', async () => {
    mocks.mergeSet = mergeSet([
      repo('repo-a', { repoMerge: 'skipped' }),
      repo('repo-b'),
    ]);
    mocks.exec.mockImplementation(async (command) => ({
      stdout: command.includes('rev-list --count') ? '0\n' : '',
      stderr: '',
    }));

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: true,
      statusCode: 200,
      outcome: 'merged',
    }));
    expect(mocks.mergeSet.status).toBe('merged');
    expect(mocks.postMergeLifecycle).toHaveBeenCalledTimes(1);
  });

  it('self-heals a fully forge-merged set without issuing another merge request', async () => {
    mocks.mergeSet = mergeSet([
      repo('repo-a', {
        artifactUrl: 'https://github.com/org/repo-a/pull/1',
        repoMerge: 'failed',
      }),
      repo('repo-b', {
        artifactUrl: 'https://github.com/org/repo-b/pull/2',
        repoMerge: 'pending',
      }),
    ]);
    mocks.findMergedArtifact.mockImplementation(async ({ cwd }: { cwd: string }) => ({
      forge: 'github',
      created: false,
      id: cwd.endsWith('repo-a') ? '1' : '2',
      url: cwd.endsWith('repo-a')
        ? 'https://github.com/org/repo-a/pull/1'
        : 'https://github.com/org/repo-b/pull/2',
    }));

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: true,
      statusCode: 200,
      message: 'No changed repos remain for PAN-2467',
      outcome: 'merged',
      repos: [],
    }));
    expect(mocks.mergeSet.repos).toEqual([
      expect.objectContaining({ repoKey: 'repo-a', repoMerge: 'merged' }),
      expect.objectContaining({ repoKey: 'repo-b', repoMerge: 'merged' }),
    ]);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.postMergeLifecycle).toHaveBeenCalledTimes(1);
  });

  it('merges and verifies only repos that remain unmerged after forge refresh', async () => {
    mocks.mergeSet = mergeSet([
      repo('repo-a', {
        artifactUrl: 'https://github.com/org/repo-a/pull/1',
        repoMerge: 'failed',
      }),
      repo('repo-b', {
        artifactUrl: 'https://github.com/org/repo-b/pull/2',
        repoMerge: 'pending',
      }),
    ]);
    mocks.findMergedArtifact.mockImplementation(async ({ cwd }: { cwd: string }) => (
      cwd.endsWith('repo-a')
        ? {
            forge: 'github',
            created: false,
            id: '1',
            url: 'https://github.com/org/repo-a/pull/1',
          }
        : null
    ));

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: true,
      outcome: 'merged',
      repos: [{ repo: 'repo-b', success: true, message: 'Merged via github' }],
    }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledTimes(1);
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://github.com/org/repo-b/pull/2',
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://github.com/org/repo-a/pull/1',
    }));
    expect(mocks.mergeSet.repos).toEqual([
      expect.objectContaining({ repoKey: 'repo-a', repoVerification: 'passed', repoMerge: 'merged' }),
      expect.objectContaining({ repoKey: 'repo-b', repoVerification: 'skipped', repoMerge: 'merged' }),
    ]);
  });

  // PAN-5994: repo-b has no stored link and its branch is gone, so the forge is
  // asked by branch name and answers with a PR an earlier round of the issue merged.
  it('does not count an earlier merged PR on the same branch name as a member the door already merged', async () => {
    const reviewedB = 'a'.repeat(40);
    const earlierHead = 'c'.repeat(40);
    mocks.mergeSet = mergeSet([
      repo('repo-a', { artifactUrl: 'https://github.com/org/repo-a/pull/1' }),
      repo('repo-b'),
    ]);
    mocks.reviewedHeads = { 'repo-a': 'current-head-sha', 'repo-b': reviewedB };
    mocks.exec.mockImplementation(async (command, options) => {
      const inRepoB = String(options?.cwd ?? '').endsWith('/repo-b');
      if (inRepoB && command.startsWith("git fetch origin 'feature/pan-2467'")) {
        throw Object.assign(new Error("fatal: couldn't find remote ref feature/pan-2467"), { stderr: "fatal: couldn't find remote ref feature/pan-2467" });
      }
      if (command === `git merge-base --is-ancestor ${reviewedB} ${earlierHead}`) throw Object.assign(new Error('Command failed'), { code: 1, stderr: '' });
      return {
        stdout: command.includes('rev-list --count') ? '2\n' : command.includes('rev-parse') ? 'current-head-sha\n' : '',
        stderr: '',
      };
    });
    mocks.findMergedArtifact.mockImplementation(async ({ cwd }: { cwd: string }) => (cwd.endsWith('repo-b')
      ? { forge: 'github', created: false, id: '7', url: 'https://github.com/org/repo-b/pull/7', headSha: earlierHead }
      : null));

    await triggerMerge('PAN-2467');

    expect(mocks.exec).toHaveBeenCalledWith(`git merge-base --is-ancestor ${reviewedB} ${earlierHead}`, expect.objectContaining({ cwd: '/project/repo-b' }));
    const repoB = mocks.mergeSet.repos.find((entry: { repoKey: string }) => entry.repoKey === 'repo-b');
    expect(repoB).toEqual(expect.objectContaining({ repoMerge: 'skipped' }));
    expect(repoB.artifactUrl).toBeUndefined();
  });

  it('restores an idle-stopped stack before post-rebase verification runs its gates (PAN-5250)', async () => {
    mocks.qualityGates = { typecheck: { command: 'npm run typecheck', path: 'repo-b' } };
    mocks.mergeSet = mergeSet([
      repo('repo-b', { artifactUrl: 'https://github.com/org/repo-b/pull/2', repoMerge: 'pending' }),
    ]);

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.restoreReclaimedStack).toHaveBeenCalledExactlyOnceWith({ issueId: 'PAN-2467', workspacePath: '/workspace', trigger: 'verification' });
    expect(mocks.runQualityGates).toHaveBeenCalledOnce();
    expect(mocks.restoreReclaimedStack.mock.invocationCallOrder[0]).toBeLessThan(mocks.runQualityGates.mock.invocationCallOrder[0]!);
    expect(mocks.mergeSet.repos).toEqual([expect.objectContaining({ repoKey: 'repo-b', repoVerification: 'passed', repoMerge: 'merged' })]);
  });

  it('still runs the gates when the restore door fails (PAN-5250)', async () => {
    mocks.qualityGates = { typecheck: { command: 'npm run typecheck', path: 'repo-b' } };
    mocks.restoreReclaimedStack.mockResolvedValue({ kind: 'failed', failed: [], error: 'docker listing unavailable' });
    mocks.mergeSet = mergeSet([
      repo('repo-b', { artifactUrl: 'https://github.com/org/repo-b/pull/2', repoMerge: 'pending' }),
    ]);

    await triggerMerge('PAN-2467');

    expect(mocks.runQualityGates).toHaveBeenCalledOnce();
  });

  it('names the reason when a container gate could not run (PAN-5809)', async () => {
    mocks.qualityGates = { 'api-build': { command: './mvnw compile', path: 'repo-b', container: true, container_name: 'myn-ws-api-1' } };
    mocks.runQualityGates.mockResolvedValue([{
      name: 'api-build', passed: false, required: true, infraUnavailable: true,
      error: 'workspace container myn-ws-api-1 is not running: docker compose start for myn-ws failed: boom',
    }]);
    mocks.mergeSet = mergeSet([
      repo('repo-b', { artifactUrl: 'https://github.com/org/repo-b/pull/2', repoMerge: 'pending' }),
    ]);

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: 'Polyrepo post-rebase verification failed for repo-b at api-build: workspace container myn-ws-api-1 is not running: docker compose start for myn-ws failed: boom',
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('retries an automatic merge whose container gate could not run (PAN-6070 D6)', async () => {
    mocks.anchor = 'repo-b@current-head-sha';
    vi.mocked(automaticMergeHead).mockImplementation((request) => request.expectedHeadSha || null);
    mocks.qualityGates = { 'api-build': { command: './mvnw compile', path: 'repo-b', container: true, container_name: 'myn-ws-api-1' } };
    mocks.runQualityGates.mockResolvedValue([{
      name: 'api-build', passed: false, required: true, infraUnavailable: true, error: 'workspace container myn-ws-api-1 is not running',
    }]);
    mocks.mergeSet = mergeSet([
      repo('repo-b', { artifactUrl: 'https://github.com/org/repo-b/pull/2', repoMerge: 'pending' }),
    ]);

    try {
      const result = await triggerMerge('PAN-2467', { kind: 'normal', expectedHeadSha: mergeSetHead(mocks.anchor) });

      expect(result).toEqual(expect.objectContaining({ success: false, retryable: true }));
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-2467', expect.objectContaining({ phase: 'queued' }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    } finally {
      mocks.anchor = undefined;
      vi.mocked(automaticMergeHead).mockImplementation(() => null);
    }
  });

  it('refuses when the review approved a repo the merge set does not include (PAN-5963)', async () => {
    // MIN-1169: myn-public-docs joined the project after the merge set was
    // stored; review approved it, the set lacked it, and the merge skipped it.
    mocks.reviewedHeads = { 'repo-b': 'current-head-sha', 'myn-public-docs': 'current-head-sha' };
    mocks.mergeSet = mergeSet([
      repo('repo-b', { artifactUrl: 'https://github.com/org/repo-b/pull/2', repoMerge: 'pending' }),
    ]);

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining('the review approved myn-public-docs, which the merge set for PAN-2467 does not include'),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.postMergeLifecycle).not.toHaveBeenCalled();
  });

  it('refuses when an approval naming a repo outside the set lands between the two reviewed-head reads (PAN-5963)', async () => {
    mocks.reviewedHeadsQueue = [
      { 'repo-b': 'current-head-sha' },
      { 'repo-b': 'current-head-sha', 'myn-public-docs': 'current-head-sha' },
    ];
    mocks.mergeSet = mergeSet([
      repo('repo-b', { artifactUrl: 'https://github.com/org/repo-b/pull/2', repoMerge: 'pending' }),
    ]);

    const result = await triggerMerge('PAN-2467');

    expect(result).toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining('the review approved myn-public-docs, which the merge set for PAN-2467 does not include'),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });
});

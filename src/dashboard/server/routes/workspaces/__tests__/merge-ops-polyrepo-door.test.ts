/**
 * PAN-5815: the polyrepo merge door brings every member up to date itself and
 * never asks the work agent to rebase. These tests drive `triggerMerge` with
 * the door's git step (`bringMembersUpToDate`) stubbed; that step and the
 * merge-chain check run against real repositories in
 * polyrepo-member-update.test.ts.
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
  ensureAgentReadyForMerge: vi.fn(),
  tmuxSessionExists: vi.fn(),
  heads: new Map<string, string>(),
  workspaceHeads: new Map<string, string>(),
  bringMembersUpToDate: vi.fn(),
  doorMergeChainRefusal: vi.fn(),
  /** PAN-8279: the real one is in workspace-notes.test.ts. */
  setNotesAside: vi.fn(),
  reviewedHeadsForMerge: vi.fn(),
  mergeSetDoorGate: vi.fn(),
  vanishedReviewedChange: vi.fn(),
  // PAN-6514: the door's acceptance evidence re-check; null (no refusal) unless a test says otherwise.
  acceptanceMergeRefusal: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
  // PAN-6735: each member's trusted git environment, as the registered checkout would give it.
  workspaceRootGitEnv: vi.fn(async (_issueId: string, root: { repoKey: string }): Promise<NodeJS.ProcessEnv> => ({ GIT_DIR: `/trusted/${root.repoKey}` })),
}));

// PAN-6735: these fakes have no registered checkout to resolve a trusted git dir from; the real
// resolution is tested in tests/unit/lib/merge-workspace-git-dir.test.ts.
vi.mock('../../../../../lib/git/trusted-git-env.js', () => ({
  workspaceRootGitEnv: mocks.workspaceRootGitEnv,
  workspaceGitEnvFor: () => async () => ({ ...process.env }),
}));
vi.mock('../../../../../lib/cloister/factory-proof-load.js', () => ({
  acceptanceMergeRefusal: (...args: unknown[]) => mocks.acceptanceMergeRefusal(...args),
}));

// PAN-6070: an automatic polyrepo merge is gated on its whole merge set.
vi.mock('../../../services/merge-set-gate.js', () => ({ mergeSetDoorGate: mocks.mergeSetDoorGate, vanishedReviewedChange: mocks.vanishedReviewedChange }));

// PAN-5782, PAN-5786: the reviewed head of each repo, as the server recorded it for the newest approval.
vi.mock('../../../../../lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: mocks.reviewedHeadsForMerge,
}));

// PAN-5815: the door's git step and its chain check run against real repositories in polyrepo-member-update.test.ts.
vi.mock('../polyrepo-member-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../polyrepo-member-update.js')>()),
  bringMembersUpToDate: mocks.bringMembersUpToDate,
  doorMergeChainRefusal: mocks.doorMergeChainRefusal,
}));

// PAN-3917: config-yaml's defaults import lib/agents/tier-table, which still
// reaches the record plane W3 is deleting. Stub the one constant it needs.
// lib/agents pulls agents/spawn, which imports the removed `state-home`.
vi.mock('../workspace-notes.js', () => ({ setNotesAside: mocks.setNotesAside }));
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
    quality_gates: {},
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
  sessionExists: mocks.tmuxSessionExists,
}));

// Both repos have an open PR with unmerged commits.
vi.mock('../../../../../lib/cloister/merge-completeness.js', () => ({
  assessRepoMergeCompleteness: vi.fn(async () => ({ repoKey: 'repo', state: 'unmerged', reason: 'unmerged' })),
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
  ensureAgentReadyForMerge: mocks.ensureAgentReadyForMerge,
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
    readMergeReadiness: mocks.readMergeReadiness,
    cancelAutoMerge: mocks.cancelAutoMerge,
  })),
}));

import { _resetGitLabGateForTests, gitLabCall, gitLabPausedUntil } from '../../../../../lib/gitlab-quota/gate.js';
import { triggerMerge } from '../merge-ops.js';
import { automaticMergeHead, forgeMergeGate } from '../merge-strike.js';
import { mergeSetHead } from '../polyrepo-merge-members.js';
import { issueProjectConfig } from '../../../../../lib/issue-project-path.js';
import { DOOR_GIT_MAX_BUFFER, DOOR_PUSH_TIMEOUT_MS } from '../polyrepo-member-update.js';
import { serverReviewedHeads } from '../../../../../lib/cloister/reviewed-heads.js';

function repo(repoKey: string) {
  return {
    repoKey,
    repoPath: `/project/${repoKey}`,
    forge: 'github',
    sourceBranch: 'feature/pan-5815',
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

/** The door merges main into both repos and pushes: the branches and workspaces move to these heads. */
function doorMerges(heads: Record<string, string>): void {
  mocks.bringMembersUpToDate.mockImplementation(async () => {
    for (const [repoKey, head] of Object.entries(heads)) {
      mocks.heads.set(repoKey, head);
      mocks.workspaceHeads.set(repoKey, head);
    }
    return { heads: new Map(Object.entries(heads)), merged: Object.keys(heads) };
  });
}

const pushes = () => mocks.exec.mock.calls.map(([command]) => command).filter(command => /git (push|commit|rebase|merge|reset)\b/.test(command));

describe('polyrepo merge door (PAN-5815)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.workspaceRootGitEnv.mockImplementation(async (_issueId, root) => ({ GIT_DIR: `/trusted/${root.repoKey}` }));
    mocks.mergeSet = {
      issueId: 'PAN-5815',
      projectKey: 'overdeck',
      projectPath: '/project',
      workspaceType: 'polyrepo',
      status: 'ready',
      createdAt: '2026-12-02T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
      repos: [repo('repo-a'), repo('repo-b')],
    };
    mocks.heads = new Map([['repo-a', 'old-a'], ['repo-b', 'old-b']]);
    mocks.workspaceHeads = new Map();
    mocks.reviewedHeadsForMerge.mockReturnValue({ heads: { 'repo-a': 'old-a', 'repo-b': 'old-b' } });
    mocks.tmuxSessionExists.mockReturnValue(Effect.succeed(false));
    mocks.discoverArtifact.mockResolvedValue(null);
    mocks.findMergedArtifact.mockResolvedValue(null);
    mocks.mergeReviewArtifact.mockResolvedValue(undefined);
    mocks.readMergeReadiness.mockResolvedValue({ state: 'ready' });
    mocks.cancelAutoMerge.mockResolvedValue('not-armed');
    mocks.ensureAgentReadyForMerge.mockResolvedValue({ recovered: true, agentId: 'agent-pan-5815', detail: 'Work agent already running; sent merge preparation request.' });
    // Like the real check for any head that is not a door merge: the reviewed head passes, anything else refuses.
    mocks.doorMergeChainRefusal.mockImplementation(async (_git: unknown, check: { repoKey: string; reviewedHead: string; head: string }) => (
      check.head === check.reviewedHead ? null : `Cannot merge: ${check.repoKey}'s branch at ${check.head} is not a door merge`
    ));
    // By default every member already contains main: the door checks each tree and changes nothing.
    mocks.bringMembersUpToDate.mockImplementation(async (members: Array<{ repoKey: string; pushedHead: string }>, _gitFor: unknown, cleanTreeRefusal: (repoKey: string) => Promise<string | null>) => {
      for (const member of members) {
        const dirty = await cleanTreeRefusal(member.repoKey);
        if (dirty) return { refusal: dirty };
      }
      return { heads: new Map(members.map(member => [member.repoKey, member.pushedHead])), merged: [] };
    });
    mocks.exec.mockImplementation(async (command, options) => {
      if (command.includes('rev-parse origin/')) return { stdout: `${mocks.heads.get(cwdRepo(options))}\n`, stderr: '' };
      if (command.includes('rev-parse HEAD')) return { stdout: `${mocks.workspaceHeads.get(cwdRepo(options)) ?? mocks.heads.get(cwdRepo(options))}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs every member\'s git, gh and glab through its trusted git dir (PAN-6735)', async () => {
    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    const gitCalls = mocks.exec.mock.calls.filter(([command]) => command.startsWith('git '));
    expect(gitCalls.length).toBeGreaterThan(0);
    for (const [, options] of gitCalls) {
      expect(options.env).toEqual(expect.objectContaining({ GIT_DIR: `/trusted/${cwdRepo(options)}`, GIT_NO_REPLACE_OBJECTS: '1' }));
    }
    for (const repoKey of ['repo-a', 'repo-b']) {
      expect(mocks.readMergeReadiness).toHaveBeenCalledWith(expect.objectContaining({ cwd: expect.stringMatching(new RegExp(`${repoKey}$`)), env: { GIT_DIR: `/trusted/${repoKey}` } }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ cwd: expect.stringMatching(new RegExp(`${repoKey}$`)), env: { GIT_DIR: `/trusted/${repoKey}` } }));
    }
  });

  it('refuses the merge, running no git in a member that has no trusted git dir (PAN-6735)', async () => {
    mocks.workspaceRootGitEnv.mockImplementation(async (_issueId, root) => {
      if (root.repoKey === 'repo-b') throw new Error('Refused to run git in /workspace/repo-b: it is not a worktree of /project/repo-b');
      return { GIT_DIR: `/trusted/${root.repoKey}` };
    });

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: false, error: expect.stringContaining('Refused to run git in /workspace/repo-b') }));
    expect(mocks.exec.mock.calls.some(([, options]) => options?.cwd?.endsWith('repo-b'))).toBe(false);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('merges every repo that is behind main with no message to the work agent and no wait', async () => {
    doorMerges({ 'repo-a': 'merged-a', 'repo-b': 'merged-b' });
    mocks.doorMergeChainRefusal.mockResolvedValue(null);

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.bringMembersUpToDate).toHaveBeenCalledWith([
      { repoKey: 'repo-a', sourceBranch: 'feature/pan-5815', targetBranch: 'main', reviewedHead: 'old-a', pushedHead: 'old-a', workspaceHead: 'old-a' },
      { repoKey: 'repo-b', sourceBranch: 'feature/pan-5815', targetBranch: 'main', reviewedHead: 'old-b', pushedHead: 'old-b', workspaceHead: 'old-b' },
    ], expect.any(Function), expect.any(Function));
    expect(mocks.ensureAgentReadyForMerge).not.toHaveBeenCalled();
    expect(mocks.mergeSet.repos).toEqual([
      expect.objectContaining({ repoKey: 'repo-a', rebaseStatus: 'passed' }),
      expect.objectContaining({ repoKey: 'repo-b', rebaseStatus: 'passed' }),
    ]);
    // Every head that merges is checked again against its reviewed head, after the door's push.
    expect(mocks.doorMergeChainRefusal).toHaveBeenCalledWith(expect.any(Function), { repoKey: 'repo-a', reviewedHead: 'old-a', head: 'merged-a', targetBranch: 'main' });
    expect(mocks.doorMergeChainRefusal).toHaveBeenCalledWith(expect.any(Function), { repoKey: 'repo-b', reviewedHead: 'old-b', head: 'merged-b', targetBranch: 'main' });
    // PAN-5773: each repo merges pinned to the head its gates verified.
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'merged-a' }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'merged-b' }));
  });

  // A member's pre-push hook runs on the door's push; MYN's allows itself 300 s.
  // PAN-6514: the acceptance evidence re-check runs at every repo's reviewed head, before any member is armed.
  it('refuses on missing acceptance evidence before any member is armed or merged', async () => {
    const refusal = 'Cannot merge: acceptance evidence is unavailable at repo-a@old-a, repo-b@old-b: unsupported-layout (acceptance checks do not support a polyrepo project or a separate plan-home repo, so no receipt can exist)';
    mocks.acceptanceMergeRefusal.mockResolvedValueOnce(refusal);

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, refused: true, error: refusal }));
    expect(mocks.acceptanceMergeRefusal).toHaveBeenCalledWith('PAN-5815', [
      { repoKey: 'repo-a', sha: 'old-a' },
      { repoKey: 'repo-b', sha: 'old-b' },
    ]);
    expect(mocks.readMergeReadiness).not.toHaveBeenCalled();
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it("gives the door's push time for the repo's pre-push hook, and other git steps the usual 30 s", async () => {
    mocks.bringMembersUpToDate.mockImplementation(async (members: Array<{ repoKey: string; pushedHead: string }>, gitFor: (repoKey: string) => (args: string) => Promise<unknown>) => {
      await gitFor('repo-a')('push origin abc:refs/heads/feature/pan-5815');
      await gitFor('repo-a')('rev-parse HEAD');
      return { heads: new Map(members.map(member => [member.repoKey, member.pushedHead])), merged: [] };
    });

    await triggerMerge('PAN-5815');

    const timeoutOf = (command: string) => mocks.exec.mock.calls.filter(([cmd]) => cmd === command).map(([, options]) => options?.timeout);
    expect(timeoutOf('git push origin abc:refs/heads/feature/pan-5815')).toEqual([DOOR_PUSH_TIMEOUT_MS]);
    expect(new Set(timeoutOf('git rev-parse HEAD'))).toEqual(new Set([30000]));
  });

  // PAN-5814: the workspace is the agent's, so its refs/replace must not change what the door reads.
  it("runs every door git step with replace refs and grafts ignored, and a large output buffer", async () => {
    await triggerMerge('PAN-5815');

    const doorCalls = mocks.exec.mock.calls.filter(([cmd, options]) => cmd.startsWith('git ') && /repo-[ab]$/.test(options?.cwd ?? ''));
    expect(doorCalls.length).toBeGreaterThan(0);
    for (const [, options] of doorCalls) expect(options?.env).toEqual(expect.objectContaining({ GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' }));
    // `ls-tree -r` of a large repository is far past exec's 1 MiB default output buffer.
    for (const [, options] of doorCalls) expect(options?.maxBuffer).toBe(DOOR_GIT_MAX_BUFFER);
  });

  it('fails cleanly on a conflict, changes no branch, and tells the work agent to use pan sync-main', async () => {
    mocks.bringMembersUpToDate.mockResolvedValue({ conflicts: [{ repoKey: 'repo-b', targetBranch: 'main', files: ['src/b.ts'] }] });

    const result = await triggerMerge('PAN-5815');

    const error = 'Cannot merge: merging the target branch conflicts in repo-b (src/b.ts); no repo was changed. '
      + 'Resolve it with `pan sync-main PAN-5815`, push, and re-request review. Work agent already running; sent merge preparation request.';
    expect(result).toEqual({ success: false, statusCode: 409, error });
    expect(mocks.ensureAgentReadyForMerge).toHaveBeenCalledWith('PAN-5815', '/workspace', expect.any(String), { agentId: 'agent-pan-5815' });
    const message = mocks.ensureAgentReadyForMerge.mock.calls[0][2] as string;
    expect(message).toContain('MERGE BLOCKED for PAN-5815');
    expect(message).toContain('- repo-b: origin/main conflicts in src/b.ts');
    expect(message).toContain('never a rebase: run `pan sync-main PAN-5815`');
    expect(message).toContain('re-request review with `pan review request PAN-5815`');
    expect(message).not.toMatch(/git rebase|force-with-lease/);
    expect(mocks.mergeSet.repos).toEqual(expect.arrayContaining([expect.objectContaining({ repoKey: 'repo-b', rebaseStatus: 'failed' })]));
    expect(pushes()).toEqual([]);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5815', { phase: 'failed', notes: error });
  });

  it('still fails the run, and says so, when the work agent cannot be told about a conflict', async () => {
    mocks.bringMembersUpToDate.mockResolvedValue({ conflicts: [{ repoKey: 'repo-a', targetBranch: 'main', files: [] }] });
    mocks.ensureAgentReadyForMerge.mockRejectedValue(new Error('no session'));

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, error: expect.stringContaining('conflicts in repo-a (unnamed paths)') }));
    expect((result as { error: string }).error).toContain('The work agent could not be told (no session).');
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it("refuses the door step's own refusal, merging nothing", async () => {
    mocks.bringMembersUpToDate.mockResolvedValue({ refusal: "Cannot merge: could not push repo-a's update abc to feature/pan-5815 (rejected); merge again" });

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual({ success: false, statusCode: 409, error: "Cannot merge: could not push repo-a's update abc to feature/pan-5815 (rejected); merge again" });
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // PAN-5776: uncommitted changes in any repo could pass its gates on code the merge never lands.
  it('passes the door a clean-tree check, so a dirty workspace refuses before any push', async () => {
    mocks.exec.mockImplementation(async (command, options) => {
      if (command === 'git status --porcelain' && cwdRepo(options) === 'repo-b') return { stdout: ' M src/b.ts\n', stderr: '' };
      if (command.includes('rev-parse origin/')) return { stdout: `${mocks.heads.get(cwdRepo(options))}\n`, stderr: '' };
      if (command.includes('rev-parse HEAD')) return { stdout: `${mocks.heads.get(cwdRepo(options))}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409, error: expect.stringContaining("Cannot merge: repo-b's workspace has uncommitted changes (src/b.ts)") }));
    expect(pushes()).toEqual([]);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-5815', expect.objectContaining({ phase: 'verifying' }));
  });

  // PAN-5773: a repo whose workspace is not at its pushed branch would verify code that does not merge.
  it('merges no repo when one workspace HEAD is not its pushed branch after the door step', async () => {
    mocks.bringMembersUpToDate.mockImplementation(async (members: Array<{ repoKey: string; pushedHead: string }>) => {
      mocks.workspaceHeads.set('repo-b', 'stale-b');
      return { heads: new Map(members.map(member => [member.repoKey, member.pushedHead])), merged: [] };
    });

    await expect(triggerMerge('PAN-5815')).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining("repo-b's workspace HEAD stale-b is not its pushed branch old-b"),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // CodeRabbit on #5775: a failed fetch must not let a cached tracking ref pass.
  it('merges no repo when a pushed branch cannot be fetched after the door step', async () => {
    let doorDone = false;
    mocks.bringMembersUpToDate.mockImplementation(async (members: Array<{ repoKey: string; pushedHead: string }>) => {
      doorDone = true;
      return { heads: new Map(members.map(member => [member.repoKey, member.pushedHead])), merged: [] };
    });
    const base = mocks.exec.getMockImplementation()!;
    mocks.exec.mockImplementation(async (command, options) => {
      if (doorDone && command === 'git fetch origin feature/pan-5815' && cwdRepo(options) === 'repo-b') throw Object.assign(new Error('network down'), { stdout: '', stderr: '' });
      return base(command, options);
    });

    await expect(triggerMerge('PAN-5815')).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: expect.stringContaining("could not read repo-b's pushed branch (git fetch origin feature/pan-5815 failed: network down)"),
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  // CodeRabbit on #5775: a workspace HEAD that moves while the gates run is not what the pinned merge lands.
  it('merges no repo when a workspace HEAD moves while the gates run', async () => {
    const base = mocks.exec.getMockImplementation()!;
    let repoAHeadReads = 0;
    mocks.exec.mockImplementation(async (command, options) => {
      // The start check reads it once, the pinned-heads read once more; the next read is after the gates.
      if (command.includes('rev-parse HEAD') && cwdRepo(options) === 'repo-a' && ++repoAHeadReads > 2) return { stdout: 'moved-a\n', stderr: '' };
      return base(command, options);
    });

    await expect(triggerMerge('PAN-5815')).resolves.toEqual(expect.objectContaining({
      success: false,
      statusCode: 409,
      error: "Cannot merge: repo-a's workspace HEAD moved to moved-a while its gates ran on old-a; no repo was merged, merge again",
    }));
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
  });

  it('checks every merge head again after the door step and merges nothing when one is not a door merge', async () => {
    doorMerges({ 'repo-a': 'merged-a', 'repo-b': 'tampered-b' });
    mocks.doorMergeChainRefusal.mockImplementation(async (_git: unknown, check: { repoKey: string; head: string; reviewedHead: string }) => (
      check.head === 'tampered-b' ? "Cannot merge: repo-b's branch at tampered-b is not its reviewed head old-b brought up to date with main by the merge door" : null
    ));

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual({ success: false, statusCode: 409, error: expect.stringContaining('tampered-b is not its reviewed head old-b') });
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).not.toHaveBeenCalledWith('PAN-5815', expect.objectContaining({ phase: 'verifying' }));
  });

  // PAN-5815: a dashboard restart drops a run after the door pushed. The retry starts from the door's push.
  it('starts a retry from the door merges an earlier run pushed', async () => {
    mocks.heads = new Map([['repo-a', 'merged-a'], ['repo-b', 'merged-b']]);
    mocks.doorMergeChainRefusal.mockImplementation(async (_git: unknown, check: { head: string; reviewedHead: string }) => (
      check.head === check.reviewedHead || check.head.startsWith('merged-') ? null : 'not a door merge'
    ));

    const result = await triggerMerge('PAN-5815');

    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.bringMembersUpToDate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ repoKey: 'repo-a', reviewedHead: 'old-a', pushedHead: 'merged-a', workspaceHead: 'merged-a' }),
    ]), expect.any(Function), expect.any(Function));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'merged-a' }));
    expect(mocks.ensureAgentReadyForMerge).not.toHaveBeenCalled();
  });

  // PAN-5780: an unpushed local commit would be verified, and would ride along with the door's merge.
  it('refuses a repo whose workspace is ahead of its pushed branch, before the door step', async () => {
    mocks.workspaceHeads.set('repo-b', 'ahead-b');

    const result = await triggerMerge('PAN-5815');

    const error = expect.stringContaining("repo-b: Cannot merge: repo-b's workspace HEAD ahead-b is not its reviewed head old-b");
    expect(result).toEqual({ success: false, statusCode: 409, error });
    expect(mocks.bringMembersUpToDate).not.toHaveBeenCalled();
    expect(mocks.ensureAgentReadyForMerge).not.toHaveBeenCalled();
    expect(pushes()).toEqual([]);
    expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5815', { phase: 'failed', notes: error });
  });

  // PAN-5814: sync-main's merge of the target is never pushed; the door starts from it and pushes it.
  it('hands the door a workspace ahead of its pushed branch by bookkeeping commits and a clean merge, to push, and merges that head pinned', async () => {
    mocks.workspaceHeads.set('repo-b', 'bookkeeping-b');
    const bring = mocks.bringMembersUpToDate.getMockImplementation()!;
    mocks.bringMembersUpToDate.mockImplementation(async (...args: unknown[]) => {
      mocks.heads.set('repo-b', 'bookkeeping-b'); // the door's fast-forward push
      return bring(...args);
    });
    mocks.doorMergeChainRefusal.mockImplementation(async (_git: unknown, check: { head: string; reviewedHead: string }) => (
      check.head === check.reviewedHead || check.head === 'bookkeeping-b' ? null : 'not reviewed'
    ));
    const exec = mocks.exec.getMockImplementation()!;
    mocks.exec.mockImplementation(async (command, options) => {
      if (command.includes('merge-base --is-ancestor bookkeeping-b old-b')) throw Object.assign(new Error('not an ancestor'), { code: 1 });
      if (command.includes('rev-list --min-parents=2')) return { stdout: 'merge-b\n', stderr: '' };
      return exec(command, options);
    });

    const result = await triggerMerge('PAN-5815');

    expect(mocks.setNotesAside).not.toHaveBeenCalled();
    expect(mocks.bringMembersUpToDate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ repoKey: 'repo-a', pushedHead: 'old-a', workspaceHead: 'old-a', unpushed: undefined }),
      expect.objectContaining({ repoKey: 'repo-b', reviewedHead: 'old-b', pushedHead: 'bookkeeping-b', workspaceHead: 'bookkeeping-b', unpushed: true }),
    ]), expect.any(Function), expect.any(Function));
    expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-a' }));
    expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'bookkeeping-b' }));
  });

  describe('a repository with only notes ahead (PAN-8279)', () => {
    const putBack = vi.fn(async () => {});
    beforeEach(() => {
      putBack.mockClear();
      mocks.workspaceHeads.set('repo-b', 'notes-b');
      mocks.doorMergeChainRefusal.mockImplementation(async (_git: unknown, check: { head: string; reviewedHead: string }) => (
        check.head === check.reviewedHead || check.head === 'notes-b' ? null : 'not reviewed'
      ));
      const exec = mocks.exec.getMockImplementation()!;
      mocks.exec.mockImplementation(async (command, options) => {
        if (command.includes('merge-base --is-ancestor notes-b old-b')) throw Object.assign(new Error('not an ancestor'), { code: 1 });
        if (command.includes('rev-list --min-parents=2')) return { stdout: '', stderr: '' };
        return exec(command, options);
      });
      mocks.setNotesAside.mockReset().mockImplementation(async () => {
        mocks.workspaceHeads.set('repo-b', 'old-b');
        return putBack;
      });
    });

    it('merges the pushed head of a repository with only notes ahead, pushes nothing, and puts the notes back', async () => {
      const result = await triggerMerge('PAN-5815');

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.setNotesAside).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ issueId: 'PAN-5815', repoKey: 'repo-b', prHead: 'old-b', env: { GIT_DIR: '/trusted/repo-b' } }));
      expect(mocks.bringMembersUpToDate).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ repoKey: 'repo-b', pushedHead: 'old-b', workspaceHead: 'old-b', unpushed: undefined }),
      ]), expect.any(Function), expect.any(Function));
      expect(pushes().filter(command => !command.startsWith('git merge-base'))).toEqual([]);
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-b' }));
      expect(putBack).toHaveBeenCalledOnce();
      expect(putBack.mock.invocationCallOrder[0]).toBeLessThan(mocks.postMergeLifecycle.mock.invocationCallOrder[0]!);
    });

    it('puts the notes back after a refusal', async () => {
      mocks.bringMembersUpToDate.mockResolvedValue({ refusal: 'Cannot merge: a later check' });
      await expect(triggerMerge('PAN-5815')).resolves.toMatchObject({ success: false, statusCode: 409 });
      expect(putBack).toHaveBeenCalledOnce();
    });

    it('refuses, and merges nothing, when the workspace changed meanwhile', async () => {
      mocks.setNotesAside.mockReset().mockResolvedValue(null);
      await expect(triggerMerge('PAN-5815')).resolves.toMatchObject({
        success: false, error: "repo-b: Cannot merge: repo-b's workspace changed while the merge began; merge again",
      });
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });
  });

  // PAN-5782: every repo merges only the head its review approval recorded, never "the pushed branch".
  describe('recorded reviewed heads', () => {
    it('refuses an approval that recorded no reviewed heads, before the door step', async () => {
      const runId = 'agent-pan-5815-review-0123abcd';
      mocks.reviewedHeadsForMerge.mockImplementation(async (issueId: string) => serverReviewedHeads([
        { id: 1, issueId, runId, kind: 'dispatched', mode: 'quick', anchor: null, verdict: null, unproven: null, source: 'review-dispatch', recordedAt: 1 },
        { id: 2, issueId, runId, kind: 'verdict', mode: null, anchor: null, verdict: 'APPROVED', unproven: 'the workspace moved since the review read it', source: 'verdict-route', recordedAt: 2 },
      ], issueId));

      const result = await triggerMerge('PAN-5815');

      expect(result).toEqual({
        success: false,
        statusCode: 409,
        error: expect.stringContaining('the newest review approval recorded no reviewed heads: the workspace moved since the review read it. Re-request review (`pan review request PAN-5815`)'),
      });
      expect(mocks.reviewedHeadsForMerge).toHaveBeenCalledWith('PAN-5815');
      expect(mocks.bringMembersUpToDate).not.toHaveBeenCalled();
      expect(pushes()).toEqual([]);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('refuses a repo whose pushed branch moved after the approval and is not a door merge', async () => {
      mocks.heads.set('repo-b', 'moved-b');

      const result = await triggerMerge('PAN-5815');

      expect(result).toEqual({
        success: false,
        statusCode: 409,
        error: expect.stringContaining("repo-b: Cannot merge: repo-b's pushed branch is at moved-b, not its reviewed head old-b"),
      });
      expect((result as { error: string }).error).toContain('need a new review: push them and re-request review (`pan review request PAN-5815`)');
      expect(mocks.bringMembersUpToDate).not.toHaveBeenCalled();
      expect(pushes()).toEqual([]);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('merges every repo, pinned, when each is at its recorded reviewed head', async () => {
      const result = await triggerMerge('PAN-5815');

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-a' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-b' }));
    });
  });

  // PAN-5826: glab armed a GitLab auto-merge on a member whose pipeline still
  // ran, the run then failed on a later member, and the armed one landed alone.
  describe("GitLab's rate limit (PAN-5824)", () => {
    beforeEach(() => _resetGitLabGateForTests());
    afterEach(() => _resetGitLabGateForTests());

    /** A fake `glab` read: GitLab refuses the first `refusals` requests. */
    function limitedRead<T>(refusals: number, answer: T) {
      const send = vi.fn(async () => {
        if (send.mock.calls.length <= refusals) throw Object.assign(new Error('Command failed: glab mr list'), { stderr: 'glab: HTTP 429' });
        return answer;
      });
      return { send, read: () => gitLabCall({ op: 'mr list' }, send) };
    }

    function withoutArtifact(repoKey: string): void {
      mocks.mergeSet.repos = mocks.mergeSet.repos.map((candidate: any) => (
        candidate.repoKey === repoKey ? { ...candidate, artifactUrl: undefined, artifactId: undefined } : candidate));
    }

    it('waits out a refused gate read and a refused MR lookup, then merges every member', async () => {
      const gate = limitedRead(1, { refusal: null, facts: { headBranch: 'feature/pan-1', url: null } });
      const lookup = limitedRead(1, { url: 'https://gitlab.com/org/repo-a/-/merge_requests/1', id: '1' });
      vi.mocked(forgeMergeGate).mockImplementationOnce(gate.read as never);
      mocks.discoverArtifact.mockImplementation(lookup.read);
      withoutArtifact('repo-a');

      const result = triggerMerge('PAN-5815');
      await vi.advanceTimersByTimeAsync(59_000);
      expect(gate.send).toHaveBeenCalledTimes(1);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(61_000);

      await expect(result).resolves.toMatchObject({ success: true, outcome: 'merged' });
      expect(gate.send).toHaveBeenCalledTimes(2);
      expect(lookup.send).toHaveBeenCalledTimes(2);
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledTimes(2);
    });

    it('merges nothing and names the rate limit when GitLab refuses past the limit', async () => {
      const lookup = limitedRead(Number.POSITIVE_INFINITY, null);
      mocks.discoverArtifact.mockImplementation(lookup.read);
      withoutArtifact('repo-a');

      const result = triggerMerge('PAN-5815');
      await vi.advanceTimersByTimeAsync(4 * 60_000);

      await expect(result).resolves.toMatchObject({ success: false, error: expect.stringContaining('GitLab rate limit (HTTP 429)') });
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(gitLabPausedUntil('gitlab.com')).toBe(0);
    });
  });

  describe('GitLab auto-merge (PAN-5826)', () => {
    const repoOf = (input: { cwd?: string }) => (input.cwd?.endsWith('repo-b') ? 'repo-b' : 'repo-a');

    it('merges no member while one member pipeline still runs, and leaves none armed', async () => {
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        repoOf(input) === 'repo-b' ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
      ));

      const result = triggerMerge('PAN-5815');
      await vi.advanceTimersByTimeAsync(16 * 60 * 1000);

      await expect(result).resolves.toEqual(expect.objectContaining({
        success: false,
        error: 'Cannot merge: after 15 minutes, repo-b pipeline is running; no repo was merged (merged: none; not merged: repo-a, repo-b)',
      }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.cancelAutoMerge.mock.calls.map(([input]) => repoOf(input))).toEqual(['repo-a', 'repo-b']);
    });

    it('cancels auto-merge on members that did not merge, never on one that landed, and reports both', async () => {
      mocks.mergeReviewArtifact.mockImplementation(async (input: { cwd?: string }) => {
        if (repoOf(input) === 'repo-b') throw new Error('405 Method Not Allowed');
      });
      mocks.cancelAutoMerge.mockResolvedValue('cancelled');

      const result = await triggerMerge('PAN-5815');

      expect(result).toEqual(expect.objectContaining({
        success: false,
        error: 'Polyrepo merge failed for: repo-b (405 Method Not Allowed). merged: repo-a; not merged: repo-b; auto-merge cancelled on: repo-b',
      }));
      expect(mocks.cancelAutoMerge.mock.calls.map(([input]) => repoOf(input))).toEqual(['repo-b']);
    });

    it('cancels auto-merge on a member never attempted after the first member fails', async () => {
      mocks.mergeReviewArtifact.mockRejectedValue(new Error('405 Method Not Allowed'));

      const result = await triggerMerge('PAN-5815');

      expect(mocks.mergeReviewArtifact).toHaveBeenCalledTimes(1);
      expect(mocks.cancelAutoMerge.mock.calls.map(([input]) => repoOf(input))).toEqual(['repo-a', 'repo-b']);
      expect((result as { error: string }).error).toContain('merged: none; not merged: repo-a, repo-b');
    });
  });
  // PAN-6070: the auto-merge executor sends expectedHeadSha = the merge-set head (sha1 of the reviewed anchor).
  describe('automatic polyrepo merges (PAN-6070)', () => {
    const ANCHOR = 'repo-a@old-a repo-b@old-b';
    const HEAD = mergeSetHead(ANCHOR);
    const automatic = (expectedHeadSha = HEAD) => triggerMerge('PAN-5815', { kind: 'normal', expectedHeadSha });

    beforeEach(() => {
      vi.mocked(automaticMergeHead).mockImplementation((request) => request.expectedHeadSha || null);
      mocks.reviewedHeadsForMerge.mockReturnValue({ heads: { 'repo-a': 'old-a', 'repo-b': 'old-b' }, runId: 'r', anchor: ANCHOR });
      mocks.mergeSetDoorGate.mockResolvedValue({ refusal: null });
      mocks.vanishedReviewedChange.mockResolvedValue(null);
    });

    afterEach(() => {
      vi.mocked(automaticMergeHead).mockImplementation(() => null);
    });

    it('merges every member, pinned, through the merge-set gate instead of the one-PR gate', async () => {
      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.mergeSetDoorGate).toHaveBeenCalledWith('PAN-5815', HEAD);
      expect(forgeMergeGate).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledTimes(2);
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-a' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'old-b' }));
      expect(JSON.stringify(result)).not.toContain('lands more than the one PR');
      // A GitLab head pipeline that is manual or skipped must not count as passed for an automatic merge.
      expect(mocks.readMergeReadiness).toHaveBeenCalledWith(expect.objectContaining({ requirePipelineRun: true }));
    });

    it('refuses, merging nothing, when the merge-set head is not the scheduled one', async () => {
      const result = await automatic('e'.repeat(40));

      expect(result).toEqual(expect.objectContaining({
        success: false,
        refused: true,
        error: `Cannot merge automatically: the review approval changed since the auto-merge was scheduled (merge-set head ${HEAD.slice(0, 8)}, scheduled eeeeeeee)`,
      }));
      expect(pushes()).toEqual([]);
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it("returns the merge-set gate's refusal as refused", async () => {
      mocks.mergeSetDoorGate.mockResolvedValue({ refusal: { success: false, statusCode: 409, error: 'Cannot merge: repo-b: PR is not approved' } });

      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: false, refused: true, error: 'Cannot merge: repo-b: PR is not approved' }));
      expect(mocks.bringMembersUpToDate).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('refuses an automatic merge whose review approval recorded no reviewed heads', async () => {
      mocks.reviewedHeadsForMerge.mockReturnValue({ refusal: 'Cannot merge: no review approval is recorded for PAN-5815' });

      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: false, refused: true, error: 'Cannot merge: no review approval is recorded for PAN-5815' }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('defers at once, without holding the executor tick, when a member pipeline is still running', async () => {
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        input.cwd?.endsWith('repo-b') ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
      ));

      // No timer is advanced: an automatic merge reads readiness once and never waits out the 15-minute bound.
      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({
        success: false, deferred: true, outcome: 'queued',
        error: expect.stringContaining('Cannot merge: after one readiness check, repo-b pipeline is running; no repo was merged'),
      }));
      expect(mocks.readMergeReadiness).toHaveBeenCalledTimes(2);
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5815', expect.objectContaining({ phase: 'queued' }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
    });

    it('lands a target merge it pushed in the same attempt, waiting for its pipeline (PAN-6070 review, D9)', async () => {
      doorMerges({ 'repo-a': 'merged-a', 'repo-b': 'merged-b' });
      mocks.doorMergeChainRefusal.mockResolvedValue(null);
      // The pushed head's checks run for one poll, then pass.
      let reads = 0;
      mocks.readMergeReadiness.mockImplementation(async () => (++reads <= 2 ? { state: 'pending', reason: 'checks running' } : { state: 'ready' }));

      const result = automatic();
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(result).resolves.toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'merged-a' }));
      expect(mocks.mergeReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({ matchHeadCommit: 'merged-b' }));
    });

    it('defers only after the bounded wait when its pushed target merge is still running; the gate then holds the GitHub member (D9)', async () => {
      doorMerges({ 'repo-a': 'old-a', 'repo-b': 'merged-b' });
      mocks.doorMergeChainRefusal.mockResolvedValue(null);
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        input.cwd?.endsWith('repo-b') ? { state: 'pending', reason: 'checks running' } : { state: 'ready' }
      ));

      const result = automatic();
      await vi.advanceTimersByTimeAsync(16 * 60 * 1000);

      await expect(result).resolves.toEqual(expect.objectContaining({
        success: false, deferred: true, outcome: 'queued',
        error: expect.stringContaining('Cannot merge: after 15 minutes, repo-b checks running'),
      }));
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();

      // The executor's retry: repo-b's head is now the door's merge commit, newer than its verdict marker,
      // so the merge-set gate holds it as unapproved (D9) until a new review.
      const { evaluateMergeSetGate } = await vi.importActual<typeof import('../../../services/merge-set-gate.js')>('../../../services/merge-set-gate.js');
      const repoB = mocks.mergeSet.repos.find((entry: { repoKey: string }) => entry.repoKey === 'repo-b');
      const gate = await evaluateMergeSetGate('PAN-5815', {
        optedIn: () => true,
        reviewed: async () => ({ heads: { 'repo-a': 'old-a', 'repo-b': 'old-b' }, runId: 'r', anchor: ANCHOR }),
        members: async () => ({ mergeSet: mocks.mergeSet, alreadyLanded: new Set<string>(), activeRepos: [repoB], blockers: [] }),
        workspacePath: async () => '/workspace',
        memberFacts: async () => ({
          issueId: 'PAN-5815', forge: 'github', url: repoB.artifactUrl, number: 1, exists: true, open: true, merged: false, closed: false,
          draft: false, headSha: mocks.heads.get('repo-b')!, headBranch: 'feature/pan-5815', reviewDecision: null, approved: false,
          approvedAtHead: false, changesRequested: false, mergeable: true, mergeableState: 'clean', checks: 'green', testChecks: 'none',
          testJobSucceeded: false, uatVerdict: null,
        }),
        memberCiNone: () => new Set<string>(),
        mergeStart: async () => ({ head: 'merged-b', reviewedHead: 'old-b', workspace: 'merged-b' }),
        guards: async () => ({ ok: true }),
        ciTestsRequired: () => false,
      });
      expect(gate).toEqual(expect.objectContaining({ ready: false, reason: 'repo-b: PR is not approved' }));
    });

    it('fails, never defers, when cleanup finds a member already landed (CodeRabbit 4812282291)', async () => {
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        input.cwd?.endsWith('repo-b') ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
      ));
      // repo-a landed outside this attempt (an auto-merge armed earlier) while repo-b was pending.
      mocks.cancelAutoMerge.mockImplementation(async (input: { cwd?: string }) => (input.cwd?.endsWith('repo-a') ? 'merged' : 'not-armed'));

      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
      expect(result.deferred).toBeUndefined();
      expect(result.error).toContain('merged: repo-a; not merged: repo-b');
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5815', expect.objectContaining({ phase: 'failed' }));
    });

    it('fails, never defers, when cleanup cannot read a member\'s merge state (CodeRabbit 4812740305)', async () => {
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        input.cwd?.endsWith('repo-b') ? { state: 'pending', reason: 'pipeline is running' } : { state: 'ready' }
      ));
      mocks.cancelAutoMerge.mockImplementation(async (input: { cwd?: string }) => {
        if (input.cwd?.endsWith('repo-a')) throw new Error('gh: HTTP 502');
        return 'not-armed';
      });

      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
      expect(result.deferred).toBeUndefined();
      expect(result.error).toContain('could not confirm merge state or cancel auto-merge on: repo-a (gh: HTTP 502)');
    });

    it('refuses when the final preflight skipped a member whose reviewed change its target lacks (CodeRabbit 4812740315)', async () => {
      mocks.vanishedReviewedChange.mockResolvedValue("repo-b: the review approved old-b, which main does not contain, but feature/pan-5815 is gone from origin and no merged PR/MR was found, so the merge would leave that change out");

      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: false, refused: true, error: expect.stringMatching(/^Cannot merge: repo-b: the review approved old-b/) }));
      expect(mocks.bringMembersUpToDate).not.toHaveBeenCalled();
      expect(mocks.mergeReviewArtifact).not.toHaveBeenCalled();
      expect(mocks.vanishedReviewedChange).toHaveBeenCalledWith(expect.objectContaining({ activeRepos: expect.any(Array) }), { 'repo-a': 'old-a', 'repo-b': 'old-b' });
    });

    it('asks for a pipeline that ran, in the wait and the merge, except on a ci: none member (CodeRabbit 4812282304, 4812282319)', async () => {
      const original = vi.mocked(issueProjectConfig).getMockImplementation()!;
      vi.mocked(issueProjectConfig).mockImplementation(() => ({
        workspace: { type: 'polyrepo', repos: [{ name: 'repo-a', path: 'repo-a' }, { name: 'repo-b', path: 'repo-b', ci: 'none' }] },
        quality_gates: {},
      }) as never);
      try {
        const result = await automatic();

        expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
        const strictOn = (calls: unknown[][], repoKey: string) => calls
          .map(([input]) => input as { cwd?: string; requirePipelineRun?: boolean })
          .filter(input => input.cwd?.endsWith(repoKey))
          .map(input => input.requirePipelineRun === true);
        expect(strictOn(mocks.readMergeReadiness.mock.calls, 'repo-a')).toEqual([true]);
        expect(strictOn(mocks.readMergeReadiness.mock.calls, 'repo-b')).toEqual([false]);
        expect(strictOn(mocks.mergeReviewArtifact.mock.calls, 'repo-a')).toEqual([true]);
        expect(strictOn(mocks.mergeReviewArtifact.mock.calls, 'repo-b')).toEqual([false]);
      } finally {
        vi.mocked(issueProjectConfig).mockImplementation(original);
      }
    });

    it('fails, not defers, when a member is blocked by its forge', async () => {
      mocks.readMergeReadiness.mockImplementation(async (input: { cwd?: string }) => (
        input.cwd?.endsWith('repo-b') ? { state: 'blocked', reason: 'pipeline failed' } : { state: 'ready' }
      ));

      const result = await automatic();

      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 409 }));
      expect(result.deferred).toBeUndefined();
      expect(result.refused).toBeUndefined();
    });

    it('fails, never refuses or defers, when one member lands and the next fails (PAN-6070 review)', async () => {
      mocks.mergeReviewArtifact.mockImplementation(async (input: { cwd?: string }) => {
        if (input.cwd?.endsWith('repo-b')) throw new Error('405 Method Not Allowed');
      });
      mocks.cancelAutoMerge.mockResolvedValue('not-armed');

      const result = await automatic();

      // The executor marks a result with no refused / deferred / retryable flag failed, never re-armed at this merge-set head.
      expect(result).toEqual(expect.objectContaining({ success: false, statusCode: 500 }));
      expect(result.refused).toBeUndefined();
      expect(result.deferred).toBeUndefined();
      expect(result.retryable).toBeUndefined();
      expect(result.error).toContain('merged: repo-a; not merged: repo-b');
      expect(mocks.mergeSet.status).toBe('failed');
      expect(mocks.mergeSet.repos).toEqual([
        expect.objectContaining({ repoKey: 'repo-a', repoMerge: 'merged' }),
        expect.objectContaining({ repoKey: 'repo-b', repoMerge: 'failed' }),
      ]);
      expect(mocks.setMergeRun).toHaveBeenLastCalledWith('PAN-5815', expect.objectContaining({ phase: 'failed' }));
    });

    it('keeps the one-PR gate for a manual polyrepo merge', async () => {
      const result = await triggerMerge('PAN-5815');
      expect(mocks.readMergeReadiness).not.toHaveBeenCalledWith(expect.objectContaining({ requirePipelineRun: true }));

      expect(result).toEqual(expect.objectContaining({ success: true, outcome: 'merged' }));
      expect(forgeMergeGate).toHaveBeenCalledTimes(1);
      expect(mocks.mergeSetDoorGate).not.toHaveBeenCalled();
    });
  });
});

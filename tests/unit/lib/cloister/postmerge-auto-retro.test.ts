import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockUnref = vi.hoisted(() => vi.fn());
const mockOnce = vi.hoisted(() => vi.fn());
const mockSpawnChild = vi.hoisted(() => ({ pid: 2468, unref: mockUnref, once: mockOnce }));
const mockSpawn = vi.hoisted(() => vi.fn(() => mockSpawnChild));
const { defaultExecAsync, mockExecAsync } = vi.hoisted(() => {
  const defaultExecAsync = async (cmd: string) => {
    if (cmd.includes('git rev-parse --verify')) return { stdout: 'deadbeef\n', stderr: '' };
    if (cmd.includes('git merge-base --is-ancestor')) return { stdout: '', stderr: '' };
    if (cmd.includes('git diff origin/main...')) return { stdout: '', stderr: '' };
    if (cmd.includes('gh pr list')) return { stdout: '[{"number":2468,"state":"closed","mergedAt":"2026-07-07T00:00:00Z","isCrossRepository":false}]', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return {
    defaultExecAsync,
    mockExecAsync: vi.fn(defaultExecAsync),
  };
});
const mockLoadConfigSync = vi.hoisted(() => vi.fn());
const mockCreateResetMarker = vi.hoisted(() => vi.fn(async (input: unknown) => ({ id: 'reset-1', ...(input as Record<string, unknown>) })));
const mockSetReviewStatusSync = vi.hoisted(() => vi.fn());
const mockIsGitHubAppConfigured = vi.hoisted(() => vi.fn(() => false));
const mockListPullRequestsForHead = vi.hoisted(() => vi.fn(async () => []));
const mockSweepOrphanedTasks = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true, closedIds: [], skipped: 0 }));
const mockExec = vi.hoisted(() => vi.fn((cmd: string, optionsOrCb?: any, maybeCb?: any) => {
  const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
  if (typeof callback === 'function') {
    mockExecAsync(cmd).then(
      ({ stdout, stderr }) => callback(null, stdout, stderr),
      (error) => callback(error, '', error instanceof Error ? error.message : String(error)),
    );
  }
}));

// PAN-6698: gh goes through the metered door. Route it into the same fake by its command line.
const mockRunGh = vi.hoisted(() => vi.fn((args: string[], _options?: Record<string, unknown>) => mockExecAsync(['gh', ...args].join(' '))));
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mockRunGh }));
// PAN-7618: the step after a merge asks who closed a ticket before it reopens it. No test asks GitHub.
vi.mock('../../../../src/lib/github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: async () => { throw new Error('no GitHub in tests'); } }));

vi.mock('child_process', () => {
  (mockExec as any)[Symbol.for('nodejs.util.promisify.custom')] = mockExecAsync;
  return {
    spawn: mockSpawn,
    exec: mockExec,
    execFile: mockExec,
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn().mockReturnValue(''),
    writeFileSync: vi.fn(),
    existsSync: vi.fn().mockReturnValue(false),
    mkdirSync: vi.fn(),
    appendFileSync: vi.fn(),
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    writeFile: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: mockLoadConfigSync,
}));

vi.mock('../../../../src/lib/paths.js', () => ({
  OVERDECK_HOME: '/tmp/overdeck-test',
  AGENTS_DIR: '/tmp/overdeck-test/agents',
  COSTS_DIR: '/tmp/overdeck-test/costs',
  getOverdeckHome: vi.fn(() => '/tmp/overdeck-test'),
  getCanonicalOverdeckHome: vi.fn(() => '/tmp/overdeck-test'),
  PROJECT_DOCS_SUBDIR: 'docs',
  PROJECT_PRDS_SUBDIR: 'prds',
  PROJECT_PRDS_ACTIVE_SUBDIR: 'active',
  PROJECT_PRDS_PLANNED_SUBDIR: 'planned',
  PROJECT_PRDS_COMPLETED_SUBDIR: 'completed',
  packageRoot: '/tmp/overdeck-test',
}));

vi.mock('../../../../src/lib/tmux.js', () => ({
  sendKeys: vi.fn(() => Effect.void),
  sessionExists: vi.fn(() => Effect.succeed(false)),
  sessionExistsSync: vi.fn().mockReturnValue(false),
  sessionExistsAsync: vi.fn().mockResolvedValue(false),
  listSessionNames: vi.fn(() => Effect.succeed([])),
  listSessionNamesAsync: vi.fn().mockResolvedValue([]),
  killSession: vi.fn(() => Effect.void),
  killSessionSync: vi.fn(() => Effect.void),
  killSessionAsync: vi.fn().mockResolvedValue(undefined),
}));

// PAN-5279: the post-merge epic check reads the tracker; keep these tests offline.
vi.mock('../../../../src/lib/overdeck/derived-issue-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/derived-issue-state.js')>()),
  readIssueFromTracker: async () => null,
}));
vi.mock('../../../../src/lib/tracker-utils.js', () => ({
  resolveGitHubIssue: vi.fn().mockReturnValue({ isGitHub: true, owner: 'test', repo: 'test', number: 2468 }),
  resolveTrackerType: vi.fn().mockReturnValue('github'),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssue: vi.fn().mockReturnValue(null),
  resolveProjectFromIssueSync: vi.fn().mockReturnValue(null),
  getProjectSync: vi.fn().mockReturnValue(null),
  findProjectByPath: vi.fn().mockReturnValue(null),
  loadProjectsConfig: vi.fn().mockReturnValue({ projects: {} }),
  loadProjectsConfigSync: vi.fn().mockReturnValue({ projects: {} }),
}));

vi.mock('../../../../src/lib/cloister/specialists.js', () => ({
  getTmuxSessionName: vi.fn().mockReturnValue('test-session'),
  spawnEphemeralSpecialist: vi.fn().mockResolvedValue({ success: false }),
  isRunning: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../../../src/lib/cloister/validation.js', () => ({
  runMergeValidation: vi.fn(),
  autoRevertMerge: vi.fn(),
  runQualityGates: vi.fn(),
}));

vi.mock('../../../../src/lib/activity-log.js', () => ({
  logActivity: vi.fn(),
}));

vi.mock('../../../../src/lib/review-status.js', () => ({
  getReviewStatusSync: vi.fn().mockReturnValue(null),
  setReviewStatus: vi.fn(),
  setReviewStatusSync: mockSetReviewStatusSync,

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));

vi.mock('../../../../src/lib/memory/cli.js', () => ({
  createResetMarker: mockCreateResetMarker,
}));

vi.mock('../../../../src/lib/git-utils.js', () => ({
  cleanupStaleLocks: vi.fn().mockResolvedValue({ found: [], removed: [], errors: [] }),
}));

vi.mock('../../../../src/lib/github-app-installations.js', () => ({
  // PAN-5153: coverage follows isGitHubAppConfigured().
  appCoversRepo: async () => mockIsGitHubAppConfigured(),
}));

vi.mock('../../../../src/lib/github-app.js', () => ({
  isGitHubAppConfigured: mockIsGitHubAppConfigured,
  listPullRequestsForHead: mockListPullRequestsForHead,
}));

vi.mock('../../../../src/lib/merge-set.js', () => ({
  getMergeSet: vi.fn().mockReturnValue({ repos: [{ repoKey: 'overdeck' }] }),
}));

vi.mock('../../../../src/lib/lifecycle/orphaned-tasks-sweep.js', () => ({
  sweepOrphanedTasks: mockSweepOrphanedTasks,
}));

import { postMergeLifecycle, resetPostMergeState } from '../../../../src/lib/cloister/merge-agent.js';

const ISSUE_ID = 'PAN-2468';
const PROJECT_PATH = '/tmp/test-project';
const SOURCE_BRANCH = 'feature/pan-2468';

function setAutoRetro(enabled: boolean | undefined) {
  mockLoadConfigSync.mockReturnValue({
    config: enabled === undefined
      ? {}
      : { knowledge: { postMergeAutoRetro: enabled } },
  });
}

describe('postMergeLifecycle post-merge knowledge retro', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecAsync.mockImplementation(defaultExecAsync);
    mockSpawn.mockReturnValue(mockSpawnChild);
    mockIsGitHubAppConfigured.mockReturnValue(false);
    mockListPullRequestsForHead.mockResolvedValue([]);
    resetPostMergeState(ISSUE_ID);
    setAutoRetro(undefined);
  });

  it('spawns exactly one retro run when enabled and a duplicate lifecycle call is concurrent', async () => {
    setAutoRetro(true);

    await Promise.all([
      postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH, { skipDeploy: true }),
      postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH, { skipDeploy: true }),
    ]);

    expect(mockSpawn).toHaveBeenCalledOnce();
    expect(mockSpawn).toHaveBeenCalledWith('pan', ['knowledge', ISSUE_ID, '--retro'], {
      cwd: PROJECT_PATH,
      detached: true,
      stdio: 'ignore',
    });
    expect(mockUnref).toHaveBeenCalledOnce();
  }, 30_000);

  it('does not spawn when disabled or absent', async () => {
    setAutoRetro(false);
    await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH, { skipDeploy: true });
    expect(mockSpawn).not.toHaveBeenCalled();

    resetPostMergeState(ISSUE_ID);
    setAutoRetro(undefined);
    await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH, { skipDeploy: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  }, 30_000);

  it('logs retro spawn failure and does not reject postMergeLifecycle', async () => {
    setAutoRetro(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockSpawn.mockImplementation(() => {
      throw new Error('spawn ENOENT');
    });

    await expect(postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH, { skipDeploy: true })).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Post-merge knowledge retro spawn failed'));
    warn.mockRestore();
  }, 30_000);
});

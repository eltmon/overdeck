/**
 * Tests that post-merge cleanup does not wait for the release engine.
 *
 * PAN-399: triggerPostMergeReleaseIfConfigured used to be awaited inside
 * postMergeLifecycle, blocking task compaction, agent pausing, and tmux
 * cleanup while runRelease polled health and ran smoke tests. These tests
 * verify the trigger is fired asynchronously and cleanup proceeds.
 */

import { Effect } from 'effect';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Deferred release promise ──────────────────────────────────────────────────
let releaseResolve: (() => void) | null = null;
let releaseStarted = false;
const mockRunRelease = vi.hoisted(() =>
  vi.fn(async () => {
    releaseStarted = true;
    return new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
  }),
);

// ── Track cleanup side effects ────────────────────────────────────────────────
const mockCleanupMergedLabels = vi.hoisted(() => vi.fn(() => Effect.succeed({ success: true, skipped: true, details: ['skipped'] })));
// PAN-5112: a small state.json store. The work and strike agents have state
// and a live terminal; the planning agent has neither.
const agentStore = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const mockSetAgentPaused = vi.hoisted(() => vi.fn((agentId: string, reason?: string) => {
  const state = agentStore.get(agentId);
  if (!state) return Effect.succeed(null);
  Object.assign(state, { paused: true, pausedReason: reason, stoppedByPause: true });
  return Effect.succeed({ ...state });
}));
const mockGetAgentState = vi.hoisted(() => vi.fn((agentId: string) => {
  const state = agentStore.get(agentId);
  return state ? { ...state } : null;
}));
const mockSaveAgentState = vi.hoisted(() => vi.fn((state: Record<string, unknown>) => {
  agentStore.set(state.id as string, { ...state });
  return Effect.void;
}));
const mockSessionExists = vi.hoisted(() => vi.fn((agentId: string) => Effect.succeed(agentStore.has(agentId))));
const mockKillSession = vi.hoisted(() => vi.fn(() => Effect.void));
const mockCreateResetMarker = vi.hoisted(() => vi.fn(async (input: unknown) => ({ id: 'reset-1', ...(input as Record<string, unknown>) })));
const mockSetReviewStatusSync = vi.hoisted(() => vi.fn());
const mockKillAllReviewerSessions = vi.hoisted(() => vi.fn(async () => ({ killed: [] as string[] })));
const mockEnqueueMergedDockerCleanup = vi.hoisted(() => vi.fn());
const mockTeardownWorkspaceDockerByNamePromise = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ networkRemoved: true, steps: ['Removed network'] }),
);
const mockTransitionState = vi.hoisted(() => ({ shouldFail: false }));

// ── child_process / fs mocks ──────────────────────────────────────────────────
const mockExecAsync = vi.hoisted(() =>
  vi.fn(async (cmd: string) => {
    if (cmd.includes('gh pr list')) {
      return { stdout: '[{"number":399,"state":"closed","mergedAt":"2026-07-12T00:00:00Z","isCrossRepository":false}]', stderr: '' };
    }
    if (cmd.includes('gh label create')) return { stdout: '', stderr: '' };
    if (mockTransitionState.shouldFail && cmd.includes('gh issue edit') && cmd.includes('--add-label')) {
      throw new Error('tracker transition failed');
    }
    if (cmd.includes('gh issue edit')) return { stdout: '', stderr: '' };
    if (cmd.includes('git rev-parse --verify')) return { stdout: 'deadbeef\n', stderr: '' };
    if (cmd.includes('git merge-base --is-ancestor')) return { stdout: '', stderr: '' };
    return { stdout: '', stderr: '' };
  }),
);

const mockExec = vi.hoisted(() =>
  vi.fn((cmd: string, optionsOrCb?: any, maybeCb?: any) => {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
    if (typeof callback === 'function') {
      mockExecAsync(cmd).then(
        ({ stdout, stderr }) => callback(null, stdout, stderr),
        (error) => callback(error, '', error instanceof Error ? error.message : String(error)),
      );
    }
  }),
);

// PAN-6698: gh goes through the metered door. Route it into the same fake by its command line.
const mockRunGh = vi.hoisted(() => vi.fn((args: string[], _options?: Record<string, unknown>) => mockExecAsync(['gh', ...args].join(' '))));
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mockRunGh }));

vi.mock('child_process', () => {
  (mockExec as any)[Symbol.for('nodejs.util.promisify.custom')] = mockExecAsync;
  return {
    exec: mockExec,
    execFile: mockExec,
    spawn: vi.fn(() => ({ pid: 12345, unref: vi.fn(), once: vi.fn() })),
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

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(false),
    mkdirSync: vi.fn(),
    appendFileSync: vi.fn(),
    readFileSync: vi.fn().mockReturnValue(''),
    writeFileSync: vi.fn(),
  };
});

// ── Dependency mocks ──────────────────────────────────────────────────────────
vi.mock('../../../../src/lib/tmux.js', () => ({
  sendKeys: vi.fn(() => Effect.void),
  sendKeysAsync: vi.fn().mockResolvedValue(undefined),
  sessionExists: mockSessionExists,
  sessionExistsSync: vi.fn().mockReturnValue(false),
  sessionExistsAsync: vi.fn().mockResolvedValue(false),
  listSessionNames: vi.fn(() => Effect.succeed([])),
  listSessionNamesAsync: vi.fn().mockResolvedValue([]),
  killSession: mockKillSession,
  killSessionSync: vi.fn(() => Effect.void),
  killSessionAsync: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn(async () => ''),
}));

// PAN-3947: post-merge closes terminals through the terminal backend. Model a
// tmux host: closing an agent's terminal kills its tmux session, and there are
// no Herdr panes to close by issue token.
vi.mock('../../../../src/lib/terminal-backends/launch.js', () => ({
  closeAgentPane: vi.fn(async (agentId: string) => {
    if (!(await Effect.runPromise(mockSessionExists(agentId)))) return false;
    await Effect.runPromise(mockKillSession(agentId));
    return true;
  }),
  closeIssuePanes: vi.fn(async () => []),
}));

// PAN-5396: a failed close is retried only for an agent whose pane is still live.
const livePanes = vi.hoisted(() => new Set<string>());
vi.mock('../../../../src/lib/agents/liveness.js', () => ({
  isAlive: vi.fn(async (agentId: string) => (livePanes.has(agentId)
    ? { alive: true, paneAlive: true }
    : { alive: false, reason: 'no-session' })),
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

// PAN-5279: the post-merge epic check reads the tracker; keep these tests offline.
const trackerIssue = vi.hoisted(() => ({ value: null as { open: boolean; labels: string[] } | null }));
vi.mock('../../../../src/lib/overdeck/derived-issue-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/derived-issue-state.js')>()),
  readIssueFromTracker: async () => trackerIssue.value,
}));
vi.mock('../../../../src/lib/tracker-utils.js', () => ({
  resolveGitHubIssue: vi.fn().mockReturnValue({ isGitHub: true, owner: 'test', repo: 'test', number: 399 }),
  resolveTrackerType: vi.fn().mockReturnValue('github'),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssue: vi.fn().mockReturnValue({ projectKey: 'overdeck' }),
  resolveProjectFromIssueSync: vi.fn().mockReturnValue({ projectKey: 'overdeck' }),
  getProjectSync: vi.fn().mockReturnValue({
    name: 'Overdeck',
    path: '/repo/overdeck',
    release: {
      components: {
        api: { trigger: 'auto', smoke_test: 'npm run smoke:api' },
      },
    },
  }),
  findProjectByPath: vi.fn().mockReturnValue(null),
  loadProjectsConfig: vi.fn().mockReturnValue({ projects: {} }),
  loadProjectsConfigSync: vi.fn().mockReturnValue({ projects: {} }),
}));

vi.mock('../../../../src/lib/review-status.js', () => ({
  getReviewStatusSync: vi.fn().mockReturnValue(null),
  setReviewStatusSync: mockSetReviewStatusSync,
  setReviewStatus: vi.fn(),

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));

vi.mock('../../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: vi.fn(() => ({ config: { knowledge: { postMergeAutoRetro: false } } })),
}));

vi.mock('../../../../src/lib/memory/cli.js', () => ({
  createResetMarker: mockCreateResetMarker,
}));

vi.mock('../../../../src/lib/git-utils.js', () => ({
  cleanupStaleLocks: vi.fn().mockResolvedValue({ found: [], removed: [], errors: [] }),
}));

vi.mock('../../../../src/lib/github-app-installations.js', () => ({
  // PAN-5153: no repository is covered, matching isGitHubAppConfigured() === false.
  appCoversRepo: async () => false,
}));

vi.mock('../../../../src/lib/github-app.js', () => ({
  isGitHubAppConfigured: vi.fn().mockReturnValue(false),
  listPullRequestsForHead: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../../src/lib/merge-set.js', () => ({
  getMergeSet: vi.fn().mockReturnValue({ repos: [{ repoKey: 'overdeck' }] }),
}));

vi.mock('../../../../src/lib/activity-log.js', () => ({
  logActivity: vi.fn(),
}));

vi.mock('../../../../src/lib/lifecycle/label-cleanup.js', () => ({
  cleanupMergedLabels: mockCleanupMergedLabels,
}));

// PAN-7541: off by default, so that the tests below see the two steps.
const oneWrite = vi.hoisted(() => ({ possible: vi.fn(() => false), write: vi.fn() }));
vi.mock('../../../../src/lib/cloister/merged-ticket-write.js', () => ({ writesLabelsAtOnce: oneWrite.possible, writeMergedTicket: oneWrite.write }));

vi.mock('../../../../src/lib/cloister/merged-docker-cleanup-worker.js', () => ({
  enqueueMergedDockerCleanup: mockEnqueueMergedDockerCleanup,
}));

vi.mock('../../../../src/lib/workspace-manager/docker.js', () => ({
  teardownWorkspaceDockerByName: mockTeardownWorkspaceDockerByNamePromise,
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  setAgentPaused: mockSetAgentPaused,
  getAgentState: mockGetAgentState,
  saveAgentState: mockSaveAgentState,
  // The real stop write, so the test proves it keeps the pause.
  markAgentStoppedState: (...args: Parameters<typeof markAgentStoppedState>) => markAgentStoppedState(...args),
}));

vi.mock('../../../../src/lib/cloister/review-agent.js', () => ({
  killAllReviewerSessions: mockKillAllReviewerSessions,
}));

vi.mock('../../../../src/lib/release/release-engine.js', () => ({
  runRelease: mockRunRelease,
}));

vi.mock('../../../../src/lib/cloister/validation.js', () => ({
  runMergeValidation: vi.fn(),
  autoRevertMerge: vi.fn(),
  runQualityGates: vi.fn(),
}));

vi.mock('../../../../src/lib/cloister/specialists.js', () => ({
  getTmuxSessionName: vi.fn().mockReturnValue('test-session'),
  spawnEphemeralSpecialist: vi.fn().mockResolvedValue({ success: false }),
  isRunning: vi.fn().mockResolvedValue(false),
}));

// ── Subject ───────────────────────────────────────────────────────────────────
import { markAgentStoppedState } from '../../../../src/lib/agents/agent-state.js';
import { postMergeLifecycle, resetPostMergeState } from '../../../../src/lib/cloister/merge-agent.js';

const ISSUE_ID = 'PAN-399';
const PROJECT_PATH = '/tmp/test-project';
const SOURCE_BRANCH = 'feature/pan-399';

describe('postMergeLifecycle — release trigger does not block cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPostMergeState(ISSUE_ID);
    releaseResolve = null;
    releaseStarted = false;
    mockTransitionState.shouldFail = false;
    agentStore.clear();
    livePanes.clear();
    for (const id of ['agent-pan-399', 'strike-pan-399']) {
      agentStore.set(id, { id, issueId: ISSUE_ID, role: id.startsWith('agent-') ? 'work' : 'strike', status: 'running' });
    }
    mockTeardownWorkspaceDockerByNamePromise.mockResolvedValue({ networkRemoved: true, steps: ['Removed network'] });
  });

  afterEach(() => {
    // Ensure any pending release promise resolves so the test file can exit.
    if (releaseResolve) releaseResolve();
  });

  it('runs post-merge cleanup while the release engine is still pending', async () => {
    const lifecyclePromise = postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);

    // Wait for the release engine to have started but NOT resolve it yet.
    // The release path begins behind several dynamic imports. Under the full
    // parallel suite those imports can take longer than waitFor's 1s default;
    // this assertion is about ordering, not wall-clock performance.
    await vi.waitFor(() => expect(releaseStarted).toBe(true), { timeout: 10_000 });

    // Cleanup must have proceeded before release resolves. Task compaction and
    // the orphaned-task sweep were retired with beads (PAN-2648); the surviving
    // cleanup steps are label cleanup, agent pausing, and the reset marker.
    expect(mockCleanupMergedLabels).toHaveBeenCalled();
    expect(mockSetAgentPaused).toHaveBeenCalledWith(
      `strike-${ISSUE_ID.toLowerCase()}`,
      'awaiting close-out (verify on main)',
      true,
    );
    expect(mockKillSession).toHaveBeenCalledWith(`strike-${ISSUE_ID.toLowerCase()}`);
    expect(mockCreateResetMarker).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mockTeardownWorkspaceDockerByNamePromise).toHaveBeenCalledWith(ISSUE_ID.toLowerCase(), { wipeVolumes: 'caches' }),
    );

    // Now let the release finish.
    expect(releaseResolve).not.toBeNull();
    releaseResolve!();

    await lifecyclePromise;
  }, 30_000);

  it('records the merged work agent as stopped and still paused after closing its terminal (PAN-5112)', async () => {
    await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);

    expect(mockKillSession).toHaveBeenCalledWith('agent-pan-399');
    for (const id of ['agent-pan-399', 'strike-pan-399']) {
      expect(agentStore.get(id)).toMatchObject({
        status: 'stopped',
        paused: true,
        pausedReason: 'awaiting close-out (verify on main)',
        stoppedAt: expect.any(String),
      });
      expect(agentStore.get(id)).not.toHaveProperty('stoppedByUser');
    }
    expect(agentStore.has('planning-pan-399')).toBe(false);
  });

  it('leaves the agent running when its terminal could not be closed', async () => {
    mockSessionExists.mockImplementation((agentId: string) => Effect.succeed(agentId === 'strike-pan-399'));
    try {
      await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      expect(agentStore.get('agent-pan-399')).toMatchObject({ status: 'running', paused: true });
      expect(agentStore.get('strike-pan-399')).toMatchObject({ status: 'stopped', paused: true });
    } finally {
      mockSessionExists.mockImplementation((agentId: string) => Effect.succeed(agentStore.has(agentId)));
    }
  });

  it('runs name-based teardown before a verifying-on-main tracker transition fails', async () => {
    mockTransitionState.shouldFail = true;

    await expect(
      postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH),
    ).rejects.toThrow('tracker transition failed');

    expect(mockTeardownWorkspaceDockerByNamePromise).toHaveBeenCalledWith(ISSUE_ID.toLowerCase(), { wipeVolumes: 'caches' });
  });

  // PAN-5396: the merge is the fact; a failed tracker write must not keep the agent alive.
  it('pauses the merged agents and closes their terminals when the verifying-on-main transition fails', async () => {
    mockTransitionState.shouldFail = true;

    await expect(postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH)).rejects.toThrow('tracker transition failed');

    expect(mockKillSession).toHaveBeenCalledWith('agent-pan-399');
    for (const id of ['agent-pan-399', 'strike-pan-399']) {
      expect(agentStore.get(id)).toMatchObject({ status: 'stopped', paused: true });
    }
  });

  it('frees the merged agents before the Docker teardown step runs', async () => {
    // A restart during teardown kills everything after it; the agent must already be free.
    let stateAtTeardown: Record<string, unknown> | undefined;
    mockTeardownWorkspaceDockerByNamePromise.mockImplementationOnce(async () => {
      stateAtTeardown = { ...agentStore.get('agent-pan-399') };
      return { networkRemoved: true, steps: ['Removed network'] };
    });

    await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);

    expect(stateAtTeardown).toMatchObject({ status: 'stopped', paused: true });
  });

  it('retries the close once when the pane is still live', async () => {
    const { closeAgentPane } = await import('../../../../src/lib/terminal-backends/launch.js');
    const close = vi.mocked(closeAgentPane);
    livePanes.add('agent-pan-399');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    close.mockResolvedValueOnce(false);
    try {
      await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      expect(close.mock.calls.filter(([id]) => id === 'agent-pan-399')).toHaveLength(2);
      expect(agentStore.get('agent-pan-399')).toMatchObject({ status: 'stopped', paused: true });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('retrying once'));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not retry the close for an agent with no live pane', async () => {
    const { closeAgentPane } = await import('../../../../src/lib/terminal-backends/launch.js');
    const close = vi.mocked(closeAgentPane);
    mockSessionExists.mockImplementation((agentId: string) => Effect.succeed(agentId === 'strike-pan-399'));
    try {
      await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      expect(close.mock.calls.filter(([id]) => id === 'agent-pan-399')).toHaveLength(1);
    } finally {
      mockSessionExists.mockImplementation((agentId: string) => Effect.succeed(agentStore.has(agentId)));
    }
  });

  // PAN-5279: an open epic lands in slices; a slice merge must not mark it done.
  it('strips workflow labels but adds neither merged nor verifying-on-main for an open epic', async () => {
    trackerIssue.value = { open: true, labels: ['epic'] };
    // The verifying-on-main transition would throw here; for an epic it never runs.
    mockTransitionState.shouldFail = true;
    try {
      await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      expect(mockCleanupMergedLabels).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE_ID }), { addMergedLabel: false });
    } finally {
      trackerIssue.value = null;
    }
  });

  it('adds the merged label for a non-epic issue', async () => {
    await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
    expect(mockCleanupMergedLabels).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE_ID }), { addMergedLabel: true });
  });

  it('runs the verifying-on-main transition through gh with one argv element per value and no kill timer (PAN-6698)', async () => {
    await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);

    const options = { caller: 'lifecycle', cwd: PROJECT_PATH, timeout: 0 };
    const repo = ['--repo', 'test/test'];
    expect(mockRunGh).toHaveBeenCalledWith(
      ['label', 'create', 'verifying-on-main', ...repo, '--color', 'fbca04', '--description', 'Merged — awaiting verification on main', '--force'],
      options,
    );
    expect(mockRunGh).toHaveBeenCalledWith(['issue', 'edit', '399', ...repo, '--add-label', 'verifying-on-main'], options);
    expect(mockRunGh).toHaveBeenCalledWith(['issue', 'edit', '399', ...repo, '--remove-label', 'in-review'], options);
    expect(mockRunGh).toHaveBeenCalledWith(['issue', 'reopen', '399', ...repo], options);
  });

  it('ignores a failed label create, label removal and reopen, as `|| true` did (PAN-6698)', async () => {
    mockRunGh.mockImplementation(async (args: string[]) => {
      const cmd = ['gh', ...args].join(' ');
      if (cmd.includes('label create') || cmd.includes('--remove-label') || cmd.includes('issue reopen')) throw new Error('gh failed');
      return mockExecAsync(cmd);
    });
    try {
      await expect(postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH)).resolves.toBeUndefined();
      expect(mockRunGh).toHaveBeenCalledWith(expect.arrayContaining(['issue', 'reopen']), expect.anything());
    } finally {
      mockRunGh.mockImplementation((args: string[]) => mockExecAsync(['gh', ...args].join(' ')));
    }
  });

  describe('with the labels in one write (PAN-7541)', () => {
    beforeEach(() => { oneWrite.possible.mockReturnValue(true); oneWrite.write.mockReset().mockResolvedValue(true); });
    afterEach(() => { oneWrite.possible.mockReturnValue(false); });

    it('runs neither the label step nor a gh command for the ticket', async () => {
      mockCleanupMergedLabels.mockClear();
      await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      expect(oneWrite.write).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE_ID, number: 399 }), expect.objectContaining({ add: [expect.objectContaining({ name: 'verifying-on-main' })] }), expect.anything());
      expect(mockCleanupMergedLabels).not.toHaveBeenCalled();
      expect(mockRunGh.mock.calls.filter(([args]) => ['issue', 'label'].includes((args as string[])[0]!))).toEqual([]);
    });

    it('runs the label step when that write asks for it', async () => {
      mockCleanupMergedLabels.mockClear();
      oneWrite.write.mockImplementation(async (_ticket: unknown, _change: unknown, { oneByOne }: { oneByOne: () => Promise<void> }) => { await oneByOne(); return false; });
      await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      expect(mockCleanupMergedLabels).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE_ID }), { addMergedLabel: true });
      expect(mockRunGh).toHaveBeenCalledWith(expect.arrayContaining(['--add-label', 'verifying-on-main']), expect.anything());
    });

    it('fails the step when that write fails', async () => {
      oneWrite.write.mockRejectedValue(new Error('no right to it'));
      await expect(postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH)).rejects.toThrow('no right to it');
    });

    it('keeps the label step alone for an open epic', async () => {
      mockCleanupMergedLabels.mockClear();
      trackerIssue.value = { open: true, labels: ['epic'] };
      try {
        await postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH);
      } finally {
        trackerIssue.value = null;
      }
      expect(mockCleanupMergedLabels).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE_ID }), { addMergedLabel: false });
      expect(oneWrite.write).not.toHaveBeenCalled();
    });
  });

  it('queues retry ownership when teardown and tracker transition both fail', async () => {
    mockTransitionState.shouldFail = true;
    mockTeardownWorkspaceDockerByNamePromise.mockResolvedValueOnce({
      networkRemoved: false,
      steps: ['Network still present'],
    });

    await expect(
      postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH),
    ).rejects.toThrow('tracker transition failed');

    expect(mockEnqueueMergedDockerCleanup).toHaveBeenCalledWith(ISSUE_ID, { mergeVerified: true });
  });

  it('continues post-merge cleanup when Docker network teardown fails', async () => {
    const teardownError = new Error('network teardown failed');
    mockTeardownWorkspaceDockerByNamePromise.mockRejectedValueOnce(teardownError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await expect(postMergeLifecycle(ISSUE_ID, PROJECT_PATH, SOURCE_BRANCH)).resolves.toBeUndefined();

      expect(mockTeardownWorkspaceDockerByNamePromise).toHaveBeenCalledWith(ISSUE_ID.toLowerCase(), { wipeVolumes: 'caches' });
      expect(mockEnqueueMergedDockerCleanup).toHaveBeenCalledWith(ISSUE_ID, { mergeVerified: true });
      expect(mockSetAgentPaused).toHaveBeenCalled();
      expect(mockCreateResetMarker).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Docker cleanup queued for retry (non-fatal): network teardown failed'),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  spawnRun: vi.fn(),
  saveAgentStateProgram: vi.fn(),
  getAgentStateProgram: vi.fn(),
  getAgentState: vi.fn(),
  getAgentStateFileSync: vi.fn(),
  listAgentIdsByPrefix: vi.fn(),
  removeAgent: vi.fn(),
  getLatestSessionId: vi.fn(),
  resumeAgent: vi.fn(),
  wipeAgentStateDirs: vi.fn(),
  listSessionNames: vi.fn(),
  isPaneDead: vi.fn(),
  killSession: vi.fn(),
  killSessionSync: vi.fn(),
  emitActivityEntry: vi.fn(),
  setReviewStatus: vi.fn(),
  setReviewStatusSync: vi.fn(),
  buildReviewContext: vi.fn(),
  formatTier1Summary: vi.fn(),
  clearFeedbackFiles: vi.fn(),
  convergeRowFromVerdictOfRecord: vi.fn(),
  notifyPipeline: vi.fn(),
  recordReviewDispatchFailure: vi.fn(async () => undefined),
  recordReviewDispatch: vi.fn(async () => undefined),
  isDeftPipelineIssue: vi.fn(async () => false),
  databaseError: { current: null as Error | null },
}));

vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: mocks.isDeftPipelineIssue }));

// PAN-7867: the real route recorder writes to this file's own overdeck.db, which can be made to fail.
vi.mock('../../overdeck/infra.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../overdeck/infra.js')>();
  return {
    ...actual,
    getOverdeckDatabase: (...args: Parameters<typeof actual.getOverdeckDatabase>) => {
      if (mocks.databaseError.current) throw mocks.databaseError.current;
      return actual.getOverdeckDatabase(...args);
    },
  };
});

// PAN-5786: the server's dispatch row, which every polyrepo approval is proven against.
vi.mock('../reviewed-heads-record.js', () => ({ recordReviewDispatch: mocks.recordReviewDispatch }));

vi.mock('child_process', () => ({
  exec: mocks.exec,
  execFile: vi.fn(),
}));

vi.mock('../../agents.js', () => ({
  stopAgent: vi.fn(() => Effect.void),
  spawnRun: mocks.spawnRun,
  saveAgentState: mocks.saveAgentStateProgram,
  saveAgentStateProgram: mocks.saveAgentStateProgram,
  getAgentStateProgram: mocks.getAgentStateProgram,
  getAgentState: mocks.getAgentState,
  getLatestSessionId: mocks.getLatestSessionId,
  resumeAgent: mocks.resumeAgent,
  wipeAgentStateDirs: mocks.wipeAgentStateDirs,
  messageAgent: vi.fn(),
}));

vi.mock('../../agents/agent-state.js', () => ({
  getAgentState: mocks.getAgentStateFileSync,
}));

vi.mock('../../overdeck/agents.js', () => ({
  listAgentIdsByPrefix: mocks.listAgentIdsByPrefix,
}));

vi.mock('../../agents/removal.js', () => ({
  removeAgent: mocks.removeAgent,
}));

vi.mock('../../tmux.js', () => ({
  listSessionNames: mocks.listSessionNames,
  isPaneDead: mocks.isPaneDead,
  killSession: mocks.killSession,
  killSessionSync: mocks.killSession,
}));

// PAN-3939: the dispatch guard asks the liveness oracle and the reviewer kill
// closes through the terminal backend. Both are modeled on the tmux mocks above
// so these tests keep their session-list / pane-dead / kill semantics.
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agents/liveness.js')>(),
  isAlive: vi.fn(async (agentId: string) => {
    let names: readonly string[];
    try {
      names = await Effect.runPromise(mocks.listSessionNames() as Effect.Effect<readonly string[], Error>);
    } catch {
      return { alive: false, reason: 'runtime-indeterminate' };
    }
    if (!names.includes(agentId)) return { alive: false, reason: 'no-session' };
    return await Effect.runPromise(mocks.isPaneDead(agentId) as Effect.Effect<boolean>)
      ? { alive: false, reason: 'pane-dead' }
      : { alive: true, paneAlive: true };
  }),
}));

vi.mock('../../terminal-backends/launch.js', () => ({
  closeAgentPaneDetailed: vi.fn(async (agentId: string) => {
    try {
      await Effect.runPromise(mocks.killSession(agentId) as Effect.Effect<void, Error>);
      return { outcome: 'closed' };
    } catch (err) {
      return { outcome: 'failed', reason: String(err) };
    }
  }),
}));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: mocks.emitActivityEntry,
}));

// PAN-3917: the conflict gate asks the forge; keep the subprocess out of the test.
vi.mock('../pr-facts.js', () => ({
  getPrFacts: async (issueId: string) => ({
    issueId, forge: 'github', url: null, number: null, exists: true, open: true,
    merged: false, closed: false, draft: false, headSha: null, headBranch: null,
    reviewDecision: null, approved: false, changesRequested: false,
    mergeable: true, mergeableState: 'clean', checks: 'green',
  }),
}));

vi.mock('../../config-yaml.js', () => ({
  loadConfigSync: vi.fn(() => ({ config: {} })),
  loadProjectConfigSync: vi.fn(() => ({ config: {} })),
  configuredReviewMode: vi.fn(async () => null),
  resolveModel: vi.fn(() => 'sonnet'),
}));

vi.mock('../review-context.js', () => ({
  buildReviewContext: mocks.buildReviewContext,
  formatTier1Summary: mocks.formatTier1Summary,
}));

vi.mock('../review-monitor.js', () => ({
  REVIEW_SUB_ROLES: ['security'],
}));

vi.mock('../feedback-writer.js', () => ({
  clearFeedbackFiles: mocks.clearFeedbackFiles,
}));

vi.mock('../merge-verification.js', () => ({
  shouldSkipDispatchAsMerged: vi.fn(async () => ({ skip: false, reason: 'open' })),
  verifyMergedBeforeLifecycle: vi.fn(),
}));

vi.mock('../verdict-restore.js', () => ({
  convergeRowFromVerdictOfRecord: mocks.convergeRowFromVerdictOfRecord,
}));

vi.mock('../../pipeline-notifier.js', () => ({
  notifyPipeline: mocks.notifyPipeline,
}));

vi.mock('../review-dispatch-failure.js', () => ({
  recordReviewDispatchFailure: mocks.recordReviewDispatchFailure,
}));

import { getOverdeckDatabase } from '../../overdeck/infra.js';
import { buildReviewRolePrompt, purgeReviewAgentsForIssue, spawnReviewRoleForIssue } from '../review-agent.js';

describe('spawnReviewRoleForIssue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exec.mockImplementation((command: string, options: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const cb = typeof options === 'function' ? options : callback;
      const stdout = command.includes('rev-parse') ? 'abc12345\n' : '';
      cb?.(null, { stdout, stderr: '' });
      return {};
    });
    mocks.spawnRun.mockImplementation(async (issueId: string, role: string, options: { subRole?: string; workspace: string; model?: string }) => ({
      id: options.subRole ? `agent-${issueId.toLowerCase()}-review-${options.subRole}` : `agent-${issueId.toLowerCase()}-review`,
      issueId,
      workspace: options.workspace,
      harness: 'claude-code',
      role,
      model: options.model ?? 'sonnet',
      status: 'running',
      startedAt: '2026-05-18T00:00:00.000Z',
    }));
    mocks.saveAgentStateProgram.mockReturnValue(Effect.void);
    mocks.getAgentState.mockImplementation((id: string) => (id === 'agent-pan-1194' ? { hostOverride: true } : undefined));
    mocks.getAgentStateFileSync.mockReturnValue(undefined);
    mocks.getAgentStateFileSync.mockReturnValue(undefined);
    mocks.listAgentIdsByPrefix.mockReturnValue([]);
    mocks.removeAgent.mockResolvedValue({ removedDir: false, preservedTranscripts: 1 });
    mocks.getLatestSessionId.mockReturnValue(undefined);
    mocks.resumeAgent.mockResolvedValue({ success: false, reason: 'no session' });
    mocks.wipeAgentStateDirs.mockResolvedValue(undefined);
    mocks.listSessionNames.mockReturnValue(Effect.succeed([]));
    mocks.isPaneDead.mockReturnValue(Effect.succeed(false));
    mocks.killSession.mockReturnValue(Effect.void);
    mocks.buildReviewContext.mockResolvedValue({ manifestPath: undefined, changedFiles: [] });
    mocks.formatTier1Summary.mockReturnValue('shared review context');
    mocks.clearFeedbackFiles.mockResolvedValue(undefined);
    mocks.convergeRowFromVerdictOfRecord.mockResolvedValue({ converged: false });
  });

  it('dispatches quick review without convoy wait instructions', async () => {
    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-quick-contract',
      branch: 'feature/pan-1194',
    }));
    expect(result.success).toBe(true);
    const options = mocks.spawnRun.mock.calls[0][2];
    const prompt = options.prompt;
    expect(prompt).toContain('sole reviewer');
    expect(prompt).toContain('second coverage pass');
    expect(prompt).toContain('AC evidence');
    expect(prompt).not.toContain('STANDBY');
    expect(prompt).not.toContain('REVIEWER_READY');
    expect(prompt).not.toContain('synthesis.md');
  });

  describe('dispatch row (PAN-5786)', () => {
    const RUN = 'agent-pan-1194-review-abc12345';
    const expectRowBefore = (dispatchCall: { mock: { invocationCallOrder: number[] } }, mode: 'quick' | 'full') => {
      expect(mocks.recordReviewDispatch).toHaveBeenCalledWith({ issueId: 'PAN-1194', workspace: '/tmp/pan-5786-dispatch', runId: RUN, mode });
      // Written before the reviewer exists, so its verdict never arrives first.
      expect(mocks.recordReviewDispatch.mock.invocationCallOrder[0]).toBeLessThan(dispatchCall.mock.invocationCallOrder[0]!);
    };

    it('records a quick review run before spawning it', async () => {
      const result = await Effect.runPromise(spawnReviewRoleForIssue({ issueId: 'PAN-1194', workspace: '/tmp/pan-5786-dispatch', branch: 'feature/pan-1194', reviewMode: 'quick' }));
      expect(result.success).toBe(true);
      expectRowBefore(mocks.spawnRun, 'quick');
    });

    it('records a full review run before spawning it', async () => {
      await Effect.runPromise(spawnReviewRoleForIssue({ issueId: 'PAN-1194', workspace: '/tmp/pan-5786-dispatch', branch: 'feature/pan-1194', reviewMode: 'full' }));
      expectRowBefore(mocks.spawnRun, 'full');
    });

    it.each(['quick', 'full'] as const)('records a resumed %s review run before resuming it', async (mode) => {
      mocks.getAgentState.mockImplementation((id: string) => (id === 'agent-pan-1194-review' ? { id, model: 'sonnet', harness: 'claude-code' } : undefined));
      mocks.getLatestSessionId.mockReturnValue('session-1');
      mocks.resumeAgent.mockResolvedValue({ success: true, messageDelivered: true });

      await Effect.runPromise(spawnReviewRoleForIssue({ issueId: 'PAN-1194', workspace: '/tmp/pan-5786-dispatch', branch: 'feature/pan-1194', reviewMode: mode }));

      expect(mocks.resumeAgent).toHaveBeenCalled();
      expectRowBefore(mocks.resumeAgent, mode);
    });
  });

  describe('route record (PAN-7867)', () => {
    const RUN = 'agent-pan-1194-review-abc12345';
    const dispatch = (opts: Partial<Parameters<typeof spawnReviewRoleForIssue>[0]> = {}) =>
      Effect.runPromise(spawnReviewRoleForIssue({ issueId: 'PAN-1194', workspace: '/tmp/pan-7867-dispatch', branch: 'feature/pan-1194', ...opts }));
    const recorded = () => getOverdeckDatabase()
      .prepare('SELECT run_id, mode, rule FROM review_route_decisions ORDER BY id')
      .all<{ run_id: string | null; mode: string; rule: string }>();

    beforeEach(() => {
      mocks.databaseError.current = null;
      getOverdeckDatabase().exec('DELETE FROM review_route_decisions');
    });

    it('records one decision when a resume fails and a fresh start follows', async () => {
      mocks.getAgentState.mockImplementation((id: string) => (id === 'agent-pan-1194-review' ? { id, model: 'sonnet', harness: 'claude-code' } : undefined));
      mocks.getLatestSessionId.mockReturnValue('session-1');

      expect((await dispatch({ reviewMode: 'full' })).success).toBe(true);

      expect(mocks.resumeAgent).toHaveBeenCalled();
      expect(mocks.spawnRun).toHaveBeenCalled();
      expect(recorded()).toEqual([{ run_id: RUN, mode: 'full', rule: 'request' }]);
    });

    it('records a dispatch with no AI review', async () => {
      await dispatch({ reviewMode: 'none' });
      expect(recorded()).toEqual([{ run_id: null, mode: 'none', rule: 'request' }]);
    });

    it('records a Deft issue under Deft, whatever mode is configured', async () => {
      mocks.isDeftPipelineIssue.mockResolvedValueOnce(true);
      await dispatch();
      expect(mocks.spawnRun).not.toHaveBeenCalled();
      expect(recorded()).toEqual([{ run_id: null, mode: 'deft', rule: 'deft' }]);
    });

    it('records a strike as a strike, although it carries its mode', async () => {
      await dispatch({ reviewMode: 'quick', reviewKind: 'strike' });
      expect(recorded()).toEqual([{ run_id: RUN, mode: 'quick', rule: 'strike' }]);
    });

    it('starts the same review when the record cannot be written', async () => {
      const withRecord = await dispatch();
      const spawnedWithRecord = mocks.spawnRun.mock.calls;
      mocks.spawnRun.mockClear();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mocks.databaseError.current = new Error('database disk image is malformed');

      expect(await dispatch()).toEqual(withRecord);

      expect(mocks.spawnRun.mock.calls).toEqual(spawnedWithRecord);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not record the review route of PAN-1194'));
      warn.mockRestore();
    });
  });

  it('tells a strike reviewer there is no xBRIEF (PAN-4753 WI-5)', async () => {
    await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-strike-contract',
      branch: 'strike/pan-1194',
      reviewMode: 'quick',
      reviewKind: 'strike',
    }));
    const prompt = mocks.spawnRun.mock.calls[0][2].prompt;
    expect(prompt).toContain('This is a strike PR');
    expect(prompt).toContain('There is no xBRIEF');
    expect(prompt).toContain('sole reviewer');
  });

  it('leaves the strike paragraph out of a feature review', async () => {
    await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-quick-contract',
      branch: 'feature/pan-1194',
    }));
    expect(mocks.spawnRun.mock.calls[0][2].prompt).not.toContain('There is no xBRIEF');
  });

  it('keeps convoy wait, failure, and report obligations in the full dispatch', () => {
    const prompt = buildReviewRolePrompt({
      issueId: 'PAN-1194', workspace: '/tmp/full', branch: 'feature/pan-1194',
      runId: 'run-full', reviewDir: '/tmp/full/review', contextManifestPath: '/tmp/context.json',
    });
    expect(prompt).toContain('STANDBY');
    expect(prompt).toContain('REVIEWER_READY');
    expect(prompt).toContain('REVIEWER_FAILED');
    expect(prompt).toContain('REVIEWER_TIMEOUT');
    expect(prompt).toContain('block approval');
    expect(prompt).toContain('Operator-requested early reads');
    expect(prompt).toContain('STALE-SIGNAL GUARD');
    expect(prompt).toContain('synthesis.md');
    expect(prompt).toContain('--run-id "run-full"');
    expect(prompt).not.toContain('sole reviewer');
  });

  it('inherits host override from the completed work agent for the review spawn', async () => {
    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-host-override',
      branch: 'feature/pan-1194',
    }));

    expect(result.success).toBe(true);
    expect(mocks.getAgentState).toHaveBeenCalledWith('agent-pan-1194');
    expect(mocks.spawnRun).toHaveBeenCalledWith(
      'PAN-1194',
      'review',
      expect.objectContaining({ allowHost: true, workspace: '/tmp/pan-review-host-override' }),
    );
  });


  it('threads explicit model and harness overrides to the review spawn', async () => {
    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-harness',
      branch: 'feature/pan-1194',
      model: 'gpt-5.5',
      harness: 'ohmypi',
    }));

    expect(result.success).toBe(true);
    expect(mocks.spawnRun).toHaveBeenCalledWith(
      'PAN-1194',
      'review',
      expect.objectContaining({ model: 'gpt-5.5', harness: 'ohmypi', workspace: '/tmp/pan-review-harness' }),
    );
  });

  it('PAN-2534: replaces a lingering review session whose run identity is missing', async () => {
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1194-review']));
    mocks.getAgentStateFileSync.mockReturnValue(undefined);

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-stale',
      branch: 'feature/pan-1194',
    }));

    expect(result.success).toBe(true);
    expect(mocks.killSession).toHaveBeenCalledWith('agent-pan-1194-review');
    expect(mocks.spawnRun).toHaveBeenCalled();
  });

  it('aborts force replacement when a live review session cannot be stopped', async () => {
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1194-review']));
    mocks.killSession.mockReturnValue(Effect.fail(new Error('tmux refused')));

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-stop-failed',
      branch: 'feature/pan-1194',
      force: true,
    }));

    expect(result).toEqual({
      success: false,
      message: 'Review replacement aborted — could not stop agent-pan-1194-review',
      error: 'Review sessions still live: agent-pan-1194-review',
    });
    expect(mocks.wipeAgentStateDirs).not.toHaveBeenCalled();
    expect(mocks.spawnRun).not.toHaveBeenCalled();
  });

  it('aborts force replacement when live review sessions cannot be enumerated', async () => {
    mocks.listSessionNames.mockReturnValue(Effect.fail(new Error('tmux unavailable')));

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-list-failed',
      branch: 'feature/pan-1194',
      force: true,
    }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('agent-pan-1194-review');
    expect(mocks.wipeAgentStateDirs).not.toHaveBeenCalled();
    expect(mocks.spawnRun).not.toHaveBeenCalled();
  });


  it('PAN-7497: the guard, the conflict gate and the context share one read of the pull request', async () => {
    const { shouldSkipDispatchAsMerged } = await import('../merge-verification.js');
    const gate = await import('../conflict-gate.js');
    const built = vi.spyOn(gate, 'buildRealConflictGateDeps');
    const facts = vi.spyOn(await import('../pr-facts.js'), 'getPrFacts').mockResolvedValue({ open: false } as never);
    mocks.buildReviewContext.mockClear();
    vi.mocked(shouldSkipDispatchAsMerged).mockClear();
    await Effect.runPromise(spawnReviewRoleForIssue({ issueId: 'PAN-1194', workspace: '/tmp/pan-review-shared', branch: 'feature/pan-1194' }));

    const listPullRequests = vi.mocked(shouldSkipDispatchAsMerged).mock.calls[0]?.[1]?.listPullRequests;
    expect(listPullRequests).toBeTypeOf('function');
    await built.mock.calls[0]?.[0]?.getFacts?.('PAN-1194');
    expect(facts).toHaveBeenLastCalledWith('PAN-1194', {}, { listPullRequests });
    expect(mocks.buildReviewContext.mock.calls[0]?.[0].listPullRequests).toBe(listPullRequests);
    vi.restoreAllMocks();
  });

  it('PAN-5851: flags a dispatch the merged-PR guard refused, so the door records the skip once', async () => {
    const { shouldSkipDispatchAsMerged } = await import('../merge-verification.js');
    vi.mocked(shouldSkipDispatchAsMerged).mockResolvedValueOnce({ skip: true, reason: 'GitHub PR #1194 is merged' });

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-merged',
      branch: 'feature/pan-1194',
    }));

    expect(result).toEqual({
      success: false,
      skippedAsMerged: true,
      message: '[review-agent] Skipping review dispatch for PAN-1194 — GitHub PR #1194 is merged',
    });
    expect(mocks.spawnRun).not.toHaveBeenCalled();
  });

  it('does not clear pending feedback when the dispatch is skipped as already running (PR #3870 finding 4)', async () => {
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1194-review']));
    mocks.getAgentStateFileSync.mockReturnValue({ reviewRunId: 'agent-pan-1194-review-abc12345' });

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-current',
      branch: 'feature/pan-1194',
    }));

    expect(result.success).toBe(false);
    expect(result.message).toContain('already running');
    // A duplicate dispatch must not delete feedback the skipped cycle still owns.
    expect(mocks.clearFeedbackFiles).not.toHaveBeenCalled();
    expect(mocks.spawnRun).not.toHaveBeenCalled();
  });

  it('clears previous-cycle feedback once a real dispatch passes the checks', async () => {
    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace: '/tmp/pan-review-fresh',
      branch: 'feature/pan-1194',
    }));

    expect(result.success).toBe(true);
    expect(mocks.clearFeedbackFiles).toHaveBeenCalledWith('/tmp/pan-review-fresh');
  });


  it('re-dispatches a finished convoy when synthesis exists and a newer request is pending', async () => {
    const workspace = '/tmp/pan-review-finished-convoy';
    const reviewDir = `${workspace}/.pan/review/agent-pan-1194-review-abc12345`;
    const { mkdir, writeFile } = await import('fs/promises');
    await mkdir(reviewDir, { recursive: true });
    await writeFile(`${reviewDir}/synthesis.md`, '# Review complete\n');
    mocks.listSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1194-review']));
    mocks.getAgentStateFileSync.mockReturnValue({ reviewRunId: 'agent-pan-1194-review-abc12345' });
    mocks.listAgentIdsByPrefix.mockReturnValue(['agent-pan-1194-review']);
    mocks.getAgentStateFileSync.mockReturnValue({
      id: 'agent-pan-1194-review',
      issueId: 'PAN-1194',
      role: 'review',
      status: 'running',
      lastActivity: '2099-01-01T00:00:00.000Z',
    });

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-1194',
      workspace,
      branch: 'feature/pan-1194',
    }));

    expect(result.success).toBe(true);
    expect(mocks.killSession).toHaveBeenCalledWith('agent-pan-1194-review');
    expect(mocks.spawnRun).toHaveBeenCalled();
  });

  it('PAN-4506: returns success:false and records the dispatch failure when the kickoff was rejected', async () => {
    const { KickoffRejectedError } = await import('../../agents/kickoff-rejection.js');
    mocks.spawnRun.mockRejectedValueOnce(
      new KickoffRejectedError('agent-pan-4383-review', 'invalid_request: unexpected end of hex escape at line 1 column 4021'),
    );

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-4383',
      workspace: '/tmp/pan-review-dispatch-failed',
      branch: 'feature/pan-4383',
    }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('invalid_request');
    expect(mocks.recordReviewDispatchFailure).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-4383',
      workspace: '/tmp/pan-review-dispatch-failed',
      reviewer: 'agent-pan-4383-review',
      error: expect.stringContaining('invalid_request'),
    }));
  });

  it('does not record a dispatch failure for an ordinary spawn error', async () => {
    mocks.spawnRun.mockRejectedValueOnce(new Error('provider unreachable'));

    const result = await Effect.runPromise(spawnReviewRoleForIssue({
      issueId: 'PAN-4383',
      workspace: '/tmp/pan-review-dispatch-ordinary',
      branch: 'feature/pan-4383',
    }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('provider unreachable');
    expect(mocks.recordReviewDispatchFailure).not.toHaveBeenCalled();
  });

  it('purges every reviewer through canonical transcript-preserving removal', async () => {
    mocks.listAgentIdsByPrefix.mockReturnValue([
      'agent-pan-1194-review',
      'agent-pan-1194-review-correctness',
    ]);

    const result = await purgeReviewAgentsForIssue(undefined, 'PAN-1194');

    expect(mocks.removeAgent).toHaveBeenCalledTimes(2);
    expect(mocks.removeAgent).toHaveBeenCalledWith('agent-pan-1194-review');
    expect(mocks.removeAgent).toHaveBeenCalledWith('agent-pan-1194-review-correctness');
    expect(result.removed).toEqual([
      'agent-pan-1194-review',
      'agent-pan-1194-review-correctness',
    ]);
  });
});

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CONNECTION_LOST_FIXTURE = fileURLToPath(
  new URL('../../../fixtures/claude-code-connection-lost.jsonl', import.meta.url),
);

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn((): unknown => null),
  readAgentConnectionBreak: vi.fn(async (): Promise<unknown> => null),
  listAgentStates: vi.fn(),
  isIdle: vi.fn(),
  isAlive: vi.fn(),
  deliverAgentMessage: vi.fn(async () => ({ ok: true })),
  countUnpushedCommits: vi.fn(),
  readOpenPlanWork: vi.fn(async (_workspace: string): Promise<unknown> => null),
  getIssuePause: vi.fn((_issueId: string): { status: string } => ({ status: 'unpaused' })),
  liveAgentInventory: vi.fn(),
  capturePaneText: vi.fn(() => ''),
  reconcileClosedIssueAgents: vi.fn(async () => [] as string[]),
  isDeaconGloballyPaused: vi.fn(() => false),
  recoverUndispatchedReviews: vi.fn(async () => [] as string[]),
  recoverSilentReviewers: vi.fn(async () => [] as string[]),
  retryDeferredHandoffs: vi.fn(async () => [] as string[]),
  reapFinishedRemoteAgents: vi.fn(async () => [] as string[]),
  releaseHeldCodeRabbitFeedback: vi.fn(async () => [] as string[]),
  recoverAdvisoryFollowups: vi.fn(async () => [] as string[]),
  readRecordedAgentStopAt: vi.fn((): number | null => null),
  resumeCrashedWorkAgents: vi.fn(async () => [] as string[]),
  recoverNeverStartedWorkAgents: vi.fn(async (_now?: number, _overrides?: Record<string, unknown>) => [] as string[]),
  reconcileBudgetLaunches: vi.fn(async () => [] as string[]),
  requestBudgetCheckpoints: vi.fn(async () => [] as string[]),
  settleDeadAgentStates: vi.fn(async (_now?: number, _overrides?: Record<string, unknown>) => [] as string[]),
  watchFlywheelLoop: vi.fn(async () => [] as string[]),
  watchStartableOrderItems: vi.fn(async () => [] as string[]),
  surfaceVerificationDeferrals: vi.fn(async () => [] as string[]),
  surfaceVerificationFailures: vi.fn(async () => [] as string[]),
  logDeaconEvent: vi.fn(),
  runAutoCloseOutPass: vi.fn(async (_deps?: unknown, _log?: unknown) => {}),
}));

vi.mock('../../../../src/lib/overdeck/control-settings.js', () => ({
  isDeaconGloballyPaused: mocks.isDeaconGloballyPaused,
}));

vi.mock('../../../../src/lib/overdeck/event-reads.js', () => ({
  readRecordedAgentStopAt: mocks.readRecordedAgentStopAt,
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  listAgentStates: mocks.listAgentStates,
}));

// A pure factory (no importOriginal): liveness.ts's own module graph reaches
// src/lib/agents/agent-state.ts, which currently imports the deleted
// auto-resume-config.ts (another worker's file, not yet re-pointed) — loading
// the real module here would fail this test for a reason unrelated to
// deacon-lite. isConfirmedDead is one line; reimplement it directly.
vi.mock('../../../../src/lib/agents/liveness.js', () => ({
  isIdle: mocks.isIdle,
  isAlive: mocks.isAlive,
  isConfirmedDead: (verdict: { alive: boolean; reason?: string }) =>
    !verdict.alive && verdict.reason !== 'runtime-indeterminate',
}));

vi.mock('../../../../src/lib/agents/delivery.js', () => ({
  deliverAgentMessage: mocks.deliverAgentMessage,
}));

// PAN-6441: the real resolver, counted, so a test can see how often a tick lists workspaces.
vi.mock('../../../../src/lib/workspaces/resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/workspaces/resolver.js')>();
  return { ...actual, listWorkspaces: vi.fn(actual.listWorkspaces) };
});

vi.mock('../../../../src/lib/workspaces/git-state.js', () => ({
  countUnpushedCommits: mocks.countUnpushedCommits,
}));

// PAN-6963: the real agent-state module, with the operator-pause read controllable.
vi.mock('../../../../src/lib/agents/agent-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents/agent-state.js')>();
  return { ...actual, getIssuePause: mocks.getIssuePause };
});

// PAN-6963: the plan reader for the remaining-work nudge; its own tests cover the plan read.
vi.mock('../../../../src/lib/agents/agent-state-read.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../src/lib/agents/agent-state-read.js')>();
  return { ...real, getAgentState: mocks.getAgentState };
});

vi.mock('../../../../src/lib/agents/connection-break.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/agents/connection-break.js')>()),
  readAgentConnectionBreak: mocks.readAgentConnectionBreak,
}));

vi.mock('../../../../src/lib/cloister/stuck-work-remaining.js', () => ({
  readOpenPlanWork: mocks.readOpenPlanWork,
}));

// PAN-6963: the real journal, with the stuck-agent check's reader observable per test.
vi.mock('../../../../src/lib/cloister/pipeline-journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/cloister/pipeline-journal.js')>();
  return { ...actual, tryReadPipelineJournal: vi.fn(actual.tryReadPipelineJournal) };
});

// PAN-3917 FR-3/FR-11: liveness and pane text come from the SELECTED terminal
// backend's inventory, never a tmux census — a Herdr-hosted agent has no tmux
// session at all. The adapters keep the tmux behaviour inside themselves.
vi.mock('../../../../src/lib/terminal-backends/inventory.js', () => ({
  liveAgentInventory: mocks.liveAgentInventory,
  listLiveAgentPanes: async () => (await mocks.liveAgentInventory())?.panes ?? null,
  listLiveAgentIds: async () => {
    const inventory = await mocks.liveAgentInventory();
    return inventory === null ? null : new Set(inventory.panes.map((pane: { agentId: string }) => pane.agentId));
  },
  captureLiveAgentPaneText: (pane: { agentId: string }, lines: number) => mocks.capturePaneText(pane.agentId, lines),
}));

/** A tmux inventory holding the named agents, as the backend reports it. */
function inventory(agentIds: string[], backend: 'tmux' | 'herdr' = 'tmux') {
  return {
    backend,
    panes: agentIds.map((agentId) => ({
      backend, agentId, paneId: agentId, terminalId: agentId, state: 'working' as const,
    })),
  };
}

// PAN-4547: the automatic close-out pass reads GitHub; its own tests cover it.
vi.mock('../../../../src/lib/cloister/auto-close-out-patrol.js', () => ({
  runAutoCloseOutPass: mocks.runAutoCloseOutPass,
}));

vi.mock('../../../../src/lib/cloister/closed-issue-reaper.js', () => ({
  reconcileClosedIssueAgents: mocks.reconcileClosedIssueAgents,
}));

vi.mock('../../../../src/lib/cloister/undispatched-review-recovery.js', () => ({
  recoverUndispatchedReviews: mocks.recoverUndispatchedReviews,
}));

vi.mock('../../../../src/lib/cloister/silent-reviewer-recovery.js', () => ({
  recoverSilentReviewers: mocks.recoverSilentReviewers,
}));

vi.mock('../../../../src/lib/cloister/deferred-handoff.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/deferred-handoff.js')>()),
  retryDeferredHandoffs: mocks.retryDeferredHandoffs,
}));

vi.mock('../../../../src/lib/cloister/remote-reap-routine.js', () => ({
  reapFinishedRemoteAgents: mocks.reapFinishedRemoteAgents,
}));

vi.mock('../../../../src/lib/cloister/coderabbit-held-release.js', () => ({ releaseHeldCodeRabbitFeedback: mocks.releaseHeldCodeRabbitFeedback }));
vi.mock('../../../../src/lib/cloister/advisory-followup-patrol.js', () => ({
  recoverAdvisoryFollowups: mocks.recoverAdvisoryFollowups,
}));

vi.mock('../../../../src/lib/cloister/crashed-work-resume.js', () => ({
  resumeCrashedWorkAgents: mocks.resumeCrashedWorkAgents,
}));
// PAN-6792: the never-started routine types into panes; never run its real doors here.
vi.mock('../../../../src/lib/cloister/never-started-recovery.js', () => ({
  recoverNeverStartedWorkAgents: mocks.recoverNeverStartedWorkAgents,
}));
// PAN-6068: the settle routine writes agent state; never run its real doors here.
vi.mock('../../../../src/lib/cloister/budget-reconcile.js', () => ({ reconcileBudgetLaunches: mocks.reconcileBudgetLaunches }));
vi.mock('../../../../src/lib/cloister/budget-checkpoint.js', () => ({ requestBudgetCheckpoints: mocks.requestBudgetCheckpoints }));
vi.mock('../../../../src/lib/cloister/dead-agent-settle.js', () => ({
  settleDeadAgentStates: mocks.settleDeadAgentStates,
}));
vi.mock('../../../../src/lib/cloister/verification-failure-patrol.js', () => ({
  surfaceVerificationFailures: mocks.surfaceVerificationFailures,
}));
vi.mock('../../../../src/lib/cloister/deferred-verification-patrol.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/deferred-verification-patrol.js')>()),
  surfaceVerificationDeferrals: mocks.surfaceVerificationDeferrals,
}));
vi.mock('../../../../src/lib/cloister/flywheel-watchdog.js', () => ({
  watchFlywheelLoop: mocks.watchFlywheelLoop,
}));
vi.mock('../../../../src/lib/cloister/flywheel-startable-watch.js', () => ({
  watchStartableOrderItems: mocks.watchStartableOrderItems,
}));

vi.mock('../../../../src/lib/persistent-logger.js', () => ({
  logDeaconEvent: mocks.logDeaconEvent,
  logAgentLifecycle: vi.fn(),
}));

const {
  checkStuckWorkAgents,
  reconcileAgentLiveness,
  reapClosedIssueAgents,
  runClosedIssueReapPass,
  runDeaconLite,
  runDeaconLitePatrol,
  setPatrolRunObserver,
  getDeaconLiteStatus,
  startDeaconLite,
  stopDeaconLite,
  DEACON_LITE_INTERVAL_MS,
  setAgentStoppedNotifier,
  setAgentStatusChangedNotifier,
  __resetStuckWorkAgentCooldownForTests,
  __resetReportedDeadAgentsForTests,
  __resetClosedIssueReapForTests,
} = await import('../../../../src/lib/cloister/deacon-lite.js');
const { checkApiErrorAgents, __resetApiErrorRecoveryStateForTests } = await import('../../../../src/lib/cloister/deacon-api-recovery.js');
const { firstAnswerAsked, firstAnswerCame, firstAnswerFailed, holdForFirstAnswer, resetFirstAnswerForTests } = await import('../../../../src/lib/network/first-answer.js');
const { setGitHubLocalState } = await import('../../../../src/lib/github-state/local-state.js');
const { localStateFrom } = await import('../../../../src/lib/github-state/local-view.js');
const { listWorkspaces: listWorkspacesMock } = await import('../../../../src/lib/workspaces/resolver.js');
const { tryReadPipelineJournal: tryReadPipelineJournalMock } = await import('../../../../src/lib/cloister/pipeline-journal.js');

function workAgent(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'agent-pan-1',
    issueId: 'PAN-1',
    workspace: '/repo/workspaces/feature-pan-1',
    role: 'work',
    model: 'claude',
    status: 'running',
    startedAt: '2026-09-18T00:00:00.000Z',
    ...overrides,
  };
}

describe('deacon-lite', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-18T12:00:00.000Z'));
    vi.clearAllMocks();
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true });
    mocks.readOpenPlanWork.mockResolvedValue(null);
    mocks.getIssuePause.mockReturnValue({ status: 'unpaused' });
    mocks.liveAgentInventory.mockResolvedValue(inventory(['agent-pan-1']));
    mocks.capturePaneText.mockReturnValue('');
    mocks.reconcileClosedIssueAgents.mockResolvedValue([]);
    mocks.readRecordedAgentStopAt.mockReturnValue(null);
    mocks.resumeCrashedWorkAgents.mockResolvedValue([]);
    mocks.recoverNeverStartedWorkAgents.mockResolvedValue([]);
    mocks.settleDeadAgentStates.mockResolvedValue([]);
    __resetStuckWorkAgentCooldownForTests();
    __resetReportedDeadAgentsForTests();
    __resetApiErrorRecoveryStateForTests();
    __resetClosedIssueReapForTests();
    mocks.isDeaconGloballyPaused.mockReturnValue(false);
  });

  afterEach(() => {
    setPatrolRunObserver(null);
    stopDeaconLite();
    __resetClosedIssueReapForTests();
    vi.useRealTimers();
  });

  describe('checkStuckWorkAgents', () => {
    it('emits no nudge for a healthy fixture (not idle)', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.isIdle.mockReturnValue(false);

      const actions = await checkStuckWorkAgents();

      expect(actions).toEqual([]);
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    });

    it('nudges exactly once when idle 20+ minutes with unpushed commits', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.isIdle.mockReturnValue(true);
      mocks.countUnpushedCommits.mockResolvedValue(3);

      const actions = await checkStuckWorkAgents();

      expect(actions).toHaveLength(1);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'agent-pan-1',
        expect.stringContaining('idle'),
        'deacon-lite:checkStuckWorkAgents',
      );
    });

    it('does not nudge an idle agent with nothing unpushed', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.isIdle.mockReturnValue(true);
      mocks.countUnpushedCommits.mockResolvedValue(0);

      const actions = await checkStuckWorkAgents();

      expect(actions).toEqual([]);
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    });

    it('does not re-nudge the same agent within the hour cooldown', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.isIdle.mockReturnValue(true);
      mocks.countUnpushedCommits.mockResolvedValue(1);

      await checkStuckWorkAgents();
      const second = await checkStuckWorkAgents();

      expect(second).toEqual([]);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
    });

    describe('remaining-work trigger (PAN-6963)', () => {
      const MINUTE = 60_000;
      const threeOpenItems = { nextItem: { id: 'list-model', title: 'List model' }, openCount: 3, inProgress: false };
      const midItem = { nextItem: { id: 'list-model', title: 'List model' }, openCount: 3, inProgress: true };
      let lastWorkMs = 0;

      /** isIdle as liveness.ts answers it: work activity older than the threshold, on the faked clock. */
      function idleSinceLastWork(): void {
        mocks.isIdle.mockImplementation((_agentId: string, thresholdMs: number, now: number) => now - lastWorkMs > thresholdMs);
      }

      function paneInState(state: 'idle' | 'done' | 'working' | 'blocked' | 'unknown', backend: 'tmux' | 'herdr' = 'herdr') {
        return { backend, panes: [{ backend, agentId: 'agent-pan-1', paneId: 'w1:p1', terminalId: 't1', state }] };
      }

      beforeEach(() => {
        lastWorkMs = Date.now();
        idleSinceLastWork();
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.countUnpushedCommits.mockResolvedValue(0);
      });

      it('nudges once, naming the next item, when idle 21 minutes with 0 unpushed commits and 3 open items', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.liveAgentInventory.mockResolvedValue(paneInState('working', 'tmux'));
        vi.advanceTimersByTime(21 * MINUTE);

        const first = await checkStuckWorkAgents(Date.now());

        expect(first).toEqual(['checkStuckWorkAgents: nudged agent-pan-1 (idle 20+ min, 3 open item(s), next list-model)']);
        expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
        const message = mocks.deliverAgentMessage.mock.calls[0]?.[1] as string;
        expect(message).toContain('`list-model`');
        expect(message).toContain('pan task claim PAN-1 list-model');
        expect(message).toContain('3 open item(s)');

        vi.advanceTimersByTime(30 * MINUTE);
        const second = await checkStuckWorkAgents(Date.now());

        expect(second).toEqual([]);
        expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
      });

      it('does not nudge an idle agent whose plan has no open item', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(null);
        vi.advanceTimersByTime(21 * MINUTE);

        const actions = await checkStuckWorkAgents(Date.now());

        expect(actions).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('keeps the unpushed-commits message when the agent also has open items', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.countUnpushedCommits.mockResolvedValue(2);
        vi.advanceTimersByTime(21 * MINUTE);

        const actions = await checkStuckWorkAgents(Date.now());

        expect(actions).toEqual(['checkStuckWorkAgents: nudged agent-pan-1 (idle 20+ min, 2 unpushed commit(s))']);
        expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
          'agent-pan-1',
          expect.stringContaining('2 commit(s) not pushed'),
          'deacon-lite:checkStuckWorkAgents',
        );
      });

      it('nudges after 5 minutes when Herdr reads the turn as ended', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.liveAgentInventory.mockResolvedValue(paneInState('idle'));
        vi.advanceTimersByTime(4 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toEqual([]);

        vi.advanceTimersByTime(2 * MINUTE);
        const actions = await checkStuckWorkAgents(Date.now());

        expect(actions).toEqual(['checkStuckWorkAgents: nudged agent-pan-1 (idle 5+ min, 3 open item(s), next list-model)']);
        expect(mocks.countUnpushedCommits).not.toHaveBeenCalled();
      });

      it('treats a Herdr `done` pane as an ended turn', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.liveAgentInventory.mockResolvedValue(paneInState('done'));
        vi.advanceTimersByTime(6 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toHaveLength(1);
      });

      it.each(['working', 'unknown'] as const)('waits the full 20 minutes when the pane reads %s', async (state) => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.liveAgentInventory.mockResolvedValue(paneInState(state));
        vi.advanceTimersByTime(6 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('waits 20 minutes, not 5, for an agent that stopped mid-item, and says to finish it', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(midItem);
        mocks.liveAgentInventory.mockResolvedValue(paneInState('idle'));
        vi.advanceTimersByTime(6 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toEqual([]);

        vi.advanceTimersByTime(15 * MINUTE);
        const actions = await checkStuckWorkAgents(Date.now());

        expect(actions).toEqual(['checkStuckWorkAgents: nudged agent-pan-1 (idle 20+ min, 3 open item(s), next list-model)']);
        const message = mocks.deliverAgentMessage.mock.calls[0]?.[1] as string;
        expect(message).toContain('`list-model` (List model) is still in progress');
        expect(message).not.toContain('pan task claim');
      });

      it('does not nudge an operator-paused issue', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.countUnpushedCommits.mockResolvedValue(2);
        mocks.getIssuePause.mockReturnValue({ status: 'paused' });
        vi.advanceTimersByTime(21 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toEqual([]);
        expect(mocks.getIssuePause).toHaveBeenCalledWith('PAN-1');
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('does not nudge a Herdr pane waiting on a person', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        mocks.countUnpushedCommits.mockResolvedValue(2);
        mocks.liveAgentInventory.mockResolvedValue(paneInState('blocked'));
        vi.advanceTimersByTime(21 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('does not nudge while a verification or review run is in flight', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        vi.mocked(tryReadPipelineJournalMock).mockReturnValueOnce([
          { at: new Date(lastWorkMs).toISOString(), type: 'review.requested', issueId: 'PAN-1' },
        ]);
        vi.advanceTimersByTime(21 * MINUTE);

        const actions = await checkStuckWorkAgents(Date.now());

        expect(actions).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('does not nudge when the pipeline journal is unreadable', async () => {
        mocks.readOpenPlanWork.mockResolvedValue(threeOpenItems);
        vi.mocked(tryReadPipelineJournalMock).mockReturnValueOnce(null);
        vi.advanceTimersByTime(21 * MINUTE);

        expect(await checkStuckWorkAgents(Date.now())).toEqual([]);
      });
    });
  });

  describe('checkApiErrorAgents', () => {
    it('emits no nudge for a healthy fixture (no error text)', async () => {
      mocks.capturePaneText.mockReturnValue('❯ working normally\n');

      const actions = await checkApiErrorAgents();

      expect(actions).toEqual([]);
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    });

    it('resumes exactly once when a provider error is showing at the prompt', async () => {
      mocks.isIdle.mockReturnValue(true);
      mocks.capturePaneText.mockReturnValue('API Error: Overloaded\n❯ ');

      const actions = await checkApiErrorAgents();

      expect(actions).toHaveLength(1);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'agent-pan-1',
        expect.any(String),
        'deacon-lite:checkApiErrorAgents',
      );
    });

    // PAN-3948: Claude Code's "Connection lost mid-response" error, the exact
    // text of a real transcript record (tests/fixtures/claude-code-connection-lost.jsonl),
    // rendered in the pane above the idle prompt.
    function connectionLostPane(): string {
      const record = JSON.parse(readFileSync(CONNECTION_LOST_FIXTURE, 'utf8').trim()) as {
        message: { content: Array<{ text: string }> };
      };
      return `● Working on it…\n  ⎿  ${record.message.content[0]!.text}\n\n❯ `;
    }

    it('resumes an idle planning agent left at the prompt by "Connection lost mid-response"', async () => {
      mocks.liveAgentInventory.mockResolvedValue(inventory(['planning-pan-3937']));
      mocks.isIdle.mockReturnValue(true);
      mocks.capturePaneText.mockReturnValue(connectionLostPane());

      const actions = await checkApiErrorAgents();

      expect(mocks.isIdle).toHaveBeenCalledWith('planning-pan-3937', expect.any(Number), expect.any(Number));
      expect(actions).toHaveLength(1);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(
        'planning-pan-3937',
        expect.any(String),
        'deacon-lite:checkApiErrorAgents',
      );

      // Rate-limited like every other pattern: the next tick inside the cooldown is a no-op.
      const second = await checkApiErrorAgents();
      expect(second).toEqual([]);
      expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
    });

    describe('a covered agent: Claude Code on an Anthropic model (PAN-7651)', () => {
      const covered = workAgent({ model: 'claude-opus-5-5' });
      const broke = { key: 'e', at: '2026-09-18T11:59:00.000Z', tries: 0 };
      beforeEach(() => {
        mocks.isIdle.mockReturnValue(true);
        mocks.getAgentState.mockReturnValue(covered);
      });
      afterEach(() => {
        mocks.getAgentState.mockReturnValue(null);
        mocks.readAgentConnectionBreak.mockResolvedValue(null);
      });

      it('is left to the connection-break service while its connection is broken, also with an older error on screen', async () => {
        mocks.readAgentConnectionBreak.mockResolvedValue(broke);
        mocks.capturePaneText.mockReturnValue(`API Error: Overloaded\n${connectionLostPane()}`);
        expect(await checkApiErrorAgents()).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('gets no message for the old text once it went on', async () => {
        mocks.capturePaneText.mockReturnValue(connectionLostPane());
        expect(await checkApiErrorAgents()).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });

      it('still gets the message after an Overloaded error', async () => {
        mocks.capturePaneText.mockReturnValue('API Error: Overloaded\n❯ ');
        expect(await checkApiErrorAgents()).toHaveLength(1);
      });

      it('gets no stuck-work nudge while its connection is broken', async () => {
        mocks.readAgentConnectionBreak.mockResolvedValue(broke);
        mocks.listAgentStates.mockReturnValue([covered]);
        mocks.readOpenPlanWork.mockResolvedValue({ openCount: 1, inProgress: false, nextItem: { id: 'a', title: 'A' } });
        expect(await checkStuckWorkAgents()).toEqual([]);
        expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
      });
    });

    it('never nudges a working agent whose pane still shows the error', async () => {
      mocks.isIdle.mockReturnValue(false);
      mocks.capturePaneText.mockReturnValue(connectionLostPane());

      const actions = await checkApiErrorAgents();

      expect(actions).toEqual([]);
      expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    });
  });

  describe('reconcileAgentLiveness', () => {
    it('emits no notification for a healthy fixture (agent alive)', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });
      const notifier = vi.fn();
      setAgentStoppedNotifier(notifier);

      const actions = await reconcileAgentLiveness();

      expect(actions).toEqual([]);
      expect(notifier).not.toHaveBeenCalled();
      setAgentStoppedNotifier(null);
    });

    it('corrects the cache exactly once for a confirmed-dead agent', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
      const notifier = vi.fn();
      setAgentStoppedNotifier(notifier);

      const actions = await reconcileAgentLiveness();

      expect(actions).toHaveLength(1);
      expect(notifier).toHaveBeenCalledTimes(1);
      expect(notifier).toHaveBeenCalledWith('agent-pan-1');
      setAgentStoppedNotifier(null);
    });

    // Review of #4018 (L1): the Herdr inventory lists Herdr panes only. An
    // agent still live in its pre-switch tmux session is absent from it, and
    // must not be marked stopped while resumeAgent refuses it as healthy.
    it('on Herdr, leaves an agent the oracle reports alive (legacy tmux session)', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([], 'herdr'));
      mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true, runtimePid: 4242 });
      const notifier = vi.fn();
      setAgentStoppedNotifier(notifier);

      const actions = await reconcileAgentLiveness();

      expect(mocks.isAlive).toHaveBeenCalledWith('agent-pan-1');
      expect(actions).toEqual([]);
      expect(notifier).not.toHaveBeenCalled();
      setAgentStoppedNotifier(null);
    });

    it('on Herdr, leaves an agent whose verdict is indeterminate', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([], 'herdr'));
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
      const notifier = vi.fn();
      setAgentStoppedNotifier(notifier);

      await expect(reconcileAgentLiveness()).resolves.toEqual([]);
      expect(notifier).not.toHaveBeenCalled();
      setAgentStoppedNotifier(null);
    });

    it('on Herdr, still corrects the cache once the oracle confirms the death', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([], 'herdr'));
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
      const notifier = vi.fn();
      setAgentStoppedNotifier(notifier);

      const actions = await reconcileAgentLiveness();

      expect(notifier).toHaveBeenCalledWith('agent-pan-1');
      expect(actions[0]).toContain('absent from the herdr inventory; no-session');
      setAgentStoppedNotifier(null);
    });

    it('never writes a record — only calls the notifier seam', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
      setAgentStoppedNotifier(null);

      // No notifier registered — the routine must not throw or touch disk.
      await expect(reconcileAgentLiveness()).resolves.toEqual(
        expect.arrayContaining([]),
      );
    });

    // PAN-5074: planning finalize records the stop as an event only, so the
    // planning agent's state.json still says `running` after its pane is gone.
    describe('recorded stop (PAN-5074)', () => {
      const FINALIZED_AT = Date.parse('2026-09-18T11:30:00.000Z');

      it('does not report a finalized planning agent whose state.json still says running', async () => {
        const planning = workAgent({ id: 'planning-pan-1', role: 'planning' });
        mocks.listAgentStates.mockReturnValue([planning]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        mocks.readRecordedAgentStopAt.mockReturnValue(FINALIZED_AT);
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        const actions = await reconcileAgentLiveness();

        expect(mocks.readRecordedAgentStopAt).toHaveBeenCalledWith(planning, { reports: { notBefore: undefined } });
        expect(notifier).not.toHaveBeenCalled();
        expect(actions).toEqual([
          'reconcileAgentLiveness: planning-pan-1 already recorded stopped at 2026-09-18T11:30:00.000Z; not reported dead',
        ]);
        setAgentStoppedNotifier(null);
      });

      it('reads the event log once per launch generation, not every tick', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent({ id: 'planning-pan-1', role: 'planning' })]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        mocks.readRecordedAgentStopAt.mockReturnValue(FINALIZED_AT);
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        await reconcileAgentLiveness();
        await expect(reconcileAgentLiveness()).resolves.toEqual([]);

        expect(mocks.readRecordedAgentStopAt).toHaveBeenCalledTimes(1);
        expect(notifier).not.toHaveBeenCalled();
        setAgentStoppedNotifier(null);
      });

      it('still reports a running work agent whose pane vanished with no stop recorded', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        await reconcileAgentLiveness();

        expect(mocks.readRecordedAgentStopAt).toHaveBeenCalledTimes(1);
        expect(notifier).toHaveBeenCalledWith('agent-pan-1');
        setAgentStoppedNotifier(null);
      });

      it('passes when it last saw the agent alive, so an older death report does not count', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        // Tick 1: alive at 12:00.
        await reconcileAgentLiveness();
        expect(mocks.readRecordedAgentStopAt).not.toHaveBeenCalled();

        // Tick 2, a minute later: dead.
        await vi.advanceTimersByTimeAsync(60_000);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        await reconcileAgentLiveness();

        expect(mocks.readRecordedAgentStopAt).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'agent-pan-1' }),
          { reports: { notBefore: Date.parse('2026-09-18T12:00:00.000Z') } },
        );
        expect(notifier).toHaveBeenCalledWith('agent-pan-1');
        setAgentStoppedNotifier(null);
      });

      it('reports the death when the event log cannot be read', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        mocks.readRecordedAgentStopAt.mockImplementation(() => { throw new Error('db locked'); });
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        await reconcileAgentLiveness();

        expect(notifier).toHaveBeenCalledWith('agent-pan-1');
        consoleErrorSpy.mockRestore();
        setAgentStoppedNotifier(null);
      });

      it('never reads the event log for an agent that is alive', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

        await reconcileAgentLiveness();

        expect(mocks.readRecordedAgentStopAt).not.toHaveBeenCalled();
      });
    });

    // PAN-4300: reportedDeadAgents guard — a confirmed-dead agent is reported
    // once per launch generation, not once per 60s tick.
    describe('reported-dead guard (PAN-4300)', () => {
      it('reports a confirmed-dead agent once across five patrol ticks', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        mocks.isIdle.mockReturnValue(false);
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        startDeaconLite();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(DEACON_LITE_INTERVAL_MS * 4);

        expect(notifier).toHaveBeenCalledTimes(1);
        expect(notifier).toHaveBeenCalledWith('agent-pan-1');
        setAgentStoppedNotifier(null);
      });

      it('reports again after the agent is seen alive and dies again', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        // Tick 1: dead.
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 2: alive (present in the inventory).
        mocks.liveAgentInventory.mockResolvedValue(inventory(['agent-pan-1']));
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 3: dead again.
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(2);
        setAgentStoppedNotifier(null);
      });

      it('reports again when the launch generation changes', async () => {
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        // Tick 1: dead, generation A.
        mocks.listAgentStates.mockReturnValue([workAgent({ startedAt: '2026-09-18T00:00:00.000Z' })]);
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 2: dead again, but resumed — new generation.
        mocks.listAgentStates.mockReturnValue([
          workAgent({ startedAt: '2026-09-18T00:00:00.000Z', lastResumeAt: '2026-09-18T11:00:00.000Z' }),
        ]);
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(2);

        // Tick 3: same generation — no additional call.
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(2);
        setAgentStoppedNotifier(null);
      });

      it('drops the entry when the agent leaves the running list', async () => {
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        // Tick 1: dead.
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 2: no longer in the running list (e.g. reaped or restarted fresh).
        mocks.listAgentStates.mockReturnValue([]);
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 3: dead again — the guard entry was dropped, so it reports again.
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(2);
        setAgentStoppedNotifier(null);
      });

      it('retries on the next tick when the notifier throws', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        const notifier = vi.fn().mockImplementationOnce(() => {
          throw new Error('notify boom');
        });
        setAgentStoppedNotifier(notifier);
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(2);

        consoleErrorSpy.mockRestore();
        setAgentStoppedNotifier(null);
      });

      it('leaves the entry on an indeterminate verdict', async () => {
        mocks.listAgentStates.mockReturnValue([workAgent()]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
        const notifier = vi.fn();
        setAgentStoppedNotifier(notifier);

        // Tick 1: dead.
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 2: indeterminate — the entry is untouched.
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);

        // Tick 3: still dead — the existing generation entry still matches, no call.
        mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
        await reconcileAgentLiveness();
        expect(notifier).toHaveBeenCalledTimes(1);
        setAgentStoppedNotifier(null);
      });
    });
  });

  describe('reapClosedIssueAgents', () => {
    it('is the closed-issue-reaper routine, unmodified', async () => {
      mocks.reconcileClosedIssueAgents.mockResolvedValue(['reaped agent-x']);

      const actions = await reapClosedIssueAgents();

      expect(actions).toEqual(['reaped agent-x']);
      expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1);
    });
  });

  describe('runDeaconLite', () => {
    it('starts the closed-issue reaper pass each tick', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));

      await expect(runDeaconLite()).resolves.toBeUndefined();
      expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1);
    });

    it('starts the automatic close-out pass each tick (PAN-4547)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));

      await expect(runDeaconLite()).resolves.toBeUndefined();
      expect(mocks.runAutoCloseOutPass).toHaveBeenCalledTimes(1);
    });

    describe('while it is not known what changed at GitHub (PAN-7441)', () => {
      const HOST = 'api.github.com';
      let withdraw = (): void => undefined;
      const provide = (current?: () => boolean) => {
        withdraw = setGitHubLocalState(localStateFrom(() => null, {
          refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined, ...(current ? { current } : {}),
        }));
      };
      const started = () => [mocks.reconcileClosedIssueAgents.mock.calls.length, mocks.runAutoCloseOutPass.mock.calls.length];

      beforeEach(() => {
        resetFirstAnswerForTests();
        mocks.listAgentStates.mockReturnValue([]);
        mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      });
      afterEach(() => {
        withdraw();
        resetFirstAnswerForTests();
      });

      it('neither GitHub pass starts when the first pulse fails, the others run, and each starts once after the answer', async () => {
        holdForFirstAnswer(HOST);
        firstAnswerAsked(HOST);
        provide();
        await runDeaconLite();
        firstAnswerFailed(HOST, Date.now() + 30_000);
        await vi.advanceTimersByTimeAsync(0);
        await runDeaconLite();
        await vi.advanceTimersByTimeAsync(0);
        expect(started()).toEqual([0, 0]);
        expect(mocks.watchFlywheelLoop).toHaveBeenCalledTimes(2);
        // reconcileAgentLiveness reads the inventory; the routines after the two passes ran as well.
        expect(mocks.liveAgentInventory).toHaveBeenCalled();
        expect(mocks.recoverAdvisoryFollowups).toHaveBeenCalledTimes(2);

        firstAnswerCame(HOST);
        await vi.advanceTimersByTimeAsync(0);
        expect(started()).toEqual([0, 0]);
        await runDeaconLite();
        expect(started()).toEqual([1, 1]);
      });

      it('a patrol that began before the answer starts both with it, and is not held up', async () => {
        holdForFirstAnswer(HOST);
        firstAnswerAsked(HOST);
        provide();
        await runDeaconLite();
        expect(started()).toEqual([0, 0]);
        firstAnswerCame(HOST);
        await vi.advanceTimersByTimeAsync(0);
        expect(started()).toEqual([1, 1]);
      });

      it('neither starts on a copy that is too old, and both start where no state is served', async () => {
        provide(() => false);
        await runDeaconLite();
        expect(started()).toEqual([0, 0]);
        withdraw();
        await runDeaconLite();
        expect(started()).toEqual([1, 1]);
      });
    });

    it('does not wait for a reaper pass that has not finished (PAN-6066)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.reconcileClosedIssueAgents.mockReturnValue(new Promise(() => {}));

      await expect(runDeaconLite()).resolves.toBeUndefined();

      expect(mocks.retryDeferredHandoffs).toHaveBeenCalledTimes(1);
    });

    it('joins a running reaper pass instead of starting a second (PAN-6066)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      let resolveReap: (value: string[]) => void = () => {};
      mocks.reconcileClosedIssueAgents.mockReturnValue(new Promise<string[]>((resolve) => { resolveReap = resolve; }));

      await runDeaconLite();
      await runDeaconLite();

      expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1);
      resolveReap([]);
    });

    it('logs a reaper failure to deacon.log without rejecting (PAN-6066)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.reconcileClosedIssueAgents.mockRejectedValue(new Error('tracker unavailable'));

      await runDeaconLite();
      await runClosedIssueReapPass();

      expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] reapClosedIssueAgents failed: tracker unavailable');
    });

    it('runDeaconLite shares one listAgentStates, liveAgentInventory, and listWorkspaces call across routines in a single tick (PAN-6441)', async () => {
      type Deps = Record<string, (() => unknown) | undefined>;
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      vi.mocked(listWorkspacesMock).mockClear();
      // Each mocked routine reads through the seams runDeaconLite hands it.
      mocks.resumeCrashedWorkAgents.mockImplementationOnce((async (_now: number, deps: Deps) => {
        await deps.liveAgentInventory!();
        deps.listRunningAgents!();
        return [];
      }) as never);
      // PAN-6792: the never-started routine reads through the tick's first agent and inventory reads.
      mocks.recoverNeverStartedWorkAgents.mockImplementationOnce(async (_now?: number, deps?: Record<string, unknown>) => {
        await (deps!.liveAgentInventory as () => Promise<unknown>)();
        (deps!.listAgents as () => unknown)();
        return [];
      });
      mocks.settleDeadAgentStates.mockImplementationOnce(async (_now?: number, deps?: Record<string, unknown>) => {
        await (deps!.liveAgentInventory as () => Promise<unknown>)();
        (deps!.listAgents as () => unknown)();
        return [];
      });
      const readsTickWorkspaces = (async (_now: number, tick: { getWorkspaces(): unknown }) => {
        tick.getWorkspaces();
        return [];
      }) as never;
      mocks.surfaceVerificationDeferrals.mockImplementationOnce(readsTickWorkspaces);
      mocks.surfaceVerificationFailures.mockImplementationOnce(readsTickWorkspaces);
      mocks.recoverUndispatchedReviews.mockImplementationOnce((async (_now: number, tick: { getInventory(): Promise<unknown>; getWorkspaces(): unknown }) => {
        await tick.getInventory();
        tick.getWorkspaces();
        return [];
      }) as never);
      mocks.recoverSilentReviewers.mockImplementationOnce((async (_now: number, deps: Deps) => {
        deps.listReviewStates!();
        return [];
      }) as never);
      mocks.retryDeferredHandoffs.mockImplementationOnce((async (_now: number, deps: Deps) => {
        await deps.liveAgentInventory!();
        deps.listWorkspaces!();
        return [];
      }) as never);
      mocks.recoverAdvisoryFollowups.mockImplementationOnce((async (_now: number, deps: Deps) => {
        deps.listWorkspaces!();
        return [];
      }) as never);

      await runDeaconLite();

      // One workspace list for the whole tick (six routines read it).
      expect(listWorkspacesMock).toHaveBeenCalledTimes(1);
      // Agent states: once for stuck/liveness/resume, then re-read after each
      // routine that writes state: settle, then the silent-reviewer pass.
      expect(mocks.listAgentStates).toHaveBeenCalledTimes(3);
      // Inventory: stuck/api-error/liveness/resume share one read; settle, the
      // stalled-review pass, the undispatched pass and the hand-off retry each
      // follow a routine that may start agents, so each reads fresh.
      expect(mocks.liveAgentInventory).toHaveBeenCalledTimes(5);
    });

    it('re-reads agent states after a routine that writes them (PAN-6441)', async () => {
      mocks.listAgentStates
        .mockReturnValueOnce([workAgent({ status: 'running' })])
        .mockReturnValue([workAgent({ status: 'stopped' })]);
      mocks.liveAgentInventory.mockResolvedValue(inventory(['agent-pan-1']));
      let seenBySettle: unknown[] = [];
      mocks.settleDeadAgentStates.mockImplementationOnce(async (_now?: number, deps?: Record<string, unknown>) => {
        seenBySettle = (deps!.listAgents as () => unknown[])();
        return [];
      });

      await runDeaconLite();

      expect(seenBySettle).toEqual([expect.objectContaining({ status: 'stopped' })]);
    });

    it('runs recoverSilentReviewers right after recoverUndispatchedReviews (PAN-4433)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));

      await runDeaconLite();

      expect(mocks.recoverUndispatchedReviews).toHaveBeenCalledTimes(1);
      expect(mocks.recoverSilentReviewers).toHaveBeenCalledTimes(1);
      expect(mocks.recoverUndispatchedReviews.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.recoverSilentReviewers.mock.invocationCallOrder[0]!);
    });

    it('runs none of the four routines while globally paused', async () => {
      mocks.isDeaconGloballyPaused.mockReturnValue(true);
      mocks.listAgentStates.mockReturnValue([workAgent()]);

      await expect(runDeaconLite()).resolves.toBeUndefined();

      expect(mocks.listAgentStates).not.toHaveBeenCalled();
      expect(mocks.liveAgentInventory).not.toHaveBeenCalled();
      expect(mocks.reconcileClosedIssueAgents).not.toHaveBeenCalled();
      expect(mocks.reapFinishedRemoteAgents).not.toHaveBeenCalled();
      expect(mocks.recoverAdvisoryFollowups).not.toHaveBeenCalled();
      expect(mocks.resumeCrashedWorkAgents).not.toHaveBeenCalled();
      expect(mocks.watchFlywheelLoop).not.toHaveBeenCalled();
      expect(mocks.watchStartableOrderItems).not.toHaveBeenCalled();
      expect(mocks.surfaceVerificationDeferrals).not.toHaveBeenCalled();
      expect(mocks.surfaceVerificationFailures).not.toHaveBeenCalled();
    });

    it('runs the Flywheel watchdog first and logs its lines (PAN-5667)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.watchFlywheelLoop.mockResolvedValueOnce(['watchFlywheelLoop: sent /pan-flywheel to conv-flywheel']);

      await runDeaconLite();

      expect(mocks.watchFlywheelLoop).toHaveBeenCalledTimes(1);
      expect(mocks.watchFlywheelLoop.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.listAgentStates.mock.invocationCallOrder[0]!);
      expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] watchFlywheelLoop: sent /pan-flywheel to conv-flywheel');
    });

    it('runs the startable-item watch right after the Flywheel watchdog and logs its lines (PAN-6956)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.watchStartableOrderItems.mockResolvedValueOnce(['watchStartableOrderItems: told the Flywheel to start PAN-1']);

      await runDeaconLite();

      expect(mocks.watchStartableOrderItems).toHaveBeenCalledTimes(1);
      expect(mocks.watchFlywheelLoop.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.watchStartableOrderItems.mock.invocationCallOrder[0]!);
      expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] watchStartableOrderItems: told the Flywheel to start PAN-1');
    });

    it('runs the remote reap once, last, after retryDeferredHandoffs (PAN-4295)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));

      await runDeaconLite();

      expect(mocks.reapFinishedRemoteAgents).toHaveBeenCalledTimes(1);
      expect(mocks.retryDeferredHandoffs).toHaveBeenCalledTimes(1);
      expect(mocks.retryDeferredHandoffs.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.reapFinishedRemoteAgents.mock.invocationCallOrder[0]!);
    });

    it('runDeaconLite runs resumeCrashedWorkAgents after reconcileAgentLiveness', async () => {
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-pane' });

      await runDeaconLite();

      expect(mocks.resumeCrashedWorkAgents).toHaveBeenCalledTimes(1);
      // reconcileAgentLiveness probes the oracle for the absent agent; the resume routine runs after it, before the reaper.
      expect(mocks.isAlive.mock.invocationCallOrder.at(-1))
        .toBeLessThan(mocks.resumeCrashedWorkAgents.mock.invocationCallOrder[0]!);
      expect(mocks.resumeCrashedWorkAgents.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.reconcileClosedIssueAgents.mock.invocationCallOrder[0]!);
    });

    it('runDeaconLite runs settleDeadAgentStates after resumeCrashedWorkAgents with the status notifier (PAN-6068)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.settleDeadAgentStates.mockResolvedValue(['settleDeadAgentStates: settled planning-pan-1 running → stopped (dead)']);
      const notifier = vi.fn();
      setAgentStatusChangedNotifier(notifier);

      try {
        await runDeaconLite();

        expect(mocks.settleDeadAgentStates).toHaveBeenCalledTimes(1);
        expect(mocks.resumeCrashedWorkAgents.mock.invocationCallOrder[0])
          .toBeLessThan(mocks.settleDeadAgentStates.mock.invocationCallOrder[0]!);
        expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] settleDeadAgentStates: settled planning-pan-1 running → stopped (dead)');
        // The settle routine's status changes go through the registered notifier, with no live pane.
        const overrides = mocks.settleDeadAgentStates.mock.calls[0]![1] as { notifyStatusChanged: (state: unknown, previous: string) => void };
        const settled = { id: 'agent-pan-1', status: 'stopped' };
        overrides.notifyStatusChanged(settled, 'starting');
        expect(notifier).toHaveBeenCalledWith(settled, 'starting', false);
      } finally {
        setAgentStatusChangedNotifier(null);
      }
    });

    it('runDeaconLite goes on when the budget ledger cannot be read (PAN-7866)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.reconcileBudgetLaunches.mockRejectedValueOnce(new Error('database is locked'));

      await runDeaconLite();

      expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] reconcileBudgetLaunches failed: database is locked');
      expect(mocks.settleDeadAgentStates.mock.invocationCallOrder[0]).toBeLessThan(mocks.reconcileBudgetLaunches.mock.invocationCallOrder[0]!);
      expect(mocks.requestBudgetCheckpoints).toHaveBeenCalledTimes(1);
      expect(mocks.recoverUndispatchedReviews).toHaveBeenCalledTimes(1);
    });

    it('runDeaconLite logs each routine action line', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.resumeCrashedWorkAgents.mockResolvedValue(['resumeCrashedWorkAgents: resumed agent-pan-5337']);
      // PAN-6066: the detached reaper pass may still be in flight when
      // runDeaconLite() resolves. Hold its resolution open so the pass is
      // still the one `runClosedIssueReapPass()` joins below, not a second one.
      let resolveReap: (value: string[]) => void = () => {};
      mocks.reconcileClosedIssueAgents.mockReturnValue(new Promise<string[]>((resolve) => { resolveReap = resolve; }));
      mocks.recoverAdvisoryFollowups.mockResolvedValue(['PAN-7: 1 follow-up outcome(s)']);

      await runDeaconLite();
      resolveReap(['Reaped agent-pan-9 — parent issue PAN-9 is closed']);
      await runClosedIssueReapPass();

      const lines = mocks.logDeaconEvent.mock.calls.map((call) => call[0]);
      expect(lines).toHaveLength(3);
      expect(lines).toEqual(expect.arrayContaining([
        '[deacon-lite] resumeCrashedWorkAgents: resumed agent-pan-5337',
        '[deacon-lite] Reaped agent-pan-9 — parent issue PAN-9 is closed',
        '[deacon-lite] PAN-7: 1 follow-up outcome(s)',
      ]));
    });

    it('surfaces deferred verifications once per tick, after the review retries, and logs its lines (PAN-5762)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.surfaceVerificationDeferrals.mockResolvedValueOnce(['surfaceVerificationDeferrals: told the operator that MIN-1163 needs them (cap)']);

      await runDeaconLite();

      expect(mocks.surfaceVerificationDeferrals).toHaveBeenCalledTimes(1);
      // recoverStalledReviews (real here) runs before it, recoverUndispatchedReviews after it.
      expect(mocks.surfaceVerificationDeferrals.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.recoverUndispatchedReviews.mock.invocationCallOrder[0]!);
      expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] surfaceVerificationDeferrals: told the operator that MIN-1163 needs them (cap)');
    });

    it('surfaces failed verifications once per tick and logs its lines (PAN-5766)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.surfaceVerificationFailures.mockResolvedValueOnce(["surfaceVerificationFailures: announced PAN-9's failure at lint"]);

      await runDeaconLite();

      expect(mocks.surfaceVerificationFailures).toHaveBeenCalledTimes(1);
      expect(mocks.logDeaconEvent).toHaveBeenCalledWith("[deacon-lite] surfaceVerificationFailures: announced PAN-9's failure at lint");
    });

    it('runs the advisory follow-up patrol once, after the remote reap (PAN-5218)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));

      await runDeaconLite();

      expect(mocks.releaseHeldCodeRabbitFeedback).toHaveBeenCalledTimes(1);
      expect(mocks.releaseHeldCodeRabbitFeedback.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.recoverAdvisoryFollowups.mock.invocationCallOrder[0]!);
      expect(mocks.recoverAdvisoryFollowups).toHaveBeenCalledTimes(1);
      expect(mocks.reapFinishedRemoteAgents.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.recoverAdvisoryFollowups.mock.invocationCallOrder[0]!);
    });

    it("logs a routine's duration when it outlasts the patrol interval (PAN-6066)", async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.retryDeferredHandoffs.mockReturnValue(
        new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 90_000)),
      );

      const run = runDeaconLite();
      await vi.advanceTimersByTimeAsync(90_000);
      await run;

      expect(mocks.logDeaconEvent).toHaveBeenCalledWith(
        '[deacon-lite] retryDeferredHandoffs took 90s, longer than the 60s patrol interval',
      );
    });

    it('logs no duration line for a routine under the interval', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));

      await runDeaconLite();

      const lines = mocks.logDeaconEvent.mock.calls.map((call) => call[0] as string);
      expect(lines.some((line) => line.includes('longer than the 60s patrol interval'))).toBe(false);
    });
  });

  describe('runDeaconLitePatrol', () => {
    it('reports a clean run and stamps lastRunAt', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      const observer = vi.fn();
      setPatrolRunObserver(observer);

      await runDeaconLitePatrol();

      const expectedAt = new Date('2026-09-18T12:00:00.000Z').toISOString();
      expect(observer).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledWith({ at: expectedAt, error: null });
      expect(getDeaconLiteStatus().lastRunAt).toBe(expectedAt);
    });

    it('does not fail the patrol when reconcileClosedIssueAgents rejects (PAN-6066: the reaper is detached)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      mocks.reconcileClosedIssueAgents.mockRejectedValue(new Error('tracker down'));
      const observer = vi.fn();
      setPatrolRunObserver(observer);

      await expect(runDeaconLitePatrol()).resolves.toBeUndefined();
      await runClosedIssueReapPass().catch(() => {});

      expect(observer).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledWith(expect.objectContaining({ error: null }));
      expect(getDeaconLiteStatus().lastRunError).toBeNull();
      expect(mocks.logDeaconEvent).toHaveBeenCalledWith('[deacon-lite] reapClosedIssueAgents failed: tracker down');
    });

    it('still reports while globally paused, without running any routine', async () => {
      mocks.isDeaconGloballyPaused.mockReturnValue(true);
      mocks.listAgentStates.mockReturnValue([workAgent()]);
      const observer = vi.fn();
      setPatrolRunObserver(observer);

      await runDeaconLitePatrol();

      expect(mocks.listAgentStates).not.toHaveBeenCalled();
      expect(mocks.liveAgentInventory).not.toHaveBeenCalled();
      expect(mocks.reconcileClosedIssueAgents).not.toHaveBeenCalled();
      expect(observer).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledWith(expect.objectContaining({ error: null }));
    });

    it('joins a patrol already in flight instead of starting an overlapping one (PAN-5001)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      let finishReap: () => void = () => {};
      mocks.reconcileClosedIssueAgents.mockImplementationOnce(
        () => new Promise<string[]>((resolve) => { finishReap = () => resolve([]); }),
      );
      const observer = vi.fn();
      setPatrolRunObserver(observer);

      const first = runDeaconLitePatrol();
      const second = runDeaconLitePatrol();
      await vi.waitFor(() => expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1));
      expect(second).toBe(first);
      finishReap();
      await Promise.all([first, second]);

      expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledTimes(1);

      await runDeaconLitePatrol();
      expect(mocks.reconcileClosedIssueAgents).toHaveBeenCalledTimes(2);
    });

    it('swallows a throwing observer and still resolves and stamps lastRunAt', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      setPatrolRunObserver(() => {
        throw new Error('observer boom');
      });

      await expect(runDeaconLitePatrol()).resolves.toBeUndefined();

      expect(getDeaconLiteStatus().lastRunAt).not.toBeNull();
    });

    it('logs a still-running line when a tick joins a patrol stuck in one routine (PAN-6066)', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      let resolveRetry: (value: string[]) => void = () => {};
      mocks.retryDeferredHandoffs.mockReturnValue(new Promise<string[]>((resolve) => { resolveRetry = resolve; }));

      const first = runDeaconLitePatrol();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      runDeaconLitePatrol();

      expect(mocks.logDeaconEvent).toHaveBeenCalledWith(
        '[deacon-lite] patrol still running: retryDeferredHandoffs has run 120s',
      );
      resolveRetry([]);
      await first;
    });

    it('logs the reaper pass duration and a still-running line on join (PAN-6066)', async () => {
      mocks.reconcileClosedIssueAgents.mockReturnValue(new Promise<string[]>(() => {}));

      runClosedIssueReapPass();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      runClosedIssueReapPass();

      expect(mocks.logDeaconEvent).toHaveBeenCalledWith(
        '[deacon-lite] reapClosedIssueAgents still running: 120s',
      );
    });
  });

  describe('DEACON_LITE_INTERVAL_MS and startDeaconLite', () => {
    it('exports the 60s interval constant and the runDeaconLitePatrol function', () => {
      expect(DEACON_LITE_INTERVAL_MS).toBe(60_000);
      expect(typeof runDeaconLitePatrol).toBe('function');
    });

    it('runs runDeaconLitePatrol immediately and again on every interval', async () => {
      mocks.listAgentStates.mockReturnValue([]);
      mocks.liveAgentInventory.mockResolvedValue(inventory([]));
      const observer = vi.fn();
      setPatrolRunObserver(observer);

      startDeaconLite();
      await vi.advanceTimersByTimeAsync(0);
      expect(observer).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(DEACON_LITE_INTERVAL_MS);
      expect(observer).toHaveBeenCalledTimes(2);
    });
  });
});

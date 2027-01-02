/**
 * deacon-lite's one recovery routine (PAN-3939).
 *
 * A dashboard restart mid-convoy lost the convoy and nothing re-dispatched it;
 * a dead reviewer pane blocked re-dispatch forever. The journal's LAST entry
 * decides, so the rules that keep this from thrashing — a later
 * `verification.*` or `merge.*` entry, a live sub-reviewer, the hourly
 * cooldown — are what these cases pin down.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  liveAgentInventory: vi.fn(),
  listWorkspaces: vi.fn(),
  recoverMissingConvoyReviewers: vi.fn(),
  notifyPipeline: vi.fn(),
  getIssuePause: vi.fn(),
  isAlive: vi.fn(),
  redispatchReviewSynthesis: vi.fn(),
  emitActivityEntry: vi.fn(),
  requestReviewThroughRoute: vi.fn(),
  replayDeferredReviewVerdict: vi.fn(),
  readVerificationWorkerState: vi.fn(),
  isVerificationWorkerActive: vi.fn(),
  earlyHead: vi.fn(),
  askIssueState: vi.fn<(issueId: string) => Promise<'open' | 'closed' | 'unknown'>>(),
}));

vi.mock('../../terminal-backends/inventory.js', () => ({ liveAgentInventory: mocks.liveAgentInventory }));
vi.mock('../../workspaces/resolver.js', () => ({ listWorkspaces: mocks.listWorkspaces }));
vi.mock('../issue-closed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../issue-closed.js')>()),
  askIssueState: mocks.askIssueState,
}));
vi.mock('../review-convoy.js', () => ({ recoverMissingConvoyReviewers: mocks.recoverMissingConvoyReviewers }));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../review-request-route.js', () => ({ requestReviewThroughRoute: mocks.requestReviewThroughRoute }));
vi.mock('../../agents/agent-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/agent-state.js')>()),
  getIssuePause: mocks.getIssuePause,
}));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: mocks.isAlive,
}));
vi.mock('../review-synthesis-recovery.js', () => ({ redispatchReviewSynthesis: mocks.redispatchReviewSynthesis }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: mocks.emitActivityEntry }));
vi.mock('../deferred-verdict-replay.js', () => ({ replayDeferredReviewVerdict: mocks.replayDeferredReviewVerdict }));
vi.mock('../../git-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../git-utils.js')>()),
  snapshotWorkspaceHeads: mocks.earlyHead,
}));
vi.mock('../verification-worker-supervisor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../verification-worker-supervisor.js')>()),
  readVerificationWorkerState: mocks.readVerificationWorkerState,
  isVerificationWorkerActive: mocks.isVerificationWorkerActive,
}));

const { appendPipelineEntry, readPipelineJournal } = await import('../pipeline-journal.js');
const { DEFERRAL_RETRY_REFUSAL_CAP, recoverStalledReviews, __resetStalledReviewCooldownForTests } = await import('../deacon-lite.js');
const { writeEarlyReview } = await import('../early-review-admission.js');
const { recoverUndispatchedReviews, __resetUndispatchedReviewStateForTests } = await import('../undispatched-review-recovery.js');
const { getRequestReviewStarter } = await import('../request-review-pipeline.js');

const { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } = await import('../../network/start-hold.js');

const NOW = Date.parse('2026-09-19T12:00:00.000Z');
const MINUTE = 60_000;

let workspace: string;

/** Append with a chosen timestamp — the journal stamps `at` itself. */
function journal(entries: Array<{ type: string; minutesAgo: number }>): void {
  for (const { type, minutesAgo } of entries) {
    vi.setSystemTime(NOW - minutesAgo * MINUTE);
    appendPipelineEntry(workspace, { type: type as never, issueId: 'PAN-3705' });
  }
  vi.setSystemTime(NOW);
}

function oneWorkspace() {
  return [{ id: 'ws1', issueId: 'PAN-3705', path: workspace }];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  __resetStalledReviewCooldownForTests();
  workspace = mkdtempSync(join(tmpdir(), 'deacon-lite-reviews-'));
  mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [] });
  mocks.listWorkspaces.mockReturnValue(oneWorkspace());
  mocks.recoverMissingConvoyReviewers.mockResolvedValue({
    success: true, message: 'Convoy recovery for PAN-3705 (deacon-lite): launched 4/4 missing reviewer(s)', launched: 4,
  });
  mocks.getIssuePause.mockReturnValue({ status: 'unpaused' });
  mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });
  mocks.redispatchReviewSynthesis.mockResolvedValue({
    success: true, message: 'Synthesis recovery for PAN-3705 (deacon-lite): resumed agent-pan-3705-review for run r1',
  });
  mocks.requestReviewThroughRoute.mockResolvedValue({ requested: true });
  mocks.readVerificationWorkerState.mockReturnValue(null);
  mocks.isVerificationWorkerActive.mockReturnValue(true);
  mocks.askIssueState.mockResolvedValue('open');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

// PAN-7335: the review starts beside verification, so its steps come before the pass that is the journal's tail.
describe('an early review whose steps the pass hides', () => {
  const RUN = 'agent-pan-3705-review-aaaaaaaa';
  let previousHome: string | undefined;
  const steps = (...entries: Array<[type: string, minutesAgo: number, data?: Record<string, unknown>]>) => {
    for (const [type, minutesAgo, data] of entries) {
      vi.setSystemTime(NOW - minutesAgo * MINUTE);
      appendPipelineEntry(workspace, { type: type as never, issueId: 'PAN-3705', source: 'request-review', data: { runId: RUN, ...data } });
    }
    vi.setSystemTime(NOW);
  };
  beforeEach(async () => {
    previousHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(workspace, 'home');
    mocks.earlyHead.mockResolvedValue('head-a');
    __resetUndispatchedReviewStateForTests();
    mocks.isVerificationWorkerActive.mockReturnValue(false);
    writeEarlyReview({ issueId: 'PAN-3705', workspacePath: workspace, head: 'head-a' as never, runId: RUN, startedAt: new Date(NOW - 40 * MINUTE).toISOString() });
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
  });
  /** Both patrols, in the order deacon-lite runs them. */
  const patrol = async () => [...await recoverStalledReviews(NOW), ...await recoverUndispatchedReviews(NOW)];

  it("leaves a review alone that the operator aborted before the pass", async () => {
    steps(['verification.started', 41], ['review.started', 40], ['review.aborted', 35], ['verification.passed', 30, { head: 'aaaaaaaa' }]);
    expect(await patrol()).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });

  it('relaunches dead convoy lanes, as when the dispatch came after the pass', async () => {
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-3705-review' }] });
    steps(['verification.started', 41], ['review.started', 40], ['review.dispatched', 39], ['verification.passed', 30, { head: 'aaaaaaaa' }]);
    expect(await patrol()).toEqual([expect.stringContaining('launched 4/4')]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('dispatches the synthesis again when every lane reported and the parent died', async () => {
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({ success: true, message: 'nothing to relaunch', launched: 0, allReported: true, runId: RUN });
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
    steps(['verification.started', 41], ['review.started', 40], ['review.dispatched', 39], ['verification.passed', 30, { head: 'aaaaaaaa' }]);
    expect(await patrol()).toEqual([expect.stringContaining('Synthesis recovery')]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('replays a verdict the forge did not take', async () => {
    mocks.replayDeferredReviewVerdict.mockResolvedValue('recorded');
    steps(['verification.started', 41], ['review.started', 40], ['review.verdict-deferred', 35, { status: 'passed' }], ['verification.passed', 30, { head: 'aaaaaaaa' }]);
    expect(await patrol()).toEqual(['recorded']);
  });

  it('requests a review again that a pause halted, once the pause is lifted', async () => {
    steps(['verification.started', 41], ['review.started', 40], ['review.halted', 35], ['verification.passed', 30, { head: 'aaaaaaaa' }]);
    mocks.getIssuePause.mockReturnValue({ status: 'paused', agentId: 'agent-pan-3705', stoppedAgents: [] });
    expect(await patrol()).toEqual([]);
    mocks.getIssuePause.mockReturnValue({ status: 'unpaused' });
    expect(await patrol()).toEqual([expect.stringContaining('re-requested the halted')]);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('does not take a verdict of an earlier round for a step of this one', async () => {
    steps(['review.started', 40], ['verification.passed', 39, { head: 'aaaaaaaa' }], ['review.verdict', 35], ['verification.started', 20], ['verification.passed', 15, { head: 'aaaaaaaa' }]);
    const { reviewStepBehindPass } = await import('../early-review.js');
    expect(await reviewStepBehindPass('PAN-3705', workspace, readPipelineJournal(workspace).at(-1)!)).toBeNull();
  });

  it('reads the pass itself when the steps belong to an earlier commit', async () => {
    mocks.earlyHead.mockResolvedValue('head-b');
    steps(['review.started', 40], ['review.dispatched', 39], ['verification.passed', 30, { head: 'bbbbbbbb' }]);
    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });
});

describe('recoverStalledReviews', () => {
  describe('deferred review verdicts (PAN-4263)', () => {
    it('hands a deferred-verdict tail to the replay and nothing else', async () => {
      mocks.replayDeferredReviewVerdict.mockResolvedValue('recoverStalledReviews: recorded the deferred passed review verdict for PAN-3705');
      journal([{ type: 'review.dispatched', minutesAgo: 60 }, { type: 'review.verdict-deferred', minutesAgo: 15 }]);

      const actions = await recoverStalledReviews(NOW);

      expect(mocks.replayDeferredReviewVerdict).toHaveBeenCalledWith(
        'PAN-3705', workspace, expect.objectContaining({ type: 'review.verdict-deferred' }), NOW,
      );
      expect(actions).toEqual(['recoverStalledReviews: recorded the deferred passed review verdict for PAN-3705']);
      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    });

    it('holds a deferred verdict on a paused issue', async () => {
      mocks.getIssuePause.mockReturnValue({ status: 'paused', agentId: 'agent-pan-3705', stoppedAgents: [] });
      journal([{ type: 'review.verdict-deferred', minutesAgo: 15 }]);

      await recoverStalledReviews(NOW);

      expect(mocks.replayDeferredReviewVerdict).not.toHaveBeenCalled();
    });
  });

  it('re-dispatches a stale dispatched convoy with no live reviewer, and journals it', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);

    const actions = await recoverStalledReviews(NOW);

    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledWith('PAN-3705', { source: 'deacon-lite' });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('re-dispatched PAN-3705 via convoy-recovery');
    const last = readPipelineJournal(workspace).at(-1);
    expect(last).toMatchObject({ type: 'review.redispatched', issueId: 'PAN-3705', source: 'deacon-lite' });
    expect(last?.data).toMatchObject({ via: 'convoy-recovery' });
  });

  it('recovers a review that was requested but never dispatched', async () => {
    journal([{ type: 'review.requested', minutesAgo: 40 }]);
    const actions = await recoverStalledReviews(NOW);
    expect(actions).toHaveLength(1);
  });

  // PAN-4506: a rejected kickoff never started a reviewer, so there is
  // nothing to re-dispatch. Only a review-request pipeline failure
  // (source `request-review`, PAN-5619) is retried; this one has no source.
  it('re-requests nothing when a review.dispatch-failed entry tails a review.requested', async () => {
    journal([
      { type: 'review.requested', minutesAgo: 60 },
      { type: 'review.dispatch-failed', minutesAgo: 40 },
    ]);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });

  describe('review-request pipeline failures (PAN-5619)', () => {
    function pipelineFailure(minutesAgo: number, error: string, head = 'abcd1234', source = 'request-review'): void {
      vi.setSystemTime(NOW - minutesAgo * MINUTE);
      appendPipelineEntry(workspace, {
        type: 'review.dispatch-failed', issueId: 'PAN-3705', source, data: { reviewer: 'review', error, head },
      });
      vi.setSystemTime(NOW);
    }

    it('re-requests a first pipeline failure once through the door, never by relaunching an earlier run', async () => {
      // The file default: saved parent state from an earlier round, whose lanes recovery would relaunch.
      journal([{ type: 'review.requested', minutesAgo: 90 }]);
      pipelineFailure(80, 'Command failed: git push origin feature/pan-3705');

      const actions = await recoverStalledReviews(NOW);

      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();

      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-3705', expect.objectContaining({
        source: 'deacon-lite',
        message: expect.stringContaining('retrying once'),
      }));
      expect(actions).toHaveLength(1);
    });

    it('still retries a first pipeline failure followed by a stack.reclaimed housekeeping entry (PAN-5623)', async () => {
      journal([{ type: 'review.requested', minutesAgo: 90 }]);
      pipelineFailure(80, 'Command failed: git push origin feature/pan-3705');
      journal([{ type: 'stack.reclaimed', minutesAgo: 70 }]);

      const actions = await recoverStalledReviews(NOW);

      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-3705', expect.objectContaining({
        source: 'deacon-lite',
        message: expect.stringContaining('retrying once'),
      }));
      expect(actions).toHaveLength(1);
    });

    it('stops when the retry fails with the same error at the same head', async () => {
      const error = 'The required xBRIEF checklist for PAN-3705 is missing or unreadable. Run planning before spawning a work agent.';
      journal([{ type: 'review.requested', minutesAgo: 200 }]);
      pipelineFailure(190, error);
      journal([{ type: 'review.requested', minutesAgo: 100 }]);
      pipelineFailure(90, error);

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
      expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    });

    it('the production sequence: retries once, journals no redispatch of its own, then stops on the identical failure', async () => {
      const error = 'The required xBRIEF checklist for PAN-3705 is missing or unreadable. Run planning before spawning a work agent.';
      journal([{ type: 'review.requested', minutesAgo: 90 }]);
      pipelineFailure(80, error);

      // Tick 1: the first failure is retried through the door.
      expect(await recoverStalledReviews(NOW)).toHaveLength(1);
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
      expect(readPipelineJournal(workspace).some((entry) => entry.type === 'review.redispatched')).toBe(false);

      // The door journals its request; the retried pipeline fails the same way.
      const later = NOW + 62 * MINUTE;
      vi.setSystemTime(NOW);
      appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-3705', source: 'deacon-lite' });
      vi.setSystemTime(NOW + MINUTE);
      appendPipelineEntry(workspace, {
        type: 'review.dispatch-failed', issueId: 'PAN-3705', source: 'request-review', data: { reviewer: 'review', error, head: 'abcd1234' },
      });
      vi.setSystemTime(later);

      // Tick 2, past the cooldown: the identical failure is not re-requested.
      expect(await recoverStalledReviews(later)).toEqual([]);
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    });

    it('tries again every hour while the forge does not answer, however often, and stops at a real refusal (PAN-7593)', async () => {
      const failsAgain = (at: number, data: Record<string, unknown>) => {
        vi.setSystemTime(at - 20 * MINUTE);
        appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-3705', source: 'deacon-lite' });
        appendPipelineEntry(workspace, { type: 'review.dispatch-failed', issueId: 'PAN-3705', source: 'request-review', data: { reviewer: 'review', head: 'abcd1234', ...data } });
        vi.setSystemTime(at);
      };
      const offline = { error: 'gh pr view feature/pan-3705 failed: error connecting to api.github.com', noAnswer: true };
      const hour = (n: number) => NOW + n * 62 * MINUTE;
      for (let tries = 1; tries <= 6; tries += 1) {
        failsAgain(hour(tries), offline);
        expect(await recoverStalledReviews(hour(tries))).toHaveLength(1);
        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(tries);
      }
      expect(mocks.requestReviewThroughRoute).toHaveBeenLastCalledWith('PAN-3705', expect.objectContaining({ message: expect.stringContaining('did not answer') }));

      const refused = { error: 'feature/pan-3705 has no pull request and Overdeck could not open one' };
      failsAgain(hour(7), refused);
      expect(await recoverStalledReviews(hour(7))).toHaveLength(1);
      failsAgain(hour(8), refused);
      expect(await recoverStalledReviews(hour(8))).toEqual([]);
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(7);
    });

    it('retries again when the failure changed (a new head or a new error)', async () => {
      journal([{ type: 'review.requested', minutesAgo: 200 }]);
      pipelineFailure(190, 'Command failed: git push', 'abcd1234');
      journal([{ type: 'review.requested', minutesAgo: 100 }]);
      pipelineFailure(90, 'Command failed: git push', 'ef015678');

      await recoverStalledReviews(NOW);

      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
    });

    it('never retries a conflict that no work agent can resolve', async () => {
      journal([{ type: 'review.requested', minutesAgo: 90 }]);
      pipelineFailure(80, 'no conflict resolver: PAN-3705 has no xBRIEF', 'abcd1234', 'conflict-gate');

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    });
  });

  describe('deferred verifications: the stack was down (PAN-5760)', () => {
    /** One round as production journals it: the request, the run, the deferral, the reclaim. */
    function deferredRound(minutesAgo: number, head = 'abcd1234', source = 'request-review'): void {
      const at = (offset: number) => vi.setSystemTime(NOW - (minutesAgo + offset) * MINUTE);
      at(2);
      appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'PAN-3705', source: 'deacon-lite' });
      appendPipelineEntry(workspace, { type: 'verification.started', issueId: 'PAN-3705', source, data: { head } });
      at(0);
      appendPipelineEntry(workspace, {
        type: 'verification.deferred', issueId: 'PAN-3705', source,
        data: { failedCheck: 'api-build', reason: 'container myn-api-1 is not running', head },
      });
      at(-1);
      appendPipelineEntry(workspace, { type: 'stack.reclaimed', issueId: 'PAN-3705', source: 'stack-idle-stop', data: { containers: ['myn-api-1'], reason: 'idle' } });
      vi.setSystemTime(NOW);
    }

    it('re-requests a stale deferral through the door, never by relaunching an earlier run, and journals nothing itself', async () => {
      deferredRound(40);
      const before = readPipelineJournal(workspace).length;

      const actions = await recoverStalledReviews(NOW);

      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-3705', expect.objectContaining({
        source: 'deacon-lite',
        message: expect.stringContaining('verification could not run'),
      }));
      expect(actions).toEqual([expect.stringContaining('re-requested PAN-3705 after a deferred verification')]);
      expect(readPipelineJournal(workspace)).toHaveLength(before);
    });

    it('waits out the usual age before retrying', async () => {
      deferredRound(5);

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    });

    it('still never retries a real verification failure', async () => {
      journal([
        { type: 'review.requested', minutesAgo: 120 },
        { type: 'verification.started', minutesAgo: 119 },
        { type: 'verification.failed', minutesAgo: 118 },
      ]);

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
      expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    });

    it('retries once per cooldown, then again after it, until the third deferral at the head stops it', async () => {
      deferredRound(200);

      // Tick 1: the first deferral is retried.
      expect(await recoverStalledReviews(NOW)).toHaveLength(1);
      // Tick 2, inside the cooldown: nothing.
      vi.setSystemTime(NOW + 30 * MINUTE);
      expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);

      // The retry deferred again; past the cooldown it is retried once more.
      deferredRound(-40);
      const second = NOW + 61 * MINUTE;
      vi.setSystemTime(second);
      expect(await recoverStalledReviews(second)).toHaveLength(1);
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(2);

      // The third consecutive deferral at the same head is the cap: no more retries.
      deferredRound(-100);
      const third = NOW + 180 * MINUTE;
      vi.setSystemTime(third);
      expect(await recoverStalledReviews(third)).toEqual([]);
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(2);
    });

    it('retries again after a new head', async () => {
      deferredRound(300);
      deferredRound(200);
      deferredRound(100, 'ef015678');

      expect(await recoverStalledReviews(NOW)).toHaveLength(1);
    });

    it('never retries a merge-door deferral', async () => {
      deferredRound(40, 'abcd1234', 'merge-verify');

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    });

    describe('a retry the review route refuses (PAN-5762)', () => {
      const escalations = () => readPipelineJournal(workspace).filter((e) => e.type === 'verification.deferral-escalated');
      /** One tick past the cooldown after the previous one. */
      async function tick(hour: number): Promise<string[]> {
        const at = NOW + hour * 61 * MINUTE;
        vi.setSystemTime(at);
        return recoverStalledReviews(at);
      }

      it('escalates after DEFERRAL_RETRY_REFUSAL_CAP refusals, and the escalation ends the hourly re-asks', async () => {
        mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, reason: 'Circuit breaker triggered' });
        deferredRound(40);

        expect(await tick(0)).toEqual([expect.stringContaining('retry was refused (Circuit breaker triggered); 1/2')]);
        expect(escalations()).toHaveLength(0);
        expect(readPipelineJournal(workspace).at(-1)).toMatchObject({
          type: 'verification.retry-refused', source: 'deacon-lite', data: { refusals: 1, refusal: 'Circuit breaker triggered' },
        });
        const actions = await tick(1);
        expect(actions).toEqual([expect.stringContaining("retry was refused 2 times (Circuit breaker triggered) — escalated")]);
        expect(escalations()).toEqual([expect.objectContaining({
          source: 'deacon-lite',
          data: expect.objectContaining({ cause: 'retry-refused', deferrals: 1, refusal: 'Circuit breaker triggered', head: 'abcd1234' }),
        })]);

        // The escalation is the tail: no more re-asks, however long it waits.
        await tick(2);
        await tick(3);
        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(DEFERRAL_RETRY_REFUSAL_CAP);
        expect(escalations()).toHaveLength(1);
      });

      it('keeps the count and the cooldown across a deacon restart: both are in the journal', async () => {
        mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, reason: 'workspace has uncommitted changes' });
        deferredRound(40);
        await tick(0);

        // The deacon child restarts (a reload): every in-memory map is gone.
        __resetStalledReviewCooldownForTests();
        const soon = NOW + 30 * MINUTE;
        vi.setSystemTime(soon);
        expect(await recoverStalledReviews(soon)).toEqual([]);
        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);

        __resetStalledReviewCooldownForTests();
        await tick(1);
        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(2);
        expect(escalations()).toHaveLength(1);
      });

      it('counts "already running" when no run has started since the deferral', async () => {
        mocks.requestReviewThroughRoute.mockResolvedValue({ requested: true, alreadyRunning: true, message: 'Verification already running for PAN-3705' });
        deferredRound(40);

        expect(await tick(0)).toEqual([expect.stringContaining('no run has started since the deferral); 1/2')]);
        await tick(1);

        expect(escalations()).toEqual([expect.objectContaining({
          data: expect.objectContaining({ cause: 'retry-refused', refusal: 'verification is reported running, but no run has started since the deferral' }),
        })]);
        await tick(2);
        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(2);
      });

      describe('"already running" is the run that deferred, still rebuilding the stack (PAN-5766)', () => {
        const deferredAt = () => Date.parse(readPipelineJournal(workspace).filter((e) => e.type === 'verification.deferred').at(-1)!.at);
        const refusals = () => readPipelineJournal(workspace).filter((e) => e.type === 'verification.retry-refused');

        beforeEach(() => {
          mocks.requestReviewThroughRoute.mockResolvedValue({ requested: true, alreadyRunning: true, message: 'Verification already running for PAN-3705' });
        });

        it('waits for it without counting a refusal, and never says it did not start', async () => {
          deferredRound(40);
          mocks.readVerificationWorkerState.mockReturnValue({ startedAt: new Date(deferredAt() - 2 * MINUTE).toISOString(), phase: 'running' });

          expect(await tick(0)).toEqual([]);

          expect(refusals()).toEqual([]);
          expect(escalations()).toEqual([]);
          const warned = vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));
          expect(warned).toContainEqual(expect.stringContaining('the run that deferred is still rebuilding the stack (40 min since the deferral)'));
          expect(warned.join('\n')).not.toMatch(/never started|has not started|no run has started/);
        });

        it('counts it once the rebuild is past its grace, so a hung rebuild still escalates', async () => {
          deferredRound(40);
          mocks.readVerificationWorkerState.mockReturnValue({ startedAt: new Date(deferredAt() - 2 * MINUTE).toISOString(), phase: 'running' });

          await tick(0);
          expect(await tick(1)).toEqual([expect.stringContaining('the run that deferred has been rebuilding the stack for 101 minutes); 1/2')]);
          await tick(2);

          expect(escalations()).toEqual([expect.objectContaining({
            data: expect.objectContaining({ cause: 'retry-refused', refusal: 'the run that deferred has been rebuilding the stack for 162 minutes' }),
          })]);
        });

        it('does not take a finished worker\'s leftover state for a rebuild in progress', async () => {
          deferredRound(40);
          mocks.readVerificationWorkerState.mockReturnValue({ startedAt: new Date(deferredAt() - 2 * MINUTE).toISOString(), phase: 'running' });
          mocks.isVerificationWorkerActive.mockReturnValue(false);

          expect(await tick(0)).toEqual([expect.stringContaining('no run has started since the deferral); 1/2')]);
        });

        it('counts a newer run that is still queued for CPU admission', async () => {
          deferredRound(40);
          mocks.readVerificationWorkerState.mockReturnValue({ startedAt: new Date(NOW - 5 * MINUTE).toISOString(), phase: 'queued' });

          expect(await tick(0)).toEqual([expect.stringContaining('a newer verification run is queued for CPU admission and has not started); 1/2')]);
        });
      });

      it('records nothing when the deferral was escalated while the route answered', async () => {
        mocks.requestReviewThroughRoute.mockImplementation(async () => {
          const deferral = readPipelineJournal(workspace).filter((e) => e.type === 'verification.deferred').at(-1)!;
          appendPipelineEntry(workspace, {
            type: 'verification.deferral-escalated', issueId: 'PAN-3705', source: 'deacon-lite',
            data: { cause: 'cap', deferrals: 3, deferredAt: deferral.at, failedCheck: 'api-build' },
          });
          return { requested: false, reason: 'Circuit breaker triggered' };
        });
        deferredRound(40);

        expect(await tick(0)).toEqual([]);

        expect(readPipelineJournal(workspace).filter((e) => e.type === 'verification.retry-refused')).toEqual([]);
        expect(escalations()).toHaveLength(1);
      });

      it('records nothing when a new run superseded the deferral while the route answered', async () => {
        mocks.requestReviewThroughRoute.mockImplementation(async () => {
          appendPipelineEntry(workspace, { type: 'verification.started', issueId: 'PAN-3705', source: 'request-review', data: { head: 'abcd1234' } });
          return { requested: false, reason: 'Circuit breaker triggered' };
        });
        deferredRound(40);

        expect(await tick(0)).toEqual([]);

        expect(readPipelineJournal(workspace).filter((e) => e.type === 'verification.retry-refused')).toEqual([]);
        expect(escalations()).toEqual([]);
      });

      it('does not count an unreachable dashboard as a refusal', async () => {
        mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, unreachable: true, reason: 'dashboard unreachable (ECONNREFUSED)' });
        deferredRound(40);

        for (let hour = 0; hour < 4; hour += 1) await tick(hour);

        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(4);
        expect(escalations()).toHaveLength(0);
      });

      it('stops asking, without escalating, when the route says no review is needed', async () => {
        mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, noReviewNeeded: true, reason: 'Review already passed for PAN-3705' });
        deferredRound(40);

        await tick(0);
        // Settled in the journal, so a deacon restart does not ask again either.
        __resetStalledReviewCooldownForTests();
        await tick(1);
        await tick(2);

        expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
        expect(escalations()).toHaveLength(0);
        expect(readPipelineJournal(workspace).at(-1)).toMatchObject({ type: 'verification.retry-refused', data: { settled: true } });
      });

      it('counts refusals per deferral: a new deferral starts over', async () => {
        mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, reason: 'workspace has uncommitted changes' });
        deferredRound(40);
        await tick(0);
        // A manual request ran and deferred again at a new head.
        deferredRound(-30, 'ef015678');
        await tick(1);

        expect(escalations()).toHaveLength(0);
        await tick(2);
        expect(escalations()).toHaveLength(1);
      });
    });
  });

  it('leaves a fresh request alone', async () => {
    journal([{ type: 'review.requested', minutesAgo: 3 }]);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });

  it('leaves the convoy alone while a sub-reviewer pane is live', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    mocks.liveAgentInventory.mockResolvedValue({
      backend: 'herdr',
      panes: [{ agentId: 'agent-pan-3705-review-security' }],
    });

    expect(await recoverStalledReviews(NOW)).toEqual([]);
  });

  it('does not let a live synthesis parent mask four dead lanes', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    // The parent's id is exactly `agent-<issue>-review` — it is not a reviewer.
    mocks.liveAgentInventory.mockResolvedValue({
      backend: 'herdr',
      panes: [{ agentId: 'agent-pan-3705-review' }],
    });

    expect(await recoverStalledReviews(NOW)).toHaveLength(1);
  });

  it('skips when a verification entry landed after the review request', async () => {
    journal([
      { type: 'review.requested', minutesAgo: 60 },
      { type: 'verification.failed', minutesAgo: 40 },
    ]);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });

  it('skips when the issue already moved on to merge', async () => {
    journal([
      { type: 'review.dispatched', minutesAgo: 90 },
      { type: 'merge.attempted', minutesAgo: 40 },
    ]);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
  });

  it('skips a posted verdict', async () => {
    journal([
      { type: 'review.dispatched', minutesAgo: 90 },
      { type: 'review.verdict', minutesAgo: 40 },
    ]);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
  });

  it('honours the one-per-hour cooldown', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);

    expect(await recoverStalledReviews(NOW)).toHaveLength(1);
    expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);
    expect(await recoverStalledReviews(NOW + 61 * MINUTE)).toHaveLength(1);
  });

  // PAN-3914: the old checkOrphanedCompletions "recovered" one issue nine times
  // in 45 minutes. A recovery that launched nothing must not journal a
  // re-dispatch or report one, or the routine repeats that shape hourly.
  it('does not journal or report a convoy recovery that launched nothing', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    // No lane to relaunch, and not every lane has a report on disk (allReported unset).
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({
      success: true, message: 'Convoy already launched for PAN-3705 run r1 — no-op',
    });

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched']);

    // Nor does it re-probe the convoy on every tick.
    expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
  });

  // PAN-5519: a request on a new head, while its verification still runs, left
  // the parent pointing at an approved run for an earlier head. Recovery found
  // that run stale; deacon-lite must neither journal a re-dispatch, ask the
  // route for a review, nor warn about a dead synthesis parent.
  it('dispatches nothing for a stale saved run and cools down', async () => {
    journal([{ type: 'review.requested', minutesAgo: 16 }]);
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({
      success: true,
      stale: true,
      message: 'Review run agent-pan-3705-review-a7a87747 for PAN-3705 is stale (it reviews an earlier head, and the workspace head is now 00f3bd9b): no reviewers relaunched',
    });
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.requested']);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(mocks.isAlive).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('PAN-3705: stalled review not re-dispatched'));

    expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
  });

  // Synthesis recovery (#4134) acts only once every lane has its report on disk.
  // Until then the no-op branch must at least make a dead parent visible —
  // without an hourly false alarm on a parent still waiting on its lanes.
  describe('when no lane needs relaunching, not every report is on disk, and no verdict was posted', () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
      mocks.recoverMissingConvoyReviewers.mockResolvedValue({
        success: true, message: 'Convoy already launched for PAN-3705 run r1 — no-op', runId: 'r1', allReported: false,
      });
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    const stallWarnings = () => warn.mock.calls.filter(([line]) => String(line).includes('synthesis parent'));

    it('warns once per cooldown when the synthesis parent is confirmed dead', async () => {
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(mocks.isAlive).toHaveBeenCalledWith('agent-pan-3705-review');
      expect(stallWarnings()).toHaveLength(1);
      expect(String(stallWarnings()[0]?.[0])).toContain('PAN-3705');

      expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);
      expect(stallWarnings()).toHaveLength(1);

      expect(await recoverStalledReviews(NOW + 61 * MINUTE)).toEqual([]);
      expect(stallWarnings()).toHaveLength(2);
      expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched']);
      expect(mocks.redispatchReviewSynthesis).not.toHaveBeenCalled();
    });

    it('stays quiet while the synthesis parent is alive', async () => {
      mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(stallWarnings()).toHaveLength(0);
    });

    it('stays quiet when the liveness probe is indeterminate', async () => {
      mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });

      expect(await recoverStalledReviews(NOW)).toEqual([]);
      expect(stallWarnings()).toHaveLength(0);
    });
  });

  it('keeps the hourly cooldown across a deacon restart, from the journal', async () => {
    vi.setSystemTime(NOW - 30 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.redispatched', issueId: 'PAN-3705', source: 'deacon-lite' });
    vi.setSystemTime(NOW);
    // A restarted deacon child has an empty in-memory cooldown map.
    __resetStalledReviewCooldownForTests();

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(await recoverStalledReviews(NOW + 31 * MINUTE)).toHaveLength(1);
  });

  // The journal cooldown holds only while our own re-dispatch is the LAST
  // entry: a new request or dispatch after it is a new review, and a stall of
  // that one must not wait out the previous re-dispatch's hour.
  it.each(['review.requested', 'review.dispatched'])(
    'recovers again when a %s lands after a re-dispatch, inside its cooldown',
    async (type) => {
      journal([
        { type: 'review.redispatched', minutesAgo: 40 },
        { type, minutesAgo: 20 },
      ]);

      const actions = await recoverStalledReviews(NOW);

      expect(actions).toHaveLength(1);
      expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
      expect(readPipelineJournal(workspace).map((entry) => entry.type))
        .toEqual(['review.redispatched', type, 'review.redispatched']);
    },
  );

  it('falls back to the guarded review route when the parent has no run state', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({
      success: false, message: 'No review parent state for PAN-3705 — cannot recover reviewers',
    });

    const actions = await recoverStalledReviews(NOW);

    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-3705', expect.objectContaining({ source: 'deacon-lite' }));
    expect(actions[0]).toContain('via request-review');
    expect(readPipelineJournal(workspace).at(-1)?.data).toMatchObject({ via: 'request-review' });
  });

  // PAN-4623: deacon-lite runs in the deacon child, where no in-process review
  // starter is ever registered. The fallback must still re-request the review.
  it('re-requests a stale, never-dispatched review through the route when no starter is registered (the deacon child)', async () => {
    expect(getRequestReviewStarter()).toBeNull();
    journal([{ type: 'review.requested', minutesAgo: 40 }]);
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({
      success: false, message: 'No review parent state for PAN-3705 — cannot recover reviewers',
    });

    const actions = await recoverStalledReviews(NOW);

    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-3705', {
      message: expect.stringMatching(/^deacon-lite: /),
      source: 'deacon-lite',
    });
    expect(actions).toEqual([expect.stringContaining('re-dispatched PAN-3705 via request-review')]);
    const last = readPipelineJournal(workspace).at(-1);
    expect(last?.type).toBe('review.redispatched');
    expect(last?.data).toMatchObject({ via: 'request-review' });
  });

  it('journals nothing when the route refuses the re-request, and does not retry it within the hour', async () => {
    journal([{ type: 'review.requested', minutesAgo: 40 }]);
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({
      success: false, message: 'No review parent state for PAN-3705 — cannot recover reviewers',
    });
    mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, reason: 'dashboard unreachable (ECONNREFUSED)' });

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(readPipelineJournal(workspace).at(-1)?.type).toBe('review.requested');
    expect(vi.mocked(console.warn).mock.calls.some(([line]) => String(line).includes('ECONNREFUSED'))).toBe(true);

    vi.setSystemTime(NOW + 10 * MINUTE);
    expect(await recoverStalledReviews(NOW + 10 * MINUTE)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('does not re-dispatch a paused issue, and logs the pause once (PAN-3911)', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    mocks.getIssuePause.mockReturnValue({
      status: 'paused', agentId: 'agent-pan-3705', pausedAt: '2026-09-19T11:00:00.000Z', pausedReason: 'cut token spend',
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(await recoverStalledReviews(NOW + 2 * MINUTE)).toEqual([]);

    expect(mocks.getIssuePause).toHaveBeenCalledWith('PAN-3705');
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace).at(-1)?.type).toBe('review.dispatched');
    const pauseLines = log.mock.calls.filter(([line]) => String(line).includes('PAN-3705 is paused'));
    expect(pauseLines).toHaveLength(1);
    expect(String(pauseLines[0]?.[0])).toContain('cut token spend');
  });

  it('holds an issue whose pause state cannot be read, and logs it once (PAN-3911)', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    mocks.getIssuePause.mockReturnValue({ status: 'unknown', agentId: 'agent-pan-3705', reason: 'state.json is unparsable' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);

    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(([line]) => String(line).includes('unreadable pause state'))).toHaveLength(1);
  });

  it('re-requests a review the issue pause halted once the issue is unpaused, never convoy recovery (PAN-3911)', async () => {
    // The pause stopped the synthesis parent; convoy recovery would relaunch
    // lanes that report to it. A fresh request through the guarded route instead.
    journal([{ type: 'review.dispatched', minutesAgo: 60 }, { type: 'review.halted', minutesAgo: 30 }]);

    expect(await recoverStalledReviews(NOW)).toEqual(['recoverStalledReviews: re-requested the halted PAN-3705 review']);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-3705', expect.objectContaining({ source: 'deacon-lite' }));
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });

  it('holds a halted review while the issue is paused or its pause is unreadable (PAN-3911)', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 60 }, { type: 'review.halted', minutesAgo: 30 }]);
    mocks.getIssuePause.mockReturnValue({ status: 'paused', agentId: 'agent-pan-3705', stoppedAgents: [] });
    expect(await recoverStalledReviews(NOW)).toEqual([]);
    mocks.getIssuePause.mockReturnValue({ status: 'unknown', agentId: 'agent-pan-3705', reason: 'EACCES' });
    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('does nothing when the backend inventory cannot be read', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    mocks.liveAgentInventory.mockResolvedValue(null);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
  });

  it('ignores a workspace whose path is gone', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    mocks.listWorkspaces.mockReturnValue([{ id: 'ws1', issueId: 'PAN-3705', path: join(workspace, 'missing') }]);

    expect(await recoverStalledReviews(NOW)).toEqual([]);
  });
});

it('asks again after the cooldown, not every minute, when a budget refuses the lanes (PAN-7866)', async () => {
  journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
  mocks.recoverMissingConvoyReviewers.mockResolvedValue({ success: false, budgetHeld: true, message: 'Review dispatch deferred: PAN-3705 cannot start the review' });

  expect(await recoverStalledReviews(NOW)).toEqual([]);
  await recoverStalledReviews(NOW + MINUTE);
  expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
  expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched']);
  await recoverStalledReviews(NOW + 60 * MINUTE);
  expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(2);
});

// #4134: every lane of the run reported, but the synthesis parent died before
// posting a verdict. Nothing relaunches a lane, so only the synthesis gate acts.
describe('recoverStalledReviews — synthesis recovery', () => {
  const RUN_ID = 'agent-pan-3705-review-abcd1234';

  function allLanesReported(): void {
    mocks.recoverMissingConvoyReviewers.mockResolvedValue({
      success: true,
      message: `Convoy already launched for PAN-3705 run ${RUN_ID} — no-op`,
      runId: RUN_ID,
      allReported: true,
    });
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'no-session' });
  }

  it('re-dispatches synthesis when every lane reported and the parent is confirmed dead, and journals it', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();

    const actions = await recoverStalledReviews(NOW);

    expect(mocks.isAlive).toHaveBeenCalledWith('agent-pan-3705-review');
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledWith('PAN-3705', {
      workspace, runId: RUN_ID, source: 'deacon-lite',
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toContain('re-dispatched PAN-3705 via synthesis-recovery');
    const last = readPipelineJournal(workspace).at(-1);
    expect(last).toMatchObject({ type: 'review.redispatched', issueId: 'PAN-3705', source: 'deacon-lite' });
    expect(last?.data).toMatchObject({ via: 'synthesis-recovery', runId: RUN_ID });
  });

  it('takes no action while the parent liveness is unknown, backs off a few minutes, and logs the streak once', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'runtime-indeterminate' });
    const unknownWarnings = () => vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes('is unknown'));

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.redispatchReviewSynthesis).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched']);

    // Not every minute: the next tick does not re-read (and re-save) the parent.
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(await recoverStalledReviews(NOW + 5 * MINUTE)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(2);
    expect(unknownWarnings()).toHaveLength(1);

    // An unknown answer buys no full cooldown: once the probe answers "dead", it acts.
    mocks.isAlive.mockResolvedValue({ alive: false, reason: 'pane-dead' });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(await recoverStalledReviews(NOW + 10 * MINUTE)).toHaveLength(1);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1);
  });

  it('lets exactly one of two overlapping ticks relaunch the synthesis', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    // The first tick stalls in its convoy probe, after it passed the cooldown
    // check; the second tick runs the whole way through meanwhile.
    let releaseFirst: () => void = () => {};
    const allReported = await mocks.recoverMissingConvoyReviewers();
    mocks.recoverMissingConvoyReviewers.mockClear();
    mocks.recoverMissingConvoyReviewers.mockImplementationOnce(
      () => new Promise((resolve) => { releaseFirst = () => resolve(allReported); }),
    );

    const first = recoverStalledReviews(NOW);
    await vi.waitFor(() => expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1));
    const second = await recoverStalledReviews(NOW);
    releaseFirst();

    expect(second).toHaveLength(1);
    expect(await first).toEqual([]);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1);
    expect(readPipelineJournal(workspace).filter((entry) => entry.type === 'review.redispatched')).toHaveLength(1);
  });

  it('starts the cooldown before the relaunch returns', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    let finish: (value: { success: boolean; message: string }) => void = () => {};
    mocks.redispatchReviewSynthesis.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));

    const first = recoverStalledReviews(NOW);
    await vi.waitFor(() => expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1));
    // A tick that starts while the relaunch is still running does nothing.
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
    finish({ success: true, message: 'resumed' });
    expect(await first).toHaveLength(1);
  });

  it('gives up after three synthesis re-dispatches for the same run, once, with an operator warning', async () => {
    vi.setSystemTime(NOW - 240 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-3705', data: { runId: RUN_ID } });
    for (const minutesAgo of [180, 120]) {
      vi.setSystemTime(NOW - minutesAgo * MINUTE);
      appendPipelineEntry(workspace, {
        type: 'review.redispatched', issueId: 'PAN-3705', source: 'deacon-lite', data: { via: 'synthesis-recovery', runId: RUN_ID },
      });
    }
    // A re-dispatch for another run does not count against this one.
    appendPipelineEntry(workspace, {
      type: 'review.redispatched', issueId: 'PAN-3705', source: 'deacon-lite', data: { via: 'synthesis-recovery', runId: 'agent-pan-3705-review-00000000' },
    });
    vi.setSystemTime(NOW);
    allLanesReported();

    // Third attempt is allowed.
    expect(await recoverStalledReviews(NOW)).toHaveLength(1);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1);

    // The fourth is not: recovery gives up and says so.
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    expect(await recoverStalledReviews(NOW + 61 * MINUTE)).toEqual([]);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1);
    const last = readPipelineJournal(workspace).at(-1);
    expect(last).toMatchObject({ type: 'review.synthesis-gave-up', issueId: 'PAN-3705', data: { runId: RUN_ID, attempts: 3 } });
    expect(mocks.emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', issueId: 'PAN-3705', message: expect.stringMatching(/giving up\. Request the review again on the issue page, or run pan review request PAN-3705\.$/) }));

    // The give-up entry is the tail now: no more patrols for this issue.
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    expect(await recoverStalledReviews(NOW + 122 * MINUTE)).toEqual([]);
    expect(readPipelineJournal(workspace).filter((entry) => entry.type === 'review.synthesis-gave-up')).toHaveLength(1);
    expect(mocks.emitActivityEntry).toHaveBeenCalledTimes(1);
  });

  it('respects an operator abort: a review.aborted tail is never recovered', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }, { type: 'review.aborted', minutesAgo: 20 }]);
    allLanesReported();

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(mocks.redispatchReviewSynthesis).not.toHaveBeenCalled();
  });

  it('holds a paused issue above synthesis recovery: a dead parent with every lane reported is not re-synthesized (PAN-3911)', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    mocks.getIssuePause.mockReturnValue({
      status: 'paused', agentId: 'agent-pan-3705', pausedAt: '2026-09-19T11:00:00.000Z',
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(mocks.isAlive).not.toHaveBeenCalled();
    expect(mocks.redispatchReviewSynthesis).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace).at(-1)?.type).toBe('review.dispatched');
  });

  it('does not warn a second time about a hold the redispatch already logged', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    mocks.redispatchReviewSynthesis.mockResolvedValue({ success: false, held: true, message: 'held: agent is paused' });

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes('declined'))).toHaveLength(0);
  });

  it('takes no action while the parent is alive', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.redispatchReviewSynthesis).not.toHaveBeenCalled();
  });

  it('takes no action when a verdict is already journaled for the run', async () => {
    // The verdict landed, then an older recovery entry is last — so the
    // last-entry rule lets the routine through and the verdict gate must hold.
    vi.setSystemTime(NOW - 120 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-3705', data: { runId: RUN_ID } });
    vi.setSystemTime(NOW - 100 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.verdict', issueId: 'PAN-3705', data: { verdict: 'APPROVED', runId: RUN_ID } });
    vi.setSystemTime(NOW - 90 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.redispatched', issueId: 'PAN-3705', source: 'deacon-lite' });
    vi.setSystemTime(NOW);
    allLanesReported();

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
    expect(mocks.isAlive).not.toHaveBeenCalled();
    expect(mocks.redispatchReviewSynthesis).not.toHaveBeenCalled();
  });

  it('does not treat a verdict for an older run as a verdict for this run', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    vi.setSystemTime(NOW - 20 * MINUTE);
    appendPipelineEntry(workspace, {
      type: 'review.verdict', issueId: 'PAN-3705', data: { verdict: 'CHANGES_REQUESTED', runId: 'agent-pan-3705-review-00000000' },
    });
    vi.setSystemTime(NOW - 16 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.dispatched', issueId: 'PAN-3705', data: { runId: RUN_ID } });
    vi.setSystemTime(NOW);
    allLanesReported();

    expect(await recoverStalledReviews(NOW)).toHaveLength(1);
  });

  it('holds the cooldown after a synthesis re-dispatch, in memory and across a restart', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();

    expect(await recoverStalledReviews(NOW)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);

    // A restarted deacon child reads the cooldown back from its journal entry.
    __resetStalledReviewCooldownForTests();
    expect(await recoverStalledReviews(NOW + 30 * MINUTE)).toEqual([]);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(await recoverStalledReviews(NOW + 61 * MINUTE)).toHaveLength(1);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(2);
  });

  it('cools down after a failed synthesis re-dispatch instead of retrying every tick', async () => {
    journal([{ type: 'review.dispatched', minutesAgo: 30 }]);
    allLanesReported();
    mocks.redispatchReviewSynthesis.mockResolvedValue({ success: false, message: 'spawn failed' });

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);
    expect(mocks.redispatchReviewSynthesis).toHaveBeenCalledTimes(1);
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['review.dispatched']);
  });
});

describe('after a start in low-data mode (PAN-7396)', () => {
  beforeEach(() => beginStartHold('iPhone hotspot', NOW));
  afterEach(() => resetStartHoldForTests());

  it('holds a review that stalled before the start, and dispatches it once after the release', async () => {
    journal([{ type: 'review.started', minutesAgo: 40 }, { type: 'review.dispatched', minutesAgo: 39 }]);
    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(heldStart()?.items).toEqual([{ kind: 'review', id: 'PAN-3705', label: 'Review PAN-3705', issueId: 'PAN-3705' }]);

    releaseStartHold();
    expect(await recoverStalledReviews(NOW)).toHaveLength(1);
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).toHaveBeenCalledTimes(1);
  });

  it('names the stack for a deferred verification, whose retry rebuilds it', async () => {
    journal([{ type: 'verification.deferred', minutesAgo: 40 }]);
    await recoverStalledReviews(NOW);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(heldStart()?.items).toMatchObject([{ kind: 'stack', issueId: 'PAN-3705' }]);
  });

  it('holds a halted review whose pause is gone', async () => {
    journal([{ type: 'review.halted', minutesAgo: 40 }]);
    await recoverStalledReviews(NOW);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    releaseStartHold();
    await recoverStalledReviews(NOW);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });
});

describe('a ticket that is not known to be open (PAN-8523)', () => {
  const tails = [
    ['a stalled review.dispatched', [{ type: 'review.dispatched', minutesAgo: 30 }], () => mocks.recoverMissingConvoyReviewers],
    ['a review.halted', [{ type: 'review.dispatched', minutesAgo: 60 }, { type: 'review.halted', minutesAgo: 30 }], () => mocks.requestReviewThroughRoute],
  ] as const;

  it.each(tails)('starts nothing for %s tail of a closed ticket, and logs it once', async (_name, entries, _door) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    journal([...entries]);
    mocks.askIssueState.mockResolvedValue('closed');

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);

    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace)).toHaveLength(entries.length);
    expect(log.mock.calls.filter(([line]) => String(line).includes('the ticket is closed'))).toHaveLength(1);
  });

  it.each(tails)('waits on %s tail while the tracker is silent, and recovers it once it answers', async (_name, entries, door) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    journal([...entries]);
    mocks.askIssueState.mockResolvedValue('unknown');

    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(await recoverStalledReviews(NOW + MINUTE)).toEqual([]);
    expect(door()).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(([line]) => String(line).includes('the next pass asks again'))).toHaveLength(1);

    mocks.askIssueState.mockResolvedValue('open');
    expect(await recoverStalledReviews(NOW + 2 * MINUTE)).toHaveLength(1);
    expect(door()).toHaveBeenCalledTimes(1);
  });
});

it("leaves the reviews of another dashboard's project alone (PAN-7850)", async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  journal([{ type: 'review.dispatched', minutesAgo: 60 }]);
  const restore = usersHomeInUse();
  try {
    expect(await recoverStalledReviews(NOW)).toEqual([]);
    expect(mocks.recoverMissingConvoyReviewers).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace)).toHaveLength(1);
  } finally {
    restore();
  }
  expect(await recoverStalledReviews(NOW)).toHaveLength(1);
});

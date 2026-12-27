import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-3917: merge-sync, control-settings, and auto-merge-eligibility still reach
// the record plane W3/W5 are deleting. This suite drives the executor entirely
// through injected deps, so the module graph is stubbed at those boundaries.
vi.mock('../../../../lib/overdeck/merge-sync.js', () => ({
  listActiveAutoMerges: vi.fn(() => []),
  listDuePendingAutoMerges: vi.fn(() => []),
  markBlocked: vi.fn(() => true),
  markFailed: vi.fn(() => true),
  markMerged: vi.fn(() => true),
  markMergeRefused: vi.fn(() => true),
  markMergeRetriesExhausted: vi.fn(() => true),
  requeueAtHead: vi.fn(() => true),
  requeueToPending: vi.fn(() => true),
  transitionToMerging: vi.fn(() => true),
}));
vi.mock('../../../../lib/overdeck/control-settings.js', () => ({
  isMergeTrainEnabled: vi.fn(() => true),
}));
vi.mock('../../../../lib/cloister/auto-merge-eligibility.js', () => ({
  isAutoMergeEligible: vi.fn(async () => ({ eligible: true })),
}));
vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityTts: vi.fn() }));
vi.mock('../../../../lib/cloister/factory-release-store.js', () => ({ releaseAutoMergeHold: vi.fn(async () => null) }));
// #3983: the executor reads the tracker live before it merges.
const tracker = vi.hoisted(() => ({ open: true as boolean | null }));
vi.mock('../red-main.js', () => ({ redMainHold: vi.fn(async () => null), redMainRepairUnknown: vi.fn(() => false) }));
vi.mock('../derived-issue-state.js', () => ({
  readIssueFromTracker: vi.fn(async () => (tracker.open === null ? null : { open: tracker.open, labels: [] })),
}));
vi.mock('../issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getTrackerIssue: () => null }),
}));
vi.mock('../../../../lib/cloister/merge-gate.js', () => ({
  evaluateIssueMergeGate: vi.fn(async () => ({ ready: true, facts: { headSha: null } })),
}));
// PAN-6070: the executor's defaults are the automatic-merge dispatchers. They
// delegate to the mocked one-PR gate and eligibility, as the real ones do for
// a single-repo issue, so every test that injects neither keeps its behavior.
vi.mock('../merge-set-gate.js', async () => {
  const { evaluateIssueMergeGate } = await import('../../../../lib/cloister/merge-gate.js');
  const { isAutoMergeEligible } = await import('../../../../lib/cloister/auto-merge-eligibility.js');
  return {
    routesToMergeSet: vi.fn(() => false),
    automaticMergeGate: vi.fn((id: string, options?: { preferBranch?: string }) => (options?.preferBranch ? evaluateIssueMergeGate(id, {}, options) : evaluateIssueMergeGate(id))),
    automaticMergeEligibility: vi.fn((id: string, options?: { preferBranch?: string }) => (options?.preferBranch ? isAutoMergeEligible(id, {}, options) : isAutoMergeEligible(id))),
  };
});
// PAN-4753 WI-6: the default merge for a strike row builds a strike request.
const mergeDoors = vi.hoisted(() => ({
  triggerMerge: vi.fn(async () => ({ success: true, outcome: 'merged', statusCode: 200 })),
  buildStrikeMergeRequest: vi.fn(),
  endQueuedMergeRun: vi.fn(() => true),
}));
vi.mock('../../routes/workspaces/merge-ops.js', () => ({ triggerMerge: mergeDoors.triggerMerge, endQueuedMergeRun: mergeDoors.endQueuedMergeRun }));
vi.mock('../strike-merge.js', () => ({ buildStrikeMergeRequest: mergeDoors.buildStrikeMergeRequest }));

import {
  AUTO_MERGE_EXECUTOR_INTERVAL_MS,
  FAILED_MERGE_MAX_RETRIES,
  _resetMergeRetryCountsForTests,
  startAutoMergeExecutor,
  stopAutoMergeExecutor,
  tickAutoMergeExecutor,
} from '../auto-merge-executor.js';
import type { PendingAutoMerge } from '../../../../lib/overdeck/merge-types.js';
import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { resetDecisionReadsForTests } from '../../../../lib/github-state/decision-read.js';
import { noteAnswered, noteUnreachable, resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { currentNetworkLane } from '../../../../lib/network/network-call.js';
import { BATCH_ROUTE_REASON } from '../../../../lib/cloister/merge-route.js';
import { emptyPrFacts, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { MergeGateResult } from '../../../../lib/cloister/merge-gate.js';

/** What the real merge gate answers: a verdict plus the PR facts it read. */
function gate(ready = true, facts: Partial<PrFacts> = {}, reason?: string): MergeGateResult {
  return {
    ready,
    ...(reason ? { reason } : {}),
    facts: {
      ...emptyPrFacts('PAN-1486'),
      forge: 'github',
      url: 'https://github.com/eltmon/overdeck/pull/1486',
      number: 1486,
      exists: true,
      open: true,
      headSha: 'aaaaaaaaaaaaaaaa',
      reviewDecision: 'APPROVED',
      approved: true,
      approvedAtHead: true,
      mergeable: true,
      checks: 'green',
      ...facts,
    },
  };
}

const NOW = new Date('2026-05-25T10:00:00.000Z');

function pendingEntry(overrides: Partial<PendingAutoMerge> = {}): PendingAutoMerge {
  return {
    id: 1,
    issueId: 'PAN-1486',
    prUrl: 'https://github.com/eltmon/overdeck/pull/1486',
    prNumber: 1486,
    projectKey: 'overdeck',
    forge: 'github',
    status: 'pending',
    scheduledMergeAt: '2026-05-25T09:59:59.000Z',
    scheduledAt: '2026-05-25T09:54:59.000Z',
    headSha: 'aaaaaaaaaaaaaaaa',
    kind: 'feature',
    ...overrides,
  };
}

describe('auto-merge executor', () => {
  const originalDisable = process.env.OVERDECK_DISABLE_AUTO_MERGE;

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.OVERDECK_DISABLE_AUTO_MERGE;
    tracker.open = true;
  });

  afterEach(() => {
    stopAutoMergeExecutor();
    vi.useRealTimers();
    if (originalDisable === undefined) {
      delete process.env.OVERDECK_DISABLE_AUTO_MERGE;
    } else {
      process.env.OVERDECK_DISABLE_AUTO_MERGE = originalDisable;
    }
  });

  it('does nothing while a shutdown drains (PAN-5342)', async () => {
    const listEntries = vi.fn(() => [pendingEntry()]);

    await tickAutoMergeExecutor({ now: () => NOW, isDraining: () => true, listEntries });

    expect(listEntries).not.toHaveBeenCalled();
  });

  it('skips future-scheduled pending entries', async () => {
    const transition = vi.fn();
    const mergeIssue = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ scheduledMergeAt: '2026-05-25T10:00:01.000Z' })],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      transition,
      mergeIssue,
    });

    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('makes one event of a due row, from its first live read to its merge (PAN-7520)', async () => {
    const seen: string[] = [];
    const note = <T>(what: string, answer: T) => async (): Promise<T> => {
      const event = currentGitHubEvent();
      events.add(event);
      seen.push(`${what} ${event?.kind} ${event?.subject}`);
      return answer;
    };
    const events = new Set<unknown>();
    await tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry({ issueId: 'pan-1486' })], isEligible: note('eligible', { eligible: true as const }), deftHold: async () => null,
      releaseHold: async () => null, mergeGate: note('gate', gate()), redMainHold: note('red', null), hasPendingDeploy: async () => false, transition: () => true,
      mergeIssue: note('merge', { success: true, outcome: 'merged' }), markMerged: () => true, setMergeRetryCount: () => undefined, log: () => {},
    } as never);
    expect(seen).toEqual(['eligible', 'gate', 'red', 'merge'].map((what) => `${what} merge PAN-1486`));
    expect(events.size).toBe(1);
  });

  it('blocks a held Deft issue and never merges it (PAN-4820)', async () => {
    const transition = vi.fn();
    const mergeIssue = vi.fn();
    const markBlocked = vi.fn(() => true);

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      isEligible: async () => ({ eligible: true as const }),
      deftHold: async (issueId) => `${issueId} runs on Deft and requires a human merge`,
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      transition,
      mergeIssue,
      markBlocked,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 runs on Deft and requires a human merge');
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('leaves a release-held row pending and merges it on the tick after the hold clears (PAN-6518)', async () => {
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    const markBlocked = vi.fn(() => true);
    const markMerged = vi.fn(() => true);
    let hold: string | null = 'Release hold on overdeck: Release failed in production at aaaaaaa: deployment-failed';
    const deps = {
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      isEligible: async () => ({ eligible: true as const }),
      deftHold: async () => null,
      releaseHold: async () => hold,
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      transition,
      mergeIssue,
      markBlocked,
      markMerged,
      log: () => {},
    };

    await tickAutoMergeExecutor(deps);
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
    expect(markBlocked).not.toHaveBeenCalled();

    hold = null;
    await tickAutoMergeExecutor(deps);
    expect(mergeIssue).toHaveBeenCalledTimes(1);
    expect(markMerged).toHaveBeenCalledTimes(1);
    expect(markBlocked).not.toHaveBeenCalled();
  });

  it('merges a due row while the merge train is off (PAN-4753: off means per-PR merges)', async () => {
    const { isMergeTrainEnabled } = await import('../../../../lib/overdeck/control-settings.js');
    vi.mocked(isMergeTrainEnabled).mockReturnValue(false);
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    const markMerged = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      isEligible: async () => ({ eligible: true as const }),
      deftHold: async () => null,
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      transition,
      mergeIssue,
      markMerged,
    });

    expect(transition).toHaveBeenCalled();
    expect(mergeIssue).toHaveBeenCalledTimes(1);
    expect(markMerged).toHaveBeenCalledTimes(1);
    vi.mocked(isMergeTrainEnabled).mockReturnValue(true);
  });

  it('defers before merge preparation and retries on the first tick after the deploy clears', async () => {
    let deployQueued = true;
    const isEligible = vi.fn(async () => ({ eligible: true as const }));
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    const markMerged = vi.fn();
    const log = vi.fn();
    const deps = {
      now: () => NOW,
      listEntries: () => [pendingEntry(), pendingEntry({ id: 2, issueId: 'PAN-1487' })],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => deployQueued,
      isEligible,
      transition,
      mergeIssue,
      markMerged,
      log,
    };

    await tickAutoMergeExecutor(deps);
    expect(isEligible).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      '[auto-merge] deploy in progress, deferring 2 merge(s) before preparation',
    );

    deployQueued = false;
    await tickAutoMergeExecutor(deps);
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect(mergeIssue).toHaveBeenCalledTimes(2);
    expect(markMerged).toHaveBeenCalledTimes(2);
  });

  it('marks due entries blocked when fire-time eligibility fails', async () => {
    const markBlocked = vi.fn();
    const transition = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: false, reason: 'CI checks failing on PR HEAD abc123' }),
      markBlocked,
      transition,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'CI checks failing on PR HEAD abc123');
    expect(transition).not.toHaveBeenCalled();
  });

  it('skips merge execution when it loses the transition race', async () => {
    const mergeIssue = vi.fn();
    const log = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => false,
      mergeIssue,
      log,
    });

    expect(log).toHaveBeenCalledWith('[auto-merge] lost transition race for PAN-1486 (#1), skipping');
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('marks successful merges as merged after invoking the dashboard merge path', async () => {
    const mergeIssue = vi.fn().mockResolvedValue({ success: true, statusCode: 200, message: 'Merged', outcome: 'merged' });
    const markMerged = vi.fn();
    const markFailed = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue,
      markMerged,
      markFailed,
    });

    expect(mergeIssue).toHaveBeenCalledWith('PAN-1486', 'aaaaaaaaaaaaaaaa', 'feature');
    expect(markMerged).toHaveBeenCalledWith(1);
    expect(markFailed).not.toHaveBeenCalled();
  });

  it('requeues queued merge results to pending without recording a failure', async () => {
    const markMerged = vi.fn();
    const markFailed = vi.fn();
    const announceFailure = vi.fn();
    const requeueToPending = vi.fn().mockReturnValue(true);
    const log = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({ success: true, statusCode: 200, message: 'Queued for merge', outcome: 'queued' }),
      markMerged,
      markFailed,
      announceFailure,
      requeueToPending,
      log,
    });

    const retryAt = new Date(NOW.getTime() + 60_000).toISOString();
    expect(markMerged).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(requeueToPending).toHaveBeenCalledWith(1, retryAt);
    expect(announceFailure).not.toHaveBeenCalled();
    expect(requeueToPending).toHaveBeenCalledWith(1, expect.any(String));
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('[auto-merge] merge for PAN-1486 accepted as queued; requeued for'),
    );
  });

  it('ends the row when GitHub would refuse a workflow file, so the same head is not tried again (PAN-7580)', async () => {
    let row = pendingEntry();
    const markFailed = vi.fn(() => { row = { ...row, status: 'failed' }; return true; });
    const markRefused = vi.fn();
    const requeueToPending = vi.fn();
    const mergeIssue = vi.fn(async () => ({ success: false, statusCode: 409, error: 'GitHub does not let Overdeck merge PR #1, because main and the pull request both changed ci.yml.' }));
    for (let ticks = 0; ticks < 3; ticks += 1) await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [row],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue, markFailed, markRefused, requeueToPending,
      announceFailure: vi.fn(),
      log: vi.fn(),
    });
    expect(mergeIssue).toHaveBeenCalledOnce();
    // The scheduler arms a failed row again only at a new head.
    expect(markFailed).toHaveBeenCalledWith(1, expect.stringContaining('both changed ci.yml'));
    expect(markRefused).not.toHaveBeenCalled();
    expect(requeueToPending).not.toHaveBeenCalled();
  });

  it('keeps a due row while GitHub gives no answer about it, and says so each time with the head (PAN-7580)', async () => {
    const outcomes = { markFailed: vi.fn(), markBlocked: vi.fn(), markRefused: vi.fn(), requeueToPending: vi.fn(() => true) };
    const noteRetry = vi.fn();
    const noteAnswered = vi.fn();
    const mergeIssue = vi.fn();
    const tick = (over: Parameters<typeof tickAutoMergeExecutor>[0] = {}) => tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry()], mergeGate: async () => gate(), hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }), transition: () => true, mergeIssue, announceFailure: vi.fn(), noteHold: vi.fn(), log: vi.fn(),
      noteRetry, noteAnswered, ...outcomes, ...over,
    });
    const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    for (let minutes = 0; minutes <= 45; minutes += 5) await tick({ mergeGate: async () => { throw offline; } });
    expect(noteRetry).toHaveBeenCalledTimes(10);
    expect(noteRetry).toHaveBeenLastCalledWith(pendingEntry().issueId, { passing: 'no-answer', reason: 'GitHub does not answer', head: pendingEntry().headSha, where: 'gate' }, NOW.getTime());
    expect(mergeIssue).not.toHaveBeenCalled();
    expect(noteAnswered).not.toHaveBeenCalled();

    // The merge itself could not read what it needs: by an error, or by its own gate.
    mergeIssue.mockRejectedValueOnce(offline);
    await tick();
    mergeIssue.mockResolvedValueOnce({ success: false, statusCode: 400, refused: true, error: 'Cannot merge: GitHub API GET /repos/o/r/pulls/1 failed: 503 ' });
    await tick();
    expect(outcomes.requeueToPending).toHaveBeenCalledTimes(2);
    expect(outcomes.requeueToPending).toHaveBeenLastCalledWith(1, new Date(NOW.getTime() + 5 * 60_000).toISOString());
    expect(noteAnswered).toHaveBeenCalledWith(pendingEntry().issueId, 'gate');
    for (const ended of [outcomes.markFailed, outcomes.markBlocked, outcomes.markRefused]) expect(ended).not.toHaveBeenCalled();
  });

  it('requeues deferred merges without consuming retry budget', async () => {
    const markFailed = vi.fn();
    const announceFailure = vi.fn();
    const requeueToPending = vi.fn().mockReturnValue(true);
    const setMergeRetryCount = vi.fn();
    const log = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({
        success: false,
        statusCode: 409,
        error: 'Post-rebase verification deferred',
        deferred: true,
        outcome: 'queued',
      }),
      getMergeRetryCount: () => 2,
      setMergeRetryCount,
      markFailed,
      announceFailure,
      requeueToPending,
      log,
    });

    expect(requeueToPending).toHaveBeenCalledWith(1, new Date(NOW.getTime() + 60_000).toISOString());
    expect(setMergeRetryCount).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(announceFailure).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('requeued without consuming retry budget'));
  });

  it('requeues retryable failures below the circuit-breaker ceiling', async () => {
    const markMergeRetriesExhausted = vi.fn();
    const markFailed = vi.fn();
    const announceFailure = vi.fn();
    const requeueToPending = vi.fn().mockReturnValue(true);
    const setMergeRetryCount = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({ success: false, statusCode: 500, error: 'agent stopped', retryable: true }),
      getMergeRetryCount: () => 1,
      setMergeRetryCount,
      markMergeRetriesExhausted,
      markFailed,
      announceFailure,
      requeueToPending,
    });

    expect(setMergeRetryCount).toHaveBeenCalledWith('PAN-1486', 2, 'aaaaaaaaaaaaaaaa');
    expect(requeueToPending).toHaveBeenCalledWith(1, new Date(NOW.getTime() + 60_000).toISOString());
    expect(markMergeRetriesExhausted).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(announceFailure).not.toHaveBeenCalled();
  });

  it('blocks retryable failures at the circuit-breaker ceiling', async () => {
    const markMergeRetriesExhausted = vi.fn().mockReturnValue(true);
    const markFailed = vi.fn();
    const announceFailure = vi.fn();
    const requeueToPending = vi.fn();
    const setMergeRetryCount = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({ success: false, statusCode: 500, error: 'agent stopped', retryable: true }),
      getMergeRetryCount: () => 3,
      setMergeRetryCount,
      markMergeRetriesExhausted,
      markFailed,
      announceFailure,
      requeueToPending,
    });

    const reason = 'Auto-merge for PAN-1486 blocked: agent stopped (retried 3 times — fix the underlying cause and re-schedule)';
    expect(markMergeRetriesExhausted).toHaveBeenCalledWith(1, reason);
    expect(announceFailure).toHaveBeenCalledWith('PAN-1486', reason);
    expect(setMergeRetryCount).not.toHaveBeenCalled();
    expect(requeueToPending).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
  });

  it('does not announce a circuit-breaker block when the durable transition loses its race', async () => {
    const announceFailure = vi.fn();
    const log = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({ success: false, statusCode: 500, error: 'agent stopped', retryable: true }),
      getMergeRetryCount: () => 3,
      markMergeRetriesExhausted: () => false,
      announceFailure,
      log,
    });

    expect(announceFailure).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      '[auto-merge] lost circuit-breaker block race for PAN-1486 (#1), skipping announcement',
    );
  });

  it('marks non-retryable failed merges as failed and announces the failure', async () => {
    const markFailed = vi.fn();
    const announceFailure = vi.fn();
    const requeueToPending = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({ success: false, statusCode: 500, error: 'merge exploded' }),
      markFailed,
      announceFailure,
      requeueToPending,
    });

    expect(markFailed).toHaveBeenCalledWith(1, 'merge exploded');
    expect(announceFailure).toHaveBeenCalledWith('PAN-1486', 'merge exploded');
    expect(requeueToPending).not.toHaveBeenCalled();
  });

  it('blocks, never fails, a row whose merge the gate inside triggerMerge refused (PAN-4540)', async () => {
    const markFailed = vi.fn();
    const markRefused = vi.fn(() => true);
    const announceFailure = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      // The executor's own gate read passes; the one inside triggerMerge refuses.
      mergeGate: async () => gate(),
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      transition: () => true,
      mergeIssue: async () => ({
        success: false,
        statusCode: 400,
        refused: true,
        error: 'Cannot merge: the forge has not computed mergeability yet (state=unknown)',
      }),
      markFailed,
      markRefused,
      announceFailure,
    });

    expect(markRefused).toHaveBeenCalledWith(1, 'PAN-1486 is not ready to merge: Cannot merge: the forge has not computed mergeability yet (state=unknown)');
    expect(markFailed).not.toHaveBeenCalled();
    expect(announceFailure).not.toHaveBeenCalled();
  });

  it('ticks every 30 seconds when started', async () => {
    const listEntries = vi.fn(() => []);

    expect(startAutoMergeExecutor({ listEntries })).toBe(true);
    await vi.advanceTimersByTimeAsync(AUTO_MERGE_EXECUTOR_INTERVAL_MS - 1);
    expect(listEntries).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(listEntries).toHaveBeenCalledTimes(1);
  });

  it('does not start when OVERDECK_DISABLE_AUTO_MERGE=1', async () => {
    process.env.OVERDECK_DISABLE_AUTO_MERGE = '1';
    const listEntries = vi.fn(() => []);

    expect(startAutoMergeExecutor({ listEntries })).toBe(false);
    await vi.advanceTimersByTimeAsync(AUTO_MERGE_EXECUTOR_INTERVAL_MS);

    expect(listEntries).not.toHaveBeenCalled();
  });

  // fix10: a peer dashboard shares the primary's database and forge; it starts
  // nothing that merges or that a merge sets off.
  it('does not start in a peer dashboard', async () => {
    process.env.OVERDECK_DISABLE_DEACON = '1';
    const listEntries = vi.fn(() => []);

    try {
      expect(startAutoMergeExecutor({ listEntries })).toBe(false);
      await vi.advanceTimersByTimeAsync(AUTO_MERGE_EXECUTOR_INTERVAL_MS);
      expect(listEntries).not.toHaveBeenCalled();
    } finally {
      delete process.env.OVERDECK_DISABLE_DEACON;
    }
  });

  it('blocks a scheduled merge whose PR stopped being ready (PAN-3917 FR-9)', async () => {
    const markBlocked = vi.fn(() => true);
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      // A push landed between scheduling and the cooldown expiring, so checks
      // went back to pending — the forge, not a stored row, decides.
      mergeGate: async () => gate(false, { checks: 'red' }, 'CI checks failing on PR HEAD abc123'),
      markBlocked,
      transition,
      mergeIssue,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 is not ready to merge: CI checks failing on PR HEAD abc123');
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('defaults to the automatic-merge dispatchers and blocks a merge-set head that moved (PAN-6070)', async () => {
    const { automaticMergeEligibility, automaticMergeGate } = await import('../merge-set-gate.js');
    vi.mocked(automaticMergeEligibility).mockResolvedValueOnce({ eligible: true });
    const moved = { ready: true, facts: { url: null, headSha: 'b'.repeat(40), headBranch: 'feature/min-1', forge: 'gitlab' as const }, members: [] };
    vi.mocked(automaticMergeGate).mockResolvedValueOnce(moved).mockResolvedValueOnce(moved);
    const markBlocked = vi.fn(() => true);
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ issueId: 'MIN-1', headSha: 'a'.repeat(40) })],
      hasPendingDeploy: async () => false,
      markBlocked,
      transition,
      mergeIssue,
    });

    expect(automaticMergeEligibility).toHaveBeenCalledWith('MIN-1', { whileChecksRun: true });
    expect(automaticMergeGate).toHaveBeenCalledWith('MIN-1', { whileChecksRun: true });
    expect(markBlocked).toHaveBeenCalledWith(1, expect.stringContaining('PR head moved'));
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('blocks a scheduled merge whose PR head moved since scheduling, even when the gate passes (#3983)', async () => {
    const markBlocked = vi.fn(() => true);
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ headSha: 'aaaaaaaaaaaaaaaa' })],
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      mergeGate: async () => gate(true, { headSha: 'bbbbbbbbbbbbbbbb' }),
      markBlocked,
      transition,
      mergeIssue,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 PR head moved from aaaaaaaaaaaa to bbbbbbbbbbbb since the auto-merge was scheduled');
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('blocks a scheduled merge whose tracker issue was closed, read live (#3983)', async () => {
    tracker.open = false;
    const markBlocked = vi.fn(() => true);
    const transition = vi.fn(() => true);
    const mergeIssue = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ headSha: 'aaaaaaaaaaaaaaaa' })],
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      mergeGate: async () => gate(),
      markBlocked,
      transition,
      mergeIssue,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 is closed in the tracker');
    expect(transition).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('falls back to the cached tracker row when the live read gets no answer (#3983)', async () => {
    tracker.open = null;
    const markBlocked = vi.fn(() => true);
    const mergeIssue = vi.fn();

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ headSha: 'aaaaaaaaaaaaaaaa' })],
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      mergeGate: async () => gate(),
      cachedTrackerIssue: () => ({ open: false }),
      markBlocked,
      transition: () => true,
      mergeIssue,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 is closed in the tracker');
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('merges when the gate passes on the scheduled head, pinned to it (#3983)', async () => {
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    const markMerged = vi.fn(() => true);

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ headSha: 'aaaaaaaaaaaaaaaa' })],
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true }),
      mergeGate: async () => gate(true, { headSha: 'aaaaaaaaaaaaaaaa' }),
      transition: () => true,
      mergeIssue,
      markMerged,
    });

    expect(mergeIssue).toHaveBeenCalledWith('PAN-1486', 'aaaaaaaaaaaaaaaa', 'feature');
    expect(markMerged).toHaveBeenCalledWith(1);
  });

  // #4066 review: an automatic merge is pinned to its scheduled head; a row
  // without one cannot be, so it never reaches triggerMerge unpinned.
  it('blocks a row with no scheduled head instead of merging it unpinned', async () => {
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    const markBlocked = vi.fn(() => true);
    const isEligible = vi.fn(async () => ({ eligible: true as const }));

    await tickAutoMergeExecutor({
      now: () => NOW,
      listEntries: () => [pendingEntry({ headSha: undefined })],
      hasPendingDeploy: async () => false,
      isEligible,
      mergeGate: async () => gate(),
      transition: () => true,
      mergeIssue,
      markBlocked,
    });

    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 auto-merge has no scheduled PR head to pin; re-schedule it');
    expect(isEligible).not.toHaveBeenCalled();
    expect(mergeIssue).not.toHaveBeenCalled();
  });

  it('starts the retry budget over per process rather than persisting it', async () => {
    const requeueToPending = vi.fn(() => true);
    const markMergeRetriesExhausted = vi.fn(() => true);
    const base = {
      now: () => NOW,
      listEntries: () => [pendingEntry()],
      hasPendingDeploy: async () => false,
      isEligible: async () => ({ eligible: true as const }),
      mergeGate: async () => gate(),
      transition: () => true,
      mergeIssue: async () => ({ success: false, retryable: true, error: 'transient' }),
      requeueToPending,
      markMergeRetriesExhausted,
    };

    _resetMergeRetryCountsForTests();
    for (let i = 0; i < FAILED_MERGE_MAX_RETRIES; i += 1) await tickAutoMergeExecutor(base);
    expect(requeueToPending).toHaveBeenCalledTimes(FAILED_MERGE_MAX_RETRIES);
    expect(markMergeRetriesExhausted).not.toHaveBeenCalled();

    await tickAutoMergeExecutor(base);
    expect(markMergeRetriesExhausted).toHaveBeenCalledOnce();

    // A restart forgets the budget: the circuit breaker exists to stop a hot
    // loop in THIS process, not to permanently condemn the issue.
    markMergeRetriesExhausted.mockClear();
    _resetMergeRetryCountsForTests();
    await tickAutoMergeExecutor(base);
    expect(markMergeRetriesExhausted).not.toHaveBeenCalled();
  });

  // PAN-5771: the budget belongs to one head, and a merge clears it.
  it('starts the retry budget over for a new head and after a merge', async () => {
    const NEW_HEAD = 'cccccccccccccccc';
    const markMergeRetriesExhausted = vi.fn(() => true);
    const exhaust = async (headSha: string) => {
      for (let i = 0; i < FAILED_MERGE_MAX_RETRIES; i += 1) {
        await tickAutoMergeExecutor({
          now: () => NOW,
          listEntries: () => [pendingEntry({ headSha })],
          hasPendingDeploy: async () => false,
          isEligible: async () => ({ eligible: true as const }),
          mergeGate: async () => gate(true, { headSha }),
          transition: () => true,
          mergeIssue: async () => ({ success: false, retryable: true, error: 'transient' }),
          requeueToPending: () => true,
          markMergeRetriesExhausted,
        });
      }
    };
    const tickOnce = (headSha: string, mergeIssue: () => Promise<{ success: boolean; retryable?: boolean; error?: string; outcome?: 'merged' }>) =>
      tickAutoMergeExecutor({
        now: () => NOW,
        listEntries: () => [pendingEntry({ headSha })],
        hasPendingDeploy: async () => false,
        isEligible: async () => ({ eligible: true as const }),
        mergeGate: async () => gate(true, { headSha }),
        transition: () => true,
        mergeIssue,
        requeueToPending: () => true,
        markMerged: () => true,
        markMergeRetriesExhausted,
      });

    _resetMergeRetryCountsForTests();
    await exhaust('aaaaaaaaaaaaaaaa');
    // A new head gets its own budget: its first retryable failure requeues.
    await tickOnce(NEW_HEAD, async () => ({ success: false, retryable: true, error: 'transient' }));
    expect(markMergeRetriesExhausted).not.toHaveBeenCalled();

    // Fill the new head's budget to the ceiling, then merge: the merge clears
    // the count, so the same head's next failure requeues instead of blocking.
    await tickOnce(NEW_HEAD, async () => ({ success: false, retryable: true, error: 'transient' }));
    await tickOnce(NEW_HEAD, async () => ({ success: false, retryable: true, error: 'transient' }));
    await tickOnce(NEW_HEAD, async () => ({ success: true, outcome: 'merged' }));
    await tickOnce(NEW_HEAD, async () => ({ success: false, retryable: true, error: 'transient' }));
    expect(markMergeRetriesExhausted).not.toHaveBeenCalled();
  });
});

// PAN-5771: a retryable stop leaves the merge run `queued`. However the row
// later ends, the end-of-tick sweep ends that run, so the train board never
// shows a merge in progress over a blocked or cancelled row.
describe('auto-merge executor waits for the checks of a pushed head (PAN-7238)', () => {
  beforeEach(() => _resetMergeRetryCountsForTests());
  const pendingGate = async () => gate(false, { checks: 'pending', pendingChecks: 20 }, 'CI checks still pending');

  it.each([['inside its window', '2026-05-25T10:00:30.000Z'], ['due', '2026-05-25T09:59:59.000Z']])('keeps a row %s whose pushed head the cached facts do not know yet (PAN-7368)', async (_name, scheduledMergeAt) => {
    const markBlocked = vi.fn(() => true);
    const mergeGate = vi.fn(async (_id: string, options?: { fresh?: boolean }) => (options?.fresh
      ? gate(false, { headSha: 'b'.repeat(40), checks: 'pending' }, 'CI checks still pending') : gate()));
    await tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry({ headSha: 'b'.repeat(40), scheduledMergeAt })], mergeGate, markBlocked, mergeIssue: vi.fn(), noteWait: vi.fn(),
    });
    expect(mergeGate).toHaveBeenLastCalledWith('PAN-1486', { whileChecksRun: true, fresh: true });
    expect(markBlocked).not.toHaveBeenCalled();
  });

  it('asks about a due row in the foreground, which low-data mode lets through (PAN-7396)', async () => {
    const lanes: Array<string | undefined> = [];
    const note = <T>(answer: T) => async () => { lanes.push(currentNetworkLane()); return answer; };
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    await tickAutoMergeExecutor({ now: () => NOW, listEntries: () => [pendingEntry()], isEligible: note({ eligible: true as const }), mergeGate: note(gate()), mergeIssue });
    expect(lanes).toEqual(['foreground', 'foreground']);
    expect(mergeIssue).toHaveBeenCalledTimes(1);
  });

  it.each(['eligibility', 'gate'])('keeps a due row while GitHub does not answer the %s, and blocks it once it answers no (PAN-7396)', async (which) => {
    const markBlocked = vi.fn(() => true);
    const noteHold = vi.fn();
    const silent = () => { if (offline) noteUnreachable('api.github.com'); };
    let offline = true;
    const tick = () => tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry()], markBlocked, noteHold, mergeIssue: vi.fn(), latestEntry: () => pendingEntry(),
      isEligible: async () => { if (which === 'gate') return { eligible: true as const }; silent(); return { eligible: false as const, reason: 'the checks could not be read' }; },
      mergeGate: async () => { silent(); return gate(false, { checks: 'red' }, 'CI checks failing'); },
    });
    try {
      await tick();
      expect(markBlocked).not.toHaveBeenCalled();
      expect(noteHold).toHaveBeenCalledWith('PAN-1486', 'waits because GitHub does not answer');
      offline = false;
      noteAnswered('api.github.com');
      await tick();
      expect(markBlocked).toHaveBeenCalledTimes(1);
    } finally {
      resetBreakersForTests();
      resetDecisionReadsForTests();
    }
  });

  it('gives a PR its own window when it was approved again during an earlier merge of the same tick (PAN-7389)', async () => {
    let now = NOW;
    const markBlocked = vi.fn(() => true);
    const mergeIssue = vi.fn(async () => { now = new Date(NOW.getTime() + 5 * 60_000); return { success: true, outcome: 'merged' }; });
    await tickAutoMergeExecutor({
      now: () => now, listEntries: () => [pendingEntry(), pendingEntry({ id: 2, issueId: 'PAN-1487' })], markBlocked, mergeIssue,
      mergeGate: async (issueId) => gate(true, issueId === 'PAN-1487' ? { approvedAt: new Date(NOW.getTime() + 4 * 60_000).toISOString() } : {}),
    });
    expect(mergeIssue).toHaveBeenCalledTimes(1);
    expect(markBlocked).toHaveBeenCalledWith(2, expect.stringContaining('was approved again'));
  });

  it('leaves a merge set inside its window to the due tick (PAN-7368)', async () => {
    const mergeGate = vi.fn(async () => gate());
    await tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry({ scheduledMergeAt: '2026-05-25T10:03:00.000Z' })], mergeGate, isMergeSet: () => true,
    });
    expect(mergeGate).not.toHaveBeenCalled();
  });

  it('moves the row to the head the server pushed', async () => {
    const requeueAtHead = vi.fn(() => true);
    const requeueToPending = vi.fn(() => true);
    await tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry()], mergeGate: async () => gate(), requeueAtHead, requeueToPending,
      mergeIssue: async () => ({ success: false, deferred: true, error: 'waits for the checks of #1486', rebasedHead: 'b'.repeat(40) }),
    });
    expect(requeueAtHead).toHaveBeenCalledWith(1, '2026-05-25T10:01:00.000Z', 'b'.repeat(40));
    expect(requeueToPending).not.toHaveBeenCalled();
  });

  it('keeps a row that waits for CI, says for what, and merges the next due row', async () => {
    const markBlocked = vi.fn(() => true);
    const noteWait = vi.fn();
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    await tickAutoMergeExecutor({
      now: () => NOW, markBlocked, noteWait, mergeIssue,
      listEntries: () => [pendingEntry(), pendingEntry({ id: 2, issueId: 'PAN-1487' })],
      mergeGate: async (issueId) => (issueId === 'PAN-1486' ? pendingGate() : gate()),
    });
    expect(markBlocked).not.toHaveBeenCalled();
    expect(noteWait).toHaveBeenCalledWith('PAN-1486', 'waits for 20 checks of #1486');
    expect(mergeIssue).toHaveBeenCalledTimes(1);
    expect(mergeIssue).toHaveBeenCalledWith('PAN-1487', 'aaaaaaaaaaaaaaaa', 'feature');
  });

  it('keeps a ready row while main is red, shows why, and merges the repair (PAN-7272)', async () => {
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    const markBlocked = vi.fn(() => true);
    const noteHold = vi.fn();
    await tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry(), pendingEntry({ id: 2, issueId: 'PAN-1487' })], mergeGate: async () => gate(), mergeIssue, markBlocked, noteHold,
      latestEntry: () => pendingEntry(), redMainHold: async (issueId) => (issueId === 'PAN-1486' ? 'waits because main is red' : null),
    });
    expect(noteHold).toHaveBeenCalledWith('PAN-1486', 'waits because main is red');
    expect(markBlocked).not.toHaveBeenCalled();
    expect(mergeIssue).toHaveBeenCalledTimes(1);
    expect(mergeIssue).toHaveBeenCalledWith('PAN-1487', expect.anything(), 'feature');
  });

  it('merges what waited for a red main on the tick after it is green (PAN-7575)', async () => {
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    let main: string | null = 'waits because main is red';
    const tick = () => tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry()], mergeGate: async () => gate(), mergeIssue, latestEntry: () => pendingEntry(), noteHold: vi.fn(), redMainHold: async () => main,
    });
    await tick();
    expect(mergeIssue).not.toHaveBeenCalled();
    main = null;
    await tick();
    expect(mergeIssue).toHaveBeenCalledTimes(1);
  });

  it('keeps a batch-routed row until the first look says whether it repairs a red main (PAN-7272)', async () => {
    const markBlocked = vi.fn(() => true);
    const tick = (unknown: boolean) => tickAutoMergeExecutor({
      now: () => NOW, listEntries: () => [pendingEntry()], mergeGate: async () => gate(), mergeIssue: vi.fn(), markBlocked, latestEntry: () => pendingEntry(),
      isEligible: async () => ({ eligible: false, reason: BATCH_ROUTE_REASON }), redMainRepairUnknown: () => unknown,
    });
    await tick(true);
    expect(markBlocked).not.toHaveBeenCalled();
    await tick(false);
    expect(markBlocked).toHaveBeenCalledWith(1, BATCH_ROUTE_REASON);
  });

  it('blocks the row when its checks are still pending after 60 minutes', async () => {
    const markBlocked = vi.fn(() => true);
    const tick = (minutes: number) => tickAutoMergeExecutor({
      now: () => new Date(NOW.getTime() + minutes * 60_000), listEntries: () => [pendingEntry()], mergeGate: pendingGate, markBlocked,
    });
    await tick(0);
    await tick(59);
    expect(markBlocked).not.toHaveBeenCalled();
    await tick(60);
    expect(markBlocked).toHaveBeenCalledWith(1, 'PAN-1486 waited 60 minutes for its checks: CI checks still pending');
  });
});

describe('auto-merge executor ends merge runs it left queued (PAN-5771)', () => {
  const NEW_HEAD = 'cccccccccccccccc';
  let row: PendingAutoMerge;
  let endQueuedRun: ReturnType<typeof vi.fn>;

  const tick = (overrides: Parameters<typeof tickAutoMergeExecutor>[0] = {}) => tickAutoMergeExecutor({
    now: () => NOW,
    listEntries: () => [row],
    latestEntry: () => row,
    hasPendingDeploy: async () => false,
    isEligible: async () => ({ eligible: true as const }),
    mergeGate: async () => gate(),
    transition: () => true,
    mergeIssue: async () => ({ success: false, statusCode: 503, retryable: true, error: 'Merge verification could not run: worker timed out' }),
    requeueToPending: () => true,
    markBlocked: (_id: number, reason: string) => { row = { ...row, status: 'blocked', failureReason: reason }; return true; },
    markMergeRetriesExhausted: (_id: number, reason: string) => { row = { ...row, status: 'failed', failureReason: reason }; return true; },
    announceFailure: () => {},
    endQueuedRun,
    log: () => {},
    ...overrides,
  });

  beforeEach(() => {
    _resetMergeRetryCountsForTests();
    row = pendingEntry();
    endQueuedRun = vi.fn(() => true);
  });

  it('ends the run as failed when the head moves before the retry', async () => {
    await tick();
    // The row is still pending for its retry, so the run stays queued.
    expect(endQueuedRun).not.toHaveBeenCalled();

    await tick({ mergeGate: async () => gate(true, { headSha: NEW_HEAD }) });

    expect(row.status).toBe('blocked');
    expect(endQueuedRun).toHaveBeenCalledOnce();
    expect(endQueuedRun).toHaveBeenCalledWith('PAN-1486', {
      failed: `PAN-1486 PR head moved from aaaaaaaaaaaa to ${NEW_HEAD.slice(0, 12)} since the auto-merge was scheduled`,
      rearmed: true, // PAN-7580: the scheduler arms it again, so nobody has to act
    });
  });

  it('clears the run, without a failure, when the operator cancels the row between ticks', async () => {
    await tick();
    row = { ...row, status: 'cancelled' };

    // No row is due any more; the sweep still runs.
    await tick({ listEntries: () => [] });

    expect(endQueuedRun).toHaveBeenCalledOnce();
    expect(endQueuedRun).toHaveBeenCalledWith('PAN-1486', { cleared: true });
  });

  it('ends the run as failed once the retries run out', async () => {
    for (let i = 0; i < FAILED_MERGE_MAX_RETRIES; i += 1) await tick();
    expect(endQueuedRun).not.toHaveBeenCalled();

    await tick();

    expect(row.status).toBe('failed');
    expect(endQueuedRun).toHaveBeenCalledOnce();
    expect(endQueuedRun).toHaveBeenCalledWith('PAN-1486', { failed: expect.stringContaining('Auto-merge for PAN-1486 blocked') });
  });

  it('ends the run only once', async () => {
    await tick();
    await tick({ mergeGate: async () => gate(true, { headSha: NEW_HEAD }) });
    await tick({ listEntries: () => [] });

    expect(endQueuedRun).toHaveBeenCalledOnce();
  });

  it('runs the default end through merge-ops', async () => {
    mergeDoors.endQueuedMergeRun.mockClear();
    await tick({ endQueuedRun: undefined });
    row = { ...row, status: 'cancelled' };
    await tick({ endQueuedRun: undefined, listEntries: () => [] });

    expect(mergeDoors.endQueuedMergeRun).toHaveBeenCalledWith('PAN-1486', { cleared: true });
  });
});

// PAN-5774: a deferred merge (the head moved during post-rebase
// verification) consumes no retry budget but leaves the run `queued` all the same.
// The sweep must reach it, so a row that then ends never reads as merging.
describe('auto-merge executor ends merge runs a deferral left queued (PAN-5774)', () => {
  const NEW_HEAD = 'cccccccccccccccc';
  let row: PendingAutoMerge;
  let endQueuedRun: ReturnType<typeof vi.fn>;
  let announceFailure: ReturnType<typeof vi.fn>;
  let latestEntry: ReturnType<typeof vi.fn>;
  const deferral = { success: false, statusCode: 409, deferred: true, outcome: 'queued', error: 'Post-rebase verification deferred: HEAD moved during verification' };

  const tick = (overrides: Parameters<typeof tickAutoMergeExecutor>[0] = {}) => tickAutoMergeExecutor({
    now: () => NOW,
    listEntries: () => (row.status === 'pending' ? [row] : []),
    latestEntry,
    hasPendingDeploy: async () => false,
    isEligible: async () => ({ eligible: true as const }),
    deftHold: async () => null,
    readTrackerIssue: async () => ({ open: true }),
    mergeGate: async () => gate(),
    transition: () => true,
    mergeIssue: async () => deferral,
    requeueToPending: () => true,
    markBlocked: (_id: number, reason: string) => { row = { ...row, status: 'blocked', failureReason: reason }; return true; },
    announceFailure,
    endQueuedRun,
    log: () => {},
    ...overrides,
  });

  beforeEach(() => {
    _resetMergeRetryCountsForTests();
    row = pendingEntry();
    endQueuedRun = vi.fn(() => true);
    announceFailure = vi.fn();
    latestEntry = vi.fn(() => row);
  });

  it('leaves the run queued while the row waits for its retry', async () => {
    await tick();
    await tick({ listEntries: () => [] });

    expect(endQueuedRun).not.toHaveBeenCalled();
  });

  it('ends the run as failed when the row is then blocked', async () => {
    await tick();

    await tick({ mergeGate: async () => gate(true, { headSha: NEW_HEAD }) });

    expect(row.status).toBe('blocked');
    expect(endQueuedRun).toHaveBeenCalledOnce();
    expect(endQueuedRun).toHaveBeenCalledWith('PAN-1486', {
      failed: `PAN-1486 PR head moved from aaaaaaaaaaaa to ${NEW_HEAD.slice(0, 12)} since the auto-merge was scheduled`,
      rearmed: true, // PAN-7580: the scheduler arms it again, so nobody has to act
    });
  });

  it('clears the run and announces nothing when the operator cancels the row', async () => {
    await tick();
    row = { ...row, status: 'cancelled' };

    await tick();

    expect(endQueuedRun).toHaveBeenCalledOnce();
    expect(endQueuedRun).toHaveBeenCalledWith('PAN-1486', { cleared: true });
    expect(announceFailure).not.toHaveBeenCalled();
  });

  it('looks the row up by its own issue id and ends the run only once', async () => {
    row = pendingEntry({ issueId: 'pan-1486' });
    await tick();
    row = { ...row, status: 'cancelled' };
    await tick();
    await tick();

    expect(latestEntry).toHaveBeenCalledWith('pan-1486');
    expect(endQueuedRun).toHaveBeenCalledOnce();
    expect(endQueuedRun).toHaveBeenCalledWith('pan-1486', { cleared: true });
  });
});

describe('auto-merge executor strike rows (PAN-4753 WI-6)', () => {
  const STRIKE_REQUEST = {
    kind: 'strike' as const, markerHead: 'bbbbbbbbbbbbbbbb', workspacePath: '/repos/overdeck/workspaces/feature-pan-2-strike',
    branchName: 'strike/pan-2', recoveryTarget: 'strike-pan-2', expectedHeadSha: 'bbbbbbbbbbbbbbbb',
  };
  const featureRow = () => pendingEntry({ id: 1, issueId: 'PAN-1', scheduledMergeAt: '2026-05-25T09:50:00.000Z' });
  const strikeRow = () => pendingEntry({ id: 2, issueId: 'PAN-2', kind: 'strike', headSha: 'bbbbbbbbbbbbbbbb', scheduledMergeAt: '2026-05-25T09:59:00.000Z' });

  beforeEach(() => {
    vi.useFakeTimers();
    tracker.open = true;
    mergeDoors.triggerMerge.mockClear();
    mergeDoors.buildStrikeMergeRequest.mockReset();
    mergeDoors.buildStrikeMergeRequest.mockResolvedValue({ ok: true, request: STRIKE_REQUEST });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function deps(overrides: Parameters<typeof tickAutoMergeExecutor>[0] = {}) {
    return {
      now: () => NOW,
      listEntries: () => [featureRow(), strikeRow()],
      isEligible: vi.fn(async () => ({ eligible: true as const })),
      deftHold: async () => null,
      mergeGate: vi.fn(async (issueId: string) => gate(true, { headSha: issueId === 'PAN-2' ? 'bbbbbbbbbbbbbbbb' : 'aaaaaaaaaaaaaaaa' })),
      transition: () => true,
      markMerged: vi.fn(() => true),
      markBlocked: vi.fn(() => true),
      log: () => {},
      ...overrides,
    };
  }

  it('merges a due strike row before an earlier-due feature row', async () => {
    const mergeIssue = vi.fn(async () => ({ success: true, outcome: 'merged' }));
    await tickAutoMergeExecutor(deps({ mergeIssue }));
    expect(mergeIssue.mock.calls).toEqual([
      ['PAN-2', 'bbbbbbbbbbbbbbbb', 'strike'],
      ['PAN-1', 'aaaaaaaaaaaaaaaa', 'feature'],
    ]);
  });

  it('reads, gates and judges a strike row on its strike branch', async () => {
    const d = deps({ listEntries: () => [strikeRow()], mergeIssue: vi.fn(async () => ({ success: true, outcome: 'merged' })) });
    await tickAutoMergeExecutor(d);
    expect(d.isEligible).toHaveBeenCalledWith('PAN-2', { preferBranch: 'strike/pan-2', whileChecksRun: true });
    expect(d.mergeGate).toHaveBeenCalledWith('PAN-2', { preferBranch: 'strike/pan-2', whileChecksRun: true });
  });

  it('merges a strike row through triggerMerge with a strike request pinned to the scheduled head', async () => {
    await tickAutoMergeExecutor(deps({ listEntries: () => [strikeRow()] }));
    expect(mergeDoors.buildStrikeMergeRequest).toHaveBeenCalledWith('PAN-2', { expectedHeadSha: 'bbbbbbbbbbbbbbbb' });
    expect(mergeDoors.triggerMerge).toHaveBeenCalledWith('PAN-2', STRIKE_REQUEST);
  });

  it('refuses, never merges, a strike row whose strike workspace is gone', async () => {
    mergeDoors.buildStrikeMergeRequest.mockResolvedValue({ ok: false, status: 404, error: 'No strike workspace for PAN-2' });
    const markRefused = vi.fn(() => true);
    await tickAutoMergeExecutor(deps({ listEntries: () => [strikeRow()], markRefused }));
    expect(mergeDoors.triggerMerge).not.toHaveBeenCalled();
    expect(markRefused).toHaveBeenCalledWith(2, 'PAN-2 is not ready to merge: No strike workspace for PAN-2');
  });

  it('retries, never fails, a strike row whose branch fetch failed (409)', async () => {
    mergeDoors.buildStrikeMergeRequest.mockResolvedValue({ ok: false, status: 409, error: 'Could not read origin/strike/pan-2: network down' });
    const markFailed = vi.fn(() => true);
    const requeueToPending = vi.fn(() => true);
    const setMergeRetryCount = vi.fn();
    await tickAutoMergeExecutor(deps({
      listEntries: () => [strikeRow()], markFailed, requeueToPending, getMergeRetryCount: () => 0, setMergeRetryCount,
    }));
    expect(mergeDoors.triggerMerge).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(setMergeRetryCount).toHaveBeenCalledWith('PAN-2', 1, 'bbbbbbbbbbbbbbbb');
    expect(requeueToPending).toHaveBeenCalledWith(2, '2026-05-25T10:01:00.000Z');
  });

  it('blocks, never merges, a strike row whose gate reports no head approval (FR-2)', async () => {
    const mergeIssue = vi.fn();
    const markBlocked = vi.fn(() => true);
    await tickAutoMergeExecutor(deps({
      listEntries: () => [strikeRow()],
      mergeGate: vi.fn(async () => gate(false, { headSha: 'bbbbbbbbbbbbbbbb' }, 'PR is not approved at PR HEAD bbbbbbbbbbbbbbbb')),
      mergeIssue,
      markBlocked,
    }));
    expect(mergeIssue).not.toHaveBeenCalled();
    expect(markBlocked).toHaveBeenCalledWith(2, 'PAN-2 is not ready to merge: PR is not approved at PR HEAD bbbbbbbbbbbbbbbb');
  });
});

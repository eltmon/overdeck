/**
 * deacon-lite's seventh recovery routine (PAN-4221).
 *
 * A dashboard restart while a detached verification worker runs kills the
 * push-and-dispatch continuation, leaving `verification.passed` as the
 * journal's permanent tail. These cases pin down the nine conditions that
 * gate re-requesting the review through the guarded route, and the age /
 * cooldown / attempt-cap constants that stop it from thrashing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  liveAgentInventory: vi.fn(),
  listWorkspaces: vi.fn(),
  getIssuePause: vi.fn(),
  isVerificationWorkerActive: vi.fn(),
  readPrimaryHead8: vi.fn(),
  resolveReviewMode: vi.fn(),
  requestReviewThroughRoute: vi.fn(),
  notifyPipeline: vi.fn(),
  emitActivityEntry: vi.fn(),
  getAgentState: vi.fn(),
  currentEarlyReview: vi.fn(),
  recordHeldVerdict: vi.fn(),
  reviewBudgetHold: vi.fn<() => string | null>(),
  reviewConfigError: vi.fn<(issueId: string) => string | null>(),
  askIssueState: vi.fn<(issueId: string) => Promise<'open' | 'closed' | 'unknown'>>(),
  resolveGitHubIssue: vi.fn(),
  resolveTrackerType: vi.fn(),
  appCoversRepo: vi.fn(),
}));
vi.mock('../issue-closed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../issue-closed.js')>()),
  askIssueState: mocks.askIssueState,
}));
vi.mock('../../tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tracker-utils.js')>();
  mocks.resolveGitHubIssue.mockImplementation(actual.resolveGitHubIssue);
  mocks.resolveTrackerType.mockImplementation(actual.resolveTrackerType);
  return { ...actual, resolveGitHubIssue: mocks.resolveGitHubIssue, resolveTrackerType: mocks.resolveTrackerType };
});
vi.mock('../../github-app-installations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../github-app-installations.js')>()),
  appCoversRepo: mocks.appCoversRepo,
}));

vi.mock('../../terminal-backends/inventory.js', () => ({ liveAgentInventory: mocks.liveAgentInventory }));
vi.mock('../../workspaces/resolver.js', () => ({ listWorkspaces: mocks.listWorkspaces }));
vi.mock('../../agents/agent-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/agent-state.js')>()),
  getIssuePause: mocks.getIssuePause,
}));
vi.mock('../../agents/agent-state-read.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/agent-state-read.js')>()),
  getAgentState: mocks.getAgentState,
}));
vi.mock('../verification-worker-supervisor.js', () => ({ isVerificationWorkerActive: mocks.isVerificationWorkerActive }));
vi.mock('../early-review.js', () => ({ currentEarlyReview: mocks.currentEarlyReview, reviewStepBehindPass: async () => null }));
vi.mock('../held-review-verdict.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../held-review-verdict.js')>()),
  recordHeldVerdict: mocks.recordHeldVerdict,
}));
vi.mock('../verified-head.js', () => ({ readPrimaryHead8: mocks.readPrimaryHead8 }));
vi.mock('../review-agent.js', () => ({ resolveReviewMode: mocks.resolveReviewMode }));
vi.mock('../review-budget.js', () => ({ reviewBudgetHold: mocks.reviewBudgetHold }));
vi.mock('../review-settings.js', () => ({ reviewConfigError: mocks.reviewConfigError }));
vi.mock('../review-request-route.js', () => ({ requestReviewThroughRoute: mocks.requestReviewThroughRoute }));
vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: mocks.emitActivityEntry }));

const { appendPipelineEntry } = await import('../pipeline-journal.js');
const {
  recoverUndispatchedReviews,
  __resetUndispatchedReviewStateForTests,
  UNDISPATCHED_REVIEW_ATTEMPT_CAP,
} = await import('../undispatched-review-recovery.js');

const { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } = await import('../../network/start-hold.js');

const NOW = Date.parse('2026-09-26T12:00:00.000Z');
const MINUTE = 60_000;
const HEAD = 'abc12345';

let workspace: string;

function journal(entries: Array<{ type: string; minutesAgo: number; source?: string; data?: Record<string, unknown> }>): void {
  for (const { type, minutesAgo, source, data } of entries) {
    vi.setSystemTime(NOW - minutesAgo * MINUTE);
    appendPipelineEntry(workspace, { type: type as never, issueId: 'PAN-4221', source, data });
  }
  vi.setSystemTime(NOW);
}

function passedTail(minutesAgo = 10, overrides: { source?: string; head?: string } = {}) {
  journal([{
    type: 'verification.passed',
    minutesAgo,
    source: overrides.source ?? 'request-review',
    data: { head: overrides.head ?? HEAD },
  }]);
}

/** A reviewer state whose dispatch stamp is `minutesAgo` before NOW. */
function reviewerDispatched(minutesAgo: number) {
  mocks.getAgentState.mockReturnValue({ reviewDispatchedAt: new Date(NOW - minutesAgo * MINUTE).toISOString() });
}

function oneWorkspace() {
  return [{ id: 'ws1', issueId: 'PAN-4221', path: workspace }];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  __resetUndispatchedReviewStateForTests();
  workspace = mkdtempSync(join(tmpdir(), 'deacon-lite-undispatched-'));
  mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [] });
  mocks.listWorkspaces.mockReturnValue(oneWorkspace());
  mocks.getIssuePause.mockReturnValue({ status: 'unpaused' });
  mocks.isVerificationWorkerActive.mockReturnValue(false);
  mocks.readPrimaryHead8.mockResolvedValue(HEAD);
  mocks.resolveReviewMode.mockReturnValue('quick');
  mocks.requestReviewThroughRoute.mockResolvedValue({ requested: true });
  mocks.getAgentState.mockReturnValue(null);
  mocks.currentEarlyReview.mockResolvedValue(null);
  mocks.recordHeldVerdict.mockResolvedValue(true);
  mocks.reviewBudgetHold.mockReturnValue(null);
  mocks.reviewConfigError.mockReturnValue(null);
  mocks.askIssueState.mockResolvedValue('open');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

it('waits for budget without using up its attempts, then requests the review once (PAN-7866)', async () => {
  passedTail(10);
  mocks.reviewBudgetHold.mockReturnValue('budget hold h1 (reservation-short) refuses its reviewers');
  const HOUR = 60 * MINUTE;
  let now = NOW;
  for (let tick = 0; tick < UNDISPATCHED_REVIEW_ATTEMPT_CAP + 3; tick++) {
    now = NOW + tick * HOUR;
    vi.setSystemTime(now);
    expect(await recoverUndispatchedReviews(now)).toEqual([]);
  }
  expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  expect(mocks.emitActivityEntry).not.toHaveBeenCalled();
  expect(vi.mocked(console.log).mock.calls.filter(([line]) => String(line).includes('budget hold h1'))).toHaveLength(1);

  mocks.reviewBudgetHold.mockReturnValue(null);
  await recoverUndispatchedReviews(now + MINUTE);
  await recoverUndispatchedReviews(now + 2 * MINUTE);
  expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
});

it('an invalid project config skips only its issue (PAN-8154)', async () => {
  passedTail(10);
  const other = mkdtempSync(join(tmpdir(), 'deacon-lite-undispatched-other-'));
  try {
    vi.setSystemTime(NOW - 10 * MINUTE);
    appendPipelineEntry(other, { type: 'verification.passed', issueId: 'OTHER-1', source: 'request-review', data: { head: HEAD } });
    vi.setSystemTime(NOW);
    mocks.listWorkspaces.mockReturnValue([...oneWorkspace(), { id: 'ws2', issueId: 'OTHER-1', path: other }]);
    mocks.reviewConfigError.mockImplementation((issueId) => (issueId === 'PAN-4221' ? 'the review config of PAN-4221 is invalid' : null));

    await recoverUndispatchedReviews(NOW);

    expect(mocks.requestReviewThroughRoute.mock.calls.map(([issueId]) => issueId)).toEqual(['OTHER-1']);
    expect(vi.mocked(console.log).mock.calls.filter(([line]) => String(line).includes('the review config of PAN-4221 is invalid'))).toHaveLength(1);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

describe('a review that its budget refused (PAN-7866)', () => {
  const refused = (data: Record<string, unknown>, minutesAgo = 10) => ({ type: 'review.budget-refused', minutesAgo, source: 'review-budget', data: { head: HEAD, ...data } });

  it.each([
    [{}, 'quick', undefined],
    [{ force: true }, 'quick', { force: true }],
    [{ reviewMode: 'full' }, 'quick', { reviewMode: 'full' }],
    [{ reviewMode: 'full' }, 'none', { reviewMode: 'full' }],
    // The work agent can write the journal: never a weaker review than the configured one.
    [{ force: true, reviewMode: 'quick' }, 'full', { force: true, reviewMode: 'full' }],
  ])('is asked for as it was requested: %j with mode %s', async (data, configured, owed) => {
    mocks.resolveReviewMode.mockReturnValue(configured);
    journal([refused(data)]);
    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
    expect(mocks.requestReviewThroughRoute.mock.calls[0]![1]).toEqual({ message: expect.stringContaining('budget'), source: 'deacon-lite', ...(owed ? { owed } : {}) });
  });

  it('is not asked for when reviews were switched off meanwhile, or for a moved head', async () => {
    journal([refused({ force: true })]);
    mocks.resolveReviewMode.mockReturnValue('none');
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    mocks.resolveReviewMode.mockReturnValue('quick');
    mocks.readPrimaryHead8.mockResolvedValue('def67890');
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('does not count requests that ended in a refusal as attempts', async () => {
    journal(Array.from({ length: UNDISPATCHED_REVIEW_ATTEMPT_CAP + 1 }, (_, round) => 200 - round * 20).flatMap((minutesAgo) => [
      { type: 'review.requested', minutesAgo, source: 'deacon-lite' },
      { type: 'verification.passed', minutesAgo: minutesAgo - 5, source: 'request-review', data: { head: HEAD } },
      refused({}, minutesAgo - 6),
    ]));
    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.emitActivityEntry).not.toHaveBeenCalled();
  });
});

describe('a review that started beside its verification (PAN-7335)', () => {
  const RUN = `agent-pan-4221-review-${HEAD}`;
  const early = () => ({ issueId: 'PAN-4221', workspacePath: workspace, head: HEAD, runId: RUN, startedAt: new Date(NOW - 14 * MINUTE).toISOString() });
  beforeEach(() => { mocks.currentEarlyReview.mockImplementation(async () => early()); });

  it('is not requested again: its reviewer was dispatched before the pass', async () => {
    journal([{ type: 'review.started', minutesAgo: 14, data: { runId: RUN } }]);
    passedTail(10);
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review' }] });
    reviewerDispatched(13);
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('is requested again when its reviewer is gone', async () => {
    passedTail(10);
    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('gets its waiting verdict recorded when the dashboard died before it could', async () => {
    journal([{ type: 'review.verdict-held', minutesAgo: 12, data: { runId: RUN, status: 'passed' } }]);
    passedTail(10);
    mocks.getIssuePause.mockReturnValue({ status: 'paused' });
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    mocks.getIssuePause.mockReturnValue({ status: 'unpaused' });
    expect(await recoverUndispatchedReviews(NOW)).toEqual([expect.stringContaining('recorded the PAN-4221 review verdict')]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });
});

describe('recoverUndispatchedReviews', () => {
  it('re-requests review for an aged, undispatched request-review pass exactly once across two ticks a minute apart', async () => {
    passedTail(10);

    const first = await recoverUndispatchedReviews(NOW);
    expect(first).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-4221', {
      message: expect.any(String),
      source: 'deacon-lite',
    });

    const second = await recoverUndispatchedReviews(NOW + MINUTE);
    expect(second).toEqual([]);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('never calls the route for a verification.failed tail', async () => {
    journal([{ type: 'verification.failed', minutesAgo: 10, source: 'request-review', data: { head: HEAD } }]);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  // PAN-4506: a rejected kickoff never started, so there is no "undispatched
  // review" to re-request — the dispatch-failed entry is the dead end, and
  // the tail check (tail must itself be verification.passed) already skips it.
  it('never calls the route when a review.dispatch-failed entry tails an aged request-review pass', async () => {
    journal([
      { type: 'verification.passed', minutesAgo: 10, source: 'request-review', data: { head: HEAD } },
      { type: 'review.dispatch-failed', minutesAgo: 1, source: 'review-agent', data: { reviewer: 'agent-pan-4221-review', error: 'invalid_request: x' } },
    ]);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  // PAN-4622: boot adoption took the pass but declined to dispatch (dirty tree
  // or moved head). That is the same undispatched review, recovered the same way.
  it('re-requests review for an aged review.resume-declined tail on the verified head', async () => {
    journal([
      { type: 'verification.passed', minutesAgo: 30, source: 'request-review', data: { head: HEAD } },
      { type: 'review.requested', minutesAgo: 20, source: 'verification-adoption' },
      { type: 'review.resume-declined', minutesAgo: 10, source: 'verification-adoption', data: { reason: 'the working tree has uncommitted changes', head: HEAD } },
    ]);

    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-4221', { message: expect.any(String), source: 'deacon-lite' });
  });

  it('leaves a review.resume-declined tail alone once the head moved past the verified head', async () => {
    journal([{ type: 'review.resume-declined', minutesAgo: 10, source: 'verification-adoption', data: { reason: 'the head moved after verification passed', head: HEAD } }]);
    mocks.readPrimaryHead8.mockResolvedValue('def67890');

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route for a verification.passed tail sourced from merge-verify', async () => {
    passedTail(10, { source: 'merge-verify' });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route for a verification.passed tail sourced from review', async () => {
    passedTail(10, { source: 'review' });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route while the agent-<issue>-review parent pane is live', async () => {
    passedTail(10);
    reviewerDispatched(9);
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review' }] });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route while a sub-reviewer lane pane is live', async () => {
    passedTail(10);
    reviewerDispatched(9);
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review-security' }] });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  // PAN-6062: a dashboard restart during the review dispatch's resume left a
  // live reviewer pane whose state still carried the previous cycle's stamp
  // (or none), and no recovery owned it: this routine skipped the live pane
  // and recoverSilentReviewers needs a current stamp.
  it('re-requests the review when the live parent pane was dispatched before the tail', async () => {
    journal([{ type: 'review.resume-declined', minutesAgo: 10, source: 'verification-adoption', data: { reason: 'x', head: HEAD } }]);
    reviewerDispatched(60);
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review' }] });

    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.getAgentState).toHaveBeenCalledWith('agent-pan-4221-review');
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('re-requests the review when the live parent pane has no dispatch stamp', async () => {
    passedTail(10);
    mocks.getAgentState.mockReturnValue({});
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review' }] });

    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('treats a live pane whose state cannot be read as the live review', async () => {
    passedTail(10);
    mocks.getAgentState.mockImplementation(() => { throw new Error('EACCES'); });
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review' }] });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  // PAN-6062: the stall was undiagnosable because every gate skipped silently.
  it('logs which gate left an aged tail alone, once per tail', async () => {
    passedTail(10);
    reviewerDispatched(9);
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [{ agentId: 'agent-pan-4221-review' }] });
    const log = vi.mocked(console.log);

    await recoverUndispatchedReviews(NOW);
    await recoverUndispatchedReviews(NOW + MINUTE);

    const skips = log.mock.calls.filter(([line]) => String(line).startsWith('[deacon-lite] PAN-4221:'));
    expect(skips).toEqual([[expect.stringContaining('reviewer pane agent-pan-4221-review is live')]]);

    // A different gate on the same tail is logged too.
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'herdr', panes: [] });
    mocks.readPrimaryHead8.mockResolvedValue('deadbeef');
    await recoverUndispatchedReviews(NOW + 2 * MINUTE);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('the primary head is deadbeef, not the verified abc12345'));
  });

  it('never calls the route while a verification worker is active', async () => {
    passedTail(10);
    mocks.isVerificationWorkerActive.mockReturnValue(true);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route when the primary head no longer matches the stamped head', async () => {
    passedTail(10);
    mocks.readPrimaryHead8.mockResolvedValue('deadbeef');

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route when data.head is missing', async () => {
    journal([{ type: 'verification.passed', minutesAgo: 10, source: 'request-review', data: {} }]);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route for a tail younger than 5 minutes', async () => {
    passedTail(3);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route while the issue is paused', async () => {
    passedTail(10);
    mocks.getIssuePause.mockReturnValue({ status: 'paused', agentId: 'work', pausedAt: NOW });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('never calls the route when review mode is none', async () => {
    passedTail(10);
    mocks.resolveReviewMode.mockReturnValue('none');

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('honours the one-hour cooldown even when the route refuses, then fires again past the hour', async () => {
    passedTail(10);
    mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, reason: 'declined' });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([expect.stringContaining('refused')]);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);

    expect(await recoverUndispatchedReviews(NOW + 30 * MINUTE)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);

    mocks.requestReviewThroughRoute.mockResolvedValue({ requested: true });
    expect(await recoverUndispatchedReviews(NOW + 61 * MINUTE)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(2);
  });

  it('stops at the attempt cap and warns/emits exactly once across two ticks', async () => {
    const entries: Array<{ type: string; minutesAgo: number; source?: string; data?: Record<string, unknown> }> = [];
    for (let i = UNDISPATCHED_REVIEW_ATTEMPT_CAP; i >= 1; i--) {
      entries.push({ type: 'review.requested', minutesAgo: 20 + i, source: 'deacon-lite' });
    }
    entries.push({ type: 'verification.passed', minutesAgo: 10, source: 'request-review', data: { head: HEAD } });
    journal(entries);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(mocks.emitActivityEntry).toHaveBeenCalledTimes(1);
    expect(mocks.emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/giving up\. Request the review again on the issue page, or run pan review request PAN-4221\.$/) }));

    expect(await recoverUndispatchedReviews(NOW + MINUTE)).toEqual([]);
    expect(mocks.emitActivityEntry).toHaveBeenCalledTimes(1);
  });

  it('resets the attempt count after a review.requested from another source', async () => {
    journal([
      { type: 'review.requested', minutesAgo: 200, source: 'deacon-lite' },
      { type: 'review.requested', minutesAgo: 190, source: 'deacon-lite' },
      { type: 'review.requested', minutesAgo: 180, source: 'deacon-lite' },
      { type: 'review.requested', minutesAgo: 100, source: 'pan-review-request' },
      { type: 'verification.passed', minutesAgo: 10, source: 'request-review', data: { head: HEAD } },
    ]);

    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  // PAN-5925: a refusal journals nothing, so the attempt cap never counts it.
  // It must be announced (activity entry + deacon.log action) once per tail,
  // not repeat hourly as a console line only.
  it('announces a refused re-request once per journal tail, and again for a new tail', async () => {
    journal([{ type: 'review.resume-declined', minutesAgo: 10, source: 'verification-adoption', data: { reason: 'uncommitted changes in /w', head: HEAD } }]);
    const reason = 'Workspace has uncommitted changes. Commit the changes...';
    mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, reason });

    const first = await recoverUndispatchedReviews(NOW);
    expect(first).toEqual([`recoverUndispatchedReviews: PAN-4221: the review route refused deacon-lite's re-request of the undispatched review — ${reason}`]);
    expect(mocks.emitActivityEntry).toHaveBeenCalledTimes(1);
    expect(mocks.emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', issueId: 'PAN-4221', message: expect.stringMatching(/Commit the changes\.+ Request the review again on the issue page, or run pan review request PAN-4221\.$/) }));

    // Past the cooldown, the same tail is retried but not announced again.
    expect(await recoverUndispatchedReviews(NOW + 61 * MINUTE)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(2);
    expect(mocks.emitActivityEntry).toHaveBeenCalledTimes(1);

    // A new decline is a new tail: announced once more. The breaker stops the CLI verb too, so only the button is named.
    mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, buttonOnly: true, reason: 'Circuit breaker triggered' });
    vi.setSystemTime(NOW + 62 * MINUTE);
    appendPipelineEntry(workspace, { type: 'review.resume-declined', issueId: 'PAN-4221', source: 'verification-adoption', data: { reason: 'x', head: HEAD } });
    expect(await recoverUndispatchedReviews(NOW + 130 * MINUTE)).toHaveLength(1);
    expect(mocks.emitActivityEntry).toHaveBeenCalledTimes(2);
    expect(mocks.emitActivityEntry).toHaveBeenLastCalledWith(expect.objectContaining({ details: 'Circuit breaker triggered', message: expect.stringMatching(/triggered\. Request the review again on the issue page\.$/) }));
  });

  // PAN-5925: the journal is agent-writable, so a forged `review.resume-declined`
  // tail must buy no more than an ordinary deacon-lite re-request through the
  // guarded route, whose door skips only the issue's own continue file
  // (review-pipeline-route.test.ts covers that door).
  it('a forged resume-declined tail only buys one ordinary re-request through the guarded route', async () => {
    journal([{ type: 'review.resume-declined', minutesAgo: 10, source: 'verification-adoption', data: { reason: 'forged', head: HEAD } }]);

    expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledWith('PAN-4221', {
      message: 'a dashboard restart during verification left the review undispatched',
      source: 'deacon-lite',
    });
  });

  it('does not announce an unreachable dashboard, which is transient', async () => {
    passedTail(10);
    mocks.requestReviewThroughRoute.mockResolvedValue({ requested: false, unreachable: true, reason: 'dashboard unreachable (ECONNREFUSED)' });

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.emitActivityEntry).not.toHaveBeenCalled();
  });

  it('returns no action when the agent inventory is unreadable', async () => {
    passedTail(10);
    mocks.liveAgentInventory.mockResolvedValue(null);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('leaves a fresh review.requested tail alone', async () => {
    journal([{ type: 'review.requested', minutesAgo: 10, source: 'request-review' }]);

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });
});

describe('a ticket that is not known to be open (PAN-8523)', () => {
  const logged = (text: string) => vi.mocked(console.log).mock.calls.filter(([line]) => String(line).includes(text));

  it('requests no review for a closed ticket, logs it once, and requests it once the ticket is open again', async () => {
    passedTail(10);
    mocks.askIssueState.mockResolvedValue('closed');

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(await recoverUndispatchedReviews(NOW + MINUTE)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(logged('the ticket is closed')).toHaveLength(1);

    mocks.askIssueState.mockResolvedValue('open');
    expect(await recoverUndispatchedReviews(NOW + 2 * MINUTE)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('waits for the next pass while the tracker gives no answer, without a cooldown', async () => {
    passedTail(10);
    mocks.askIssueState.mockResolvedValue('unknown');

    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(logged('the next pass asks again')).toHaveLength(1);

    mocks.askIssueState.mockResolvedValue('open');
    expect(await recoverUndispatchedReviews(NOW + MINUTE)).toHaveLength(1);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });

  it('requests the review when the tracker read fails with an error that is an answer', async () => {
    const { askIssueState } = await vi.importActual<typeof import('../issue-closed.js')>('../issue-closed.js');
    mocks.askIssueState.mockImplementation(askIssueState);
    const github = mocks.resolveGitHubIssue.getMockImplementation()!;
    const tracker = mocks.resolveTrackerType.getMockImplementation()!;
    mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', number: 4221 });
    mocks.resolveTrackerType.mockReturnValue('github');
    mocks.appCoversRepo.mockRejectedValue(new Error('HTTP 404: Not Found'));
    try {
      passedTail(10);
      expect(await recoverUndispatchedReviews(NOW)).toHaveLength(1);
      expect(mocks.appCoversRepo).toHaveBeenCalled();
      expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
    } finally {
      mocks.resolveGitHubIssue.mockImplementation(github);
      mocks.resolveTrackerType.mockImplementation(tracker);
    }
  });
});

describe('after a start in low-data mode (PAN-7396)', () => {
  afterEach(() => resetStartHoldForTests());

  it('does not list the review of a closed ticket, and lists one whose tracker is silent (PAN-8523)', async () => {
    beginStartHold('iPhone hotspot', NOW);
    passedTail();
    mocks.askIssueState.mockResolvedValue('closed');
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(heldStart()?.items).toEqual([]);

    mocks.askIssueState.mockResolvedValue('unknown');
    expect(await recoverUndispatchedReviews(NOW + MINUTE)).toEqual([]);
    expect(heldStart()?.items).toMatchObject([{ kind: 'review', id: 'PAN-4221' }]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  });

  it('holds the review request, and sends it once after the release', async () => {
    beginStartHold('iPhone hotspot', NOW);
    passedTail();
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
    expect(heldStart()?.items).toMatchObject([{ kind: 'review', id: 'PAN-4221' }]);

    releaseStartHold();
    await recoverUndispatchedReviews(NOW);
    await recoverUndispatchedReviews(NOW + MINUTE);
    expect(mocks.requestReviewThroughRoute).toHaveBeenCalledTimes(1);
  });
});

it("asks for no review of another dashboard's issue (PAN-7850)", async () => {
  passedTail(10);
  const restore = usersHomeInUse();
  try {
    expect(await recoverUndispatchedReviews(NOW)).toEqual([]);
    expect(mocks.requestReviewThroughRoute).not.toHaveBeenCalled();
  } finally {
    restore();
  }
  await recoverUndispatchedReviews(NOW);
  expect(mocks.requestReviewThroughRoute).toHaveBeenCalledOnce();
});

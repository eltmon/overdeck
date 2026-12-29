/**
 * PAN-7850: the patrols that list the workspaces themselves leave the issue of another dashboard alone. Each one
 * runs twice on the same journal: while the user's dashboard is in use, and then without it, when it has work to do.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { usersHomeInUse } from '../../../helpers/users-home.js';

const mocks = vi.hoisted(() => ({ listWorkspaces: vi.fn(), notifyPipeline: vi.fn() }));
vi.mock('../../../../src/lib/workspaces/resolver.js', () => ({ listWorkspaces: mocks.listWorkspaces }));
vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));

const { recoverAdvisoryFollowups } = await import('../../../../src/lib/cloister/advisory-followup-patrol.js');
const { tickBlockerWake } = await import('../../../../src/lib/cloister/blocker-wake.js');
const { releaseHeldCodeRabbitFeedback } = await import('../../../../src/lib/cloister/coderabbit-held-release.js');
const { recordHandoffDeferred, retryDeferredHandoffs } = await import('../../../../src/lib/cloister/deferred-handoff.js');
const { tickOperatorPush } = await import('../../../../src/lib/cloister/operator-push-tick.js');
const { appendPipelineEntry } = await import('../../../../src/lib/cloister/pipeline-journal.js');
const { watchUndeliveredFeedback } = await import('../../../../src/lib/cloister/undelivered-feedback-patrol.js');
const { issueMembersPath } = await import('../../../../src/lib/issue-home-record.js');
const { withExternalReviewCheckouts } = await import('../../../../src/lib/workspace-manager/issue-members.js');

const ISSUE = 'PAN-7850';
const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const MINUTE = 60_000;
let workspace: string;

const journal = (type: string, minutesAgo: number, data: Record<string, unknown> = {}) => {
  vi.setSystemTime(NOW - minutesAgo * MINUTE);
  appendPipelineEntry(workspace, { type: type as never, issueId: ISSUE, data });
  vi.setSystemTime(NOW);
};
const review = { kind: 'coderabbit', dedupKey: 'coderabbit-feedback:pan-7850:900', agentId: 'a', repo: 'o/r', prNumber: 42, reviewId: 900, threads: [{ id: 11, title: 't' }] };

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  workspace = mkdtempSync(join(tmpdir(), 'patrols-elsewhere-'));
  mocks.listWorkspaces.mockReturnValue([{ id: 'w', issueId: ISSUE, path: workspace }]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

/** `run` gets the spy that its patrol calls once it takes up the issue. */
const patrols: Array<[string, () => void, (act: ReturnType<typeof vi.fn>) => Promise<unknown>]> = [
  ['recoverAdvisoryFollowups', () => {
    journal('feedback.delivered', 20, review);
    journal('merge.completed', 15);
  }, (act) => recoverAdvisoryFollowups(NOW, { file: act.mockResolvedValue([]) as never })],
  ['releaseHeldCodeRabbitFeedback', () => {
    journal('feedback.held', 20, review);
    journal('verification.failed', 15);
  }, (act) => releaseHeldCodeRabbitFeedback(NOW, { approvedAtHead: act.mockResolvedValue(undefined) as never })],
  ['tickBlockerWake', () => journal('blocked.declared', 15, { item: 'a', blockers: ['PAN-1'] }), (act) => tickBlockerWake({
    getIssuePause: () => ({ status: 'unpaused' }), readItemStatuses: act.mockResolvedValue({ a: 'done' }) as never,
  })],
  ['tickOperatorPush', () => {}, (act) => tickOperatorPush({ readWait: act.mockReturnValue(null) as never })],
  ['retryDeferredHandoffs', () => {
    vi.setSystemTime(NOW - 5 * MINUTE);
    recordHandoffDeferred({ workspacePath: workspace, issueId: ISSUE, error: 'Agent ceiling reached', httpStatus: 429 });
    vi.setSystemTime(NOW);
  }, (act) => retryDeferredHandoffs(NOW, {
    liveAgentInventory: async () => ({ backend: 'herdr', panes: [] }) as never, getAgentState: () => null, readConsent: async () => true,
    emitActivity: vi.fn() as never, emitFinalFailure: vi.fn() as never, spawn: act.mockResolvedValue({ spawned: true, agentId: 'a' }) as never,
  })],
  ['watchUndeliveredFeedback', () => journal('feedback.undelivered', 1, { kind: 'review', dedupKey: 'k', reason: 'nobody is there' }), (act) => watchUndeliveredFeedback(NOW, undefined, {
    readPr: act.mockResolvedValue(null) as never, hasOneRepository: async () => true, findAuthor: async () => null, flywheelRunning: async () => false,
    conversationStartedSince: async () => null, emitOnce: async () => 'appended' as never,
  })],
];

it.each(patrols)('%s', async (_name, prepare, run) => {
  prepare();
  const act = vi.fn();
  const restore = usersHomeInUse();
  try {
    expect(await run(act)).toEqual([]);
    expect(act).not.toHaveBeenCalled();
  } finally {
    restore();
  }
  await run(act);
  expect(act).toHaveBeenCalled();
});

it('no patrol walks the external review worktree of such an issue', () => {
  const record = issueMembersPath(ISSUE);
  mkdirSync(join(record, '..'), { recursive: true });
  writeFileSync(record, JSON.stringify({ version: 1, issue: ISSUE, home: 'p', members: [{
    key: 'p', repository: 'o/r', defaultBranch: 'main', targetBranch: 'main', state: 'ready', branch: 'fix/x', reviewWorktree: '/elsewhere',
  }] }));
  const restore = usersHomeInUse();
  try {
    expect(withExternalReviewCheckouts([])).toEqual([]);
  } finally {
    restore();
  }
  try {
    expect(withExternalReviewCheckouts([])).toEqual([expect.objectContaining({ issueId: ISSUE, path: '/elsewhere' })]);
  } finally {
    rmSync(record);
  }
});

/**
 * PAN-5766: deacon-lite announces failed verifications.
 *
 * The verification worker has no activity store, so the runner only journals
 * `verification.failed`. These cases run the real activity logger against an
 * in-memory store with the production at-most-once `appendOnce` contract and
 * check what reaches it: one entry per failure (with the stuck reason when it
 * escalated), nothing for a CI
 * test job (which announces itself), and nothing twice across ticks or a
 * deacon restart.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

const mocks = vi.hoisted(() => ({
  notifyPipeline: vi.fn(),
  listWorkspaces: vi.fn(),
}));

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../../workspaces/resolver.js', () => ({ listWorkspaces: mocks.listWorkspaces }));

const { setActivityEventStoreProvider } = await import('../../activity-logger.js');
const { appendPipelineEntry } = await import('../pipeline-journal.js');
const { __resetDeferralPatrolForTests } = await import('../deferred-verification-patrol.js');
const { FAILURE_ANNOUNCE_MAX_AGE_MS, surfaceVerificationFailures } = await import('../verification-failure-patrol.js');

const NOW = Date.parse('2026-11-30T20:00:00.000Z');
const MINUTE = 60_000;

interface StoredEntry { id: string; message: string; level: string; issueId?: string; details?: string }

/** An activity store with the production `appendOnce` contract: one row per id. */
function memoryStore() {
  const rows = new Map<string, StoredEntry>();
  const appendOnce = vi.fn((event: { payload: unknown }, key: string) => {
    if (rows.has(key)) return { outcome: 'duplicate' as const };
    rows.set(key, event.payload as StoredEntry);
    return { outcome: 'appended' as const };
  });
  return { rows, appendOnce, store: { append: () => 1, appendAsync: async () => 1, appendOnce } };
}

let workspace: string;
let activity: ReturnType<typeof memoryStore>;

function failed(minutesAgo: number, data: Record<string, unknown>, source = 'request-review'): void {
  vi.setSystemTime(NOW - minutesAgo * MINUTE);
  appendPipelineEntry(workspace, { type: 'verification.failed', issueId: 'PAN-5766', source, data });
  vi.setSystemTime(NOW);
}

function rows(): StoredEntry[] {
  return [...activity.rows.values()];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  __resetDeferralPatrolForTests();
  workspace = mkdtempSync(join(tmpdir(), 'failure-patrol-'));
  mocks.listWorkspaces.mockReturnValue([{ id: 'ws1', issueId: 'pan-5766', path: workspace }]);
  activity = memoryStore();
  setActivityEventStoreProvider(() => activity.store as never);
});

afterEach(() => {
  setActivityEventStoreProvider(null);
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

describe('surfaceVerificationFailures', () => {
  it('announces each runner failure exactly once, with its summary', async () => {
    failed(2, { failedCheck: 'lint', cycleCount: 1, summary: 'Verification FAILED at lint (5ms).\n\nFull gate output: /ws/.overdeck/verification/run.json' });

    await surfaceVerificationFailures(NOW);
    await surfaceVerificationFailures(NOW + MINUTE);

    expect(rows()).toEqual([expect.objectContaining({
      issueId: 'PAN-5766',
      level: 'warn',
      message: 'Verification failed for PAN-5766 at lint',
      details: expect.stringContaining('/ws/.overdeck/verification/run.json'),
    })]);
  });

  it('puts the stuck reason ahead of the summary in the same entry when the failure escalated', async () => {
    failed(2, {
      failedCheck: 'incomplete-plan-items',
      cycleCount: 3,
      summary: 'Checklist completion check FAILED — 1 incomplete item(s) remain',
      stuck: 'needs-you: verification stuck after 3/3 attempts (incomplete-plan-items)',
    });

    await surfaceVerificationFailures(NOW);

    expect(rows()).toHaveLength(1);
    expect(rows()[0].details).toBe(
      'needs-you: verification stuck after 3/3 attempts (incomplete-plan-items)\n\nChecklist completion check FAILED — 1 incomplete item(s) remain',
    );
  });

  it('leaves feedback that could not be delivered to the undelivered-feedback patrol (PAN-7274)', async () => {
    failed(2, { failedCheck: 'empty-changeset', cycleCount: 1, summary: 'Branch has no implementation', undelivered: 'Feedback delivery to agent-pan-5766 failed: pane is gone' });

    await surfaceVerificationFailures(NOW);
    await surfaceVerificationFailures(NOW + MINUTE);

    expect(rows().map((row) => row.message)).toEqual([
      'Verification failed for PAN-5766 at empty-changeset',
    ]);
  });

  it('folds an undelivered reason into a stuck failure\'s one entry: the pause holds the agent', async () => {
    failed(2, {
      failedCheck: 'lint',
      cycleCount: 3,
      summary: 'Verification FAILED at lint',
      stuck: 'needs-you: verification stuck after 3/3 attempts (lint)',
      undelivered: 'Verification stuck: agent-pan-5766 is paused for the operator; the stuck notice is queued to its mail',
    });

    await surfaceVerificationFailures(NOW);

    expect(rows()).toHaveLength(1);
    expect(rows()[0].details).toBe([
      'needs-you: verification stuck after 3/3 attempts (lint)',
      'Verification stuck: agent-pan-5766 is paused for the operator; the stuck notice is queued to its mail',
      'Verification FAILED at lint',
    ].join('\n\n'));
  });

  it.each(['review', 'request-review', 'merge-verify'])('announces a failure from the %s door exactly once', async (door) => {
    failed(2, { failedCheck: 'typecheck', cycleCount: 1, summary: `from ${door}` }, door);

    await surfaceVerificationFailures(NOW);
    await surfaceVerificationFailures(NOW + MINUTE);

    expect(rows()).toEqual([expect.objectContaining({ message: 'Verification failed for PAN-5766 at typecheck', details: `from ${door}` })]);
  });

  it('announces every failure in the window, not just the tail', async () => {
    failed(30, { failedCheck: 'lint', cycleCount: 1, summary: 'first' });
    appendPipelineEntry(workspace, { type: 'feedback.delivered', issueId: 'PAN-5766' });
    failed(2, { failedCheck: 'typecheck', cycleCount: 2, summary: 'second' }, 'review');

    await surfaceVerificationFailures(NOW);

    expect(rows().map((row) => row.message)).toEqual([
      'Verification failed for PAN-5766 at lint',
      'Verification failed for PAN-5766 at typecheck',
    ]);
  });

  it('skips a CI test-job failure: ci-failure-feedback announces it in the dashboard', async () => {
    failed(2, { failedCheck: 'test', cycleCount: 1, head: 'abcd1234', via: 'ci' }, 'ci:check_run');

    await surfaceVerificationFailures(NOW);

    expect(rows()).toEqual([]);
  });

  it('still announces a failure a frozen deacon missed for hours (CodeRabbit 4747876257)', async () => {
    failed(5 * 60, { failedCheck: 'lint', cycleCount: 1, summary: 's' });

    await surfaceVerificationFailures(NOW);

    expect(rows().map((row) => row.message)).toEqual(['Verification failed for PAN-5766 at lint']);
  });

  it('does not flood the feed with failures written before this patrol existed (no summary)', async () => {
    failed(2, { failedCheck: 'lint', cycleCount: 1 });

    await surfaceVerificationFailures(NOW);

    expect(rows()).toEqual([]);
  });

  it('does not replay an old failure into the feed', async () => {
    failed(FAILURE_ANNOUNCE_MAX_AGE_MS / MINUTE + 5, { failedCheck: 'lint', cycleCount: 1, summary: 'old' });

    await surfaceVerificationFailures(NOW);

    expect(rows()).toEqual([]);
  });

  it('does not post twice after a deacon restart: the activity id is the dedupe', async () => {
    failed(2, { failedCheck: 'lint', cycleCount: 1, summary: 's' });
    await surfaceVerificationFailures(NOW);

    __resetDeferralPatrolForTests();
    await surfaceVerificationFailures(NOW + MINUTE);

    expect(rows()).toHaveLength(1);
    expect(activity.appendOnce).toHaveBeenCalledTimes(2);
    expect(activity.appendOnce.mock.results[1]?.value).toEqual({ outcome: 'duplicate' });
  });

  it('retries an announcement the store did not take', async () => {
    failed(2, { failedCheck: 'lint', cycleCount: 1, summary: 's' });
    activity.appendOnce.mockImplementationOnce(() => { throw new Error('store busy'); });

    await surfaceVerificationFailures(NOW);
    expect(rows()).toEqual([]);
    await surfaceVerificationFailures(NOW + MINUTE);

    expect(rows().map((row) => row.message)).toEqual(['Verification failed for PAN-5766 at lint']);
  });

  it('announces nothing for a passed or deferred run', async () => {
    appendPipelineEntry(workspace, { type: 'verification.passed', issueId: 'PAN-5766', data: { head: 'abcd1234' } });
    appendPipelineEntry(workspace, { type: 'verification.deferred', issueId: 'PAN-5766', source: 'merge-verify', data: { failedCheck: 'api-build' } });

    await surfaceVerificationFailures(NOW);

    expect(rows()).toEqual([]);
  });
});

it("says nothing about the failures of another dashboard's issue (PAN-7850)", async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  failed(2, { failedCheck: 'lint', cycleCount: 1, summary: 's' });
  const restore = usersHomeInUse();
  try {
    expect(await surfaceVerificationFailures(NOW)).toEqual([]);
    expect(rows()).toEqual([]);
  } finally {
    restore();
  }
  await surfaceVerificationFailures(NOW);
  expect(rows()).toHaveLength(1);
});

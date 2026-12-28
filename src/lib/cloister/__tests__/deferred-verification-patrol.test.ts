/**
 * PAN-5762: deacon-lite tells the operator about deferred verifications.
 *
 * The verification worker only journals; these cases run the real activity
 * logger against an in-memory store with the same at-most-once `appendOnce`
 * contract the production stores keep, and check what reaches it: one entry
 * per deferral, one escalation and one needs-you at the cap, a new one for a
 * 4th deferral at the same head, and nothing twice across ticks or restarts.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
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
const { appendPipelineEntry, pipelineJournalPath, readPipelineJournal } = await import('../pipeline-journal.js');
const { verificationDeferralNeedsYou } = await import('../deferred-verification.js');
const {
  __resetDeferralPatrolForTests,
  DEFERRAL_ANNOUNCE_MAX_AGE_MS,
  surfaceVerificationDeferrals,
} = await import('../deferred-verification-patrol.js');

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
  return {
    rows,
    appendOnce,
    store: { append: () => 1, appendAsync: async () => 1, appendOnce },
  };
}

let workspace: string;
let activity: ReturnType<typeof memoryStore>;

function deferredRound(minutesAgo: number, head = 'abcd1234', source = 'request-review', stackRebuild?: string): void {
  vi.setSystemTime(NOW - (minutesAgo + 1) * MINUTE);
  appendPipelineEntry(workspace, { type: 'review.requested', issueId: 'MIN-1163', source: 'deacon-lite' });
  appendPipelineEntry(workspace, { type: 'verification.started', issueId: 'MIN-1163', source, data: { head } });
  vi.setSystemTime(NOW - minutesAgo * MINUTE);
  appendPipelineEntry(workspace, {
    type: 'verification.deferred', issueId: 'MIN-1163', source,
    data: { failedCheck: 'api-build', reason: 'container myn-api-1 is not running', head, ...(stackRebuild ? { stackRebuild } : {}) },
  });
  appendPipelineEntry(workspace, { type: 'stack.reclaimed', issueId: 'MIN-1163', data: { containers: ['myn-api-1'], reason: 'idle' } });
  vi.setSystemTime(NOW);
}

function messages(): string[] {
  return [...activity.rows.values()].map((row) => row.message);
}

function escalations() {
  return readPipelineJournal(workspace).filter((entry) => entry.type === 'verification.deferral-escalated');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  __resetDeferralPatrolForTests();
  workspace = mkdtempSync(join(tmpdir(), 'deferral-patrol-'));
  mocks.listWorkspaces.mockReturnValue([{ id: 'ws1', issueId: 'min-1163', path: workspace }]);
  activity = memoryStore();
  setActivityEventStoreProvider(() => activity.store as never);
});

afterEach(() => {
  setActivityEventStoreProvider(null);
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

describe('surfaceVerificationDeferrals', () => {
  it('announces each deferral once in the activity feed', async () => {
    deferredRound(2);

    await surfaceVerificationDeferrals(NOW);
    await surfaceVerificationDeferrals(NOW + MINUTE);

    expect(messages()).toEqual(['Verification deferred for MIN-1163: api-build could not run']);
    const [row] = activity.rows.values();
    expect(row).toMatchObject({ issueId: 'MIN-1163', level: 'warn' });
    expect(row.details).toContain('re-requested automatically (deferral 1/3 at this head)');
    expect(escalations()).toHaveLength(0);
  });

  it('says whether the run that deferred rebuilt the stack (PAN-5950)', async () => {
    deferredRound(2, 'abcd1234', 'request-review', 'not-needed');
    await surfaceVerificationDeferrals(NOW);
    const [row] = activity.rows.values();
    expect(row.details).toContain('The workspace stack was not rebuilt.');
    expect(row.details).not.toContain('was rebuilt');
  });

  it('says a broken stack is being rebuilt with its volumes kept (PAN-5950)', async () => {
    deferredRound(2, 'abcd1234', 'request-review', 'rebuilding');
    await surfaceVerificationDeferrals(NOW);
    const [row] = activity.rows.values();
    expect(row.details).toContain('The stack was broken, so it is being rebuilt (its volumes are kept).');
  });

  it('points the operator at --wipe-volumes when a broken stack reaches the cap (PAN-5950)', async () => {
    deferredRound(200, 'abcd1234', 'request-review', 'rebuilding');
    deferredRound(100, 'abcd1234', 'request-review', 'rebuilding');
    deferredRound(2, 'abcd1234', 'request-review', 'rebuilding');

    await surfaceVerificationDeferrals(NOW);

    expect(escalations()[0]).toMatchObject({ data: { cause: 'cap', stackRebuild: 'rebuilding' } });
    const needsYou = messages().filter((message) => message.startsWith('MIN-1163 needs you:'));
    expect(needsYou).toEqual([expect.stringContaining('`pan workspace rebuild MIN-1163 --wipe-volumes` rebuilds it clean')]);
    expect(needsYou[0]).toContain("deletes the workspace's volumes");
  });

  it('does not suggest wiping volumes at the cap when no rebuild was needed (PAN-5950)', async () => {
    deferredRound(200, 'abcd1234', 'request-review', 'not-needed');
    deferredRound(100, 'abcd1234', 'request-review', 'not-needed');
    deferredRound(2, 'abcd1234', 'request-review', 'not-needed');

    await surfaceVerificationDeferrals(NOW);

    expect(messages().filter((message) => message.startsWith('MIN-1163 needs you:'))).toEqual([
      expect.not.stringContaining('--wipe-volumes'),
    ]);
  });

  it('does not replay an old deferral into the feed', async () => {
    deferredRound(DEFERRAL_ANNOUNCE_MAX_AGE_MS / MINUTE + 5);

    await surfaceVerificationDeferrals(NOW);

    expect(messages()).toEqual([]);
  });

  it('at the cap journals one escalation and puts one needs-you entry in the activity store', async () => {
    deferredRound(200);
    deferredRound(100);
    deferredRound(2);

    const actions = await surfaceVerificationDeferrals(NOW);
    await surfaceVerificationDeferrals(NOW + MINUTE);

    expect(escalations()).toHaveLength(1);
    expect(escalations()[0]).toMatchObject({
      source: 'deacon-lite',
      data: { cause: 'cap', deferrals: 3, failedCheck: 'api-build', head: 'abcd1234' },
    });
    const needsYou = messages().filter((message) => message.startsWith('MIN-1163 needs you:'));
    expect(needsYou).toEqual([expect.stringContaining('the stack for MIN-1163 will not start: api-build could not run 3 times at abcd1234')]);
    expect(actions).toEqual(expect.arrayContaining([
      expect.stringContaining('reached 3 deferrals at one head'),
      expect.stringContaining('told the operator that MIN-1163 needs them (cap)'),
    ]));
    expect(verificationDeferralNeedsYou(readPipelineJournal(workspace))).toBe(true);
  });

  it('signals again for a 4th deferral at the same head, but never twice for one deferral', async () => {
    deferredRound(300);
    deferredRound(200);
    deferredRound(100);
    await surfaceVerificationDeferrals(NOW);

    // The operator re-requested review; the stack is still down.
    deferredRound(-10);
    vi.setSystemTime(NOW + 15 * MINUTE);
    await surfaceVerificationDeferrals(NOW + 15 * MINUTE);
    await surfaceVerificationDeferrals(NOW + 16 * MINUTE);

    expect(escalations().map((entry) => entry.data?.['deferrals'])).toEqual([3, 4]);
    expect(messages().filter((message) => message.startsWith('MIN-1163 needs you:'))).toHaveLength(2);
  });

  it('does not post twice after a deacon restart: the activity id is the dedupe', async () => {
    deferredRound(200);
    deferredRound(100);
    deferredRound(2);
    await surfaceVerificationDeferrals(NOW);
    const sent = activity.appendOnce.mock.calls.length;

    __resetDeferralPatrolForTests();
    await surfaceVerificationDeferrals(NOW + MINUTE);

    expect(activity.appendOnce.mock.calls.length).toBeGreaterThan(sent);
    expect(escalations()).toHaveLength(1);
    expect(messages().filter((message) => message.startsWith('MIN-1163 needs you:'))).toHaveLength(1);
  });

  it('retries a needs-you the store did not take', async () => {
    deferredRound(200);
    deferredRound(100);
    deferredRound(2);
    setActivityEventStoreProvider(null);
    await surfaceVerificationDeferrals(NOW);
    expect(escalations()).toHaveLength(1);

    setActivityEventStoreProvider(() => activity.store as never);
    await surfaceVerificationDeferrals(NOW + MINUTE);

    expect(escalations()).toHaveLength(1);
    expect(messages().filter((message) => message.startsWith('MIN-1163 needs you:'))).toHaveLength(1);
  });

  it('posts one needs-you even when the escalation cannot be journaled and is re-attempted every tick', async () => {
    deferredRound(200);
    deferredRound(100);
    deferredRound(2);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    chmodSync(pipelineJournalPath(workspace), 0o444);
    try {
      await surfaceVerificationDeferrals(NOW);
      // Each tick stamps a new escalation entry that never lands.
      vi.setSystemTime(NOW + MINUTE);
      await surfaceVerificationDeferrals(NOW + MINUTE);
      vi.setSystemTime(NOW + 2 * MINUTE);
      await surfaceVerificationDeferrals(NOW + 2 * MINUTE);
    } finally {
      chmodSync(pipelineJournalPath(workspace), 0o644);
    }

    expect(escalations()).toHaveLength(0);
    expect(messages().filter((message) => message.startsWith('MIN-1163 needs you:'))).toHaveLength(1);
  });

  it('announces an escalation recoverStalledReviews wrote for a refused retry', async () => {
    deferredRound(2);
    const deferredAt = readPipelineJournal(workspace).filter((entry) => entry.type === 'verification.deferred').at(-1)!.at;
    appendPipelineEntry(workspace, {
      type: 'verification.deferral-escalated', issueId: 'MIN-1163', source: 'deacon-lite',
      data: { cause: 'retry-refused', deferrals: 1, failedCheck: 'api-build', refusal: 'Circuit breaker triggered', deferredAt },
    });

    await surfaceVerificationDeferrals(NOW);

    expect(escalations()).toHaveLength(1);
    expect(messages()).toContainEqual(expect.stringContaining('MIN-1163 needs you: the deferred verification for MIN-1163 cannot be retried: Circuit breaker triggered'));
  });

  it('does not escalate a deferral a new run superseded while the activity emit was awaited', async () => {
    deferredRound(200);
    deferredRound(100);
    deferredRound(2);
    // The emit resolves only after a new verification run has started.
    activity.appendOnce.mockImplementationOnce((event: { payload: unknown }, key: string) => {
      appendPipelineEntry(workspace, { type: 'verification.started', issueId: 'MIN-1163', source: 'request-review', data: { head: 'abcd1234' } });
      activity.rows.set(key, event.payload as StoredEntry);
      return { outcome: 'appended' as const };
    });

    await surfaceVerificationDeferrals(NOW);

    expect(escalations()).toHaveLength(0);
    expect(messages().filter((message) => message.startsWith('MIN-1163 needs you:'))).toEqual([]);
  });

  it('never escalates a merge-door deferral', async () => {
    deferredRound(200, 'abcd1234', 'merge-verify');
    deferredRound(100, 'abcd1234', 'merge-verify');
    deferredRound(2, 'abcd1234', 'merge-verify');

    await surfaceVerificationDeferrals(NOW);

    expect(escalations()).toHaveLength(0);
    expect(messages()).toEqual(['Verification deferred for MIN-1163: api-build could not run']);
    expect([...activity.rows.values()][0].details).toContain('The merge stops here.');
  });
});

it("says nothing about the verification of another dashboard's issue (PAN-7850)", async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  deferredRound(2);
  const restore = usersHomeInUse();
  try {
    expect(await surfaceVerificationDeferrals(NOW)).toEqual([]);
    expect(messages()).toEqual([]);
  } finally {
    restore();
  }
  await surfaceVerificationDeferrals(NOW);
  expect(messages()).toHaveLength(1);
});

/**
 * PAN-7368: the 5-minute window to cancel starts at the approval, while CI runs.
 *
 * One PR over time, through the real scheduler, schedule door, eligibility,
 * merge gate and executor. Only the forge, the row store, the merge itself and
 * the clock are stand-ins. The parts were tested apart before, each with the
 * other mocked, and a waiting row was blocked in production all the same.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubReviewRecord, PrFacts } from '../../../../lib/cloister/pr-facts.js';
import type { PendingAutoMerge } from '../../../../lib/overdeck/merge-types.js';
import type { GhPrRow } from '../../../../lib/overdeck/derived-issue-state.js';

vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn() }));
vi.mock('../../../../lib/sageox/merge-guard.js', () => ({ sageoxMergeGuardForIssue: vi.fn(async () => ({ ok: true })) }));

const { listScheduleCandidates, scheduleReadyAutoMerges } = await import('../auto-merge-scheduler.js');
const { tickAutoMergeExecutor } = await import('../auto-merge-executor.js');
const { postAutoMergeSchedulePayload } = await import('../../routes/merge-train.js');
const { evaluateIssueMergeGate } = await import('../../../../lib/cloister/merge-gate.js');
const { isAutoMergeEligible } = await import('../../../../lib/cloister/auto-merge-eligibility.js');
const { emptyPrFacts } = await import('../../../../lib/cloister/pr-facts.js');

const URL = 'https://github.com/eltmon/overdeck/pull/42';
const START = Date.parse('2026-12-24T12:00:00Z');
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
type Options = { preferBranch?: string; whileChecksRun?: boolean };

function pullRequest() {
  let minute = 0;
  const at = (m: number) => new Date(START + m * 60_000).toISOString();
  const pr = { head: HEAD_A, checks: 'pending' as PrFacts['checks'], mergeable: true as boolean | null, draft: false, changesRequested: false, error: undefined as string | undefined, updatedAt: at(0) };
  let reviews: GitHubReviewRecord[] = [];
  let number = 0;
  const review = (state: string, login = 'eltmon', head = pr.head, submitted = minute) => {
    number += 1;
    reviews = [...reviews, { state, databaseId: number, submittedAt: at(submitted), author: { login }, authorAssociation: 'OWNER', commit: { oid: head } }];
    pr.updatedAt = at(minute);
  };
  // As in production, one read of the PR answers for a while; an uncached read and a forgotten one ask again.
  const cache = { minutes: 0.9 };
  let known: { at: number; facts: PrFacts } | null = null;
  const getFacts = vi.fn(async (_id: string, options?: { fresh?: boolean }) => {
    if (!known || options?.fresh || known.facts.error || minute - known.at >= cache.minutes) {
      known = { at: minute, facts: {
        ...emptyPrFacts('PAN-42'), forge: 'github', url: URL, number: 42, exists: true, open: true, headSha: pr.head, headBranch: 'feature/pan-42',
        reviewDecision: '', testChecks: pr.checks === 'green' ? 'green' : 'none', testJobSucceeded: pr.checks === 'green',
        checks: pr.checks, mergeable: pr.mergeable, draft: pr.draft, changesRequested: pr.changesRequested, ...(pr.error ? { error: pr.error } : {}),
      } as PrFacts };
    }
    return known.facts;
  });
  const readReviews = vi.fn(async () => ({ headRefOid: pr.head, reviews }));
  const gate = (id: string, options?: Options) => evaluateIssueMergeGate(id, { getFacts, readReviews, ciTestsRequired: () => false, isDeftPipeline: async () => false }, options);
  const eligible = (id: string, options?: Options) => isAutoMergeEligible(id, {
    getFacts, readReviews, ciTestsRequired: () => false, getIssueLabels: async () => ['auto-merge'], getProjectDefault: () => undefined,
    isGlobalUatRequired: () => false, isTrainOn: () => false, droppedFromBatch: () => false,
  }, options);

  const rows: PendingAutoMerge[] = [];
  const latest = () => rows.at(-1) ?? null;
  const set = (id: number, change: Partial<PendingAutoMerge>) => { Object.assign(rows.find((row) => row.id === id)!, change); return true; };
  const mergeIssue = vi.fn(async (_id: string, _head: string): Promise<{ success: boolean; outcome?: string; deferred?: boolean; error?: string; rebasedHead?: string }> => ({ success: true, outcome: 'merged' }));
  const noteWait = vi.fn();
  const rollup = () => [pr.checks === 'pending' ? { status: 'IN_PROGRESS', conclusion: null } : { status: 'COMPLETED', conclusion: pr.checks === 'red' ? 'FAILURE' : 'SUCCESS' }];
  const policy = {
    getIssueLabels: () => ['auto-merge'], getProjectAutoMergeDefault: () => undefined, isRequireUatBeforeMerge: () => false,
    isTrainOn: () => false, droppedFromBatch: () => false, isIssueClosed: () => false,
  };
  const pass = async () => {
    const [outcome] = await scheduleReadyAutoMerges({
      env: {}, log: () => {}, now: () => Date.parse(at(minute)), listProjects: () => [{ key: 'overdeck', config: { name: 'Overdeck', path: '/repos/overdeck' } }],
      forgeOf: () => 'github', policyRefusal: () => null, deftHold: async () => null, rereview: async () => null, latestAutoMerge: latest, mergeGate: gate,
      listCandidates: (path: string) => listScheduleCandidates(path, { listPullRequests: async () => [{
        number: 42, url: URL, title: 'forty-two', state: 'OPEN', mergedAt: null, mergeable: pr.mergeable === false ? 'CONFLICTING' : 'MERGEABLE',
        headRefName: 'feature/pan-42', headRefOid: pr.head, isDraft: pr.draft, reviewDecision: '', reviewRequests: [], statusCheckRollup: rollup(), updatedAt: pr.updatedAt,
      } as GhPrRow] }),
      schedule: (issueId: string, canSchedule: (row: PendingAutoMerge) => boolean) => postAutoMergeSchedulePayload({ issueId }, {
        ...policy, deftHold: async () => null, now: () => new Date(at(minute)), mergeGate: gate, isEligible: eligible, announce: () => {},
        resolveProject: () => ({ projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/repos/overdeck' }),
        schedule: (input) => {
          const current = latest();
          if (current && !canSchedule(current)) return { created: false, entry: current };
          const row = { ...input, id: rows.length + 1, status: 'pending' } as PendingAutoMerge;
          rows.push(row);
          return { created: true, entry: row };
        },
      }),
    });
    return outcome;
  };
  const tick = () => tickAutoMergeExecutor({
    now: () => new Date(at(minute)), listEntries: () => rows, isEligible: eligible, mergeGate: gate, mergeIssue, noteWait, noteHold: () => {}, log: () => {},
    deftHold: async () => null, releaseHold: async () => null, redMainHold: async () => null, readTrackerIssue: async () => ({ open: true }),
    latestEntry: latest, endQueuedRun: () => true, getMergeRetryCount: () => 0, setMergeRetryCount: () => {},
    requeueAtHead: (id, scheduledMergeAt, headSha) => set(id, { status: 'pending', scheduledMergeAt, scheduledAt: at(minute), headSha }), forgetFacts: () => { known = null; },
    transition: (id) => set(id, { status: 'merging' }), markMerged: (id) => set(id, { status: 'merged' }),
    markBlocked: (id, reason) => set(id, { status: 'blocked', failureReason: reason } as Partial<PendingAutoMerge>),
  });
  /** One scheduler pass and one executor tick at this minute. */
  const step = async (m: number) => { minute = m; const outcome = await pass(); await tick(); return outcome; };
  return { pr, cache, review, rows, latest, step, at, mergeIssue, noteWait, getFacts, readReviews, moveTo: (m: number) => { minute = m; } };
}

describe('the window to cancel starts at the approval (PAN-7368)', () => {
  let world: ReturnType<typeof pullRequest>;
  beforeEach(() => { world = pullRequest(); });

  it('schedules at the approval, waits for CI past the 5 minutes, and merges at once when it is green', async () => {
    world.review('APPROVED');
    await expect(world.step(1)).resolves.toMatchObject({ scheduled: true });
    expect(world.latest()).toMatchObject({ status: 'pending', headSha: HEAD_A, scheduledMergeAt: world.at(6) });
    await world.step(5);
    await world.step(7);
    await world.step(20);
    expect(world.rows).toHaveLength(1);
    expect(world.latest()!.status).toBe('pending');
    expect(world.noteWait).toHaveBeenCalled();
    expect(world.mergeIssue).not.toHaveBeenCalled();
    world.pr.checks = 'green';
    await world.step(21);
    expect(world.mergeIssue).toHaveBeenCalledWith('PAN-42', HEAD_A, 'feature');
    expect(world.latest()!.status).toBe('merged');
  });

  it('merges nothing inside the 5 minutes, however early CI is green', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.pr.checks = 'green';
    await world.step(3);
    await world.step(5);
    expect(world.mergeIssue).not.toHaveBeenCalled();
    await world.step(6);
    expect(world.mergeIssue).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nobody approved it', () => {}, 'no approval stands at the PR head'],
    ['only an older head is approved', () => world.review('APPROVED', 'eltmon', HEAD_B), 'no approval stands at the PR head'],
    ['changes are requested', () => { world.review('APPROVED'); world.pr.changesRequested = true; }, 'requested changes'],
    ['a second reviewer rejects it', () => { world.review('APPROVED'); world.review('CHANGES_REQUESTED', 'someone'); }, 'no approval stands at the PR head'],
    ['it is a draft', () => { world.review('APPROVED'); world.pr.draft = true; }, 'PR is a draft'],
    ['a check is red', () => { world.review('APPROVED'); world.pr.checks = 'red'; }, 'checks red'],
    ['it conflicts with its base', () => { world.review('APPROVED'); world.pr.mergeable = false; }, 'conflicts with its base'],
  ])('schedules nothing while %s, and says so', async (_name, arrange, reason) => {
    arrange();
    await expect(world.step(1)).resolves.toMatchObject({ scheduled: false, reason: expect.stringContaining(reason) });
    expect(world.rows).toEqual([]);
  });

  it.each([
    ['nobody reviewed', () => {}],
    ['a reviewer rejected in a review', () => world.review('CHANGES_REQUESTED')],
    ['GitHub calls changes requested', () => { world.pr.changesRequested = true; }],
  ])('asks the forge about a PR that %s again only when something changed on it', async (_name, arrange) => {
    arrange();
    await world.step(1);
    await world.step(2);
    await world.step(3);
    const reads = world.getFacts.mock.calls.length;
    await world.step(4);
    await world.step(5);
    expect(world.getFacts).toHaveBeenCalledTimes(reads);
    world.moveTo(6);
    world.pr.changesRequested = false;
    world.review('APPROVED');
    await expect(world.step(6)).resolves.toMatchObject({ scheduled: true });
  });

  it('does not miss an approval that is newer than the answer it still holds', async () => {
    await world.step(1);
    world.review('APPROVED'); // The listing shows the change, the PR facts of this minute do not yet.
    await expect(world.step(1)).resolves.toMatchObject({ scheduled: false });
    await expect(world.step(2)).resolves.toMatchObject({ scheduled: true });
  });

  it('starts over after a forge outage stopped the waiting merge, without waiting for green', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.pr.error = 'HTTP 502';
    await world.step(8);
    expect(world.latest()!.status).toBe('blocked');
    world.pr.error = undefined;
    await world.step(9);
    expect(world.latest()).toMatchObject({ status: 'pending', scheduledMergeAt: world.at(14) });
  });

  it('reads the reviews once per read of the PR while the row waits', async () => {
    world.review('APPROVED');
    await world.step(1);
    await world.step(7);
    world.readReviews.mockClear();
    await world.step(8);
    await world.step(8);
    expect(world.readReviews).toHaveBeenCalledTimes(1);
  });

  it('ends the window when the approval is withdrawn, and gives the next one a full 5 minutes', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.moveTo(2);
    world.review('DISMISSED');
    await world.step(2);
    expect(world.latest()!.status).toBe('blocked');
    world.moveTo(4);
    world.review('APPROVED');
    await world.step(4);
    expect(world.rows).toHaveLength(2);
    expect(world.latest()).toMatchObject({ status: 'pending', scheduledMergeAt: world.at(9) });
    world.pr.checks = 'green';
    await world.step(7);
    expect(world.mergeIssue).not.toHaveBeenCalled();
    await world.step(9);
    expect(world.mergeIssue).toHaveBeenCalledTimes(1);
  });

  it('notices an approval withdrawn and given again between two looks', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.moveTo(5);
    world.review('DISMISSED');
    world.review('APPROVED');
    world.pr.checks = 'green';
    await world.step(6);
    expect(world.mergeIssue).not.toHaveBeenCalled();
    await world.step(7);
    expect(world.latest()).toMatchObject({ status: 'pending', scheduledMergeAt: world.at(12) });
  });

  it('notices a change request that another reviewer took back between two looks', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.moveTo(5);
    world.review('CHANGES_REQUESTED', 'someone');
    world.review('APPROVED', 'someone');
    world.pr.checks = 'green';
    await world.step(6);
    expect(world.mergeIssue).not.toHaveBeenCalled();
    await world.step(7);
    expect(world.latest()).toMatchObject({ status: 'pending', scheduledMergeAt: world.at(12) });
  });

  it('starts over long after an outage blocked the row, when CI runs again at the same head', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.pr.error = 'HTTP 502';
    await world.step(7);
    expect(world.latest()!.status).toBe('blocked');
    await world.step(120);
    world.pr.error = undefined;
    await world.step(121);
    expect(world.latest()).toMatchObject({ status: 'pending', scheduledMergeAt: world.at(126) });
  });

  it('keeps a row whose branch the server updated, although the facts are from before the push (PAN-7389)', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.pr.checks = 'green';
    world.cache.minutes = 1.1; // The door took so long that the row is due before the facts of its merge tick expire.
    world.mergeIssue.mockImplementationOnce(async () => {
      world.pr.head = HEAD_B;
      world.pr.checks = 'pending';
      world.review('APPROVED'); // The approval, carried to the pushed head.
      return { success: false, deferred: true, error: 'waits for the checks of #42', rebasedHead: HEAD_B };
    });
    await world.step(6);
    await world.step(7);
    expect(world.rows).toHaveLength(1);
    expect(world.latest()).toMatchObject({ status: 'pending', headSha: HEAD_B });
    world.pr.checks = 'green';
    await world.step(20);
    expect(world.mergeIssue).toHaveBeenLastCalledWith('PAN-42', HEAD_B, 'feature');
    expect(world.latest()!.status).toBe('merged');
  });

  it('is stopped at most once by an approval time in the future (PAN-7389)', async () => {
    world.review('APPROVED', 'eltmon', HEAD_A, 40);
    for (const minute of [1, 2, 3, 7, 20]) await world.step(minute);
    expect(world.rows).toHaveLength(1);
    for (const minute of [41, 42, 43, 44]) await world.step(minute);
    expect(world.rows).toHaveLength(2);
    world.pr.checks = 'green';
    await world.step(50);
    expect(world.latest()!.status).toBe('merged');
  });

  it('gives a new head its own 5 minutes, from its approval', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.pr.head = HEAD_B;
    await world.step(3);
    expect(world.latest()!.status).toBe('blocked');
    await world.step(6);
    expect(world.rows).toHaveLength(1);
    world.moveTo(8);
    world.review('APPROVED');
    await world.step(8);
    expect(world.latest()).toMatchObject({ status: 'pending', headSha: HEAD_B, scheduledMergeAt: world.at(13) });
    expect(world.mergeIssue).not.toHaveBeenCalled();
  });

  it.each([['inside the window', 3], ['after it, while CI runs', 9]])('merges nothing at this head after a cancel %s', async (_name, minute) => {
    world.review('APPROVED');
    await world.step(1);
    await world.step(minute);
    world.latest()!.status = 'cancelled';
    await world.step(minute + 1);
    world.pr.checks = 'green';
    await world.step(20);
    await world.step(30);
    expect(world.rows).toHaveLength(1);
    expect(world.mergeIssue).not.toHaveBeenCalled();
  });

  it('does not start again when a second reviewer approves too', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.moveTo(5);
    world.review('APPROVED', 'someone');
    world.pr.checks = 'green';
    await world.step(6);
    expect(world.mergeIssue).toHaveBeenCalledTimes(1);
  });

  it('keeps the row when the forge gives no answer inside the window', async () => {
    world.review('APPROVED');
    await world.step(1);
    world.pr.error = 'HTTP 502';
    await world.step(3);
    expect(world.latest()!.status).toBe('pending');
  });

  it('stops after 60 minutes of waiting and does not start over before CI is green', async () => {
    world.review('APPROVED');
    await world.step(1);
    await world.step(7);
    await world.step(68);
    expect(world.latest()!.status).toBe('blocked');
    await world.step(69);
    await world.step(70);
    expect(world.rows).toHaveLength(1);
    world.pr.checks = 'green';
    await world.step(71);
    expect(world.latest()).toMatchObject({ status: 'pending', scheduledMergeAt: world.at(76) });
  });
});

/** PAN-6908: an open MR is read again only when something can have changed. */
import { describe, expect, it } from 'vitest';

import type { PrFacts } from '../../cloister/pr-facts.js';
import {
  costOf,
  isPipelineMergeRequest,
  MAX_SERVED_AGE_MS,
  mergeStatusPending,
  type MrFactsState,
  NO_PIPELINE_GRACE_MS,
  readNeed,
  RUNNING_RECHECK_MS,
  SAFETY_READ_MS,
  SETTLE_AFTER_MS,
  UNSETTLED_RECHECK_MS,
} from '../gitlab-mr-facts-schedule.js';
import type { GlabMrRow } from '../gitlab-mr-rows.js';

const UPDATED = Date.parse('2026-12-19T01:00:00Z');
/** The last read: long after the update, so nothing is left to settle. */
const READ = UPDATED + 60 * 60_000;
const ROW: GlabMrRow = {
  iid: 1, state: 'opened', sha: 'a', draft: false, has_conflicts: false, detailed_merge_status: 'mergeable',
  updated_at: new Date(UPDATED).toISOString(),
};
const CONFLICT = { detailed_merge_status: 'conflict' };

/** A state whose facts were read at READ for the same row, with changes. */
function state(
  { row = {}, readRow = {}, checks = 'green', ...rest }:
  { row?: Partial<GlabMrRow>; readRow?: Partial<GlabMrRow>; checks?: PrFacts['checks']; viewAt?: number; approvalsAt?: number } = {},
): MrFactsState {
  return {
    row: { ...ROW, ...row }, readRow: { ...ROW, ...readRow }, facts: { checks } as PrFacts,
    viewAt: READ, approvalsAt: READ, ...rest,
  };
}
const unread = (row: Partial<GlabMrRow> = {}): MrFactsState => ({ row: { ...ROW, ...row }, viewAt: 0, approvalsAt: 0 });

describe('readNeed', () => {
  it('needs nothing while a green MR and its row stay the same', () => {
    expect(readNeed(state(), READ)).toBeNull();
    expect(readNeed(state(), READ + SAFETY_READ_MS - 1)).toBeNull();
  });

  it.each([
    ['a pipeline MR', {}, 1],
    ['a draft', { draft: true }, 4],
    ['a conflicting MR', CONFLICT, 4],
  ])('reads %s in full the first time', (_name, row, rank) => {
    expect(readNeed(unread(row), READ)).toEqual({ parts: 'all', rank, dueAt: 0, replaces: true });
  });

  it.each([
    ['a new head', { sha: 'b' }, {}, 0, true],
    ['a new head of a conflicting MR', { sha: 'b', ...CONFLICT }, CONFLICT, 3, true],
    ['a new updated_at', { updated_at: '2026-12-19T01:59:00Z' }, {}, 0, false],
    ['a new updated_at of a conflicting MR', { updated_at: '2026-12-19T01:59:00Z', ...CONFLICT }, CONFLICT, 3, false],
    ['an MR that left draft', { draft: false }, { draft: true }, 0, false],
    ['an MR that became a draft', { draft: true }, { draft: false }, 3, false],
  ])('reads %s in full at once', (_name, row, readRow, rank, replaces) => {
    expect(readNeed(state({ row, readRow }), READ)).toEqual({ parts: 'all', rank, dueAt: 0, replaces });
  });

  it('reads the detail once when GitLab dropped the merge status, so that GitLab computes it', () => {
    const unchecked = { detailed_merge_status: 'unchecked' };
    expect(readNeed(state({ row: unchecked }), READ)).toEqual({ parts: 'view', rank: 0, dueAt: 0, replaces: false });
    expect(readNeed(state({ row: { ...unchecked, draft: true }, readRow: { draft: true } }), READ)).toMatchObject({ parts: 'view', rank: 3 });
    expect(readNeed(state({ row: unchecked, readRow: unchecked }), READ)).toBeNull();
  });

  it('reads the approvals once more 90 seconds after the update', () => {
    const settleAt = UPDATED + SETTLE_AFTER_MS;
    const early = { viewAt: UPDATED + 10_000, approvalsAt: UPDATED + 10_000 };
    expect(readNeed(state(early), settleAt - 1)).toBeNull();
    expect(readNeed(state(early), settleAt)).toEqual({ parts: 'approvals', rank: 2, dueAt: settleAt, replaces: false });
    expect(readNeed(state({ ...early, row: CONFLICT, readRow: CONFLICT }), settleAt)).toMatchObject({ parts: 'approvals', rank: 4 });
    expect(readNeed(state({ ...early, approvalsAt: settleAt }), settleAt)).toBeNull();
  });

  it('reads a running pipeline every minute, the detail only', () => {
    const running = state({ checks: 'pending' });
    expect(readNeed(running, READ + RUNNING_RECHECK_MS - 1)).toBeNull();
    expect(readNeed(running, READ + RUNNING_RECHECK_MS)).toEqual({ parts: 'view', rank: 2, dueAt: READ + RUNNING_RECHECK_MS, replaces: false });
    expect(readNeed(state({ checks: 'pending', row: CONFLICT, readRow: CONFLICT }), READ + RUNNING_RECHECK_MS)).toBeNull();
  });

  it('expects a pipeline on a head without one for ten minutes after the update', () => {
    const grace = UPDATED + NO_PIPELINE_GRACE_MS;
    const at = (viewAt: number): MrFactsState => state({ checks: 'none', viewAt, approvalsAt: viewAt });
    expect(readNeed(at(grace - 1 - RUNNING_RECHECK_MS), grace - 1)).toMatchObject({ parts: 'view', rank: 2 });
    expect(readNeed(at(grace - RUNNING_RECHECK_MS), grace)).toBeNull();
  });

  it.each([
    ['a red pipeline', state({ checks: 'red' })],
    ['a merge status GitLab has not computed', state({ row: { detailed_merge_status: 'checking' }, readRow: { detailed_merge_status: 'checking' } })],
  ])('reads %s every five minutes in the slow lane', (_name, unsettled) => {
    const dueAt = READ + UNSETTLED_RECHECK_MS;
    expect(readNeed(unsettled, dueAt - 1)).toBeNull();
    expect(readNeed(unsettled, dueAt)).toEqual({ parts: 'view', rank: 4, dueAt, replaces: false });
  });

  it('reads an unchanged MR in full after 15 minutes, and never serves facts 30 minutes old', () => {
    const dueAt = READ + SAFETY_READ_MS;
    expect(readNeed(state(), dueAt)).toEqual({ parts: 'all', rank: 4, dueAt, replaces: false });
    expect(readNeed(state(), READ + MAX_SERVED_AGE_MS - 1)).toMatchObject({ rank: 4, replaces: false });
    expect(readNeed(state(), READ + MAX_SERVED_AGE_MS)).toEqual({ parts: 'all', rank: 1, dueAt: 0, replaces: true });
  });

  it("the older of the two reads decides, so a red MR's approvals are read again", () => {
    const now = READ + SAFETY_READ_MS;
    expect(readNeed(state({ checks: 'red', viewAt: now - UNSETTLED_RECHECK_MS }), now)).toMatchObject({ parts: 'all', rank: 4 });
  });

  it('a row without updated_at has no settle read and no grace period', () => {
    const bare = { updated_at: undefined };
    expect(readNeed(state({ row: bare, readRow: bare, checks: 'none' }), READ + RUNNING_RECHECK_MS)).toBeNull();
  });
});

describe('the helpers', () => {
  it('a pipeline MR is not a draft and does not conflict', () => {
    expect([{}, { draft: true }, { has_conflicts: true }, { detailed_merge_status: 'need_rebase' }, { detailed_merge_status: 'unchecked' }]
      .map((row) => isPipelineMergeRequest({ ...ROW, ...row }))).toEqual([true, false, false, false, true]);
  });

  it('a row with no merge status field is not pending', () => {
    expect([{}, { merge_status: 'unchecked' }, { detailed_merge_status: 'checking' }, { detailed_merge_status: 'mergeable' }]
      .map(mergeStatusPending)).toEqual([false, true, true, false]);
  });

  it('a full read costs two requests, a partial one costs one', () => {
    expect([costOf('all'), costOf('view'), costOf('approvals')]).toEqual([2, 1, 1]);
  });
});

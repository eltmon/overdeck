/**
 * PAN-5782: a polyrepo approval records the head of each repo the review read,
 * and the merge reads back only the newest review round's record.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { appendPipelineEntry, type PipelineJournalEntry } from '../pipeline-journal.js';
import { recordedReviewedHeads, reviewedHeadsForMerge, reviewedHeadsToRecord } from '../reviewed-heads.js';

const FE = 'a'.repeat(40);
const API = 'b'.repeat(40);
const ANCHOR = `fe@${FE} api@${API}`;
const digest = (anchor: string) => createHash('sha1').update(anchor).digest('hex').slice(0, 8);
const runId = `agent-pan-1-review-${digest(ANCHOR)}`;

function entry(type: PipelineJournalEntry['type'], data?: Record<string, unknown>): PipelineJournalEntry {
  return { at: '2026-12-01T00:00:00Z', type, issueId: 'PAN-1', ...(data ? { data } : {}) };
}

describe('reviewedHeadsToRecord', () => {
  it('records every repo head when the snapshot is the one the review run read', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId })).toEqual({ heads: { fe: FE, api: API } });
  });

  it('records nothing when the workspace moved since the review read it', () => {
    const moved = `fe@${'c'.repeat(40)} api@${API}`;
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: moved, runId })).toEqual({
      reason: expect.stringContaining('the workspace moved since the review read it'),
    });
  });

  it('records nothing without a run id that names a snapshot, unless an operator approves with no run', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId: undefined })).toEqual({ reason: expect.stringContaining('names no workspace snapshot') });
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId: 'agent-pan-2-review-12345678' })).toEqual({ reason: expect.any(String) });
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId: undefined, withoutRun: true })).toEqual({ heads: { fe: FE, api: API } });
  });

  it('records nothing when the heads cannot be read', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: undefined, runId })).toEqual({ reason: 'the workspace heads could not be read' });
  });
});

describe('recordedReviewedHeads', () => {
  const approved = entry('review.verdict', { verdict: 'APPROVED', reviewedHeads: { fe: FE, api: API } });

  it('returns the heads the newest approval recorded', () => {
    expect(recordedReviewedHeads([entry('review.requested'), approved, entry('merge.attempted')], 'PAN-1')).toEqual({ heads: { fe: FE, api: API } });
  });

  it('refuses an approval recorded before reviewed heads existed, asking for a new review', () => {
    expect(recordedReviewedHeads([entry('review.verdict', { verdict: 'APPROVED' })], 'PAN-1')).toEqual({
      refusal: 'Cannot merge: the newest review approval recorded no reviewed head per repo. '
        + 'Re-request review (`pan review request PAN-1`) to record each repo\'s reviewed head, then merge again',
    });
  });

  it('never falls back to an older approval when a newer review round started', () => {
    expect(recordedReviewedHeads([approved, entry('review.requested')], 'PAN-1')).toEqual({ refusal: expect.stringContaining('(review.requested) has recorded no approval since') });
    expect(recordedReviewedHeads([approved, entry('review.verdict', { verdict: 'CHANGES_REQUESTED' })], 'PAN-1')).toEqual({ refusal: expect.stringContaining('not an approval') });
    expect(recordedReviewedHeads([approved, entry('review.verdict', { verdict: 'APPROVED' })], 'PAN-1')).toEqual({ refusal: expect.stringContaining('recorded no reviewed head per repo') });
  });

  it('uses the new round\'s heads once it is approved', () => {
    const next = entry('review.verdict', { verdict: 'APPROVED', reviewedHeads: { fe: 'c'.repeat(40), api: API } });
    expect(recordedReviewedHeads([approved, entry('review.requested'), entry('review.dispatched'), next], 'PAN-1')).toEqual({ heads: { fe: 'c'.repeat(40), api: API } });
  });

  it('refuses a malformed record, an empty journal and an unreadable one', () => {
    expect(recordedReviewedHeads([entry('review.verdict', { verdict: 'APPROVED', reviewedHeads: { fe: 'not a sha' } })], 'PAN-1')).toEqual({ refusal: expect.any(String) });
    expect(recordedReviewedHeads([], 'PAN-1')).toEqual({ refusal: expect.stringContaining('no review approval recorded') });
    expect(recordedReviewedHeads(null, 'PAN-1')).toEqual({ refusal: expect.stringContaining('could not be read') });
  });
});

describe('reviewedHeadsForMerge', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('reads the record the verdict appended to the workspace journal', () => {
    dir = mkdtempSync(join(tmpdir(), 'pan-5782-reviewed-heads-'));
    expect(reviewedHeadsForMerge(dir, 'PAN-1')).toEqual({ refusal: expect.any(String) });
    appendPipelineEntry(dir, { type: 'review.verdict', issueId: 'PAN-1', data: { verdict: 'APPROVED', reviewedHeads: { fe: FE } } });
    expect(reviewedHeadsForMerge(dir, 'PAN-1')).toEqual({ heads: { fe: FE } });
  });
});

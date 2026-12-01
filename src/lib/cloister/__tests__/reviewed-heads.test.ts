/**
 * PAN-5782, PAN-5786: a polyrepo approval records the head of each repo the
 * review read. The merge reads only the server's record of the newest review
 * run (`serverReviewedHeads`); the journal reader (`recordedReviewedHeads`) is
 * left for the one-time import of approvals made before PAN-5786.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { appendPipelineEntry, type PipelineJournalEntry } from '../pipeline-journal.js';
import type { ReviewRunRecord } from '../review-run-records.js';
import { journalReviewedHeads, recordedReviewedHeads, reviewedHeadFor, reviewedHeadsToRecord, serverReviewedHeads, type ReviewedHeadsDeps } from '../reviewed-heads.js';

const FE = 'a'.repeat(40);
const API = 'b'.repeat(40);
const ANCHOR = `fe@${FE} api@${API}`;
const runFor = (anchor: string) => `agent-pan-1-review-${createHash('sha1').update(anchor).digest('hex').slice(0, 8)}`;
const RUN = runFor(ANCHOR);

function entry(type: PipelineJournalEntry['type'], data?: Record<string, unknown>, source?: string): PipelineJournalEntry {
  return { at: '2026-12-01T00:00:00Z', type, issueId: 'PAN-1', ...(source ? { source } : {}), ...(data ? { data } : {}) };
}

/** An approval as `pan admin specialists done` journals it. */
const approval = (data: Record<string, unknown>) => entry('review.verdict', { verdict: 'APPROVED', ...data }, 'pan-specialists-done');
const recorded = approval({ runId: RUN, reviewedRunId: RUN, reviewedHeads: { fe: FE, api: API } });

/** Quick-mode review: no `review.dispatched` entry, but the review agent's state names the run. */
function deps(overrides: Partial<ReviewedHeadsDeps> = {}): ReviewedHeadsDeps {
  return { snapshot: async () => ANCHOR, reviewAgentRunId: () => RUN, ...overrides };
}

describe('reviewedHeadsToRecord', () => {
  it('records every repo head when the snapshot is the one the review run read', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId: RUN })).toEqual({ heads: { fe: FE, api: API } });
  });

  it('records nothing when the workspace moved since the review read it', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: `fe@${'c'.repeat(40)} api@${API}`, runId: RUN })).toEqual({
      reason: expect.stringContaining('the workspace moved since the review read it'),
    });
  });

  it('records nothing without a run id that names a snapshot', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId: undefined })).toEqual({ reason: expect.stringContaining('names no workspace snapshot') });
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: ANCHOR, runId: 'agent-pan-2-review-12345678' })).toEqual({ reason: expect.any(String) });
  });

  it('records nothing when the heads cannot be read or are not full SHAs', () => {
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: undefined, runId: RUN })).toEqual({ reason: 'the workspace heads could not be read' });
    const short = `fe@${FE.slice(0, 7)} api@${API}`;
    expect(reviewedHeadsToRecord({ issueId: 'PAN-1', anchor: short, runId: runFor(short) })).toEqual({ reason: expect.stringContaining('full commit SHA') });
  });
});

describe('recordedReviewedHeads', () => {
  it('returns the heads the newest approval recorded', async () => {
    await expect(recordedReviewedHeads([entry('review.requested'), recorded, entry('merge.attempted')], 'PAN-1', deps())).resolves.toEqual({ heads: { fe: FE, api: API }, runId: RUN, anchor: ANCHOR });
  });

  it('never falls back to an older approval when a newer review round started', async () => {
    await expect(recordedReviewedHeads([recorded, entry('review.requested')], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('(review.requested) has recorded no approval since') });
    await expect(recordedReviewedHeads([recorded, approval({ verdict: 'CHANGES_REQUESTED' })], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('not an approval') });
  });

  it('refuses an approval whose heads could not be proven, with the recorded reason', async () => {
    const unproven = approval({ runId: RUN, reviewedRunId: RUN, reviewedHeadsUnproven: 'the workspace moved since the review read it' });
    await expect(recordedReviewedHeads([unproven], 'PAN-1', deps())).resolves.toEqual({
      refusal: 'Cannot merge: the newest review approval recorded no reviewed heads: the workspace moved since the review read it. '
        + 'Re-request review (`pan review request PAN-1`) to record each repo\'s reviewed head, then merge again',
    });
  });

  describe('an approval recorded before PAN-5782 (backfill)', () => {
    const legacy = approval({ runId: RUN, headSha: RUN.slice(-8) });

    it('takes the current heads when the workspace still hashes to the run the review read', async () => {
      await expect(recordedReviewedHeads([legacy], 'PAN-1', deps())).resolves.toEqual({ heads: { fe: FE, api: API }, runId: RUN, anchor: ANCHOR, backfilled: true });
    });

    it('refuses when the workspace moved since the review read it', async () => {
      const moved = deps({ snapshot: async () => `fe@${'c'.repeat(40)} api@${API}` });
      await expect(recordedReviewedHeads([legacy], 'PAN-1', moved)).resolves.toEqual({ refusal: expect.stringContaining(`the workspace moved since review run ${RUN} read it`) });
    });

    it('refuses when the workspace heads cannot be read, or the approval names no run', async () => {
      await expect(recordedReviewedHeads([legacy], 'PAN-1', deps({ snapshot: async () => undefined }))).resolves.toEqual({ refusal: expect.stringContaining('could not be read to backfill them') });
      await expect(recordedReviewedHeads([approval({})], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('names no review run') });
    });
  });

  describe('forgery hardening', () => {
    it('refuses an approval not recorded by pan admin specialists done', async () => {
      const appended = entry('review.verdict', { verdict: 'APPROVED', runId: RUN, reviewedRunId: RUN, reviewedHeads: { fe: FE, api: API } }, 'work-agent');
      await expect(recordedReviewedHeads([appended], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('(source work-agent)') });
    });

    it('refuses recorded heads that do not hash to the run id', async () => {
      const swapped = approval({ runId: RUN, reviewedRunId: RUN, reviewedHeads: { fe: 'c'.repeat(40), api: API } });
      await expect(recordedReviewedHeads([swapped], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining(`are not the ones review run ${RUN} read`) });
    });

    it('requires a dispatch of the run: a review.dispatched entry or the review agent state', async () => {
      const noAgent = deps({ reviewAgentRunId: () => null });
      await expect(recordedReviewedHeads([recorded], 'PAN-1', noAgent)).resolves.toEqual({ refusal: expect.stringContaining(`no dispatch of review run ${RUN} is on record`) });
      await expect(recordedReviewedHeads([recorded], 'PAN-1', deps({ reviewAgentRunId: () => 'agent-pan-1-review-00000000' }))).resolves.toEqual({ refusal: expect.any(String) });
      const convoy = entry('review.dispatched', { runId: RUN }, 'review-convoy');
      await expect(recordedReviewedHeads([convoy, recorded], 'PAN-1', noAgent)).resolves.toEqual({ heads: { fe: FE, api: API }, runId: RUN, anchor: ANCHOR });
    });

    it('refuses abbreviated or malformed heads', async () => {
      const short = approval({ runId: RUN, reviewedRunId: RUN, reviewedHeads: { fe: FE.slice(0, 7), api: API } });
      await expect(recordedReviewedHeads([short], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('not a full commit SHA per repo') });
      const junk = approval({ runId: RUN, reviewedRunId: RUN, reviewedHeads: { fe: 'not a sha' } });
      await expect(recordedReviewedHeads([junk], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.any(String) });
    });
  });

  it('refuses an empty journal and an unreadable one', async () => {
    await expect(recordedReviewedHeads([], 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('no review approval recorded') });
    await expect(recordedReviewedHeads(null, 'PAN-1', deps())).resolves.toEqual({ refusal: expect.stringContaining('could not be read') });
  });
});

describe('journalReviewedHeads', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('reads the record the verdict appended to the workspace journal', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pan-5782-reviewed-heads-'));
    await expect(journalReviewedHeads(dir, 'PAN-1', deps())).resolves.toEqual({ refusal: expect.any(String) });
    appendPipelineEntry(dir, { type: 'review.verdict', issueId: 'PAN-1', source: 'pan-specialists-done', data: { verdict: 'APPROVED', runId: RUN, reviewedRunId: RUN, reviewedHeads: { fe: FE, api: API } } });
    await expect(journalReviewedHeads(dir, 'PAN-1', deps())).resolves.toEqual({ heads: { fe: FE, api: API }, runId: RUN, anchor: ANCHOR });
  });
});

describe('recordedReviewedHeads with a repo key a JSON object reorders', () => {
  // `{ web: …, 2: … }` serializes `2` first, so the stored object no longer
  // lists the repos in the order the snapshot was hashed.
  const anchor = `web@${FE} 2@${API}`;
  const run = runFor(anchor);

  it('re-hashes in the workspace snapshot order and still proves the heads', async () => {
    const stored = approval({ runId: run, reviewedRunId: run, reviewedHeads: { web: FE, 2: API } });
    expect(Object.keys(stored.data!['reviewedHeads'] as object)).toEqual(['2', 'web']);
    await expect(recordedReviewedHeads([stored], 'PAN-1', deps({ snapshot: async () => anchor, reviewAgentRunId: () => run })))
      .resolves.toEqual({ heads: { web: FE, 2: API }, runId: run, anchor });
  });
});

describe('serverReviewedHeads (PAN-5786)', () => {
  let nextId = 0;
  const row = (patch: Partial<ReviewRunRecord>): ReviewRunRecord => ({
    id: ++nextId, issueId: 'PAN-1', runId: RUN, kind: 'dispatched', mode: 'quick', anchor: ANCHOR,
    verdict: null, unproven: null, source: 'review-dispatch', recordedAt: Date.parse('2026-12-01T00:00:00Z'), ...patch,
  });
  const dispatched = (patch: Partial<ReviewRunRecord> = {}) => row({ kind: 'dispatched', ...patch });
  const approved = (patch: Partial<ReviewRunRecord> = {}) => row({ kind: 'verdict', mode: null, verdict: 'APPROVED', source: 'verdict-route', ...patch });

  it('returns the heads the server recorded for the newest run\'s approval', () => {
    expect(serverReviewedHeads([dispatched(), approved()], 'PAN-1')).toEqual({ heads: { fe: FE, api: API }, runId: RUN, anchor: ANCHOR });
  });

  it('keeps the snapshot order verbatim, so a numeric-looking repo key still hashes to the run id', () => {
    const anchor = `web@${FE} 2@${API}`;
    const run = runFor(anchor);
    expect(serverReviewedHeads([dispatched({ runId: run, anchor }), approved({ runId: run, anchor })], 'PAN-1'))
      .toEqual({ heads: { web: FE, 2: API }, runId: run, anchor });
  });

  it('refuses when no run is on record, or the newest run has no verdict yet', () => {
    expect(serverReviewedHeads([], 'PAN-1')).toEqual({ refusal: expect.stringContaining('no review run of this issue is on the dashboard server\'s record') });
    const newer = runFor(`fe@${'c'.repeat(40)} api@${API}`);
    expect(serverReviewedHeads([dispatched(), approved(), dispatched({ runId: newer })], 'PAN-1')).toEqual({ refusal: expect.stringContaining(`review run ${newer}`) });
  });

  it('never uses an approval recorded before the run was dispatched again', () => {
    expect(serverReviewedHeads([dispatched(), approved(), dispatched()], 'PAN-1')).toEqual({ refusal: expect.stringContaining('has recorded no verdict') });
  });

  it('refuses a rejection, and an approval whose heads were unproven', () => {
    expect(serverReviewedHeads([dispatched(), approved(), row({ kind: 'verdict', verdict: 'CHANGES_REQUESTED' })], 'PAN-1')).toEqual({ refusal: expect.stringContaining('not an approval') });
    expect(serverReviewedHeads([dispatched(), approved({ anchor: null, unproven: 'the workspace moved' })], 'PAN-1')).toEqual({ refusal: expect.stringContaining('recorded no reviewed heads: the workspace moved') });
  });

  it('refuses recorded heads that do not hash to the run id', () => {
    expect(serverReviewedHeads([dispatched(), approved({ anchor: `fe@${'c'.repeat(40)} api@${API}` })], 'PAN-1')).toEqual({ refusal: expect.stringContaining(`are not the ones review run ${RUN} read`) });
  });

  it('ignores a verdict for another run', () => {
    const other = runFor(`fe@${'c'.repeat(40)} api@${API}`);
    expect(serverReviewedHeads([dispatched(), approved({ runId: other })], 'PAN-1')).toEqual({ refusal: expect.stringContaining('has recorded no verdict') });
  });
});

describe('reviewedHeadFor', () => {
  it('returns the recorded head, and refuses a repo with none', () => {
    expect(reviewedHeadFor({ fe: FE }, 'fe', 'PAN-1')).toEqual({ head: FE });
    expect(reviewedHeadFor({ fe: FE }, 'api', 'PAN-1')).toEqual({ refusal: expect.stringContaining('recorded no reviewed head for api') });
  });
});

/**
 * PAN-7298. The real case is #7291 (PAN-7272) on 2026-12-24: rounds with 1, 1
 * and 2 blockers counted as "not converging", and the author never got the
 * third verdict. Its blockers were new ones in other files.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { automaticReviewHold } from '../automatic-review-hold.js';
import { recordFeedbackDelivered, reviewFeedbackKey } from '../feedback-delivery-record.js';
import { appendPipelineEntry } from '../pipeline-journal.js';
import { assessReviewConvergence } from '../review-rounds.js';

const ISSUE = 'PAN-7272';
const RERUN = '[correctness] The re-run is not "once", and it displaces newer runs of `main` — `src/dashboard/server/services/red-main.ts:221`';
const RERUN_LATER = RERUN.replace(':221', ':318');
const CANCELLED = '[correctness] A queued merge that was cancelled can still start — `src/dashboard/server/routes/workspaces/merge-strike.ts:344`';
const TRAIN = '[requirements] With the merge train on, a pull request that repairs `main` never merges by itself — `src/dashboard/server/services/batch-auto-promote.ts:279`';

let workspace: string;
let clock: number;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'review-rounds-'));
  mkdirSync(join(workspace, '.overdeck'), { recursive: true });
  clock = Date.parse('2026-12-24T11:00:00Z');
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

const runId = (head: string) => `agent-pan-7272-review-${head}`;

/** One finished round; `told` records that its verdict reached the author. */
function round(head: string, blockers: string[] | 'approved', options: { told?: boolean; prior?: string } = {}): void {
  const folder = join(workspace, '.pan', 'review', runId(head));
  mkdirSync(folder, { recursive: true });
  const approved = blockers === 'approved';
  writeFileSync(join(folder, 'review.md'), [
    '# Review — PAN-7272', '', `## Verdict: ${approved ? 'APPROVED' : 'CHANGES REQUESTED — see below'}`, '',
    '## Blocking Findings', ...(approved ? ['None.'] : blockers.map((heading) => `### ${heading}\n- Severity: ⊗`)),
    ...(options.prior ? ['', `### ${options.prior}`, 'All settled.'] : []),
    '', '## Non-blocking Findings', '### [correctness] A note — `src/lib/other.ts:1`', '',
  ].join('\n'));
  clock += 60_000;
  utimesSync(folder, new Date(clock), new Date(clock));
  if (options.told) recordFeedbackDelivered(workspace, { issueId: ISSUE, kind: 'review', dedupKey: reviewFeedbackKey(ISSUE, `run:${runId(head)}`), agentId: 'conv-x', source: 'test' });
}
const repeated = (head?: string) => assessReviewConvergence(workspace, ISSUE, head ? runId(head) : undefined).repeated;

describe('assessReviewConvergence (PAN-7298)', () => {
  it('converges in the three rounds of #7291', () => {
    round('26f518bb', [RERUN]); // the head moved, so this verdict was never signalled
    round('44df8649', [RERUN_LATER], { told: true });
    expect(assessReviewConvergence(workspace, ISSUE)).toEqual({ converging: true, repeated: [] });
    round('b1ba1f8b', [CANCELLED, TRAIN]);
    expect(assessReviewConvergence(workspace, ISSUE)).toEqual({ converging: true, repeated: [] });
  });

  it('does not converge when a blocker comes back after its author was told, also two rounds later', () => {
    round('a', [RERUN], { told: true });
    round('b', [RERUN_LATER, TRAIN], { told: true });
    expect(assessReviewConvergence(workspace, ISSUE)).toEqual({ converging: false, repeated: [{ heading: RERUN_LATER, runId: runId('a') }] });
    round('c', [CANCELLED], { told: true });
    expect(repeated()).toEqual([]);
    round('d', [TRAIN]);
    expect(repeated()).toEqual([{ heading: TRAIN, runId: runId('b') }]);
    // The verdict of an earlier round is judged by the rounds up to it.
    expect(repeated('c')).toEqual([]);
  });

  it('takes any number of different blockers for progress, and another category in the same file too', () => {
    round('a', [RERUN], { told: true });
    round('b', [CANCELLED, TRAIN], { told: true });
    round('c', [RERUN.replace('[correctness]', '[security]'), '[correctness] Third — `a.ts:1`', '[correctness] Fourth — `b.ts:1`']);
    expect(repeated()).toEqual([]);
  });

  it('compares a finding that names no file by its heading', () => {
    const noFile = '[requirements] The first scan is not faster, but the PR closes the issue — PR #7256 description';
    round('a', [noFile], { told: true });
    round('b', ['[requirements] Something else — PR #7256 description']);
    expect(repeated()).toEqual([]);
    round('c', [noFile.replace('PR #7256 description', 'the description')]);
    expect(repeated()).toHaveLength(1);
  });

  it('judges only the rounds after an approval, also one that lists its prior blockers', () => {
    round('a', [RERUN], { told: true });
    round('b', 'approved', { prior: 'Prior blockers' });
    round('c', [RERUN]);
    expect(repeated()).toEqual([]);
  });

  it('does not take the note about a fixed blocker for a blocker', () => {
    round('a', [RERUN], { told: true, prior: 'Prior blocker: fixed' });
    round('b', [TRAIN], { prior: 'Prior blocker: fixed' });
    expect(repeated()).toEqual([]);
  });
});

describe('automaticReviewHold (PAN-7298)', () => {
  const journal = (type: string, source: string, data: Record<string, unknown> = {}) => appendPipelineEntry(workspace, { type, issueId: ISSUE, source, data } as never);
  const verdict = (head: string, value = 'CHANGES_REQUESTED') => journal('review.verdict', 'pan-specialists-done', { verdict: value, runId: runId(head), headSha: head });
  /** The same blocker twice, the author told in between. */
  function circle(): void {
    round('aaaaaaaa', [RERUN], { told: true });
    round('bbbbbbbb', [RERUN_LATER], { told: true });
    journal('review.requested', 'pan-review-request');
    journal('verification.passed', 'request-review', { head: 'bbbbbbbb' });
    verdict('bbbbbbbb');
  }
  const hold = (source: Parameters<typeof automaticReviewHold>[2]) => automaticReviewHold(ISSUE, workspace, source);

  it('stops every round that Overdeck starts by itself, and says what starts one', () => {
    circle();
    for (const source of ['webhook', 'deacon-lite', 'conflict-repair', 'merge-train', 'stale-approval'] as const) {
      expect(hold(source), source).toMatch(/found the same blocker again.*red-main\.ts:318.*`pan review request PAN-7272` starts one/);
    }
  });

  it('never stops the author, the operator, or a request accepted before a restart', () => {
    circle();
    for (const source of ['pan-review-request', 'pan-done', 'remote-reap', 'api', 'pan-unpause', 'operator-push', 'verification-adoption', undefined] as const) {
      expect(hold(source), String(source)).toBeNull();
    }
  });

  it('ends with a request of the author, also one made while the reviewer still read the older commit', () => {
    circle();
    journal('review.requested', 'webhook');
    expect(hold('deacon-lite')).not.toBeNull();
    journal('review.requested', 'pan-review-request');
    expect(hold('deacon-lite')).toBeNull();

    journal('verification.passed', 'request-review', { head: 'cccccccc' });
    round('cccccccc', [RERUN], { told: true });
    journal('review.requested', 'pan-review-request'); // for the next commit
    verdict('cccccccc');
    expect(hold('deacon-lite')).toBeNull();
  });

  it('holds nothing while the loop converges, after an approval, or without a verdict', () => {
    expect(hold('webhook')).toBeNull();
    round('aaaaaaaa', [RERUN], { told: true });
    round('bbbbbbbb', [CANCELLED]);
    verdict('bbbbbbbb');
    expect(hold('webhook')).toBeNull();
    round('cccccccc', 'approved');
    verdict('cccccccc', 'APPROVED');
    expect(hold('webhook')).toBeNull();
  });
});

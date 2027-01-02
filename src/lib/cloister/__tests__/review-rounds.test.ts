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
import { recordFeedbackDelivered, reviewFeedbackKey, reviewRunFeedbackKey } from '../feedback-delivery-record.js';
import { appendPipelineEntry, readPipelineJournal } from '../pipeline-journal.js';
import { __resetRepeatedBlockerNoticeForTests, tellFlywheelOfRepeatedBlockers } from '../repeated-blocker-notice.js';
import { judgeReviewRound } from '../review-rounds.js';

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
const journal = (type: string, source: string, data: Record<string, unknown> = {}) => appendPipelineEntry(workspace, { type, issueId: ISSUE, source, data } as never);
const repeated = (head?: string) => judgeReviewRound(workspace, head ? runId(head) : undefined).repeated.map(({ heading }) => heading);

/** One round of the pipeline: verified, reviewed, and with `told` its verdict delivered as the relay does it. Returns what came back. */
function round(head: string, blockers: string[] | 'approved', options: { told?: boolean; note?: string } = {}): string[] {
  const folder = join(workspace, '.pan', 'review', runId(head));
  mkdirSync(folder, { recursive: true });
  const approved = blockers === 'approved';
  writeFileSync(join(folder, 'review.md'), [
    '# Review — PAN-7272', '', `## Verdict: ${approved ? 'APPROVED' : 'CHANGES REQUESTED — see below'}`, '',
    '## Blocking Findings', ...(approved ? ['None.'] : blockers.map((heading) => `### ${heading}\n- Severity: ⊗`)),
    ...(options.note ? ['', `### ${options.note}`, 'All settled.'] : []),
    '', '## Non-blocking Findings', '### [correctness] A note — `src/lib/other.ts:1`', '',
  ].join('\n'));
  clock += 60_000;
  utimesSync(folder, new Date(clock), new Date(clock));
  journal('verification.passed', 'request-review', { head });
  journal('review.verdict', 'pan-specialists-done', { verdict: approved ? 'APPROVED' : 'CHANGES_REQUESTED', runId: runId(head), headSha: head });
  if (approved || options.told === false) return [];
  const dedupKey = reviewRunFeedbackKey(workspace, ISSUE, runId(head));
  const judged = judgeReviewRound(workspace, runId(head), dedupKey);
  const back = judged.repeated.map(({ heading }) => heading);
  recordFeedbackDelivered(workspace, {
    issueId: ISSUE, kind: 'review', dedupKey, agentId: 'conv-x', source: 'test',
    details: { blockers: judged.blockers, ...(back.length > 0 ? { repeatedBlockers: back } : {}) },
  });
  return back;
}

describe('judgeReviewRound (PAN-7298)', () => {
  it('takes the three rounds of #7291 for progress', () => {
    round('26f518bb', [RERUN], { told: false }); // the head moved, so this verdict was never signalled
    expect(round('44df8649', [RERUN_LATER])).toEqual([]);
    expect(round('b1ba1f8b', [CANCELLED, TRAIN])).toEqual([]);
  });

  it('finds a blocker that comes back after its author was told, also two rounds later', () => {
    round('aaaaaaaa', [RERUN]);
    expect(round('bbbbbbbb', [RERUN_LATER, TRAIN])).toEqual([RERUN_LATER]);
    expect(round('cccccccc', [CANCELLED])).toEqual([]);
    expect(round('dddddddd', [TRAIN])).toEqual([TRAIN]);
  });

  it('finds it when the same commit is reviewed again, and gives that verdict a key of its own', () => {
    round('aaaaaaaa', [RERUN]);
    const first = reviewFeedbackKey(ISSUE, `run:${runId('aaaaaaaa')}`);
    expect(reviewRunFeedbackKey(workspace, ISSUE, runId('aaaaaaaa'))).toBe(first); // the same verdict relayed twice
    journal('verification.passed', 'request-review', { head: 'aaaaaaaa' });
    expect(reviewRunFeedbackKey(workspace, ISSUE, runId('aaaaaaaa'))).toBe(first); // verified again, not judged yet
    expect(round('aaaaaaaa', [RERUN])).toEqual([RERUN]);
    const keys = readPipelineJournal(workspace).filter((entry) => entry.type === 'feedback.delivered').map((entry) => entry.data?.['dedupKey']);
    expect(keys[0]).toBe(first);
    expect(new Set(keys).size).toBe(2);
    // Relayed twice again: the key of the second verdict stays, also while the next commit is verified.
    journal('verification.passed', 'request-review', { head: 'bbbbbbbb' });
    expect(reviewRunFeedbackKey(workspace, ISSUE, runId('aaaaaaaa'))).toBe(keys[1]);
  });

  it('gives a second verdict on the same commits its own key with several repositories, whose run id is a digest', () => {
    const digest = 'd1d2d3d4';
    const verdict = () => { journal('verification.passed', 'request-review', { head: 'aaaaaaaa' }); journal('review.verdict', 'pan-specialists-done', { verdict: 'CHANGES_REQUESTED', runId: runId(digest) }); };
    verdict();
    const first = reviewRunFeedbackKey(workspace, ISSUE, runId(digest));
    recordFeedbackDelivered(workspace, { issueId: ISSUE, kind: 'review', dedupKey: first, agentId: 'conv-x', source: 'test' });
    expect(reviewRunFeedbackKey(workspace, ISSUE, runId(digest))).toBe(first);
    verdict();
    const second = reviewRunFeedbackKey(workspace, ISSUE, runId(digest));
    expect(second).not.toBe(first);
    journal('verification.passed', 'request-review', { head: 'bbbbbbbb' }); // the next commit
    expect(reviewRunFeedbackKey(workspace, ISSUE, runId(digest))).toBe(second);
  });

  it('takes any number of different blockers for progress, and another category in the same file too', () => {
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [CANCELLED, TRAIN]);
    expect(round('cccccccc', [RERUN.replace('[correctness]', '[security]'), '[correctness] Third — `a.ts:1`', '[correctness] Fourth — `b.ts:1`'])).toEqual([]);
  });

  it('compares a finding that names no file by its heading', () => {
    const noFile = '[requirements] The first scan is not faster, but the PR closes the issue — PR #7256 description';
    round('aaaaaaaa', [noFile]);
    expect(round('bbbbbbbb', ['[requirements] Something else — PR #7256 description'])).toEqual([]);
    expect(round('cccccccc', [noFile.replace('PR #7256 description', 'the description')])).toHaveLength(1);
  });

  it('counts only what the author was told after the last approval', () => {
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', 'approved');
    expect(round('cccccccc', [RERUN])).toEqual([]);
  });

  it('does not take the note about a fixed blocker for a blocker', () => {
    round('aaaaaaaa', [RERUN], { note: 'Prior blocker: fixed' });
    expect(round('bbbbbbbb', [TRAIN], { note: 'Prior blocker: fixed' })).toEqual([]);
    round('cccccccc', 'approved', { note: 'Prior blockers' });
    expect(judgeReviewRound(workspace, runId('cccccccc')).blockers).toEqual([]);
  });

  it('judges the newest round without a run id, and an empty workspace as nothing', () => {
    expect(judgeReviewRound(undefined)).toEqual({ blockers: [], repeated: [] });
    expect(judgeReviewRound(workspace)).toEqual({ blockers: [], repeated: [] });
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [RERUN_LATER], { told: false });
    expect(repeated()).toEqual([RERUN_LATER]);
  });
});

describe('automaticReviewHold (PAN-7298)', () => {
  const hold = (source: Parameters<typeof automaticReviewHold>[2]) => automaticReviewHold(ISSUE, workspace, source);
  /** The same blocker twice, the author told in between. */
  function circle(): void {
    round('aaaaaaaa', [RERUN]);
    journal('review.requested', 'pan-review-request');
    round('bbbbbbbb', [RERUN_LATER]);
  }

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

  it('stops them too when the verdict did not reach the author this time', () => {
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [RERUN_LATER], { told: false });
    journal('feedback.undelivered', 'review-verdict-feedback', { kind: 'review', reason: 'pane gone', repeatedBlockers: [RERUN_LATER] });
    expect(hold('webhook')).not.toBeNull();
  });

  it('holds also while the verdict with the blocker waits for memory (PAN-8472)', () => {
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [RERUN_LATER], { told: false });
    journal('feedback.waiting', 'review-verdict-feedback', { kind: 'review', repeatedBlockers: [RERUN_LATER] });
    expect(hold('webhook')).not.toBeNull();
  });

  it('ends with a request of the author, also one made while the reviewer still read the older commit', () => {
    circle();
    journal('review.requested', 'webhook');
    journal('review.requested', 'verification-adoption'); // finishes an accepted request after a restart
    expect(hold('deacon-lite')).not.toBeNull();
    journal('review.requested', 'pan-review-request');
    expect(hold('deacon-lite')).toBeNull();

    journal('verification.passed', 'request-review', { head: 'cccccccc' });
    journal('review.requested', 'pan-review-request'); // for the next commit
    journal('review.verdict', 'pan-specialists-done', { verdict: 'CHANGES_REQUESTED', headSha: 'cccccccc' });
    journal('feedback.delivered', 'review-verdict-feedback', { kind: 'review', repeatedBlockers: [RERUN] });
    expect(hold('deacon-lite')).toBeNull();
  });

  it('holds nothing while the loop converges, after an approval, or without a verdict', () => {
    expect(hold('webhook')).toBeNull();
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [CANCELLED]);
    expect(hold('webhook')).toBeNull();
    round('cccccccc', [CANCELLED]);
    expect(hold('webhook')).not.toBeNull();
    round('dddddddd', 'approved');
    expect(hold('webhook')).toBeNull();
  });
});

describe('tellFlywheelOfRepeatedBlockers (PAN-7298)', () => {
  beforeEach(__resetRepeatedBlockerNoticeForTests);
  const deps = (outcome: 'appended' | 'duplicate' = 'appended', running = true) => ({
    emitOnce: vi.fn(async () => outcome), flywheelRunning: vi.fn(async () => running), tellFlywheel: vi.fn(async () => {}),
  });
  const tell = (with_: ReturnType<typeof deps>) => tellFlywheelOfRepeatedBlockers(ISSUE, readPipelineJournal(workspace), 0, with_);

  it('sends one line per verdict, also after a restart, and none while the loop converges', async () => {
    round('aaaaaaaa', [RERUN]);
    const first = deps();
    await tell(first);
    expect(first.tellFlywheel).not.toHaveBeenCalled();
    round('bbbbbbbb', [RERUN_LATER]);
    await tell(first);
    await tell(first);
    expect(first.tellFlywheel).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\[Deacon\] PAN-7272: the review found the same blocker again.*red-main\.ts:318.*The author has the new verdict/));

    __resetRepeatedBlockerNoticeForTests();
    const restarted = deps('duplicate');
    await tell(restarted);
    expect(restarted.tellFlywheel).not.toHaveBeenCalled();
  });

  it('never throws when the Flywheel cannot be asked', async () => {
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [RERUN_LATER]);
    const broken = { ...deps(), flywheelRunning: vi.fn(async () => { throw new Error('no session'); }) };
    expect(await tell(broken as never)).toEqual([expect.stringContaining('no session')]);
  });

  it('waits for a Flywheel that does not run, and drops the line once a newer verdict is there', async () => {
    round('aaaaaaaa', [RERUN]);
    round('bbbbbbbb', [RERUN_LATER]);
    const idle = deps('appended', false);
    await tell(idle);
    expect(idle.emitOnce).not.toHaveBeenCalled();
    round('cccccccc', [CANCELLED]);
    const later = deps();
    await tell(later);
    expect(later.tellFlywheel).not.toHaveBeenCalled();
  });
});

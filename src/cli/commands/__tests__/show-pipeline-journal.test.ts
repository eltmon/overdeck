/**
 * `pan show`'s pipeline block — one line per journal entry.
 *
 * The summary is the only thing that turns a raw entry into something an
 * operator reads at a glance, so it is tested directly; the printing around it
 * is three `console.log` calls.
 */
import { describe, expect, it } from 'vitest';

import type { PipelineJournalEntry } from '../../../lib/cloister/pipeline-journal.js';
import { pendingHandoffHold, summarizePipelineEntry } from '../show.js';

function entry(
  type: PipelineJournalEntry['type'],
  data?: Record<string, unknown>,
  source?: string,
): PipelineJournalEntry {
  return {
    at: '2026-09-19T12:34:56.000Z',
    type,
    issueId: 'PAN-3705',
    ...(source ? { source } : {}),
    ...(data ? { data } : {}),
  };
}

describe('summarizePipelineEntry', () => {
  it('summarizes advisory follow-up entries (PAN-5218)', () => {
    expect(summarizePipelineEntry(entry('feedback.undelivered', { kind: 'coderabbit', reason: 'no agent' })))
      .toBe('coderabbit feedback not delivered — no agent');
    expect(summarizePipelineEntry(entry('feedback.followup_filed', { kind: 'coderabbit', issueNumber: 12 })))
      .toBe('coderabbit follow-up filed: #12');
    expect(summarizePipelineEntry(entry('feedback.followup_failed', { kind: 'coderabbit', reason: 'no App' })))
      .toBe('coderabbit follow-up not filed — no App');
  });

  it('says feedback waits until memory is free (PAN-8472)', () => {
    expect(summarizePipelineEntry(entry('feedback.waiting', { kind: 'review', reason: 'too little memory' })))
      .toBe('review feedback waits until memory is free');
  });

  it('says feedback is held until the review ends (PAN-6464)', () => {
    expect(summarizePipelineEntry(entry('feedback.held', { kind: 'coderabbit' })))
      .toBe('coderabbit feedback held until the review ends');
  });

  it('shows the verified head, truncated', () => {
    expect(summarizePipelineEntry(entry('verification.passed', { head: 'a7b64f7c0000' })))
      .toBe('head=a7b64f7c');
    expect(summarizePipelineEntry(entry('verification.started', { head: 'a7b64f7c' })))
      .toBe('head=a7b64f7c');
  });

  it('names the failing check and the attempt', () => {
    expect(summarizePipelineEntry(entry('verification.failed', { failedCheck: 'lint', cycleCount: 2 })))
      .toBe('lint (attempt 2)');
  });

  it('says which gate could not run for a deferred verification (PAN-5760)', () => {
    expect(summarizePipelineEntry(entry('verification.deferred', { failedCheck: 'api-build', reason: 'container myn-api-1 is not running' })))
      .toBe('api-build could not run — container myn-api-1 is not running');
  });

  it('says why verification was refused and how to fix it (PAN-5932)', () => {
    expect(summarizePipelineEntry(entry('verification.refused', { detail: '/ws is not its own worktree', fix: 'run `pan workspace create PAN-1`' })))
      .toBe('/ws is not its own worktree — run `pan workspace create PAN-1`');
  });

  it('names the head and outcome of a conflict repair (PAN-4384)', () => {
    expect(summarizePipelineEntry(entry('conflict.repair-requested', { head: 'aaaa1111', agentId: 'agent-pan-1166' })))
      .toBe('head=aaaa1111 sync-main repair to agent-pan-1166');
    expect(summarizePipelineEntry(entry('conflict.repair-escalated', { head: 'aaaa1111', reason: 'unreachable' })))
      .toBe('head=aaaa1111 needs you — unreachable');
  });

  it('says why a deferred verification needs you (PAN-5762)', () => {
    expect(summarizePipelineEntry(entry('verification.deferral-escalated', { cause: 'cap', failedCheck: 'api-build', deferrals: 3 })))
      .toBe('needs you — api-build could not run 3 times at one head');
    expect(summarizePipelineEntry(entry('verification.deferral-escalated', { cause: 'retry-refused', refusal: 'Circuit breaker triggered' })))
      .toBe('needs you — the retry was refused (Circuit breaker triggered)');
  });

  it('names the silent reviewer, how long, and its pane (PAN-4433)', () => {
    expect(summarizePipelineEntry(entry('review.stalled', {
      reviewer: 'agent-pan-4383-review',
      silentForMs: 16 * 60_000,
      paneState: 'idle',
    }))).toBe('agent-pan-4383-review silent 16m (pane idle) — re-dispatched');
    expect(summarizePipelineEntry(entry('review.stalled', { reviewer: 'agent-pan-4383-review' })))
      .toBe('agent-pan-4383-review silent (pane ?) — re-dispatched');
  });

  it('names the escalated reviewer, the reason, and its pane (PAN-4433)', () => {
    expect(summarizePipelineEntry(entry('review.stall-escalated', {
      reviewer: 'agent-pan-4383-review-security',
      reason: 'silent again after re-dispatch',
      paneState: 'pane-dead',
    }))).toBe('agent-pan-4383-review-security needs you — silent again after re-dispatch (pane pane-dead)');
  });

  it('says that a review waits when the forge does not answer, and when it is tried again (PAN-7593)', () => {
    const waits = (error: string, nextTryAt?: string) => summarizePipelineEntry(entry('review.dispatch-failed', { reviewer: 'review', error, noAnswer: true, ...(nextTryAt ? { nextTryAt } : {}) }));
    const at = new Date(2026, 11, 27, 14, 15).toISOString();
    expect(waits('error connecting to api.github.com', at)).toBe('review waits: GitHub does not answer, next try at about 14:15');
    expect(waits('glab mr list failed: i/o timeout', at)).toBe('review waits: GitLab does not answer, next try at about 14:15');
    expect(waits('error connecting to api.github.com')).toBe('review waits: GitHub does not answer, Overdeck tries again');
  });

  it('names the never-started reviewer and the kickoff error (PAN-4506)', () => {
    expect(summarizePipelineEntry(entry('review.dispatch-failed', {
      reviewer: 'agent-pan-4383-review',
      error: 'invalid_request: x',
    }))).toBe('agent-pan-4383-review never started — invalid_request: x; request review again once fixed');
  });

  it('names the item and its blockers of a blocker declaration (PAN-4451)', () => {
    expect(summarizePipelineEntry(entry('blocked.declared', { item: 'PAN-1-a', blockers: ['PAN-2', 'eltmon/overdeck#7'] })))
      .toBe('PAN-1-a waits on PAN-2, eltmon/overdeck#7');
  });

  it('names who a blocker wake woke, or that it needs you (PAN-4451)', () => {
    expect(summarizePipelineEntry(entry('blocked.woken', { item: 'PAN-1-a', outcome: 'delivered', agentId: 'agent-pan-1' })))
      .toBe('PAN-1-a woke agent-pan-1');
    expect(summarizePipelineEntry(entry('blocked.woken', { item: 'PAN-1-a', outcome: 'unreachable' })))
      .toBe('PAN-1-a needs you — agent unreachable');
  });

  it('names who asked for the review', () => {
    expect(summarizePipelineEntry(entry('review.requested', undefined, 'pan-done'))).toBe('pan-done');
  });

  it('counts reviewers and names the run', () => {
    expect(summarizePipelineEntry(entry('review.dispatched', {
      runId: '80c53e47-1111-2222-3333-444455556666',
      reviewers: ['a', 'b', 'c'],
      launched: 3,
    }))).toBe('3 reviewers (run 80c53e47)');
  });

  it('gives a re-dispatch its reason', () => {
    expect(summarizePipelineEntry(entry('review.redispatched', { launched: 2, reason: 'no live reviewer' })))
      .toBe('2 reviewers — no live reviewer');
  });

  it('follows a deferred planning hand-off (PAN-4155)', () => {
    expect(summarizePipelineEntry(entry('handoff.deferred', { attempt: 0, reason: 'guardrails' })))
      .toBe('attempt 0: guardrails');
    expect(summarizePipelineEntry(entry('handoff.retried', { attempt: 2, skipReason: 'guardrails' })))
      .toBe('attempt 2: guardrails');
    expect(summarizePipelineEntry(entry('handoff.started', { attempt: 3, agentId: 'agent-pan-3705' })))
      .toBe('agent-pan-3705 on attempt 3');
    expect(summarizePipelineEntry(entry('handoff.abandoned', { outcome: 'gave-up', error: 'Agent ceiling reached' })))
      .toBe('gave-up — Agent ceiling reached');
  });

  it('shows the verdict and the role that posted it', () => {
    expect(summarizePipelineEntry(entry('review.verdict', { verdict: 'APPROVED', subRole: 'review' })))
      .toBe('APPROVED (review)');
  });

  it('shows merge outcomes', () => {
    expect(summarizePipelineEntry(entry('merge.attempted', { kind: 'normal' }))).toBe('normal');
    expect(summarizePipelineEntry(entry('merge.failed', { reason: 'CI checks failing' }))).toBe('CI checks failing');
  });

  it('is empty rather than noisy when an entry carries no data', () => {
    expect(summarizePipelineEntry(entry('merge.completed'))).toBe('');
    expect(summarizePipelineEntry(entry('verification.passed'))).toBe('');
  });
});

describe('pendingHandoffHold', () => {
  it('names the freeze when the last hand-off entry is a pending deferral and the Deacon is frozen', () => {
    const journal = [entry('handoff.deferred', { attempt: 0, reason: 'guardrails' })];
    expect(pendingHandoffHold(journal, true, 'PAN-3705'))
      .toBe('Deferred work-agent start is held: the Deacon is frozen. Unfreeze it or run pan start PAN-3705.');
  });

  it('for a pending start request, says only the automatic retry is held (PAN-5498)', () => {
    const journal = [entry('handoff.requested', { attempt: 0, reason: 'interrupted' })];
    const hold = pendingHandoffHold(journal, true, 'PAN-3705');
    expect(hold).toBe('Work-agent start was requested. If it never answers, its automatic retry is held while the Deacon is frozen; unfreeze the Deacon to keep that retry.');
    expect(hold).not.toContain('pan start');
  });

  it('says nothing when the Deacon is not frozen', () => {
    const journal = [entry('handoff.deferred', { attempt: 0, reason: 'guardrails' })];
    expect(pendingHandoffHold(journal, false, 'PAN-3705')).toBeNull();
  });

  it('says nothing once the hand-off is no longer pending, even while frozen', () => {
    expect(pendingHandoffHold([entry('handoff.started', { attempt: 1 })], true, 'PAN-3705')).toBeNull();
    expect(pendingHandoffHold([entry('handoff.abandoned', { outcome: 'stood-down' })], true, 'PAN-3705')).toBeNull();
    expect(pendingHandoffHold([], true, 'PAN-3705')).toBeNull();
  });
});

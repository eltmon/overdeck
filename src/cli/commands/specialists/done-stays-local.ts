/**
 * PAN-8021: `pan admin specialists done` for an issue whose project stays on
 * this computer (`push_policy: never`). It has no pull request, so a review
 * verdict is recorded by the dashboard server (`recordReviewVerdict`), which
 * reads the reviewed commit itself. Nothing here asks a forge.
 *
 * The verdict counts only when the server recorded it, so everything less exits 1.
 */
import chalk from 'chalk';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { appendPipelineEntry } from '../../../lib/cloister/pipeline-journal.js';
import { recordVerdictThroughRoute } from '../../../lib/cloister/review-verdict-record-client.js';
import { reviewVerdictRefusal, type VerdictCaller } from '../../../lib/cloister/verdict-caller.js';

export interface StaysLocalVerdict {
  issueId: string;
  role: 'review' | 'test' | 'uat';
  status: 'passed' | 'failed' | 'blocked';
  workspacePath: string;
  /** Null for a role other than `review`. */
  caller: VerdictCaller | null;
  runId?: string;
  notes?: string;
  /** Bounds the feedback delivery, which can stall (`done.ts`). */
  withDeadline: <T>(delivery: Promise<T>) => Promise<T>;
}

/** Record the verdict and tell the work agent about a rejection. Returns the exit code. */
export async function finishStaysLocalVerdict(input: StaysLocalVerdict): Promise<0 | 1> {
  const { issueId, role, status, workspacePath, caller, runId, notes } = input;
  if (role !== 'review' || !caller) {
    console.error(chalk.red(
      `${issueId}'s project stays on this computer (push_policy: never), so no test or UAT agent runs for it and there is no place for a ${role} verdict. `
      + 'Its own checks and its review decide.',
    ));
    return 1;
  }

  const refusal = reviewVerdictRefusal({ caller, issueId, status, facts: null });
  if (refusal) {
    appendPipelineEntry(workspacePath, {
      type: 'review.verdict-refused',
      issueId,
      source: 'pan-specialists-done',
      data: { status, reason: refusal, caller: caller.id ?? null, ...(runId ? { runId } : {}), ...(notes ? { notes } : {}) },
    });
    emitActivityEntry({ source: 'review', level: 'warn', audience: 'timeline', issueId, message: `${issueId} review verdict (${status}) refused: ${refusal}` });
    console.error(chalk.red(`Refusing the review verdict: ${refusal}`));
    console.error(chalk.dim('Stop here and record no verdict. Give the operator the path of your report, then exit.'));
    return 1;
  }

  // PAN-7335: the reviewer may have finished before the verification of its commit was decided. See `done.ts`.
  if (caller.kind === 'agent') {
    const { admitVerdict, claimHeldVerdict } = await import('../../../lib/cloister/early-review-admission.js');
    if (admitVerdict(issueId, runId) === 'hold') {
      const { holdReviewVerdict } = await import('../../../lib/cloister/held-review-verdict.js');
      const held = holdReviewVerdict(workspacePath, issueId, { status, runId, notes, callerId: caller.id });
      if (admitVerdict(issueId, runId) === 'hold' || !claimHeldVerdict(issueId, held.at)) {
        console.log(chalk.green(`Verdict saved (${status}). Overdeck records it when verification of this commit passes; a commit that fails gets no verdict. You are done: do not wait and do not run this again.`));
        return 0;
      }
    }
  }

  const verdict = status === 'passed' ? 'APPROVED' : 'CHANGES_REQUESTED';
  const recorded = await recordVerdictThroughRoute(issueId, runId, verdict);
  if ('unproven' in recorded) {
    console.error(chalk.red(`The review verdict does not count: ${recorded.unproven}.`));
    console.error(chalk.dim(`Run this command again. If it says the same, a new review is needed: pan review request ${issueId}`));
    return 1;
  }
  const head = 'anchor' in recorded ? recorded.anchor : undefined;
  appendPipelineEntry(workspacePath, {
    type: 'review.verdict',
    issueId,
    source: 'pan-specialists-done',
    data: {
      verdict,
      subRole: role,
      ...(runId ? { runId, reviewedRunId: runId } : {}),
      ...(head ? { headSha: head } : {}),
      ...(notes ? { summary: notes.slice(0, 500) } : {}),
    },
  });
  if (status === 'passed') {
    console.log(chalk.green(`✓ review passed: recorded for commit ${head?.slice(0, 8)}`));
    return 0;
  }
  console.log(chalk.yellow(`✗ review ${status}: recorded for ${issueId}`));

  // Advisory from here on: the verdict is on record, so the command succeeds.
  try {
    const { deliverReviewVerdictFeedback } = await import('../../../lib/cloister/review-verdict-feedback.js');
    await input.withDeadline(deliverReviewVerdictFeedback({ issueId, verdict: status, workspacePath, notes, ...(runId ? { runId } : {}) }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const { reportUndeliveredFeedback } = await import('../../../lib/cloister/undelivered-feedback.js');
    await reportUndeliveredFeedback(workspacePath, {
      issueId,
      kind: 'review',
      reason: `Review feedback delivery did not finish: ${message}. The report is in ${workspacePath}/.pan/review`,
      source: 'pan-specialists-done',
      ...(runId ? { details: { runId } } : {}),
    });
    console.warn(chalk.yellow(`Could not deliver review feedback: ${message}`));
  }
  return 0;
}

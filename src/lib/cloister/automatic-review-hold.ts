/**
 * PAN-7298: while a review loop does not converge, Overdeck starts no further
 * round by itself. The author's own `pan review request` or `pan done` still
 * does, and so do the operator's doors (the dashboard, unpause, a push).
 *
 * Nothing is stored: the last verdict in the pipeline journal and the review
 * reports say whether the loop stands still, and a request by a person or the
 * author since the reviewed commit was verified ends the hold. That request can
 * be older than the verdict, when the author asked for the next commit while the
 * reviewer was still reading this one.
 *
 * `verification-adoption` is not held: it finishes a request that was accepted
 * before a restart.
 */
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import type { RequestReviewSource } from './request-review-pipeline.js';
import { assessReviewConvergence } from './review-rounds.js';

const AUTOMATIC_SOURCES: ReadonlySet<string> = new Set<RequestReviewSource>(['webhook', 'deacon-lite', 'conflict-repair', 'merge-train', 'stale-approval']);

const headOf = (entry: PipelineJournalEntry): string => {
  const head = entry.data?.['head'] ?? entry.data?.['headSha'];
  return typeof head === 'string' ? head.slice(0, 8) : '';
};

/** Why Overdeck must not start this round by itself, or null. */
export function automaticReviewHold(issueId: string, workspacePath: string, source: RequestReviewSource | undefined): string | null {
  if (!source || !AUTOMATIC_SOURCES.has(source)) return null;
  const entries = readPipelineJournal(workspacePath);
  const verdictAt = entries.findLastIndex((entry) => entry.type === 'review.verdict');
  const verdict = entries[verdictAt];
  if (!verdict || verdict.data?.['verdict'] === 'APPROVED') return null;

  const head = headOf(verdict);
  const verifiedAt = head ? entries.slice(0, verdictAt).findLastIndex((entry) => entry.type === 'verification.passed' && headOf(entry) === head) : -1;
  const asked = entries.slice((verifiedAt === -1 ? verdictAt : verifiedAt) + 1)
    .some((entry) => entry.type === 'review.requested' && !AUTOMATIC_SOURCES.has(entry.source ?? ''));
  if (asked) return null;

  const runId = verdict.data?.['runId'];
  const { repeated } = assessReviewConvergence(workspacePath, issueId, typeof runId === 'string' ? runId : undefined);
  if (repeated.length === 0) return null;
  return `The review of ${issueId.toUpperCase()} found the same blocker again (${repeated[0]!.heading}), so Overdeck starts no further round by itself. \`pan review request ${issueId.toUpperCase()}\` starts one.`;
}

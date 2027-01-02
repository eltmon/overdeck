/**
 * PAN-7298: while a review loop does not converge, Overdeck starts no further
 * round by itself. The author's own `pan review request` or `pan done` still
 * does, and so do unpause, the operator's push and a review started from the
 * dashboard. Restarting a reviewer goes around this door and does not end the hold.
 *
 * The journal entry of the last verdict's delivery names the blockers that came
 * back (`repeatedBlockers`). A request by a person or the author since the
 * reviewed commit was verified ends the hold. That request can
 * be older than the verdict, when the author asked for the next commit while the
 * reviewer was still reading this one.
 *
 * `verification-adoption` is not held: it finishes a request that was accepted
 * before a restart. It does not end the hold either.
 */
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import type { RequestReviewSource } from './request-review-pipeline.js';

/** Whose request ends the hold. Named one by one: a request that only finishes an accepted one says nothing new. */
const ASKED_FOR: ReadonlySet<string> = new Set<RequestReviewSource>(['pan-review-request', 'pan-done', 'remote-reap', 'api', 'pan-unpause', 'operator-push']);
const AUTOMATIC_SOURCES: ReadonlySet<string> = new Set<RequestReviewSource>(['webhook', 'deacon-lite', 'conflict-repair', 'merge-train', 'stale-approval']);

const isReviewFeedback = (entry: PipelineJournalEntry): boolean =>
  (entry.type === 'feedback.delivered' || entry.type === 'feedback.undelivered' || entry.type === 'feedback.waiting')
  && entry.data?.['kind'] === 'review';

/** The headings of the blockers that came back, from the entry of a verdict's delivery. */
export function repeatedBlockersOf(entry: PipelineJournalEntry | undefined): string[] {
  const repeated = entry?.data?.['repeatedBlockers'];
  return Array.isArray(repeated) ? repeated.filter((heading): heading is string => typeof heading === 'string') : [];
}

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
    .some((entry) => entry.type === 'review.requested' && ASKED_FOR.has(entry.source ?? ''));
  if (asked) return null;

  const heading = repeatedBlockersOf(entries.slice(verdictAt + 1).findLast((entry) => isReviewFeedback(entry)))[0];
  if (heading === undefined) return null;
  return `The review of ${issueId.toUpperCase()} found the same blocker again (${heading}), so Overdeck starts no further round by itself. \`pan review request ${issueId.toUpperCase()}\` starts one.`;
}

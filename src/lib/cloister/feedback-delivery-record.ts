/**
 * Durable "this verdict's feedback already reached the work agent" (#4035).
 *
 * Review and UAT failures are relayed from `pan admin specialists done`, a
 * fresh CLI process per verdict. The keyed delivery tiers (PTY supervisor,
 * tmux user options) remember a key across processes, but a Herdr-prompted
 * agent is reached before that cascade and Herdr remembers message ids only
 * for its own process. So the relay asks the per-issue pipeline journal
 * instead, before resolving a target and before any backend prompt:
 *
 *   - After a fresh delivery the relay appends `feedback.delivered` with the
 *     delivery key. A later relay with the same key skips delivery on every
 *     backend. The entry records that the delivery happened; it says nothing
 *     about PR state, which stays with the PR.
 *   - The key names the verdict episode, not just the head: it folds in how
 *     many passing verdicts of that kind the journal holds. Two failures on
 *     one head with no pass between share a key (delivered once); a pass
 *     between them changes the key, so fail, pass, fail on one head delivers
 *     twice, and the keyed tmux/supervisor stores see a new key too.
 *   - With no passing verdict journaled the key is exactly the pre-#4035 key,
 *     so a first delivery is unchanged.
 *
 * A missing or unreadable journal reads as "not delivered": delivery wins
 * over deduplication.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

import {
  appendPipelineEntry,
  readPipelineJournal,
  type PipelineJournalEntry,
} from './pipeline-journal.js';

/**
 * PAN-4773: `coderabbit` findings are keyed per review and have no passing verdict. PAN-7274: `ci`
 * and `verification` are journaled only when they did not arrive at once: a direct delivery of
 * them writes nothing.
 */
export type VerdictFeedbackKind = 'review' | 'uat' | 'coderabbit' | 'ci' | 'verification' | 'conflict';

/** How the reason of a review started that PAN-3151 held back. Journals from before PAN-7298 still have it. */
export const REVIEW_NOT_CONVERGING_PREFIX = 'Review loop not converging';

function isPassingVerdict(entry: PipelineJournalEntry, kind: VerdictFeedbackKind): boolean {
  if (kind === 'review') return entry.type === 'review.verdict' && entry.data?.verdict === 'APPROVED';
  if (kind === 'uat') return entry.type === 'uat.verdict' && entry.data?.status === 'passed';
  return false;
}

/** How many passing verdicts of this kind the issue's journal holds. */
export function passingVerdictCount(workspacePath: string | undefined, kind: VerdictFeedbackKind): number {
  if (!workspacePath) return 0;
  return readPipelineJournal(workspacePath).filter((entry) => isPassingVerdict(entry, kind)).length;
}

/**
 * The verdict identity a delivery key is hashed from: the head (or review
 * run), plus the pass episode once a pass has been journaled.
 */
export function verdictEpisodeIdentity(identity: string, passCount: number): string {
  return passCount > 0 ? `${identity}|after-pass:${passCount}` : identity;
}

/** The key a review verdict's feedback is delivered under; `identity` is `run:<runId>`, or the head without one. */
export function reviewFeedbackKey(issueId: string, identity: string): string {
  return `review-feedback:${issueId.toLowerCase()}:${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

/**
 * The key of the verdict a review run just gave (PAN-7298). A run id names the commit, so a second review
 * of the same commit, which an author asks for who disagrees, has the id of the first one. Its verdict is
 * another one: each time the commit was verified and judged again after a delivery, the key changes.
 */
export function reviewRunFeedbackKey(workspacePath: string | undefined, issueId: string, runId: string): string {
  const first = reviewFeedbackKey(issueId, `run:${runId}`);
  const entries = workspacePath ? readPipelineJournal(workspacePath) : [];
  const deliveredAt = entries.findIndex((entry) => entry.type === 'feedback.delivered' && entry.data?.['dedupKey'] === first);
  if (deliveredAt === -1) return first;
  // Only passes before the run's newest verdict count, so a retry of an old one keeps its key.
  const verdictAt = entries.findLastIndex((entry) => entry.type === 'review.verdict' && entry.data?.['runId'] === runId);
  const suffix = /-review-([0-9a-f]{8})$/.exec(runId)?.[1];
  const isPass = (entry: PipelineJournalEntry) => entry.type === 'verification.passed';
  const ofThisCommit = (entry: PipelineJournalEntry) => isPass(entry) && suffix !== undefined
    && typeof entry.data?.['head'] === 'string' && entry.data['head'].startsWith(suffix);
  // With several repositories the run id holds a digest of all heads, which no verification names.
  const again = entries.slice(deliveredAt + 1, verdictAt + 1).filter(entries.some(ofThisCommit) ? ofThisCommit : isPass).length;
  return again === 0 ? first : reviewFeedbackKey(issueId, `run:${runId}|again:${again}`);
}

/** True when the journal already records a delivery under this key. */
export function feedbackAlreadyDelivered(workspacePath: string | undefined, dedupKey: string): boolean {
  if (!workspacePath) return false;
  return readPipelineJournal(workspacePath).some(
    (entry) => entry.type === 'feedback.delivered' && entry.data?.dedupKey === dedupKey,
  );
}

/** Record, at the moment it happened, that verdict feedback reached an agent. */
export function recordFeedbackDelivered(
  workspacePath: string | undefined,
  entry: {
    issueId: string; kind: VerdictFeedbackKind; dedupKey: string; agentId: string; source: string;
    /** PAN-5218: what a post-merge follow-up needs (the CodeRabbit relay's PR, review and threads). */
    details?: Record<string, unknown>;
  },
): void {
  if (!workspacePath) return;
  appendPipelineEntry(workspacePath, {
    type: 'feedback.delivered',
    issueId: entry.issueId,
    source: entry.source,
    data: { kind: entry.kind, dedupKey: entry.dedupKey, agentId: entry.agentId, ...entry.details },
  });
}

/**
 * PAN-5218: record that feedback reached no agent, so a post-merge follow-up
 * can still be filed for it. PAN-7274: the entry is also what raises Needs-you
 * (undelivered-feedback-patrol.ts). PAN-6190: the
 * review relay records it too, so a verdict the work agent never heard about
 * shows on the Flywheel board; a relay with no delivery key omits `dedupKey`.
 */
export function recordFeedbackUndelivered(
  workspacePath: string | undefined,
  entry: {
    issueId: string; kind: VerdictFeedbackKind; dedupKey?: string; reason: string; source: string;
    details?: Record<string, unknown>;
  },
): void {
  if (!workspacePath) return;
  appendPipelineEntry(workspacePath, {
    type: 'feedback.undelivered',
    issueId: entry.issueId,
    source: entry.source,
    data: {
      kind: entry.kind,
      ...(entry.dedupKey ? { dedupKey: entry.dedupKey } : {}),
      reason: entry.reason,
      ...entry.details,
    },
  });
}

/**
 * PAN-8472: record feedback that waits until memory is free to start an agent.
 * The entry holds the message; `waiting-feedback.ts` delivers it later. False
 * when the issue has no workspace, so no journal: the caller then reports the
 * feedback as undelivered.
 */
export function recordFeedbackWaiting(
  workspacePath: string | undefined,
  entry: {
    issueId: string; kind: VerdictFeedbackKind; dedupKey?: string; message: string; reason: string; source: string;
    details?: Record<string, unknown>;
  },
): boolean {
  if (!workspacePath || !existsSync(workspacePath)) return false;
  const dedupKey = entry.dedupKey
    ?? `${entry.kind}:${entry.issueId.toLowerCase()}:${createHash('sha256').update(entry.message).digest('hex').slice(0, 16)}`;
  appendPipelineEntry(workspacePath, {
    type: 'feedback.waiting',
    issueId: entry.issueId,
    source: entry.source,
    data: { kind: entry.kind, dedupKey, message: entry.message, reason: entry.reason, ...entry.details },
  });
  console.log(`[waiting-feedback] ${entry.issueId}: ${entry.kind} feedback waits: ${entry.reason}`);
  return true;
}

/**
 * Record that a relay skipped re-delivering an already-delivered verdict, and
 * return how many times this key has been skipped since its last delivery
 * (this skip included). The review and UAT relays' loop detectors read this count, so
 * it holds across `pan admin specialists done` processes. Returns undefined
 * when there is no workspace to journal to (the caller counts in memory).
 */
export function recordFeedbackSkipped(
  workspacePath: string | undefined,
  entry: { issueId: string; kind: VerdictFeedbackKind; dedupKey: string; source: string },
): number | undefined {
  if (!workspacePath || !existsSync(workspacePath)) return undefined;
  appendPipelineEntry(workspacePath, {
    type: 'feedback.skipped',
    issueId: entry.issueId,
    source: entry.source,
    data: { kind: entry.kind, dedupKey: entry.dedupKey },
  });
  let skipped = 0;
  for (const journaled of readPipelineJournal(workspacePath)) {
    if (journaled.data?.dedupKey !== entry.dedupKey) continue;
    if (journaled.type === 'feedback.delivered') skipped = 0;
    else if (journaled.type === 'feedback.skipped') skipped += 1;
  }
  // An unwritable journal still counts this skip.
  return Math.max(skipped, 1);
}

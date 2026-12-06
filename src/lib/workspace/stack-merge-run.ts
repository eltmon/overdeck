/**
 * PAN-5834 FR-2: whether an issue is in the middle of a merge run.
 *
 * An issue counts as merging when it holds its project's merge slot
 * (`getAllActiveQueues()` current), when its pipeline journal's newest
 * `merge.attempted` has no later `merge.completed`/`merge.failed` and is
 * younger than `MERGE_ATTEMPT_OPEN_MAX_MS`, or when its journal cannot be
 * read at all (deny by default, NFR-1).
 *
 * D2: the ceiling exists because several merge exits never journal a
 * closing entry (a deferred post-rebase verification, the retryable
 * missing-workspace exit, a dropped queue head, a crash plus boot reset, a
 * failed UAT batch promote, a strike merge journaled into the strike
 * worktree). Without it, any of those would hold a stack forever. Two hours
 * exceeds the 30-minute rebase wait plus a slow gate run.
 */
import { getAllActiveQueues } from '../overdeck/merge-sync.js';
import type { PipelineJournalEntry } from '../cloister/pipeline-journal.js';

/** D2: an unclosed `merge.attempted` older than this no longer counts. */
export const MERGE_ATTEMPT_OPEN_MAX_MS = 2 * 60 * 60 * 1000;

/** The newest `merge.attempted` with no later `merge.completed`/`merge.failed`, younger than the ceiling; else null. */
export function openMergeAttempt(entries: readonly PipelineJournalEntry[], nowMs: number): PipelineJournalEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === 'merge.completed' || entry.type === 'merge.failed') return null;
    if (entry.type === 'merge.attempted') {
      const at = Date.parse(entry.at);
      return Number.isFinite(at) && nowMs - at < MERGE_ATTEMPT_OPEN_MAX_MS ? entry : null;
    }
  }
  return null;
}

/** FR-2: slot holder, open attempt, or an unreadable journal (null) all count as merging. */
export function issueMerging(input: {
  issueId: string;
  slotHolders: ReadonlySet<string>;
  journal: readonly PipelineJournalEntry[] | null;
  nowMs: number;
}): boolean {
  if (input.slotHolders.has(input.issueId.toUpperCase())) return true;
  if (input.journal === null) return true;
  return openMergeAttempt(input.journal, input.nowMs) !== null;
}

/** D3: upper-case ids holding a project merge slot, or null when the queue cannot be read (NFR-1). */
export function readMergeSlotHolders(): ReadonlySet<string> | null {
  try {
    return new Set(getAllActiveQueues().flatMap((queue) => (queue.current ? [queue.current.toUpperCase()] : [])));
  } catch {
    return null;
  }
}

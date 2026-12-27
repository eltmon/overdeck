/**
 * PAN-7580: a merge whose failure passes by itself is tried again.
 *
 * One wait is one `merge.retrying` entry, however often the merge is tried and
 * whether or not the server restarts in between: its `since` is the first
 * moment. The entry ends with the merge, with a refusal for another reason, or
 * with `settled: true` when what it waited for came and the merge now waits for
 * something else.
 */
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { openMergeRefusal, type PassingReason, refusalData, shortHead, waitingSince } from './merge-refusal.js';
import { appendPipelineEntry, readPipelineJournal } from './pipeline-journal.js';

/** The pause between two tries. */
export const MERGE_RETRY_MS = 5 * 60_000;

export interface MergeRetry {
  readonly passing: PassingReason;
  readonly reason: string;
  readonly head?: string | null | undefined;
  readonly prUrl?: string | null | undefined;
  /** `gate`: nothing was tried, because nobody could say whether it may merge. */
  readonly where: 'gate' | 'merge';
}

/** Issues known to have no open wait, so a gate that answers does not read a journal each time. */
const noWait = new Set<string>();
/** When the queue may try a merge again. In memory: after a restart it tries at once. */
const nextTry = new Map<string, number>();

export function noteMergeRetry(issueId: string, retry: MergeRetry, now = Date.now()): void {
  const key = issueId.toUpperCase();
  noWait.delete(key);
  if (retry.where === 'merge') nextTry.set(key, now + MERGE_RETRY_MS);
  const workspacePath = getIssueWorkspacePath(issueId);
  if (!workspacePath || waitingSince(readPipelineJournal(workspacePath), retry.passing, shortHead(retry.head)) !== null) return;
  appendPipelineEntry(workspacePath, {
    type: 'merge.retrying',
    issueId: key,
    source: retry.where === 'gate' ? 'merge-gate' : 'merge-button',
    data: { ...refusalData(retry.reason, { head: retry.head ?? null, prUrl: retry.prUrl ?? null }), passing: retry.passing, since: new Date(now).toISOString(), where: retry.where },
  });
}

/** What the merge waited for came. `gate`: only a wait for an answer of the gate ends; the merge itself may still fail as before. */
export function noteMergeSettled(issueId: string, by: 'gate' | 'any'): void {
  const key = issueId.toUpperCase();
  if (noWait.has(key)) return;
  const workspacePath = getIssueWorkspacePath(issueId);
  const open = workspacePath ? openMergeRefusal(readPipelineJournal(workspacePath)) : null;
  if (!open?.retried) {
    noWait.add(key);
    return;
  }
  if (by === 'gate' && open.retried !== 'gate') return;
  noWait.add(key);
  appendPipelineEntry(workspacePath!, { type: 'merge.retrying', issueId: key, source: 'merge-gate', data: { settled: true } });
}

/** Why the queue lets a merge wait although it is ready: its last try was too short ago. */
export function mergeRetryHold(issueId: string, now = Date.now()): string | null {
  const at = nextTry.get(issueId.toUpperCase());
  if (at === undefined || at <= now) return null;
  return `is tried again in ${Math.ceil((at - now) / 60_000)} min, because GitHub did not take the last try`;
}

/** A try starts now, or the merge is over. */
export function clearMergeRetryHold(issueId: string): void {
  nextTry.delete(issueId.toUpperCase());
}

/** Tests: a new process. */
export function resetMergeRetriesForTests(): void {
  noWait.clear();
  nextTry.clear();
}

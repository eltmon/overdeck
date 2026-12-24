/**
 * PAN-7335: a review verdict given before the verification of its commit was
 * decided. `pan admin specialists done review` saves it as a
 * `review.verdict-held` journal entry, so the reviewer is finished and waits for
 * nothing. When verification passes, the review door records it through the same
 * command under the original caller, so every guard runs then. When
 * verification fails, or the commit is replaced, it is not recorded.
 *
 * It is not `review.verdict-deferred` (PAN-4263): that one means the forge could
 * not be reached and is replayed on a timer.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { emitActivityEntry } from '../activity-logger.js';
import { capDeferredNotes, type DeferredReviewVerdict } from './deferred-verdict.js';
import { deferredVerdictReplayEnv } from './deferred-verdict-replay.js';
import { claimHeldVerdict } from './early-review-admission.js';
import { appendPipelineEntry, readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

const RECORD_TIMEOUT_MS = 5 * 60_000;

export function holdReviewVerdict(workspacePath: string, issueId: string, verdict: Omit<DeferredReviewVerdict, 'reason'>): PipelineJournalEntry {
  return appendPipelineEntry(workspacePath, {
    type: 'review.verdict-held',
    issueId,
    source: 'pan-specialists-done',
    data: { status: verdict.status, runId: verdict.runId ?? null, notes: verdict.notes ? capDeferredNotes(verdict.notes) : null, callerId: verdict.callerId },
  });
}

/** The newest held verdict of the run since it started, unless it was recorded or given up after that. */
export function pendingHeldVerdict(entries: readonly PipelineJournalEntry[], run: { runId: string; startedAt: string }): PipelineJournalEntry | null {
  const newest = entries.findLast((entry) => (entry.type === 'review.verdict-held' || entry.type === 'review.verdict' || entry.type === 'review.verdict-replay-gave-up') && entry.data?.['runId'] === run.runId);
  return newest?.type === 'review.verdict-held' && Date.parse(newest.at) >= Date.parse(run.startedAt) ? newest : null;
}

export interface RecordHeldVerdictDeps {
  run: (args: string[], env: NodeJS.ProcessEnv) => Promise<unknown>;
  needsYou: (issueId: string, message: string) => void;
}

const defaultDeps: RecordHeldVerdictDeps = {
  run: (args, env) => promisify(execFile)('pan', args, { env, timeout: RECORD_TIMEOUT_MS, encoding: 'utf-8' }),
  needsYou: (issueId, message) => { emitActivityEntry({ source: 'review', level: 'warn', audience: 'feed', needsYou: true, issueId, message }); },
};

/** Record the held verdict of the run. Never throws; a failure nobody retries is announced. */
export async function recordHeldVerdict(
  run: { issueId: string; workspacePath: string; runId: string; startedAt: string },
  overrides: Partial<RecordHeldVerdictDeps> = {},
): Promise<boolean> {
  const deps = { ...defaultDeps, ...overrides };
  const { issueId, workspacePath, runId } = run;
  const before = readPipelineJournal(workspacePath);
  const held = pendingHeldVerdict(before, run);
  if (!held || !claimHeldVerdict(issueId, held.at)) return false;
  const { status, notes, callerId } = held.data as { status: string; notes: string | null; callerId: string | null };
  let failure: unknown;
  try {
    await deps.run(
      ['admin', 'specialists', 'done', 'review', issueId, '--status', status, '--run-id', runId, ...(notes ? ['--notes', notes] : [])],
      deferredVerdictReplayEnv(callerId),
    );
  } catch (error) {
    failure = error;
  }
  // The command's own entries say what happened, whatever its exit code.
  const after = readPipelineJournal(workspacePath).slice(before.length);
  if (after.some((entry) => entry.type === 'review.verdict')) return true;
  // A forge failure was saved for deacon-lite, and a refusal was announced, by the command itself.
  if (after.some((entry) => entry.type === 'review.verdict-deferred' || entry.type === 'review.verdict-refused')) return false;
  const stderr = String((failure as { stderr?: unknown } | undefined)?.stderr ?? '').trim();
  const detail = (stderr || (failure instanceof Error ? failure.message : 'the command recorded nothing')).slice(-300);
  console.warn(`[held-review-verdict] ${issueId}: ${detail}`);
  appendPipelineEntry(workspacePath, { type: 'review.verdict-replay-gave-up', issueId, source: 'request-review', data: { runId, reason: 'failed' } });
  deps.needsYou(issueId, `${issueId}: verification passed, but the review verdict that waited for it (${status}) could not be recorded: ${detail}. Run pan review request ${issueId}.`);
  return false;
}

/**
 * PAN-5766: deacon-lite tells the operator about failed verifications.
 *
 * The verification runner fails a run inside the detached verification worker
 * (`OVERDECK_VERIFICATION_WORKER=1`), which has no activity store, so an
 * activity entry it emits is dropped. It journals `verification.failed`
 * instead, carrying what the announcement needs: `summary`, `stuck` (the pause
 * reason when the failure escalated) and `undelivered` (why the work agent
 * could not be told). This deacon-lite routine reads every workspace's journal
 * each tick and, for each recent runner failure:
 *
 * - announces it once ("Verification failed for X at <check>"), with the
 *   stuck reason ahead of the summary when it escalated;
 * - when feedback was not delivered, announces one needs-you entry. A stuck
 *   failure's feedback is never delivered (the pause holds the agent), so
 *   for a stuck failure the reason goes into the one entry instead.
 *
 * Every door that runs the gate (the review route, the request-review
 * pipeline, merge-verify) journals through the runner, so this is the one
 * announcer for all of them. A red CI test job (`via: 'ci'`) is skipped:
 * ci-failure-feedback runs in the dashboard and announces it itself.
 *
 * Entries are keyed by the journal entry (`issueId` + `at`) and sent with
 * `emitActivityEntryOnce`. The store's idempotency key is the durable record
 * of delivery: a repeated tick or a deacon restart never posts one twice, and
 * an entry the store did not take (or a frozen deacon never sent) is sent on
 * a later tick. Age is not taken as delivery: the window,
 * `FAILURE_ANNOUNCE_MAX_AGE_MS`, ends inside the store's 7-day key
 * retention, only so a key the store has pruned cannot post its failure
 * twice. Only entries with `summary` are read: older runner entries predate
 * this patrol, so a deploy does not flood the feed with them. Never throws.
 */
import { existsSync } from 'node:fs';

import { listWorkspaces } from '../workspaces/resolver.js';
import { withExternalReviewCheckouts } from '../workspace-manager/issue-members.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import { emitOnce } from './deferred-verification-patrol.js';
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

/**
 * A failure older than this is not announced (CodeRabbit 4747876257). Six
 * days: inside the event store's 7-day idempotency-key retention, so an
 * announced failure is still recognised as a duplicate, while a frozen deacon
 * or a store that refused the entry for hours still delivers it late.
 */
export const FAILURE_ANNOUNCE_MAX_AGE_MS = 6 * 24 * 60 * 60_000;

function dataString(entry: PipelineJournalEntry, key: string): string | undefined {
  const value = entry.data?.[key];
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * A runner failure this patrol announces: written since PAN-5766 (it has
 * `summary`), and not a CI test job's, which announces itself.
 */
export function isAnnouncedRunnerFailure(entry: PipelineJournalEntry): boolean {
  return entry.type === 'verification.failed' && entry.data?.['via'] !== 'ci' && dataString(entry, 'summary') !== undefined;
}

async function announceFailure(issueId: string, entry: PipelineJournalEntry): Promise<string[]> {
  const actions: string[] = [];
  const check = dataString(entry, 'failedCheck') ?? 'a gate';
  const summary = dataString(entry, 'summary');
  const stuck = dataString(entry, 'stuck');
  const undelivered = dataString(entry, 'undelivered');
  const details = [stuck, stuck ? undelivered : undefined, summary].filter(Boolean).join('\n\n');
  const posted = await emitOnce(`verification-failed:${issueId}:${entry.at}`, {
    level: 'warn',
    audience: 'timeline',
    message: `Verification failed for ${issueId} at ${check}`,
    issueId,
    ...(details ? { details } : {}),
  });
  if (posted) actions.push(`surfaceVerificationFailures: announced ${issueId}'s failure at ${check}${stuck ? ' (stuck)' : ''}`);

  if (undelivered && !stuck) {
    const told = await emitOnce(`verification-feedback-undelivered:${issueId}:${entry.at}`, {
      level: 'warn',
      audience: 'feed',
      needsYou: true,
      message: `${issueId} needs you: ${undelivered}`,
      issueId,
      details: JSON.stringify({ specialist: 'verification-gate', failedCheck: check }),
    });
    if (told) actions.push(`surfaceVerificationFailures: told the operator that ${issueId}'s verification feedback was not delivered`);
  }
  return actions;
}

export async function surfaceVerificationFailures(now = Date.now(), tick?: DeaconTickContext): Promise<string[]> {
  let workspaces: ReturnType<typeof listWorkspaces>;
  try {
    workspaces = tick?.getWorkspaces() ?? listWorkspaces();
  } catch (err) {
    console.error('[deacon-lite] Could not list workspaces for verification-failure surfacing:', err);
    return [];
  }
  const actions: string[] = [];
  for (const workspace of withExternalReviewCheckouts(workspaces)) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;
    try {
      for (const entry of readPipelineJournal(workspace.path)) {
        if (!isAnnouncedRunnerFailure(entry)) continue;
        const at = Date.parse(entry.at);
        if (!Number.isFinite(at) || now - at > FAILURE_ANNOUNCE_MAX_AGE_MS) continue;
        actions.push(...await announceFailure(issueId, entry));
      }
    } catch (err) {
      console.warn(`[deacon-lite] Could not surface the verification failures for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return actions;
}

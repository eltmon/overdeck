/**
 * PAN-5762: deacon-lite tells the operator about deferred verifications.
 *
 * The verification runner journals `verification.deferred` from the detached
 * verification worker, which has no activity store, so it announces nothing.
 * This deacon-lite routine reads every workspace's journal each tick and, for
 * the deferral that still holds an issue (`openVerificationDeferral`):
 *
 * - announces it once as an activity entry (only while it is recent, so a
 *   restart does not replay old deferrals into the feed);
 * - at the cap (`VERIFICATION_DEFERRAL_CAP` review-door deferrals in a row at
 *   one PR head) journals `verification.deferral-escalated`, once per
 *   deferral: a 4th deferral at the same head after a manual re-request is a
 *   new deferral and escalates again;
 * - for every escalation (the cap, or a retry the review route kept refusing,
 *   see `escalateVerificationDeferral` in recoverStalledReviews) emits one
 *   needs-you activity entry.
 *
 * The journal entry is the durable fact: derived attention, the Flywheel board
 * and phone push read it. Activity entries are keyed by the deferral's
 * timestamp (and, for a needs-you, the escalation cause) and sent with
 * `emitActivityEntryOnce`, so a deacon restart or a repeated tick never posts
 * one twice. Never throws.
 */
import { existsSync } from 'node:fs';

import type { ActivityAudience } from '@overdeck/contracts';
import { emitActivityEntryOnce } from '../activity-logger.js';
import { listOurWorkspaces } from '../workspaces/ours.js';
import { withExternalReviewCheckouts } from '../workspace-manager/issue-members.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import {
  openVerificationDeferral,
  VERIFICATION_DEFERRAL_CAP,
  verificationDeferralNeedsEscalation,
  verificationDeferralNeedsYouReason,
  wipeVolumesHint,
  type OpenVerificationDeferral,
  type VerificationDeferralEscalationCause,
} from './deferred-verification.js';
import { appendPipelineEntry, readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { isVerificationWorkerActive, readVerificationWorkerState, type WorkerState } from './verification-worker-supervisor.js';

/** A deferral older than this is not announced: it predates this deacon, or was announced already. */
export const DEFERRAL_ANNOUNCE_MAX_AGE_MS = 60 * 60_000;

/** Activity ids the store already holds. Saves a round trip per tick; the id is the real dedupe. */
const settledActivityIds = new Set<string>();

/** Test seam. */
export function __resetDeferralPatrolForTests(): void {
  settledActivityIds.clear();
}

function dataString(entry: PipelineJournalEntry, key: string): string | undefined {
  const value = entry.data?.[key];
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * Emit once per id. True when this call put the entry on the feed. Shared by
 * the failure patrol (verification-failure-patrol.ts, PAN-5766).
 */
export async function emitOnce(id: string, options: EmitOnceOptions): Promise<boolean> {
  return await emitOnceOutcome(id, options) === 'posted';
}

type EmitOnceOptions = { level: 'info' | 'warn'; audience: ActivityAudience; needsYou?: boolean; message: string; issueId: string; details?: string };

/** `emitOnce` for a caller that must tell an entry that is there already from one that could not be posted. */
export async function emitOnceOutcome(id: string, options: EmitOnceOptions): Promise<'posted' | 'duplicate' | 'failed'> {
  if (settledActivityIds.has(id)) return 'duplicate';
  const outcome = await emitActivityEntryOnce({ id, source: 'cloister', ...options });
  if (outcome === 'failed') return 'failed';
  // 'unconfirmed' was handed off; sending it again could post it twice.
  settledActivityIds.add(id);
  return outcome === 'duplicate' ? 'duplicate' : 'posted';
}

/**
 * Journal `verification.deferral-escalated` for the open deferral. The entry
 * becomes the journal's tail, so deacon-lite's retry check stops there too.
 */
export function escalateVerificationDeferral(
  workspacePath: string,
  issueId: string,
  open: OpenVerificationDeferral,
  cause: VerificationDeferralEscalationCause,
  refusal?: string,
): PipelineJournalEntry {
  const { deferral } = open;
  const head = dataString(deferral, 'head');
  const failedCheck = dataString(deferral, 'failedCheck');
  const reason = dataString(deferral, 'reason');
  const stackRebuild = dataString(deferral, 'stackRebuild');
  return appendPipelineEntry(workspacePath, {
    type: 'verification.deferral-escalated',
    issueId: issueId.toUpperCase(),
    source: 'deacon-lite',
    data: {
      cause,
      deferrals: open.count,
      deferredAt: deferral.at,
      ...(failedCheck ? { failedCheck } : {}),
      ...(reason ? { reason } : {}),
      ...(head ? { head } : {}),
      ...(stackRebuild ? { stackRebuild } : {}),
      ...(refusal ? { refusal } : {}),
    },
  });
}

/** PAN-5950: what the run that deferred did to the stack; entries before PAN-5950 always rebuilt. */
function stackRebuildSentence(stackRebuild: string | undefined): string {
  if (stackRebuild === 'rebuilding') return 'The stack was broken, so it is being rebuilt (its volumes are kept).';
  if (stackRebuild === 'not-needed') return 'The workspace stack was not rebuilt.';
  return 'The workspace stack was rebuilt.';
}

function deferralDetails(issueId: string, open: OpenVerificationDeferral): string {
  const reason = dataString(open.deferral, 'reason') ?? 'its container was not running';
  const stackRebuild = dataString(open.deferral, 'stackRebuild');
  const next = open.mergeDoor
    ? 'The merge stops here.'
    : open.count < VERIFICATION_DEFERRAL_CAP
      ? `The review is re-requested automatically (deferral ${open.count}/${VERIFICATION_DEFERRAL_CAP} at this head).`
      : `Deferral ${open.count} at this head, so it is not retried again: the stack needs you.`
        + (stackRebuild === 'rebuilding' ? ` ${wipeVolumesHint(issueId)}` : '');
  return `${reason}. ${stackRebuildSentence(stackRebuild)} ${next}`;
}

async function surfaceOne(issueId: string, workspacePath: string, now: number): Promise<string[]> {
  const actions: string[] = [];
  const open = openVerificationDeferral(readPipelineJournal(workspacePath));
  if (!open) return actions;
  const { deferral } = open;

  const deferredAtMs = Date.parse(deferral.at);
  if (Number.isFinite(deferredAtMs) && now - deferredAtMs <= DEFERRAL_ANNOUNCE_MAX_AGE_MS) {
    const check = dataString(deferral, 'failedCheck') ?? 'a gate';
    await emitOnce(`verification-deferred:${issueId}:${deferral.at}`, {
      level: 'warn',
      audience: 'timeline',
      message: `Verification deferred for ${issueId}: ${check} could not run`,
      issueId,
      details: deferralDetails(issueId, open),
    });
  }

  // A verification run may have started or deferred during the await above:
  // decide on the journal as it is now, and only for the same deferral.
  const current = openVerificationDeferral(readPipelineJournal(workspacePath));
  if (!current || current.deferral.at !== deferral.at) return actions;
  let escalation = current.escalation;
  if (verificationDeferralNeedsEscalation(current)) {
    escalation = escalateVerificationDeferral(workspacePath, issueId, current, 'cap');
    actions.push(`surfaceVerificationDeferrals: ${issueId} reached ${current.count} deferrals at one head — escalated to the operator`);
  }
  if (escalation) {
    // Keyed on the deferral and the cause, never the escalation's own stamp:
    // a journal write that failed would stamp a new one every tick.
    const cause = String(escalation.data?.['cause'] ?? 'cap');
    const posted = await emitOnce(`verification-deferral-escalated:${issueId}:${deferral.at}:${cause}`, {
      level: 'warn',
      audience: 'feed',
      needsYou: true,
      message: `${issueId} needs you: ${verificationDeferralNeedsYouReason(issueId, escalation)}`,
      issueId,
      details: JSON.stringify(escalation.data ?? {}),
    });
    if (posted) actions.push(`surfaceVerificationDeferrals: told the operator that ${issueId} needs them (${cause})`);
  }
  return actions;
}

export async function surfaceVerificationDeferrals(now = Date.now(), tick?: DeaconTickContext): Promise<string[]> {
  let workspaces: ReturnType<typeof listOurWorkspaces>;
  try {
    workspaces = tick?.getWorkspaces() ?? listOurWorkspaces();
  } catch (err) {
    console.error('[deacon-lite] Could not list workspaces for deferred-verification surfacing:', err);
    return [];
  }
  const actions: string[] = [];
  for (const workspace of withExternalReviewCheckouts(workspaces)) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;
    try {
      actions.push(...await surfaceOne(issueId, workspace.path, now));
    } catch (err) {
      console.warn(`[deacon-lite] Could not surface the deferred verification for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return actions;
}

/**
 * PAN-5766: how long the run that deferred may keep rebuilding the stack
 * before deacon-lite counts it as a refused retry.
 */
export const DEFERRED_REBUILD_GRACE_MS = 60 * 60_000;

export type InFlightDeferredRun =
  /** The run that deferred is still rebuilding the stack, within the grace: wait for it. */
  | { kind: 'rebuilding'; reason: string }
  /** The run that deferred is past the grace, or a newer run has not started: a refused retry. */
  | { kind: 'rebuild-overdue' | 'not-started'; reason: string };

/**
 * PAN-5766: the review route says a verification run is already in flight
 * while the deferral is still the open entry. If that run started before the
 * deferral, it is the run that deferred, still rebuilding the stack: it
 * started, so it must not be reported as one that never did. Otherwise a run
 * has been accepted but has journaled no start. Only a live worker with no
 * result counts: the state file outlives the worker.
 */
function readActiveWorkerState(issueId: string): WorkerState | null {
  return isVerificationWorkerActive(issueId) ? readVerificationWorkerState(issueId) : null;
}

export function classifyInFlightDeferredRun(
  issueId: string,
  workspacePath: string,
  now: number,
  readWorkerState: (issueId: string) => WorkerState | null = readActiveWorkerState,
): InFlightDeferredRun {
  const open = openVerificationDeferral(readPipelineJournal(workspacePath));
  const worker = readWorkerState(issueId);
  const deferredAt = open ? Date.parse(open.deferral.at) : Number.NaN;
  const startedAt = worker ? Date.parse(worker.startedAt) : Number.NaN;
  if (Number.isFinite(deferredAt) && Number.isFinite(startedAt) && startedAt <= deferredAt) {
    const minutes = Math.max(0, Math.round((now - deferredAt) / 60_000));
    return now - deferredAt < DEFERRED_REBUILD_GRACE_MS
      ? { kind: 'rebuilding', reason: `the run that deferred is still rebuilding the stack (${minutes} min since the deferral)` }
      : { kind: 'rebuild-overdue', reason: `the run that deferred has been rebuilding the stack for ${minutes} minutes` };
  }
  return {
    kind: 'not-started',
    reason: worker?.phase === 'queued'
      ? 'a newer verification run is queued for CPU admission and has not started'
      : 'verification is reported running, but no run has started since the deferral',
  };
}

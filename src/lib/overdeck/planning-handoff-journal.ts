/**
 * The pipeline-journal side of the planning auto-start hand-off, split out of
 * `planning-promotion.ts` (PAN-5498). complete-planning journals the request
 * before it sends the spawn, then a deferral, a start or a plain failure.
 * deacon-lite (`cloister/deferred-handoff.ts`) retries whatever is left pending.
 */
import { existsSync } from 'node:fs';

import { emitActivityEntry } from '../activity-logger.js';
import { recordHandoffDeferred, recordHandoffRequested, type DeferredHandoffReason } from '../cloister/deferred-handoff.js';
import { appendPipelineEntry, readPipelineJournal } from '../cloister/pipeline-journal.js';
import { isDeaconGloballyPaused } from './control-settings.js';

export interface CompletePlanningAutoSpawnResult {
  workAgentSpawned: boolean;
  workAgentQueued?: boolean;
  workAgentSession?: string;
  workAgentError?: string;
  /**
   * PAN-6320: the start gate refused it (`canStartFresh` false, the 409
   * carries `lifecycle`). `already-running`: the work agent's record says
   * starting or running, so the start exists and nothing failed.
   * `start-blocked`: anything else; deferred when a live pane caused it.
   * PAN-6516 `approval-required`: the plan's workflow needs an operator to
   * start the work; the hand-off stands down and nothing failed.
   */
  workAgentSkipReason?: 'stack-unhealthy' | 'guardrails' | 'paused' | 'troubled' | 'unauthorized' | 'already-running' | 'start-blocked' | 'spawn-failed' | 'approval-required';
  /**
   * PAN-4155: a spawn guardrail refused the start (the response carried a
   * guardrail decision). Deacon-lite retries it later, so the hand-off is
   * deferred, not failed. PAN-6320: so is a start-gate refusal for a live
   * pane with no running record. Other 409s (a saved session, dirty tree)
   * stay failures.
   */
  workAgentDeferred?: boolean;
  workAgentHttpStatus?: number;
  /** PAN-4399: stamped before the `/api/agents` POST, since `pan start` writes its own `startedAt` before the route answers. */
  workAgentRequestedAt?: string;
}

/**
 * PAN-5498: journal `handoff.requested` before the spawn POST. If the
 * dashboard dies while the request runs (a slow stack rebuild, then a
 * restart), it stays the last handoff entry and deacon-lite resumes the start.
 * Returns whether the entry reached disk: the journal append swallows write
 * errors, so it is read back. Never throws.
 */
export function journalHandoffRequest(workspacePath: string | null | undefined, issueId: string): boolean {
  if (!workspacePath || !existsSync(workspacePath)) return false;
  try {
    const entry = recordHandoffRequested({ workspacePath, issueId });
    const persisted = readPipelineJournal(workspacePath).some((e) => e.type === entry.type && e.at === entry.at);
    if (!persisted) {
      console.warn(`[complete-planning] The ${issueId} hand-off request did not reach the pipeline journal; a restart before the start answers will not be resumed.`);
    }
    return persisted;
  } catch (error) {
    console.warn(`[complete-planning] Could not journal the ${issueId} hand-off request: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * PAN-5498: close a journaled request that failed in a way no wait fixes, so
 * deacon-lite does not retry it. Only guardrail and stack refusals are retried.
 */
export function journalHandoffFailed(workspacePath: string, issueId: string, result: CompletePlanningAutoSpawnResult): void {
  // Same skip reason and error text as recordPlanningAutoHandoffFailure.
  const skipReason = result.workAgentSkipReason ?? 'spawn-failed';
  const error = result.workAgentError ?? `Work agent startup failed: ${skipReason}`;
  appendPipelineEntry(workspacePath, {
    type: 'handoff.abandoned',
    issueId: issueId.toUpperCase(),
    source: 'complete-planning',
    data: { outcome: 'failed', skipReason, error },
  });
}

/**
 * PAN-6320: the start gate refused because the work agent's record says it
 * is starting or running — someone (the operator, the Flywheel) started it
 * first. Close the journaled request as stood down, the outcome deacon-lite
 * writes for `already-running`: no retry, no `planning.failed`, and the
 * work-start read shows no stall. PAN-6516: a workflow approval hold
 * (`approval-required`) stands down the same way, with its own reason.
 */
export function journalHandoffStoodDown(workspacePath: string, issueId: string, result: CompletePlanningAutoSpawnResult): void {
  const reason = result.workAgentSkipReason === 'approval-required'
    ? `operator approval required: ${result.workAgentError ?? 'the plan\'s workflow needs an operator to start work'}`
    : `a work agent is already running: ${result.workAgentError ?? 'the start gate refused a second start'}`;
  appendPipelineEntry(workspacePath, {
    type: 'handoff.abandoned',
    issueId: issueId.toUpperCase(),
    source: 'complete-planning',
    data: { outcome: 'stood-down', reason },
  });
}

/** The words for what deferred a hand-off, in the finalize response ("deferred by …"). */
export function deferredHandoffCause(skipReason: CompletePlanningAutoSpawnResult['workAgentSkipReason']): string {
  if (skipReason === 'stack-unhealthy') return 'the workspace docker stack being unhealthy';
  if (skipReason === 'start-blocked') return 'a live pane for the work agent';
  return 'spawn guardrails';
}

/** Default `readDeaconPaused`: the retry hold is advisory, so an unreadable pause flag reads as unpaused. */
function defaultReadDeaconPaused(): boolean {
  try {
    return isDeaconGloballyPaused();
  } catch {
    return false;
  }
}

/**
 * PAN-4155: a guardrail or an unhealthy workspace Docker stack refused the
 * hand-off. Journal the deferral in the workspace so deacon-lite retries the
 * spawn with the same scoped acknowledgement (PAN-4710), and say so at warn
 * level. No
 * `planning.failed`: that is recorded only if the retries give up.
 *
 * PAN-4210: deacon-lite's retry only ever runs from `runDeaconLite()`, which
 * returns immediately while the Deacon is globally frozen — so a deferral
 * recorded during a freeze is journaled but silently never retried. Say so.
 */
export function recordPlanningAutoHandoffDeferred(options: {
  issueId: string;
  workspacePath: string;
  result: CompletePlanningAutoSpawnResult;
  emitActivity?: typeof emitActivityEntry;
  readDeaconPaused?: () => boolean;
}): { error: string; deaconPaused: boolean } {
  const skipReason = options.result.workAgentSkipReason;
  const reason: DeferredHandoffReason = skipReason === 'stack-unhealthy' || skipReason === 'start-blocked' ? skipReason : 'guardrails';
  const cause = reason === 'stack-unhealthy'
    ? 'the workspace docker stack is unhealthy'
    : reason === 'start-blocked' ? 'a live pane for the work agent' : 'spawn guardrails';
  const error = options.result.workAgentError ?? `Work agent startup refused by ${cause}`;
  const deaconPaused = (options.readDeaconPaused ?? defaultReadDeaconPaused)();
  recordHandoffDeferred({
    workspacePath: options.workspacePath,
    issueId: options.issueId,
    error,
    reason,
    httpStatus: options.result.workAgentHttpStatus,
    deaconPaused,
  });
  console.warn(`[complete-planning] ${options.issueId} auto-handoff deferred by ${cause}: ${error}`);
  (options.emitActivity ?? emitActivityEntry)({
    source: 'plan',
    level: 'warn',
    // While the Deacon is frozen nothing retries until the operator acts.
    audience: deaconPaused ? 'feed' : 'timeline',
    message: deaconPaused
      ? `${options.issueId} planning complete; work-agent start deferred by ${cause}. The retry is held while the Deacon is frozen: unfreeze it, or run pan start ${options.issueId}. ${error}`
      : `${options.issueId} planning complete; work-agent start deferred by ${cause} and retried for up to 2 hours: ${error}`,
    issueId: options.issueId,
    details: JSON.stringify({ workAgentSkipReason: reason, workAgentError: error }),
  });
  return { error, deaconPaused };
}

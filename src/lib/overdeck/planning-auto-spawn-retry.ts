/**
 * Bounded retry of a refused planning auto-start (PAN-6320).
 *
 * complete-planning POSTs `/api/agents` once to start the work agent. The
 * start gate (`getWorkAgentLifecycleState` → `canStartFresh`) can refuse it
 * with a 409 because a pane for the work agent looks live — a transient read,
 * for example a liveness probe that could not answer while the planner pane
 * is torn down. Before this module nothing retried that refusal, and the
 * issue sat planned with no work agent until someone ran `pan start`
 * (PAN-6315: 25 minutes).
 *
 * Only a start-gate refusal that names a live pane is retried, up to
 * `START_BLOCKED_RETRY_ATTEMPTS` attempts in all, `START_BLOCKED_RETRY_DELAY_MS`
 * apart. A refusal for a saved resumable session is not retried: waiting does
 * not clear it. Guardrail and stack refusals are deferred to deacon-lite
 * instead (`cloister/deferred-handoff.ts`), never retried here, so the two
 * schedules never run side by side.
 *
 * Each retry and the give-up are written to the work agent's lifecycle.log.
 * The give-up result carries `workAgentAttempts`, which complete-planning
 * journals as `handoff.abandoned outcome=gave-up`: the dashboard's work-start
 * read renders that as "not started", and the Flywheel board shows it.
 */
import { appendAgentLifecycleLog } from '../composer-commands/detached.js';
import type { CompletePlanningAutoSpawnResult } from './planning-handoff-journal.js';

/** Attempts in all, the first included. */
export const START_BLOCKED_RETRY_ATTEMPTS = 3;
/** The wait before each retry. */
export const START_BLOCKED_RETRY_DELAY_MS = 20_000;

/** A start-gate refusal that names a live pane: the one refusal waiting can clear. */
export function isRetryableStartRefusal(result: CompletePlanningAutoSpawnResult | null): result is CompletePlanningAutoSpawnResult {
  return result !== null
    && result.workAgentSpawned === false
    && result.workAgentSkipReason === 'start-blocked'
    && result.workAgentBlockedByLivePane === true;
}

/**
 * Runs `attempt` (one auto-start POST) and retries a retryable refusal. The
 * result of the last attempt is returned; when every attempt was refused it
 * carries `workAgentAttempts`.
 */
export async function withStartBlockedRetry(
  attempt: () => Promise<CompletePlanningAutoSpawnResult | null>,
  options: {
    issueId: string;
    maxAttempts?: number;
    delayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    logLifecycle?: (agentId: string, event: string, details: Record<string, unknown>) => Promise<void>;
  },
): Promise<CompletePlanningAutoSpawnResult | null> {
  const maxAttempts = options.maxAttempts ?? START_BLOCKED_RETRY_ATTEMPTS;
  const delayMs = options.delayMs ?? START_BLOCKED_RETRY_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const logLifecycle = options.logLifecycle ?? appendAgentLifecycleLog;
  const agentId = `agent-${options.issueId.toLowerCase()}`;
  const log = async (event: string, details: Record<string, unknown>): Promise<void> => {
    // The log is evidence, never a reason to stop retrying.
    await logLifecycle(agentId, event, { issueId: options.issueId, ...details }).catch(() => undefined);
  };

  let result = await attempt();
  let attempts = 1;
  while (isRetryableStartRefusal(result) && attempts < maxAttempts) {
    await log('agent.start_retry_scheduled', { attempt: attempts, maxAttempts, delayMs, error: result.workAgentError });
    console.warn(`[complete-planning] ${options.issueId} work-agent start refused (attempt ${attempts}/${maxAttempts}); retrying in ${delayMs / 1000}s: ${result.workAgentError}`);
    await sleep(delayMs);
    attempts += 1;
    result = await attempt();
  }
  if (attempts > 1 && result?.workAgentSpawned) {
    await log('agent.start_retry_succeeded', { attempts });
  }
  if (isRetryableStartRefusal(result)) {
    await log('agent.start_retry_exhausted', { attempts, error: result.workAgentError });
    return { ...result, workAgentAttempts: attempts };
  }
  return result;
}

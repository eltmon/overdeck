import { Effect } from 'effect';
import { getAgentState, type AgentState } from '../agents.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { CostDoorLive, CostWriter } from '../overdeck/cost.js';

type RunningAgent = AgentState & { tmuxActive: boolean };
type ReconcileSource = 'ohmypi' | 'codex' | 'prime-agent' | 'grok' | 'antigravity';

/**
 * PAN-6442 tick scoping. Each source keeps:
 * - `previous`: the agent ids its last successful tick reconciled. A tick
 *   reconciles only `running ∪ previous`, so an agent that stopped gets one more
 *   sweep; after a failure (a throw, or collection errors) the union is kept and
 *   retried.
 * - an unscoped sweep: the first one runs once an agent of the source runs (a
 *   dashboard restart sweeps everything once); a failed one is retried on the
 *   next tick even when no agent of the source runs any more; and while agents
 *   run, one repeats every UNSCOPED_CATCH_UP_MS, so an agent that started and
 *   stopped between two ticks is still swept.
 * Ticks for one source run one at a time (the Cloister loop does not await the
 * previous check), so an older tick can never commit its scope after a newer one.
 */
const UNSCOPED_CATCH_UP_MS = 10 * 60_000;

interface SourceScope {
  previous: ReadonlySet<string>;
  /** The last unscoped sweep failed: run it again on the next tick. */
  unscopedPending: boolean;
  lastUnscopedAt: number;
}

const scopes = new Map<ReconcileSource, SourceScope>();
const sourceQueues = new Map<ReconcileSource, Promise<void>>();

/** Test seam: forget every source's scope, as a fresh process would. */
export function _resetCostTickScopeForTests(): void {
  scopes.clear();
  sourceQueues.clear();
}

/**
 * Runs one reconcile and reports whether it succeeded. A scoped sweep that
 * returned collection errors counts as failed, so its agents stay in scope.
 */
async function runReconcile(source: ReconcileSource, agentIds?: readonly string[]): Promise<boolean> {
  try {
    const summary = await Effect.runPromise(
      CostWriter.use((writer) => writer.reconcile(agentIds ? { source, agentIds } : { source })).pipe(
        Effect.provide(CostDoorLive),
      ),
    );
    if (agentIds && (summary?.errors?.length ?? 0) > 0) {
      console.warn(`[cloister] ${source} cost reconcile read errors; keeping ${agentIds.length} agent(s) in scope`);
      return false;
    }
    return true;
  } catch (error) {
    console.warn(`[cloister] ${source} cost reconcile failed:`, error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function reconcileSourceScope(source: ReconcileSource, running: ReadonlySet<string>): Promise<void> {
  const now = Date.now();
  const scope = scopes.get(source);
  const unscopedDue = scope
    ? scope.unscopedPending || (running.size > 0 && now - scope.lastUnscopedAt >= UNSCOPED_CATCH_UP_MS)
    : running.size > 0;

  if (unscopedDue) {
    if (await runReconcile(source)) {
      scopes.set(source, { previous: running, unscopedPending: false, lastUnscopedAt: now });
    } else {
      scopes.set(source, {
        previous: new Set([...running, ...(scope?.previous ?? [])]),
        unscopedPending: true,
        lastUnscopedAt: scope?.lastUnscopedAt ?? 0,
      });
    }
    return;
  }
  if (!scope) return; // never swept and idle: nothing to do yet

  const agentIds = [...new Set([...running, ...scope.previous])];
  if (agentIds.length === 0) {
    scope.previous = running;
    return;
  }
  const ok = await runReconcile(source, agentIds);
  // Advance only after success; on failure keep the union so a stopped agent is retried next tick.
  scope.previous = ok ? running : new Set(agentIds);
}

async function reconcileSourceForRunningAgents(
  runningAgents: readonly RunningAgent[],
  source: ReconcileSource,
): Promise<void> {
  const running = new Set(runningAgents
    .filter((agent) => reconcileSourceFor(getAgentState(agent.id)?.harness) === source)
    .map((agent) => agent.id));
  const queued = (sourceQueues.get(source) ?? Promise.resolve()).then(() => reconcileSourceScope(source, running));
  sourceQueues.set(source, queued);
  await queued;
}

/** The cost source that reads an agent's transcripts: pi and ohmypi share the 'ohmypi' pi-family source (PAN-5212). */
function reconcileSourceFor(harness: AgentState['harness']): string | undefined {
  return getHarnessBehavior(harness).usesRpcFifo ? 'ohmypi' : harness;
}

export async function reconcilePiCostEventsForRunningAgents(runningAgents: readonly RunningAgent[]): Promise<void> {
  await reconcileSourceForRunningAgents(runningAgents, 'ohmypi');
  await reconcileSourceForRunningAgents(runningAgents, 'codex');
  await reconcileSourceForRunningAgents(runningAgents, 'prime-agent');
  await reconcileSourceForRunningAgents(runningAgents, 'grok');
  await reconcileSourceForRunningAgents(runningAgents, 'antigravity');
}

import { Effect } from 'effect';
import { getAgentState, type AgentState } from '../agents.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { CostDoorLive, CostWriter } from '../overdeck/cost.js';

type RunningAgent = AgentState & { tmuxActive: boolean };
type ReconcileSource = 'ohmypi' | 'codex' | 'prime-agent' | 'grok' | 'antigravity';

/**
 * PAN-6442 tick scoping: the agent ids each source reconciled on its last
 * successful tick. A source with no entry has had no unscoped catch-up sweep in
 * this process yet, so its first sweep (after a dashboard restart) is unscoped.
 * After that a tick reconciles only `running ∪ previous`, so an agent that
 * stopped gets one more sweep; after a failure the union is kept and retried.
 */
const previousTickIds = new Map<ReconcileSource, ReadonlySet<string>>();

/** Test seam: forget every source's previous tick, as a fresh process would. */
export function _resetCostTickScopeForTests(): void {
  previousTickIds.clear();
}

/** Runs one reconcile; true on success, false after logging the failure. */
async function runReconcile(source: ReconcileSource, agentIds?: readonly string[]): Promise<boolean> {
  try {
    await Effect.runPromise(
      CostWriter.use((writer) => writer.reconcile(agentIds ? { source, agentIds } : { source })).pipe(
        Effect.provide(CostDoorLive),
      ),
    );
    return true;
  } catch (error) {
    console.warn(`[cloister] ${source} cost reconcile failed:`, error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function reconcileSourceForRunningAgents(
  runningAgents: readonly RunningAgent[],
  source: ReconcileSource,
): Promise<void> {
  const running = new Set(runningAgents
    .filter((agent) => reconcileSourceFor(getAgentState(agent.id)?.harness) === source)
    .map((agent) => agent.id));
  const previous = previousTickIds.get(source);
  if (previous === undefined) {
    // No unscoped catch-up sweep yet: stay unscoped until an agent of this source runs.
    if (running.size === 0) return;
    if (await runReconcile(source)) previousTickIds.set(source, running);
    return;
  }
  const agentIds = [...new Set([...running, ...previous])];
  if (agentIds.length === 0) {
    previousTickIds.set(source, running);
    return;
  }
  const ok = await runReconcile(source, agentIds);
  // Advance only after success; on failure keep the union so a stopped agent is retried next tick.
  previousTickIds.set(source, ok ? running : new Set(agentIds));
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

/**
 * One deacon-lite tick's shared reads (PAN-6441 FR-2).
 *
 * The patrol's routines used to read the agent states five times, the live
 * inventory eight times, and the workspace list six times per tick. A tick
 * context reads each once and hands the same answer to every routine that
 * takes it. Pipeline journals are not held here: their own mtime cache
 * (pipeline-journal.ts) already serves unchanged files from memory and reads
 * a changed one fresh.
 *
 * Freshness rules, so a shared read never hides a death or a new session:
 * - `refreshAgents()` drops the agent states and the inventory, and
 *   `runDeaconLite` calls it after each routine that may write agent state or
 *   start agents (crash resume, dead-agent settle, and the two review
 *   re-dispatchers), so no later routine reads a view from before them;
 * - an in-process spawn or kill (inventory-cache invalidation) also drops the
 *   inventory, so a routine never reads one that predates a pane the patrol
 *   itself started or closed;
 * - each routine keeps its own order of reads, as before.
 * Every destructive routine still re-probes liveness before acting.
 */
import type { AgentState } from '../agents/agent-state.js';
import { listAgentStates } from '../agents.js';
import { inventoryCacheGeneration } from '../terminal-backends/inventory-cache.js';
import { liveAgentInventory, type LiveAgentInventory } from '../terminal-backends/inventory.js';
import { listOurWorkspaces } from '../workspaces/ours.js';

export interface DeaconTickContext {
  /** Every agent's state, read once per refresh. */
  getAgentStates(): readonly AgentState[];
  /** The states matching `filter`, as `listAgentStates(filter)` returns them. */
  getAgentStatesFiltered(filter: { role?: AgentState['role']; status?: AgentState['status'] }): AgentState[];
  /** The selected backend's live inventory (`null` = unreadable), read once per refresh. */
  getInventory(): Promise<LiveAgentInventory | null>;
  /** The workspaces this dashboard may act on (PAN-7850), read once per tick. */
  getWorkspaces(): ReturnType<typeof listOurWorkspaces>;
  /** Re-read agent states and the inventory on next use (after a routine wrote state or started agents). */
  refreshAgents(): void;
}

export function createDeaconTickContext(): DeaconTickContext {
  let agentStates: AgentState[] | null = null;
  let inventory: { generation: number; read: Promise<LiveAgentInventory | null> } | null = null;
  let workspaces: ReturnType<typeof listOurWorkspaces> | null = null;

  const getAgentStates = (): readonly AgentState[] => {
    if (agentStates === null) agentStates = listAgentStates();
    return agentStates;
  };

  return {
    getAgentStates,
    getAgentStatesFiltered: (filter) => getAgentStates().filter((agent) =>
      (filter.role === undefined || agent.role === filter.role)
      && (filter.status === undefined || agent.status === filter.status)),
    getInventory: () => {
      const generation = inventoryCacheGeneration();
      if (inventory === null || inventory.generation !== generation) {
        inventory = { generation, read: liveAgentInventory() };
      }
      return inventory.read;
    },
    getWorkspaces: () => {
      if (workspaces === null) workspaces = listOurWorkspaces();
      return workspaces;
    },
    refreshAgents: () => {
      agentStates = null;
      inventory = null;
    },
  };
}

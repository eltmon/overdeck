/**
 * Boot checkpoint reconciliation (PAN-6151).
 *
 * At boot the read model rebuilds each live agent's per-turn file-change
 * list (`turnDiffSummariesByAgentId`, read by the Diff panel) from its turn
 * checkpoint refs. Each agent costs two git spawns (`readCheckpointSummaries`)
 * instead of six per retained checkpoint. Agents run one at a time.
 */
import { stat } from 'node:fs/promises';

import {
  getMaxTurnDiffSummariesPerAgent,
  isTerminalTurnDiffSummaryStatus,
  type AgentSnapshot,
  type TurnDiffSummary,
} from '@overdeck/contracts';
import { deleteLegacyCheckpointRefs, readCheckpointSummaries } from '../../lib/checkpoint/checkpoint-manager.js';

export interface CheckpointReconciliationDeps {
  readonly readSummaries?: typeof readCheckpointSummaries;
  readonly deleteLegacyRefs?: (cwd: string) => Promise<number>;
  /** Default: the path exists and is a directory. */
  readonly workspaceExists?: (path: string) => Promise<boolean>;
  /** Default: `getMaxTurnDiffSummariesPerAgent()`. */
  readonly maxRetained?: number;
}

export function shouldSkipCheckpointReconciliation(agent: Pick<AgentSnapshot, 'status' | 'workspace'>): boolean {
  return !agent.workspace || isTerminalTurnDiffSummaryStatus(agent.status)
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Rebuild turn summaries for every live agent that has none yet. Skips
 * stopped agents, agents with summaries, and agents whose workspace is gone
 * (nothing to diff). A failed read skips only that agent.
 *
 * Returns how many agents got summaries. Sequential: one agent at a time.
 */
export async function reconcileCheckpointSummaries(
  agents: readonly AgentSnapshot[],
  hasSummaries: (agentId: string) => boolean,
  onSummaries: (agentId: string, summaries: TurnDiffSummary[]) => void,
  deps: CheckpointReconciliationDeps = {},
): Promise<number> {
  const readSummaries = deps.readSummaries ?? readCheckpointSummaries;
  const deleteLegacyRefs = deps.deleteLegacyRefs ?? deleteLegacyCheckpointRefs;
  const workspaceExists = deps.workspaceExists ?? isDirectory;
  const maxRetained = deps.maxRetained ?? getMaxTurnDiffSummariesPerAgent();

  // One-time: clean up unscoped legacy refs from before per-agent namespacing.
  // Run against the first agent's workspace (all worktrees share the same parent .git).
  const firstAgentWithWorkspace = agents.find((agent) => agent.workspace);
  if (firstAgentWithWorkspace?.workspace) {
    const deleted = await deleteLegacyRefs(firstAgentWithWorkspace.workspace);
    if (deleted > 0) {
      console.log(`[ReadModel] Deleted ${deleted} legacy unscoped checkpoint refs`);
    }
  }

  let reconciled = 0;
  for (const agent of agents) {
    if (shouldSkipCheckpointReconciliation(agent)) continue;
    const workspace = agent.workspace;
    if (!workspace || hasSummaries(agent.id)) continue;
    if (!(await workspaceExists(workspace))) continue;
    try {
      const summaries = await readSummaries(workspace, agent.id, maxRetained);
      if (summaries.length === 0) continue;
      onSummaries(agent.id, summaries.map((summary) => ({
        ...summary,
        checkpointRef: `refs/pan/turn/${agent.id}/${summary.turnId}`,
      })));
      reconciled += 1;
    } catch { /* agent workspace may not be a git repo */ }
  }
  return reconciled;
}

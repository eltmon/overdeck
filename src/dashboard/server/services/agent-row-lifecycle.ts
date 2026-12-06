/**
 * Agent row pass (PAN-5804).
 *
 * The conversation poll never sees agent rows (`listConversations` filters
 * them out), and the supervisor `exited` event's agent branch writes only
 * `agent.stopped`, so nothing ended or revived an agent's conversation row.
 * Each poll tick after the boot repair, this pass:
 *
 * - ends an active agent row the tick's view does not list alive, once it is
 *   past the spawn grace and the liveness oracle confirms it dead
 *   (`isConfirmedDead(await isAlive(id))`);
 * - revives an ended agent row the view lists alive, once `isAlive` on the
 *   backend that listed it confirms it.
 *
 * The view is a free screen (the same inventory the conversation pass read);
 * `isAlive` probes are capped at 50 per tick, shared by both halves.
 */
import { isAlive, isConfirmedDead, type LivenessAsyncDeps, type LivenessVerdict } from '../../../lib/agents/liveness.js';
import { closeCompanionTerminalForOwner } from '../../../lib/overdeck/companion-terminal/index.js';
import {
  getConversationByName,
  markConversationEnded,
  markConversationRunning,
} from '../../../lib/overdeck/conversations.js';
import {
  listConversationLifecycleRows,
  type ConversationLifecycleRow,
} from '../../../lib/overdeck/conversation-lifecycle-rows.js';
import { agentLaunchMs } from '../../../lib/overdeck/conversation-row-timing.js';
import { HERDR_SPAWN_GRACE_PERIOD_MS, type ConversationLivenessView } from './conversation-liveness-view.js';
import { isRespawnPending } from './pending-respawn.js';

/** NFR-2: at most this many `isAlive` probes per tick. */
export const AGENT_PASS_PROBE_BUDGET = 50;

export interface AgentRowLifecycleDeps {
  listRows: () => ConversationLifecycleRow[];
  isAlive: (agentId: string, deps?: LivenessAsyncDeps) => Promise<LivenessVerdict>;
  agentLaunchMs: (agentId: string) => Promise<number | null>;
  isRespawnPending: (tmuxSession: string) => boolean;
  closeCompanionTerminal: (ownerSession: string) => Promise<unknown>;
  markEnded: (name: string) => void;
  markRunning: (name: string) => void;
  reread: (name: string) => { status: string; archivedAt: string | null; releasedTo: string | null } | null;
  now: () => number;
  log: (line: string) => void;
}

const defaultDeps: AgentRowLifecycleDeps = {
  listRows: () => listConversationLifecycleRows({ scope: 'agent' }),
  isAlive: (agentId, deps) => isAlive(agentId, deps),
  agentLaunchMs: (agentId) => agentLaunchMs(agentId),
  isRespawnPending,
  closeCompanionTerminal: closeCompanionTerminalForOwner,
  markEnded: (name) => markConversationEnded(name),
  markRunning: markConversationRunning,
  reread: getConversationByName,
  now: Date.now,
  log: (line) => console.log(line),
};

export async function pollAgentConversationRows(
  view: ConversationLivenessView,
  overrides: Partial<AgentRowLifecycleDeps> = {},
): Promise<{ ended: number; revived: number }> {
  const deps = { ...defaultDeps, ...overrides };
  const rows = deps.listRows();
  const now = deps.now();
  let budget = AGENT_PASS_PROBE_BUDGET;
  let ended = 0;
  let revived = 0;

  const pastGrace = (row: ConversationLifecycleRow) =>
    now - Math.max(row.createdAtMs, row.lastAttachedAtMs ?? 0) >= HERDR_SPAWN_GRACE_PERIOD_MS;
  const toEnd = rows
    .filter((row) => row.status === 'active' && !deps.isRespawnPending(row.tmuxSession) && pastGrace(row))
    .sort((a, b) => a.createdAtMs - b.createdAtMs);
  for (const row of toEnd) {
    if (budget <= 0) break;
    if ((await view.listedAlive(row.tmuxSession)) !== null) continue;
    // A relaunched agent keeps its old row; its state.json launch time keeps it inside the grace.
    const launchMs = await deps.agentLaunchMs(row.tmuxSession);
    if (launchMs !== null && now - launchMs < HERDR_SPAWN_GRACE_PERIOD_MS) continue;
    budget--;
    if (!isConfirmedDead(await deps.isAlive(row.tmuxSession))) continue;
    const fresh = deps.reread(row.name);
    if (!fresh || fresh.status !== 'active' || fresh.archivedAt !== null || fresh.releasedTo !== null) continue;
    await deps.closeCompanionTerminal(row.tmuxSession).catch(() => undefined);
    deps.markEnded(row.name);
    ended++;
  }

  const toRevive = rows.filter((row) => row.status === 'ended'
    && row.clearedToConvId === null
    && row.endedAtMs !== null && row.endedAtMs < view.sampledAt);
  for (const row of toRevive) {
    if (budget <= 0) break;
    const listedOn = await view.listedAlive(row.tmuxSession);
    if (listedOn === null) continue;
    budget--;
    // Confirm on the backend that listed it: after a backend switch the agent may still run on the other one.
    if (!(await deps.isAlive(row.tmuxSession, { backend: listedOn })).alive) continue;
    deps.markRunning(row.name);
    revived++;
  }

  if (ended > 0 || revived > 0) {
    deps.log(`[agent-row-lifecycle] ended ${ended} and revived ${revived} agent conversation row(s)`);
  }
  return { ended, revived };
}

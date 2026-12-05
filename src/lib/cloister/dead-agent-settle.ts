/**
 * settleDeadAgentStates (PAN-6068): the deacon-lite routine that settles the
 * `state.json` status of an issue agent whose harness is gone.
 *
 * Two shapes reached nobody before this routine:
 *
 * 1. **A launch that never finished.** `spawnAgent` writes `starting`
 *    (`agents/spawn.ts`) and only its own catch paths call `markSpawnFailed`.
 *    When the process running the launch stops before it reaches one (the
 *    PAN-5986 launch: `spawn.log` ends before the pane launch, and no
 *    `agent.work_spawn_process_closed` line follows), the row stays
 *    `starting` with no pane forever. Every liveness routine reads only
 *    `running` rows (`reconcileAgentLiveness`, `detectCrashedAgents`), so
 *    nothing saw it. This routine records it as a failed launch through
 *    `markSpawnFailed`, emits `agent.status_changed`, and posts one
 *    "<issue> needs you" activity entry naming the command that launches it
 *    again. It never relaunches: `pan start` (or `pan resume` when the harness
 *    did write a transcript) is the recovery path.
 * 2. **A `running` row that outlived its pane.** `reconcileAgentLiveness`
 *    reports such a death as events only, and a deliberate stop (planning
 *    finalize, an operator suspend) is recorded only as an event, so readers
 *    that trust `state.json` kept showing finished planning and review agents
 *    as active. This routine writes `stopped` through `markAgentStoppedState`,
 *    the same heal `review-convoy.ts` applies to a stale reviewer row.
 *
 * Scope and guards:
 *
 * - Issue agents only: an `agent-*` or `planning-*` id with role plan, work,
 *   review, test or ship. Conversations (`conv-*`), workers, strike and
 *   sequencer agents, and remote Fly agents (whose state is
 *   `remote-state.json`, which `listAgentStates` never reads) are never touched.
 * - A `running` work agent is left to `resumeCrashedWorkAgents`: its
 *   candidates are `running` rows, so writing `stopped` first would disable
 *   auto-resume.
 * - A `running` agent launched through the PTY supervisor (`supervisorEnabled`
 *   or `deliveryMethod: 'supervisor'`, the same test `messaging.ts` applies) is
 *   left alone: its stop is the supervisor's own `exited` event, never
 *   inferred (CLAUDE.md key invariants).
 * - A `starting` agent is considered only once `STUCK_LAUNCH_THRESHOLD_MS`
 *   has passed since its current launch began (`launchStartedAt`, which the
 *   save doors stamp whenever a row enters `starting`; `startedAt` and
 *   `lastResumeAt` count too, for rows written before it existed), and only
 *   while no start claim (`start-claim.ts`) says a start is still launching
 *   it. A claim whose launcher process is provably alive keeps the launch in
 *   flight up to `START_LAUNCH_HUNG_MS`, however slow it is. A row with no
 *   launch time is never settled.
 * - Every settle needs the agent absent from the selected backend's
 *   inventory and confirmed dead by `liveness.ts` on two ticks at least
 *   `DEAD_CONFIRM_GAP_MS` apart, at the same launch generation. A null
 *   inventory or a `runtime-indeterminate` verdict is never a death.
 * - The write itself is conditional: the door re-reads the row and writes
 *   only when it still holds the probed launch generation, with no await
 *   between that check and the write. A relaunch that lands while this
 *   routine awaits anything wins, and nothing is announced.
 *
 * Every returned line is written to deacon.log by `runDeaconLite`. The dead
 * streak is in memory: after a deacon child restart a settle waits one more
 * tick.
 */
import { getAgentState, type AgentState } from '../agents/agent-state-read.js';
import { listAgentStates } from '../agents.js';
import type { Role } from '../agents/role.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { logAgentLifecycle } from '../persistent-logger.js';

/**
 * How long a `starting` row may wait for its pane before it is a failed launch,
 * once no live launcher holds its start claim. A launch whose launcher process
 * still runs is protected by the claim instead (planning launches take one
 * too), so this bound applies to a launch whose launcher is gone.
 */
export const STUCK_LAUNCH_THRESHOLD_MS = 15 * 60_000;
/** Two dead verdicts this far apart count as two consecutive ticks (the `CRASH_CONFIRM_GAP_MS` allowance). */
export const DEAD_CONFIRM_GAP_MS = 45_000;

const ROUTINE = 'settleDeadAgentStates';
const ISSUE_AGENT_ROLES: ReadonlySet<Role> = new Set<Role>(['plan', 'work', 'review', 'test', 'ship']);
const INDETERMINATE: LivenessVerdict = { alive: false, reason: 'runtime-indeterminate' };

interface InventoryLike {
  backend: string;
  panes: ReadonlyArray<{ agentId: string }>;
}

/** True while the row on disk still holds the launch this routine probed. */
export type SameLaunch = (current: AgentState) => boolean;

export interface DeadAgentSettleDeps {
  liveAgentInventory: () => Promise<InventoryLike | null>;
  listAgents: () => AgentState[];
  readAgentState: (agentId: string) => AgentState | null;
  isAlive: (agentId: string) => Promise<LivenessVerdict>;
  isStartInFlight: (agentId: string) => Promise<boolean>;
  /** Newest write of a transcript the agent's session index names, or null. */
  lastTranscriptWriteMs: (agentId: string) => Promise<number | null>;
  /**
   * The spawn failure door (`stopped` plus `lastFailureAt`/`lastFailureReason`),
   * written only when `sameLaunch` holds for the row it reads. True when written.
   */
  markLaunchFailed: (agentId: string, reason: string, sameLaunch: SameLaunch) => Promise<boolean>;
  /** The system-stop door (`markAgentStoppedState(state, 'system')`), conditional the same way. */
  markStopped: (agentId: string, sameLaunch: SameLaunch) => Promise<boolean>;
  logLifecycle: (agentId: string, line: string) => void;
  notifyStatusChanged: (state: AgentState, previousStatus: AgentState['status']) => void;
  surfaceNeedsYou: (issueId: string, reason: string, details?: Record<string, unknown>) => Promise<void>;
}

// The inventory, start-claim, transcript, write and surfacing doors load
// lazily: their module graphs stay out of deacon-lite's static imports.
// `notifyStatusChanged` is the deacon-lite status notifier; runDeaconLite
// passes it, because the notifier is registered on deacon-lite's module.
const defaultDeps: DeadAgentSettleDeps = {
  liveAgentInventory: async () => (await import('../terminal-backends/inventory.js')).liveAgentInventory(),
  // The same registry read as the other deacon-lite routines (and their test seam).
  listAgents: () => listAgentStates(),
  readAgentState: (agentId) => getAgentState(agentId),
  isAlive: (agentId) => isAlive(agentId),
  isStartInFlight: async (agentId) => (await import('../agents/start-claim.js')).isAgentStartInFlight(agentId),
  lastTranscriptWriteMs: async (agentId) => (await import('../overdeck/conversation-row-timing.js')).lastTranscriptWriteMs(agentId),
  markLaunchFailed: async (agentId, reason, sameLaunch) =>
    (await import('../agents/agent-state.js')).markSpawnFailed(agentId, reason, { onlyIf: sameLaunch }),
  markStopped: async (agentId, sameLaunch) => {
    const { getAgentState: readState, markAgentStoppedState, saveAgentStateSync } = await import('../agents/agent-state.js');
    // No await from here to the write: the check and the write see the same row.
    const current = readState(agentId);
    if (!current || !sameLaunch(current)) return false;
    saveAgentStateSync(markAgentStoppedState(current, 'system'));
    return true;
  },
  logLifecycle: (agentId, line) => logAgentLifecycle(agentId, line),
  notifyStatusChanged: () => undefined,
  surfaceNeedsYou: async (issueId, reason, details) => {
    const { surfaceIssueFeedbackNeedsYou } = await import('./feedback-target.js');
    await surfaceIssueFeedbackNeedsYou(issueId, reason, details);
  },
};

// ============================================================================
// In-memory state
// ============================================================================

/** First dead verdict of the current streak, per agent and launch generation. */
const deadSince = new Map<string, { generation: string; at: number }>();

export function __resetDeadAgentSettleStateForTests(): void {
  deadSince.clear();
}

/**
 * The launch a row belongs to. Every relaunch stamps a new `launchStartedAt`,
 * and the status is part of it, so a resume or restart starts a new streak.
 */
function launchGeneration(agent: AgentState): string {
  return `${agent.startedAt}|${agent.lastResumeAt ?? ''}|${agent.launchStartedAt ?? ''}|${agent.status}`;
}

function launchAnchorMs(agent: AgentState): number | null {
  const times = [agent.startedAt, agent.lastResumeAt, agent.launchStartedAt]
    .map((value) => Date.parse(value ?? ''))
    .filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : null;
}

function isIssueAgent(agent: AgentState): boolean {
  return (agent.id.startsWith('agent-') || agent.id.startsWith('planning-'))
    && agent.role !== undefined && ISSUE_AGENT_ROLES.has(agent.role);
}

function isSupervisorLaunched(agent: AgentState): boolean {
  return agent.supervisorEnabled === true || agent.deliveryMethod === 'supervisor';
}

function isCandidate(agent: AgentState): boolean {
  if (!isIssueAgent(agent)) return false;
  if (agent.status === 'starting') return true;
  return agent.status === 'running' && agent.role !== 'work' && !isSupervisorLaunched(agent);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The command that launches a failed launch again, by role. */
function relaunchAdvice(agent: AgentState, harnessStarted: boolean): string {
  const issueId = agent.issueId;
  if (agent.role === 'work') {
    return harnessStarted
      ? `Run pan resume ${agent.id} to continue its session, or pan start ${issueId} to launch it fresh.`
      : `Run pan start ${issueId} to launch it again.`;
  }
  if (agent.role === 'plan') {
    return harnessStarted
      ? `Run pan resume ${agent.id} to continue its session, or pan plan ${issueId} to start planning again.`
      : `Run pan plan ${issueId} to start planning again.`;
  }
  return `Request the ${agent.role} step for ${issueId} again.`;
}

// ============================================================================
// The routine
// ============================================================================

export async function settleDeadAgentStates(
  now = Date.now(),
  overrides: Partial<DeadAgentSettleDeps> = {},
): Promise<string[]> {
  const deps: DeadAgentSettleDeps = { ...defaultDeps, ...overrides };
  const actions: string[] = [];
  try {
    await runOnce(now, deps, actions);
  } catch (err) {
    // Never throw: a throw here would abort every routine after it in the tick.
    console.error(`[deacon-lite] ${ROUTINE} failed:`, err);
  }
  return actions;
}

async function runOnce(now: number, deps: DeadAgentSettleDeps, actions: string[]): Promise<void> {
  let inventory: InventoryLike | null;
  try {
    inventory = await deps.liveAgentInventory();
  } catch {
    inventory = null;
  }
  if (inventory === null) {
    // Indeterminate: no death is confirmed this tick, so every streak breaks.
    deadSince.clear();
    return;
  }
  const liveIds = new Set(inventory.panes.map((pane) => pane.agentId));

  const candidates = deps.listAgents().filter(isCandidate);
  const candidateIds = new Set(candidates.map((agent) => agent.id));
  for (const id of deadSince.keys()) if (!candidateIds.has(id)) deadSince.delete(id);

  for (const agent of candidates) {
    try {
      await considerAgent(agent, now, inventory.backend, liveIds, deps, actions);
    } catch (err) {
      deadSince.delete(agent.id);
      console.error(`[deacon-lite] ${ROUTINE}: could not settle ${agent.id}:`, err);
    }
  }
}

async function considerAgent(
  agent: AgentState,
  now: number,
  backend: string,
  liveIds: ReadonlySet<string>,
  deps: DeadAgentSettleDeps,
  actions: string[],
): Promise<void> {
  if (liveIds.has(agent.id)) {
    deadSince.delete(agent.id);
    return;
  }
  const anchor = launchAnchorMs(agent);
  if (agent.status === 'starting') {
    // Inside the threshold, or still held by a live launcher: a launch in progress.
    if (anchor === null || now - anchor < STUCK_LAUNCH_THRESHOLD_MS || await deps.isStartInFlight(agent.id)) {
      deadSince.delete(agent.id);
      return;
    }
  }

  const verdict = await deps.isAlive(agent.id).catch(() => INDETERMINATE);
  if (!isConfirmedDead(verdict)) {
    deadSince.delete(agent.id);
    return;
  }

  const generation = launchGeneration(agent);
  const streak = deadSince.get(agent.id);
  if (!streak || streak.generation !== generation) {
    deadSince.set(agent.id, { generation, at: now });
    return;
  }
  if (now - streak.at < DEAD_CONFIRM_GAP_MS) return;
  deadSince.delete(agent.id);

  const sameLaunch: SameLaunch = (current) => launchGeneration(current) === generation;
  const deathReason = verdict.alive ? 'alive' : verdict.reason;
  if (agent.status === 'starting') {
    await settleStuckLaunch(agent, anchor!, now, deathReason, sameLaunch, deps, actions);
  } else {
    await settleStaleRunning(agent, backend, deathReason, sameLaunch, deps, actions);
  }
}

async function settleStuckLaunch(
  agent: AgentState,
  anchor: number,
  now: number,
  deathReason: string,
  sameLaunch: SameLaunch,
  deps: DeadAgentSettleDeps,
  actions: string[],
): Promise<void> {
  // Every await happens before the conditional write, never between its check and the write.
  const transcriptMs = await deps.lastTranscriptWriteMs(agent.id).catch(() => null);
  const harnessStarted = transcriptMs !== null && transcriptMs >= anchor;
  const launchedAt = new Date(anchor).toISOString();
  const minutes = Math.floor((now - anchor) / 60_000);
  const reason = harnessStarted
    ? `launch failed: its harness wrote a transcript but has no live pane ${minutes} min after the launch at ${launchedAt} (${deathReason})`
    : `launch failed: its harness never started (no transcript since the launch at ${launchedAt} and no live pane after ${minutes} min, ${deathReason})`;

  if (!(await deps.markLaunchFailed(agent.id, reason, sameLaunch))) {
    actions.push(`${ROUTINE}: did not settle ${agent.id}: its row changed (a relaunch) or could not be written; it is checked again on a later tick`);
    return;
  }
  const settled = deps.readAgentState(agent.id);
  deps.logLifecycle(agent.id, `${ROUTINE}: settled starting → stopped: ${reason}`);
  if (settled) deps.notifyStatusChanged(settled, 'starting');
  actions.push(`${ROUTINE}: ${agent.id} ${reason}; recorded it as a failed launch`);

  // Written once per launch: the row is now `stopped`, so it is no longer a
  // candidate, and any relaunch stamps a new launch time.
  if (!agent.issueId) return;
  try {
    await deps.surfaceNeedsYou(
      agent.issueId,
      `${agent.role} agent ${agent.id}: ${reason}. ${relaunchAdvice(agent, harnessStarted)}`,
      { agentId: agent.id, source: ROUTINE },
    );
  } catch (err) {
    console.error(`[deacon-lite] ${ROUTINE}: could not raise Needs-you for ${agent.id}: ${errorMessage(err)}`);
  }
}

async function settleStaleRunning(
  agent: AgentState,
  backend: string,
  deathReason: string,
  sameLaunch: SameLaunch,
  deps: DeadAgentSettleDeps,
  actions: string[],
): Promise<void> {
  const cause = `harness confirmed dead (${deathReason}; absent from the ${backend} inventory)`;
  if (!(await deps.markStopped(agent.id, sameLaunch))) {
    actions.push(`${ROUTINE}: did not settle ${agent.id}: its row changed (a relaunch) since the probe`);
    return;
  }
  deps.logLifecycle(agent.id, `${ROUTINE}: settled running → stopped: ${cause}`);
  actions.push(`${ROUTINE}: settled ${agent.id} running → stopped (${cause})`);
}

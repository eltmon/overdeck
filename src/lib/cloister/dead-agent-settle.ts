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
 * 3. **A launch whose launcher died after its pane came up** (PAN-6982). Role
 *    runs launch inside the dashboard process (`spawnRun`). A `pan reload`
 *    SIGKILLs that process, and when it lands between the pane launch and
 *    `markAgentRunning` the pane stays up, the row stays `starting`, and the
 *    sequencer's kickoff sat unsent in its input box for 33 hours. The pane is
 *    live, so shape 1 never saw it. This routine settles it by evidence: a
 *    transcript written, or work activity seen, since the launch means the
 *    harness took its turn and only the state write was lost, so the row is
 *    marked `running`; neither means it never started, so the pane is closed (a live pane
 *    holds every later start off as "already running") and the row is
 *    recorded as a failed launch. Work agents are left to
 *    `recoverNeverStartedWorkAgents`, which resubmits their kickoff.
 *
 * Scope and guards:
 *
 * - A `running` row: issue agents only, an `agent-*` or `planning-*` id with
 *   role plan, work, review, test or ship.
 * - A `starting` row: those issue agents, and the sequencer, worker and
 *   knowledge role runs whatever their id (PAN-6982).
 * - Conversations (`conv-*`), strike agents, and remote Fly agents (whose
 *   state is `remote-state.json`, which `listAgentStates` never reads) are
 *   never touched.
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
 * - Shapes 1 and 2 need the agent absent from the selected backend's
 *   inventory and confirmed dead by `liveness.ts` on two ticks at least
 *   `DEAD_CONFIRM_GAP_MS` apart, at the same launch generation. A null
 *   inventory or a `runtime-indeterminate` verdict is never a death.
 * - Shape 3 needs the pane listed in the inventory with a probeable
 *   `liveness.ts` verdict on two ticks the same gap apart, at the same launch
 *   generation, past the same threshold and with no start claim in flight.
 *   It closes the pane before it writes `stopped`; a close that fails writes
 *   nothing and is tried again on a later tick.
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
import { idleAgeMs, isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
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
/** PAN-6982: role runs `spawnRun` launches under ids that need not start with `agent-`. */
const ROLE_RUN_ROLES: ReadonlySet<Role> = new Set<Role>(['sequencer', 'worker', 'knowledge']);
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
  /** PAN-6982: age of the agent's last work activity (liveness.ts `idleAgeMs`), or null when it has none. */
  workIdleAgeMs: (agentId: string) => number | null;
  /**
   * The spawn failure door (`stopped` plus `lastFailureAt`/`lastFailureReason`),
   * written only when `sameLaunch` holds for the row it reads. True when written.
   */
  markLaunchFailed: (agentId: string, reason: string, sameLaunch: SameLaunch) => Promise<boolean>;
  /** The system-stop door (`markAgentStoppedState(state, 'system')`), conditional the same way. */
  markStopped: (agentId: string, sameLaunch: SameLaunch) => Promise<boolean>;
  /** PAN-6982: the `markAgentRunning` door for a `starting` row, conditional the same way. */
  markRunning: (agentId: string, sameLaunch: SameLaunch) => Promise<boolean>;
  /** PAN-6982: close the agent's pane on the selected backend. True when it closed. */
  closePane: (agentId: string) => Promise<boolean>;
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
  workIdleAgeMs: (agentId) => idleAgeMs(agentId),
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
  markRunning: async (agentId, sameLaunch) => {
    const { getAgentState: readState, markAgentRunning, saveAgentStateSync } = await import('../agents/agent-state.js');
    // No await from here to the write: the check and the write see the same row.
    const current = readState(agentId);
    if (!current || current.status !== 'starting' || !sameLaunch(current)) return false;
    markAgentRunning(current);
    saveAgentStateSync(current);
    return true;
  },
  closePane: async (agentId) => (await import('../terminal-backends/launch.js')).closeAgentPane(agentId),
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

function isRoleRun(agent: AgentState): boolean {
  return !agent.id.startsWith('conv-') && agent.role !== undefined && ROLE_RUN_ROLES.has(agent.role);
}

function isCandidate(agent: AgentState): boolean {
  if (agent.status === 'starting') return isIssueAgent(agent) || isRoleRun(agent);
  return isIssueAgent(agent) && agent.status === 'running' && agent.role !== 'work' && !isSupervisorLaunched(agent);
}

/**
 * PAN-6982: a `starting` row whose pane is live is this routine's only when its
 * role has no kickoff resubmit; a work agent's is `recoverNeverStartedWorkAgents`'.
 */
function settlesWithLivePane(agent: AgentState): boolean {
  return agent.status === 'starting' && agent.role !== 'work';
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
  const paneListed = liveIds.has(agent.id);
  if (paneListed && !settlesWithLivePane(agent)) {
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
  // A listed pane needs a probeable verdict (PAN-6982); an unlisted one needs a confirmed death.
  const settleable = paneListed
    ? !(verdict.alive === false && verdict.reason === 'runtime-indeterminate')
    : isConfirmedDead(verdict);
  if (!settleable) {
    deadSince.delete(agent.id);
    return;
  }

  // The pane's presence is part of the streak: a pane that appears or goes between ticks starts it again.
  const generation = `${launchGeneration(agent)}|${paneListed ? 'pane' : 'no-pane'}`;
  const streak = deadSince.get(agent.id);
  if (!streak || streak.generation !== generation) {
    deadSince.set(agent.id, { generation, at: now });
    return;
  }
  if (now - streak.at < DEAD_CONFIRM_GAP_MS) return;
  deadSince.delete(agent.id);

  const rowGeneration = launchGeneration(agent);
  const sameLaunch: SameLaunch = (current) => launchGeneration(current) === rowGeneration;
  if (paneListed) {
    await settleAbandonedLaunch(agent, anchor!, now, sameLaunch, deps, actions);
    return;
  }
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

  await surfaceFailedLaunch(agent, reason, harnessStarted, deps);
}

/**
 * PAN-6982 (shape 3): the pane is up, but no launcher is left to finish the
 * start. A transcript since the launch says the harness took its turn, so only
 * the `running` write was lost. Without one the kickoff never ran: the pane
 * goes first, so a failed close leaves the row for a later tick, never a
 * `stopped` row behind a live pane that refuses every later start.
 */
async function settleAbandonedLaunch(
  agent: AgentState,
  anchor: number,
  now: number,
  sameLaunch: SameLaunch,
  deps: DeadAgentSettleDeps,
  actions: string[],
): Promise<void> {
  // A transcript index that cannot be read proves nothing either way: decide on a later tick.
  const transcriptMs = await deps.lastTranscriptWriteMs(agent.id).catch(() => undefined);
  if (transcriptMs === undefined) return;
  const launchedAt = new Date(anchor).toISOString();
  const minutes = Math.floor((now - anchor) / 60_000);
  // Some harnesses index no transcript path for a role run, so work activity since the launch counts too.
  const idleMs = deps.workIdleAgeMs(agent.id);
  const evidence = transcriptMs !== null && transcriptMs >= anchor
    ? `its harness wrote a transcript at ${new Date(transcriptMs).toISOString()}`
    : idleMs !== null && idleMs < now - anchor
      ? `its harness showed work activity at ${new Date(now - idleMs).toISOString()}`
      : null;

  if (evidence !== null) {
    if (!(await deps.markRunning(agent.id, sameLaunch))) {
      actions.push(`${ROUTINE}: did not settle ${agent.id}: its row changed (a relaunch) since the probe`);
      return;
    }
    const cause = `its launcher ended before marking it running, but ${evidence} after the launch at ${launchedAt}`;
    deps.logLifecycle(agent.id, `${ROUTINE}: settled starting → running: ${cause}`);
    const settled = deps.readAgentState(agent.id);
    if (settled) deps.notifyStatusChanged(settled, 'starting');
    actions.push(`${ROUTINE}: settled ${agent.id} starting → running (${cause})`);
    return;
  }

  // Re-read before the close: a relaunch since the probe owns the pane now.
  const current = deps.readAgentState(agent.id);
  if (!current || !sameLaunch(current)) {
    actions.push(`${ROUTINE}: did not settle ${agent.id}: its row changed (a relaunch) since the probe`);
    return;
  }
  if (!(await deps.closePane(agent.id).catch(() => false))) {
    actions.push(`${ROUTINE}: did not settle ${agent.id}: its pane could not be closed; it is checked again on a later tick`);
    return;
  }
  const reason = `launch abandoned: the process running its start ended before the agent reached running, and its harness never took a turn (no transcript or work activity since the launch at ${launchedAt}; its pane sat idle for ${minutes} min and was closed)`;
  if (!(await deps.markLaunchFailed(agent.id, reason, sameLaunch))) {
    actions.push(`${ROUTINE}: closed the abandoned pane of ${agent.id} but did not record the failed launch: its row changed or could not be written`);
    return;
  }
  deps.logLifecycle(agent.id, `${ROUTINE}: settled starting → stopped: ${reason}`);
  const settled = deps.readAgentState(agent.id);
  if (settled) deps.notifyStatusChanged(settled, 'starting');
  actions.push(`${ROUTINE}: ${agent.id} ${reason}; recorded it as a failed launch`);
  await surfaceFailedLaunch(agent, reason, false, deps);
}

async function surfaceFailedLaunch(
  agent: AgentState,
  reason: string,
  harnessStarted: boolean,
  deps: DeadAgentSettleDeps,
): Promise<void> {
  // Written once per launch: the row is now `stopped`, so it is no longer a
  // candidate, and any relaunch stamps a new launch time. A role run with no
  // issue (the sequencer) has no Needs-you item to raise.
  if (!agent.issueId || !isIssueAgent(agent)) return;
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

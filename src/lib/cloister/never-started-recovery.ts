/**
 * recoverNeverStartedWorkAgents (PAN-6792): the deacon-lite routine that
 * finishes a kickoff its launcher never finished.
 *
 * `spawnAgent` pastes the kickoff into the new pane and presses Enter from the
 * `pan start` process. When that process dies in between (a dashboard reload
 * SIGKILLs the systemd unit it runs in), the pane stays up with the kickoff
 * sitting unsent in the input box, `state.json` stays `starting` with
 * `kickoffDelivered: false`, and nothing else ever looks at it again: the
 * crash routine wants a dead pane, the stuck-agent nudge wants `running`.
 *
 * A candidate is a work or strike agent that `isNeverStarted` names (kickoff
 * undelivered past `NEVER_STARTED_AFTER_MS`, no start in flight, no session
 * transcript) whose pane the backend inventory lists, whose deacon is not
 * paused, and that is not paused, troubled or stopped by the operator.
 *
 * The repair reads the pane before it types anything:
 *
 * - a menu or permission prompt on screen: press nothing;
 * - the kickoff still held in the input box: press Enter (at most twice) and
 *   wait for the transcript, the proof that a turn started;
 * - an empty input box: deliver `initial-prompt.md` again through
 *   `deliverInitialPromptWithRetry`, which confirms the turn itself;
 * - an input box it cannot find: type nothing.
 *
 * Each launch generation gets one attempt. A success marks the kickoff
 * delivered and the agent `running`; a failure raises one Needs-you item. At
 * most one attempt per tick. Like the rest of deacon-lite, the bookkeeping is
 * in memory: a deacon restart grants one more attempt.
 */
import type { AgentState } from '../agents/agent-state-read.js';
import { getAgentResumeGateBlockReason } from '../agents/agent-state.js';
import { listAgentStates } from '../agents.js';
import { hasTranscriptSince, isNeverStarted, launchedAtMs, neverStartedReason } from '../agents/never-started.js';
import { screenComposerPayloadPresence } from '../pane-composer.js';
import { paneHasBlockingChoiceMenu } from '../pane-choice-menu.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';

const ROUTINE = 'recoverNeverStartedWorkAgents';

/**
 * After an Enter, the transcript must appear within this long. The same
 * ceiling as the kickoff's own confirmation in delivery.ts: a slow host can
 * delay the first transcript flush well past the turn's start.
 */
export const TURN_START_TIMEOUT_MS = 30_000;
export const TURN_START_POLL_MS = 500;
/** Enter presses on a held kickoff before the routine gives up. */
export const MAX_SUBMIT_PRESSES = 2;
const SCREEN_LINES = 200;

interface InventoryLike {
  panes: ReadonlyArray<{ agentId?: string }>;
}

export type KickoffResubmitResult =
  | { ok: true; via: 'enter' | 'redeliver' }
  | { ok: false; failure: string };

export interface KickoffResubmitDeps {
  readScreen: (agentId: string) => Promise<string>;
  pressEnter: (agentId: string) => Promise<void>;
  /** True when a session transcript was written at or after `sinceMs` (the launch). */
  hasTranscript: (agentId: string, workspace: string, sinceMs: number) => Promise<boolean>;
  redeliver: (agent: AgentState, prompt: string) => Promise<{ ok: boolean; failure?: string }>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface NeverStartedRecoveryDeps {
  isDeaconPaused: () => boolean;
  liveAgentInventory: () => Promise<InventoryLike | null>;
  listAgents: () => readonly AgentState[];
  isNeverStarted: (agent: AgentState, nowMs: number) => Promise<boolean>;
  gateBlockReason: (agent: AgentState) => string | null;
  readKickoffPrompt: (agentId: string) => Promise<string | null>;
  resubmit: (agent: AgentState, prompt: string) => Promise<KickoffResubmitResult>;
  markStarted: (agentId: string) => Promise<void>;
  surfaceNeedsYou: (issueId: string, reason: string, details?: Record<string, unknown>) => Promise<void>;
}

const defaultResubmitDeps: KickoffResubmitDeps = {
  readScreen: async (agentId) => {
    const { resolveAgentPaneIo } = await import('../terminal-backends/agent-pane-io.js');
    return (await resolveAgentPaneIo(agentId)).read(SCREEN_LINES);
  },
  pressEnter: async (agentId) => {
    const { resolveAgentPaneIo } = await import('../terminal-backends/agent-pane-io.js');
    await (await resolveAgentPaneIo(agentId)).sendKey('Enter');
  },
  hasTranscript: hasTranscriptSince,
  redeliver: async (agent, prompt) => {
    const { deliverInitialPromptWithRetry } = await import('../agents/delivery.js');
    return deliverInitialPromptWithRetry(agent.id, prompt, `deacon-lite:${ROUTINE}`, agent.deliveryMethod);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Get the held or lost kickoff in front of the harness and wait for its turn.
 * Never types into a screen it cannot read, and never pastes a second copy
 * over a kickoff that is still in the input box.
 */
export async function resubmitKickoff(
  agent: AgentState,
  prompt: string,
  overrides: Partial<KickoffResubmitDeps> = {},
): Promise<KickoffResubmitResult> {
  const deps: KickoffResubmitDeps = { ...defaultResubmitDeps, ...overrides };
  const read = async (): Promise<string | { failure: string }> => {
    try {
      return await deps.readScreen(agent.id);
    } catch (err) {
      return { failure: `could not read the pane (${errorMessage(err)}); nothing was typed` };
    }
  };

  const first = await read();
  if (typeof first !== 'string') return { ok: false, failure: first.failure };
  if (paneHasBlockingChoiceMenu(first)) {
    return { ok: false, failure: 'a menu or permission prompt is on screen; no key was pressed' };
  }
  const presence = screenComposerPayloadPresence(first, prompt);
  if (presence === 'unproven') {
    return { ok: false, failure: 'could not find the input box on screen; nothing was typed' };
  }

  if (presence === 'absent') {
    try {
      const delivery = await deps.redeliver(agent, prompt);
      return delivery.ok
        ? { ok: true, via: 'redeliver' }
        : { ok: false, failure: `redelivering the kickoff failed: ${delivery.failure ?? 'no reason given'}` };
    } catch (err) {
      return { ok: false, failure: `redelivering the kickoff failed: ${errorMessage(err)}` };
    }
  }

  // The kickoff is held in the input box: submit it, never paste it again.
  const since = launchedAtMs(agent) ?? Number.NEGATIVE_INFINITY;
  const waitForTurn = async (): Promise<boolean> => {
    const deadline = deps.now() + TURN_START_TIMEOUT_MS;
    for (;;) {
      if (await deps.hasTranscript(agent.id, agent.workspace, since).catch(() => false)) return true;
      if (deps.now() >= deadline) return false;
      await deps.sleep(TURN_START_POLL_MS);
    }
  };
  for (let press = 1; ; press += 1) {
    try {
      await deps.pressEnter(agent.id);
    } catch (err) {
      return { ok: false, failure: `pressing Enter failed: ${errorMessage(err)}` };
    }
    if (await waitForTurn()) return { ok: true, via: 'enter' };

    const screen = await read();
    if (typeof screen !== 'string') return { ok: false, failure: screen.failure };
    if (paneHasBlockingChoiceMenu(screen)) {
      return { ok: false, failure: 'a menu or permission prompt appeared after Enter; no further key was pressed' };
    }
    if (screenComposerPayloadPresence(screen, prompt) !== 'present') {
      // The input box took the kickoff: the turn is under way and its transcript is late. Never press again.
      if (await waitForTurn()) return { ok: true, via: 'enter' };
      return {
        ok: false,
        failure: `the input box took the kickoff but no transcript appeared within ${(2 * TURN_START_TIMEOUT_MS) / 1000} s`,
      };
    }
    if (press >= MAX_SUBMIT_PRESSES) {
      return {
        ok: false,
        failure: `the kickoff is still in the input box after ${MAX_SUBMIT_PRESSES} Enter presses`,
      };
    }
  }
}

const defaultDeps: NeverStartedRecoveryDeps = {
  isDeaconPaused: () => isDeaconGloballyPaused(),
  liveAgentInventory: async () => (await import('../terminal-backends/inventory.js')).liveAgentInventory(),
  listAgents: () => listAgentStates(),
  isNeverStarted: (agent, nowMs) => isNeverStarted(agent, nowMs),
  // Paused, troubled and stopped-by-user hold the resubmit. Failure backoff does
  // not: this routine makes one attempt per launch, not a retry loop.
  gateBlockReason: (agent) => {
    const block = getAgentResumeGateBlockReason(agent);
    return block && block.gate !== 'failure-backoff' ? block.reason : null;
  },
  readKickoffPrompt: async (agentId) => {
    const [{ readFile }, { join }, { getAgentDir }] = await Promise.all([
      import('node:fs/promises'),
      import('node:path'),
      import('../agents/agent-state-read.js'),
    ]);
    return readFile(join(getAgentDir(agentId), 'initial-prompt.md'), 'utf-8').catch(() => null);
  },
  resubmit: (agent, prompt) => resubmitKickoff(agent, prompt),
  markStarted: async (agentId) => {
    const { getAgentState } = await import('../agents/agent-state-read.js');
    const { markAgentRunning, saveAgentStateSync } = await import('../agents/agent-state.js');
    const fresh = getAgentState(agentId);
    if (!fresh) return;
    fresh.kickoffDelivered = true;
    if (fresh.status === 'starting') {
      try {
        markAgentRunning(fresh);
      } catch (err) {
        console.warn(`[deacon-lite] ${ROUTINE}: ${agentId} kickoff landed but it could not be marked running: ${errorMessage(err)}`);
      }
    }
    saveAgentStateSync(fresh);
  },
  surfaceNeedsYou: async (issueId, reason, details) => {
    const { surfaceIssueFeedbackNeedsYou } = await import('./feedback-target.js');
    await surfaceIssueFeedbackNeedsYou(issueId, reason, details);
  },
};

// ============================================================================
// In-memory state
// ============================================================================

/** Launch generations already given their one attempt, per agent. */
const attemptedGenerations = new Map<string, Set<string>>();
/** The last gate hold reported per agent, so a hold is logged once per change. */
const reportedGateHold = new Map<string, string>();

export function __resetNeverStartedRecoveryStateForTests(): void {
  attemptedGenerations.clear();
  reportedGateHold.clear();
}

function launchGeneration(agent: AgentState): string {
  return `${agent.startedAt}|${agent.launchStartedAt ?? ''}|${agent.lastResumeAt ?? ''}`;
}

/** Sort key, oldest launch first; a record with no launch time sorts first. */
function launchOrderMs(agent: AgentState): number {
  return launchedAtMs(agent) ?? Number.MIN_SAFE_INTEGER;
}

// ============================================================================
// The routine
// ============================================================================

export async function recoverNeverStartedWorkAgents(
  now = Date.now(),
  overrides: Partial<NeverStartedRecoveryDeps> = {},
): Promise<string[]> {
  const deps: NeverStartedRecoveryDeps = { ...defaultDeps, ...overrides };
  const actions: string[] = [];
  try {
    await runOnce(now, deps, actions);
  } catch (err) {
    // Never throw: a throw here would abort every routine after it in the tick.
    console.error(`[deacon-lite] ${ROUTINE} failed:`, err);
  }
  return actions;
}

async function runOnce(now: number, deps: NeverStartedRecoveryDeps, actions: string[]): Promise<void> {
  if (deps.isDeaconPaused()) return;

  const agents = deps.listAgents().filter((agent) =>
    (agent.role === 'work' || agent.role === 'strike')
    && agent.kickoffDelivered === false
    && (agent.status === 'starting' || agent.status === 'running'));
  const ids = new Set(agents.map((agent) => agent.id));
  for (const id of attemptedGenerations.keys()) if (!ids.has(id)) attemptedGenerations.delete(id);
  for (const id of reportedGateHold.keys()) if (!ids.has(id)) reportedGateHold.delete(id);
  if (agents.length === 0) return;

  let inventory: InventoryLike | null;
  try {
    inventory = await deps.liveAgentInventory();
  } catch {
    inventory = null;
  }
  // Indeterminate: a pane we cannot see is not one we may type into.
  if (inventory === null) return;
  const liveIds = new Set(inventory.panes.map((pane) => pane.agentId).filter((id): id is string => !!id));

  const ordered = [...agents].sort((a, b) => launchOrderMs(a) - launchOrderMs(b));
  for (const agent of ordered) {
    if (!liveIds.has(agent.id)) continue; // a dead pane belongs to the crash and settle routines
    const generation = launchGeneration(agent);
    if (attemptedGenerations.get(agent.id)?.has(generation)) continue;
    if (!(await deps.isNeverStarted(agent, now))) continue;

    const blocked = deps.gateBlockReason(agent);
    if (blocked !== null) {
      const hold = `${generation}|${blocked}`;
      if (reportedGateHold.get(agent.id) !== hold) {
        reportedGateHold.set(agent.id, hold);
        actions.push(`${ROUTINE}: ${agent.id} never started, but its kickoff is not resubmitted: ${blocked}`);
      }
      continue;
    }
    reportedGateHold.delete(agent.id);

    // Spend the one attempt before acting, so a resubmit that outlives the tick never runs twice.
    const attempted = attemptedGenerations.get(agent.id) ?? new Set<string>();
    attempted.add(generation);
    attemptedGenerations.set(agent.id, attempted);

    const why = neverStartedReason(agent, now);
    const prompt = await deps.readKickoffPrompt(agent.id);
    if (prompt === null || prompt.trim() === '') {
      actions.push(`${ROUTINE}: ${agent.id} never started and has no initial-prompt.md to resubmit; raised a Needs-you item`);
      await surfaceNeedsYouSafely(deps, agent, `work agent ${agent.id} never started (${why}), and its kickoff prompt is missing. Run pan tell ${agent.id} with its task, or restart it.`);
      return;
    }

    let result: KickoffResubmitResult;
    try {
      result = await deps.resubmit(agent, prompt);
    } catch (err) {
      result = { ok: false, failure: errorMessage(err) };
    }

    if (result.ok) {
      try {
        await deps.markStarted(agent.id);
      } catch (err) {
        console.error(`[deacon-lite] ${ROUTINE}: could not record the kickoff of ${agent.id}:`, err);
      }
      actions.push(`${ROUTINE}: ${agent.id} never started (${why}); ${result.via === 'enter' ? 'submitted the kickoff held in its input box' : 'redelivered its kickoff'} and its turn started`);
      return;
    }

    actions.push(`${ROUTINE}: ${agent.id} never started (${why}); resubmitting the kickoff failed (${result.failure}); raised a Needs-you item`);
    await surfaceNeedsYouSafely(deps, agent, `work agent ${agent.id} never started (${why}), and resubmitting its kickoff failed: ${result.failure}. Open its terminal, or run pan tell ${agent.id} to deliver the task.`);
    return;
  }
}

async function surfaceNeedsYouSafely(deps: NeverStartedRecoveryDeps, agent: AgentState, reason: string): Promise<void> {
  if (!agent.issueId) return;
  try {
    await deps.surfaceNeedsYou(agent.issueId, reason, { agentId: agent.id, source: ROUTINE });
  } catch (err) {
    console.error(`[deacon-lite] ${ROUTINE}: could not raise Needs-you for ${agent.id}:`, err);
  }
}

/**
 * checkStuckWorkAgents (PAN-3917 FR-11, PAN-6963): the Deacon patrol's
 * stuck-work-agent nudge, moved out of deacon-lite.ts (which re-exports it)
 * to keep that file under its size ceiling. See docs/PIPELINE-GATES.md,
 * "checkStuckWorkAgents".
 */
import { listAgentStates } from '../agents.js';
import { getIssuePause } from '../agents/agent-state.js';
import { readAgentConnectionBreak } from '../agents/connection-break.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { isIdle } from '../agents/liveness.js';
import { liveAgentInventory } from '../terminal-backends/inventory.js';
import { countUnpushedCommits } from '../workspaces/git-state.js';
import type { DeaconTickContext } from './deacon-tick-context.js';
import { pipelineRunInFlight, tryReadPipelineJournal } from './pipeline-journal.js';
import { readOpenPlanWork, type OpenPlanWork } from './stuck-work-remaining.js';
import { remainingTasksWaitOnRelease } from '../orders/release-reconcile.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { readOperatorPushWait } from './operator-push-wait.js';

// ============================================================================
// checkStuckWorkAgents (FR-11, PAN-6963): a running work agent that has gone
// quiet gets one nudge, at most once an hour, on either trigger:
//   - unpushed commits: idle 20+ minutes with commits not on its upstream;
//   - remaining work: its plan still has an item to work on and no
//     verification or review run is in flight. An agent that follows
//     roles/work.md pushes each item before closing it, so stopping between
//     items leaves nothing unpushed and only this trigger sees it. When the
//     agent stopped between items (no item claimed) and the backend says the
//     turn ended (Herdr reads a Claude Code pane `idle` or `done`), 5 minutes
//     of stale work activity is enough; otherwise (mid-item, which may be a
//     backgrounded gate run, tmux, or a harness Herdr does not track) the
//     20-minute rule applies.
// An operator-paused issue and a Herdr `blocked` pane (waiting on a person)
// are never nudged. PAN-7128: neither is an agent whose workspace has an open
// operator-push wait, and an operator-push issue's unpushed commits are the
// plan, not a trigger.
// ============================================================================

const STUCK_IDLE_MINUTES_DEFAULT = 20;
const STUCK_IDLE_THRESHOLD_MS = STUCK_IDLE_MINUTES_DEFAULT * 60_000;
const TURN_ENDED_IDLE_MINUTES = 5;
const TURN_ENDED_IDLE_THRESHOLD_MS = TURN_ENDED_IDLE_MINUTES * 60_000;
const STUCK_NUDGE_COOLDOWN_MS = 60 * 60_000; // one nudge per agent per hour
/** Backend pane states that mean the harness's turn ended (Herdr, Claude Code panes). */
const TURN_ENDED_PANE_STATES: ReadonlySet<string> = new Set(['idle', 'done']);
/** Herdr's state for a pane waiting on a person (a question or permission prompt). */
const WAITING_ON_PERSON_PANE_STATE = 'blocked';

const lastStuckNudgeAt = new Map<string, number>();

/** Test seam: clear the per-agent nudge cooldown between test cases. */
export function __resetStuckWorkAgentCooldownForTests(): void {
  lastStuckNudgeAt.clear();
}

function stuckNudgeMessage(idleMinutes: number, unpushedCommits: number): string {
  return `You've been idle for ${idleMinutes}+ minutes with ${unpushedCommits} commit(s) not pushed to your upstream branch. ` +
    'Continue your work, or push and open a PR if it is ready.';
}

function remainingWorkNudgeMessage(idleMinutes: number, issueId: string, work: OpenPlanWork): string {
  const { id, title } = work.nextItem;
  const next = work.inProgress
    ? `Item \`${id}\` (${title}) is still in progress: finish it, close it with \`pan task done\`, then claim the next item. `
    : `The next is \`${id}\` (${title}): claim it with \`pan task claim ${issueId} ${id}\` and continue. `;
  return `You've been idle for ${idleMinutes}+ minutes and your plan still has ${work.openCount} open item(s). ` + next +
    'Finishing an item is not a reason to stop: do not end your turn for a progress report. ' +
    'Report only when every item is done and you have run `pan done`, or when you are blocked.';
}

/** PAN-6963: a verification or review run in flight means the agent is waiting on the pipeline, not stuck. */
function pipelineRunPending(workspace: string): boolean {
  const entries = tryReadPipelineJournal(workspace);
  return entries === null || pipelineRunInFlight(entries);
}

export async function checkStuckWorkAgents(now = Date.now(), tick?: DeaconTickContext): Promise<string[]> {
  const actions: string[] = [];
  const workAgents = tick?.getAgentStatesFiltered({ role: 'work', status: 'running' })
    ?? listAgentStates({ role: 'work', status: 'running' });
  // A nudge can only reach an agent the backend still hosts. An unreadable
  // inventory is indeterminate: nudge nobody rather than message the dead.
  const inventory = await (tick?.getInventory() ?? liveAgentInventory());
  if (inventory === null) return actions;
  const paneStates = new Map(inventory.panes.map((pane) => [pane.agentId, pane.state]));

  for (const agent of workAgents) {
    if (!agent.workspace) continue;
    const paneState = paneStates.get(agent.id);
    if (paneState === undefined || paneState === WAITING_ON_PERSON_PANE_STATE) continue;
    const turnEnded = TURN_ENDED_PANE_STATES.has(paneState);
    const idleLong = isIdle(agent.id, STUCK_IDLE_THRESHOLD_MS, now);
    if (!idleLong && !(turnEnded && isIdle(agent.id, TURN_ENDED_IDLE_THRESHOLD_MS, now))) continue;

    const lastNudge = lastStuckNudgeAt.get(agent.id);
    if (lastNudge !== undefined && now - lastNudge < STUCK_NUDGE_COOLDOWN_MS) continue;
    // PAN-7651: the connection to Claude broke; the dashboard's connection-break service writes to this agent.
    if (await readAgentConnectionBreak(agent)) continue;
    // An operator pause is a decision already made; an unreadable pause is not license to nudge.
    if (getIssuePause(agent.issueId).status !== 'unpaused') continue;
    // PAN-6944: an agent whose every remaining task waits on a release is waiting, not stuck.
    if (remainingTasksWaitOnRelease(agent)) continue;
    if (readOperatorPushWait(agent.workspace)) continue;

    let message: string | null = null;
    let action = '';
    if (idleLong && issuePushPolicy(agent.issueId) !== 'operator') {
      let ahead: number | null = null;
      try {
        ahead = await countUnpushedCommits(agent.workspace); // PAN-6441: rev-list only, no status or log
      } catch {
        ahead = null;
      }
      if (ahead) {
        message = stuckNudgeMessage(STUCK_IDLE_MINUTES_DEFAULT, ahead);
        action = `idle ${STUCK_IDLE_MINUTES_DEFAULT}+ min, ${ahead} unpushed commit(s)`;
      }
    }

    if (message === null) {
      const work = await readOpenPlanWork(agent.workspace);
      if (!work || pipelineRunPending(agent.workspace)) continue;
      // The 5-minute rule is for an agent between items; mid-item it may be waiting on a backgrounded run.
      if (!idleLong && work.inProgress) continue;
      const idleMinutes = idleLong ? STUCK_IDLE_MINUTES_DEFAULT : TURN_ENDED_IDLE_MINUTES;
      message = remainingWorkNudgeMessage(idleMinutes, agent.issueId, work);
      action = `idle ${idleMinutes}+ min, ${work.openCount} open item(s), next ${work.nextItem.id}`;
    }

    try {
      await deliverAgentMessage(agent.id, message, 'deacon-lite:checkStuckWorkAgents');
      lastStuckNudgeAt.set(agent.id, now);
      actions.push(`checkStuckWorkAgents: nudged ${agent.id} (${action})`);
    } catch (err) {
      console.error(`[deacon-lite] Failed to nudge stuck work agent ${agent.id}:`, err);
    }
  }

  return actions;
}

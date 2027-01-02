import { readFile, unlink } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { Effect } from 'effect';
import { emitActivityEntry } from '../activity-logger.js';
import { loadConfigSync } from '../config-yaml.js';
import type { RuntimeName } from '../runtimes/types.js';
import { hostTerminalBackendName } from '../terminal-backends/select.js';
import type { TerminalBackendName } from '../terminal-backends/types.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { resolvePtySupervisorScriptPath } from '../channels/pty-supervisor-locate.js';
import { getOverdeckHome } from '../paths.js';
import { writePtyToken } from '../pty-token.js';
import { buildResumeContract, type ResumeCause } from '../resume-contract.js';
import {
  getAgentDir,
  getAgentState,
  recordAgentFailure,
  saveAgentState,
  saveAgentStateSync,
  type AgentState,
  type Role,
} from './agent-state.js';

interface SupervisorChannelsSpawnOptions {
  issueId: string;
  workspace: string;
  role?: Role;
  model?: string;
  harness?: RuntimeName;
  allowHost?: boolean;
  /**
   * Terminal backend this launch goes to (PAN-3917 W12). Required for the
   * Herdr ineligibility rule; omitted callers are treated as tmux.
   */
  backend?: TerminalBackendName;
}

export function buildDefaultResumeContinueMessage(issueId: string): string {
  return `You are resuming work on ${issueId}. Read .pan/continue.json for context and pick up where you left off — do not wait for further instructions.`;
}

/** Completed marker check: the agent dir's own markers, or the workspace's. */
export function hasCompletionMarkerForAgent(state: AgentState): boolean {
  const agentDir = getAgentDir(state.id);
  if (existsSync(join(agentDir, 'completed')) || existsSync(join(agentDir, 'completed.processed'))) return true;
  const workspace = state.workspace;
  if (workspace && (existsSync(join(workspace, '.pan', 'completed')) || existsSync(join(workspace, '.pan', 'completed.processed')))) return true;
  return false;
}

/**
 * PAN-2974 (root cause B): the resume kickoff is phase-aware. Telling an agent
 * whose work was already handed off (completed marker) to "pick up where you
 * left off — do not wait for further instructions" makes it re-drive pipeline
 * stages on its own authority — 2026-07-21 MIN-882: a post-reboot resume
 * re-ran verification, restored config, and fired `pan review request` /
 * `pan review restart` while the operator was mid-UAT on finished work.
 * A handed-off agent gets a PASSIVE restore instead; only agents that crashed
 * mid-implementation get the aggressive kickoff.
 */
export function buildResumeContinueMessage(state: AgentState): string {
  const issueId = state.issueId;
  if (hasCompletionMarkerForAgent(state)) {
    return [
      `Your session for ${issueId} was restored after a restart.`,
      `The work was already handed off — a completed marker exists. Do NOT re-drive pipeline stages (review, test, verify, merge) on your own authority.`,
      `Stay available for the operator and act only on new instructions.`,
    ].join(' ');
  }
  return buildDefaultResumeContinueMessage(issueId);
}

export async function buildResumeMessageForAgent(
  state: AgentState,
  fallbackMessage: string,
  callerMessage?: string,
  cause: ResumeCause = state.stoppedByUser === true ? 'operator' : callerMessage ? 'message' : 'system',
): Promise<{ message?: string; redeliveringKickoff: boolean; error?: string }> {
  const contract = buildResumeContract(cause);
  if (state.role !== 'work' || state.kickoffDelivered !== false) {
    return { message: `${callerMessage ?? fallbackMessage}\n\n${contract}`, redeliveringKickoff: false };
  }

  const promptPath = join(getAgentDir(state.id), 'initial-prompt.md');
  try {
    const kickoffPrompt = await readFile(promptPath, 'utf-8');
    const suffix = callerMessage
      ? `\n\n---\n\nAdditional message delivered during resume:\n\n${callerMessage}`
      : '';
    return { message: `${kickoffPrompt}${suffix}\n\n${contract}`, redeliveringKickoff: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      redeliveringKickoff: true,
      error: `kickoff prompt missing at ${promptPath}: ${reason}`,
    };
  }
}

export function markKickoffRedelivered(state: AgentState): void {
  state.kickoffDelivered = true;
  saveAgentStateSync(state);
}

export async function recordKickoffDeliveryFailure(state: AgentState, issueId: string, source: Role | 'work-agent'): Promise<void> {
  await Effect.runPromise(recordAgentFailure(state.id, 'kickoff delivery failed'));
  const failedState = getAgentState(state.id);
  if (failedState) {
    failedState.status = 'running';
    failedState.kickoffDelivered = false;
    await Effect.runPromise(saveAgentState(failedState));
  }
  state.status = 'running';
  state.kickoffDelivered = false;
  emitActivityEntry({
    source,
    level: 'error',
    audience: 'feed',
    message: `${state.id}: kickoff delivery failed`,
    issueId,
  });
}

interface SupervisorDecision {
  eligible: boolean;
  reason?: string;
}

export function decideSupervisorForWorkAgent(
  agentId: string,
  options: SupervisorChannelsSpawnOptions,
  state: AgentState,
): SupervisorDecision {
  const log = (eligible: boolean, reason?: string): void => {
    const tag = eligible ? 'supervisor:eligible' : `supervisor:ineligible:${reason ?? 'unknown'}`;
    console.log(`[${agentId}] ${tag}`);
  };

  // PAN-3917 W12: the PTY supervisor is a TMUX-ONLY delivery mechanism.
  // node-pty allocates a second pseudo-terminal for the harness, so the pane's
  // own foreground process stays `node <pty-supervisor.js>` and Herdr's
  // detector — which reads the pane's foreground process, not its title
  // (verified live 2026-09-19: the supervisor pane set the correct
  // `✳ agent-…` terminal title and was still never detected) — never sees
  // `claude`. `startAgent` then times out and closes the pane, which is how
  // `pan start PAN-3705` died. Herdr needs none of what the supervisor
  // provides: `agent.prompt` delivers, `agent.get`/`agent.list` report
  // liveness, and `terminal.session.observe` streams the terminal.
  if (options.backend === 'herdr') {
    log(false, 'herdr-backend');
    return { eligible: false, reason: 'herdr-backend' };
  }

  if (state.role !== 'work' && state.role !== 'strike') {
    log(false, 'not-a-work-or-strike-agent');
    return { eligible: false, reason: 'not-a-work-or-strike-agent' };
  }

  if (process.env.OVERDECK_DOCKER_WORKSPACE === '1' || process.env.PAN_DOCKER === '1') {
    log(false, 'docker-not-supported-yet');
    return { eligible: false, reason: 'docker-not-supported-yet' };
  }

  const behavior = state.harness ? getHarnessBehavior(state.harness) : null;
  if (!behavior?.supportsPtySupervisor) {
    const reason = `harness-${state.harness ?? 'unknown'}`;
    log(false, reason);
    return { eligible: false, reason };
  }

  // Codex's app-server transport never wraps the launcher in the PTY
  // supervisor (the app-server branch of buildCodexCommand skips the wrap), so
  // a supervisor stamp here would project a strict 'supervisor' deliveryMethod
  // with no socket behind it — every state-routed delivery then died with
  // socket-missing (the PAN-3743 review-loop stall). Only the work-tui
  // transport gets a real supervisor. Matches the launcher's own source of
  // truth (getCodexLauncherFields reads the merged config the same way) and
  // the conversation-side precedent in shouldUseSupervisorForConversation.
  if (state.harness === 'codex' && loadConfigSync().config.codex?.transport !== 'tui') {
    log(false, 'codex-app-server-transport');
    return { eligible: false, reason: 'codex-app-server-transport' };
  }

  log(true);
  return { eligible: true };
}

export async function prepareSupervisorForFreshLaunch(
  agentId: string,
  options: SupervisorChannelsSpawnOptions,
  state: AgentState,
): Promise<{ useSupervisor: boolean; supervisorScriptPath?: string }> {
  const backend = options.backend ?? (await hostTerminalBackendName());
  const supervisorDecision = decideSupervisorForWorkAgent(agentId, { ...options, backend }, state);
  if (!supervisorDecision.eligible) {
    delete state.supervisorEnabled;
    return { useSupervisor: false };
  }

  const supervisorScriptPath = resolvePtySupervisorScriptPath();
  await writePtyToken(agentId);
  state.supervisorEnabled = true;
  return { useSupervisor: true, supervisorScriptPath };
}

export async function prepareSupervisorForRelaunch(
  agentId: string,
  state: AgentState,
  model: string,
  harness: RuntimeName,
): Promise<{ useSupervisor: boolean; supervisorScriptPath?: string }> {
  // PAN-3257: decide eligibility fresh, exactly like a new spawn — never gate
  // on the persisted supervisorEnabled flag. A state write that lost the flag
  // (observed after the PAN-1837 crash-resume) would otherwise permanently
  // downgrade the agent to tmux-only delivery while its stale supervisor
  // socket kept refusing every connection. Eligibility itself is cheap and
  // deterministic (role, harness, docker), so re-deriving it cannot drift.
  const relaunchState: AgentState = { ...state, model, harness };
  const supervisorDecision = decideSupervisorForWorkAgent(agentId, {
    issueId: state.issueId || agentId.replace(/^agent-/, '').toUpperCase(),
    workspace: state.workspace,
    role: state.role,
    model,
    harness,
    allowHost: state.hostOverride,
    // W12: a relaunch re-derives the backend exactly like a fresh spawn, so a
    // Herdr host never re-wraps the harness and re-breaks its detector.
    backend: await hostTerminalBackendName(),
  }, relaunchState);
  if (!supervisorDecision.eligible) {
    delete state.supervisorEnabled;
    // A supervisor-less relaunch must not leave a dead socket behind: the
    // delivery tiers probe the socket path first, and a stale file turns
    // every probe into ECONNREFUSED instead of a clean socket-missing
    // fall-through to tmux.
    await removeStaleSupervisorSocket(agentId);
    return { useSupervisor: false };
  }

  const supervisorScriptPath = resolvePtySupervisorScriptPath();
  await writePtyToken(agentId);
  state.supervisorEnabled = true;
  return { useSupervisor: true, supervisorScriptPath };
}

/** Remove a dead supervisor socket so delivery probes fail fast to the next tier (PAN-3257). */
async function removeStaleSupervisorSocket(agentId: string): Promise<void> {
  const socketPath = join(getOverdeckHome(), 'sockets', `pty-${agentId}.sock`);
  try {
    await unlink(socketPath);
    console.log(`[${agentId}] removed stale supervisor socket at ${socketPath}`);
  } catch { /* absent — nothing to clean */ }
}

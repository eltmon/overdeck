import { access } from 'node:fs/promises';
import { Effect } from 'effect';
import { getAgentState, getAgentRuntimeState, getLatestSessionId, normalizeAgentId } from './agents.js';
import { hasCompletionMarkerForAgent } from './agents/supervisor-channels.js';
import { claudeSessionTranscriptExists } from './runtimes/storage/claude-code.js';
import { getPrFacts } from './cloister/pr-facts.js';
import { isAlive, isLiveOnRecordEvidence } from './agents/liveness.js';
import { freshLaunchCommand } from './agents/agent-state-read.js';

export type WorkAgentOperation = 'start' | 'resume' | 'restart_with_context' | 'reset_session';
export type WorkAgentRecommendedAction = 'start' | 'resume' | 'restart_with_context' | 'reset_session' | 'none';

function sessionResetRequiredReason(agentId: string, agentOrIssueId: string): string {
  return `Agent ${agentId} has a resumable Claude session. Use 'pan resume ${agentOrIssueId}' to continue it, or run 'pan reset-session ${agentOrIssueId}' before starting a new session.`;
}

function canStartFresh(lifecycle: WorkAgentLifecycleState, fresh: boolean): boolean {
  return lifecycle.canStartFresh || (fresh && lifecycle.requiresSessionResetBeforeFreshStart);
}

/**
 * PAN-3555: a failed verification, blocked/failed review, failed test, or failed
 * UAT after the handoff makes the warm session the rework target (the same
 * condition PAN-2668 uses to clear stoppedByUser for feedback delivery). Since
 * 2026-09-21 a handed-off agent is resumable regardless; this verdict now only
 * selects the more specific reason text in the async door.
 */
export async function issueOwesRework(issueId: string | undefined): Promise<boolean> {
  if (!issueId) return false;
  try {
    return (await getPrFacts(issueId)).changesRequested;
  } catch {
    return false;
  }
}

export interface WorkAgentLifecycleState {
  agentId: string;
  hasAgentState: boolean;
  /** The agent has a live pane on its terminal backend (Herdr or tmux). */
  hasLivePane: boolean;
  /**
   * @deprecated Misnamed alias of `hasLivePane`: true for a live pane on either
   * backend, not only a tmux session. Still populated for compatibility (#4105).
   */
  hasLiveTmuxSession: boolean;
  hasSavedSession: boolean;
  hasResumableTranscript: boolean;
  hasWorkspace: boolean;
  isOrphaned: boolean;
  isRunning: boolean;
  /** Agent has a live tmux session and running status, but its runtime is idle or
   * suspended — meaning the model stopped producing output (e.g. model errors).
   * The session should be restarted via resume rather than messaged via pan tell. */
  isRunningButStuck: boolean;
  isStopped: boolean;
  isCompleted: boolean;
  isCrashed: boolean;
  /** Agent ran `pan done` and a completion marker exists — its work is handed
   * off. A handed-off agent is never offered a plain resume (PAN-3334): there
   * is nothing to continue, the resume only relaunches a huge transcript that
   * the harness compacts, and the session then strands (continuation nets
   * correctly refuse to re-drive handed-off agents, PAN-2974). The review →
   * feedback loop is unaffected — it resurrects through `resumeAgent()`
   * directly, not through this read door. */
  handedOff: boolean;
  runtimeState: string;
  agentStatus: string;
  canStartFresh: boolean;
  /** True when the session can be resumed (stopped, crashed, or running-but-stuck).
   * Always false when `isRunning` is true — a live, active session is not resumable. */
  canResumeSession: boolean;
  canRestartWithContext: boolean;
  canResetSession: boolean;
  requiresSessionResetBeforeFreshStart: boolean;
  recommendedAction: WorkAgentRecommendedAction;
  reason?: string;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Snapshot an agent's lifecycle: running, resumable, restartable, and the recommended action. */
export async function getWorkAgentLifecycleState(agentOrIssueId: string): Promise<WorkAgentLifecycleState> {
  const agentId = normalizeAgentId(agentOrIssueId);
  const agentState = getAgentState(agentId);
  const runtimeState = await Effect.runPromise(getAgentRuntimeState(agentId));
  const hasAgentState = !!agentState;
  const sessionId = getLatestSessionId(agentId) ?? null;
  const hasSavedSession = !!sessionId;
  // PAN-3849 (W32): liveness comes from the single backend-aware oracle
  // (Herdr or tmux, PAN-3926) — a remain-on-exit zombie pane (session alive,
  // harness process gone) reads as NOT live, so a dead shell classifies as
  // crashed/orphaned instead of running. PAN-6320: a failed probe
  // (runtime-indeterminate) counts as live only when the agent's own record
  // says starting or running, so the classifier never offers a fresh start
  // over a healthy agent. With no record, or a stopped one, no agent exists to
  // be live, and an unsure probe must not block the start (it did for
  // PAN-6315: no state, indeterminate probe, auto-start refused).
  const verdict = await isAlive(agentId);
  const hasLiveTmuxSession = isLiveOnRecordEvidence(verdict, agentState?.status);
  const hasWorkspace = !!agentState?.workspace && await pathExists(agentState.workspace);
  const hasResumableTranscript = !sessionId
    || (!!agentState?.harness && agentState.harness !== 'claude-code')
    || !agentState?.workspace
    || claudeSessionTranscriptExists(agentState.workspace, sessionId);
  const agentStatus = agentState?.status || 'unknown';
  const runtime = runtimeState?.state || 'uninitialized';
  const isCompleted = runtimeState?.resolution === 'completed';
  const isStopped = agentStatus === 'stopped' || agentStatus === 'error' || isCompleted || runtime === 'stopped' || runtime === 'idle' || runtime === 'suspended';
  const isRunning = agentStatus === 'running' && hasLiveTmuxSession;
  const isCrashed = agentStatus === 'running' && !hasLiveTmuxSession;
  const isRunningButStuck = isRunning && (runtime === 'idle' || runtime === 'suspended');
  const hasResumableBackingState = hasAgentState && hasWorkspace;
  const handedOff = agentState ? hasCompletionMarkerForAgent(agentState) : false;
  // PAN-3555: "owed rework" is the PR's `CHANGES_REQUESTED`, which only this
  // async door can ask the forge for. It no longer gates resume (handed-off
  // agents are resumable, 2026-09-21) — it only picks the more specific reason
  // text below.
  const owesRework = handedOff && await issueOwesRework(agentState?.issueId);
  const canWarmResumeAfterHandoff = owesRework && !isRunning && hasSavedSession && hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed);
  const isOrphaned = !hasLiveTmuxSession && (
    (hasSavedSession && !hasResumableBackingState)
    || (hasAgentState && !hasWorkspace)
  );
  // A saved resumable session is never discarded by a plain start. The explicit
  // --fresh intent is evaluated by assertCanStartFresh before the state wipe.
  const requiresSessionResetBeforeFreshStart = hasSavedSession && hasResumableTranscript && !hasLiveTmuxSession && hasResumableBackingState && (isStopped || isCrashed);

  let recommendedAction: WorkAgentRecommendedAction = 'start';
  let reason: string | undefined;

  if (isRunningButStuck) {
    recommendedAction = 'resume';
    reason = `Agent ${agentId} has a live session but its runtime is ${runtime} — it is no longer making progress. Use 'pan resume ${agentOrIssueId}' to restart it.`;
  } else if (hasLiveTmuxSession && agentStatus === 'running') {
    recommendedAction = 'none';
    reason = `Agent ${agentId} is already running. Use 'pan tell' to message it.`;
  } else if (canWarmResumeAfterHandoff) {
    recommendedAction = 'resume';
    reason = `Agent ${agentId} handed off its work but its pull request has changes requested. Use 'pan resume ${agentOrIssueId}' to continue its warm session with the pending feedback (PAN-3555).`;
  } else if (handedOff) {
    // A handed-off agent's saved session stays resumable so the operator can
    // keep talking to it; the review → feedback loop resurrects through
    // resumeAgent() directly either way (PAN-2974).
    const warmResumable = hasSavedSession && hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed);
    recommendedAction = warmResumable ? 'resume' : 'none';
    reason = warmResumable
      ? `Agent ${agentId} finished and handed off its work (completion marker on disk). Use 'pan resume ${agentOrIssueId}' to continue its saved session, or 'pan start ${agentOrIssueId} --fresh' to start over.`
      : `Agent ${agentId} finished and handed off its work (completion marker on disk) and has no resumable saved session. Start over with 'pan start ${agentOrIssueId} --fresh'.`;
  } else if (hasLiveTmuxSession && !isStopped && agentStatus !== 'running') {
    // PAN-6320: a live pane blocks the start while the record is not
    // `running` (no record, or `starting`). The later "Start Agent will
    // create a fresh session" branches would contradict the refusal, so name
    // the pane here.
    recommendedAction = 'none';
    reason = verdict.alive
      ? `Agent ${agentId} cannot start fresh: its pane is still live (${hasAgentState ? `status ${agentStatus}` : 'no agent record'}). Wait for it to finish starting, or stop it with 'pan kill ${agentOrIssueId}'.`
      : `Agent ${agentId} cannot start fresh: its liveness probe could not answer and its record says ${agentStatus}, so its pane may still be live. Retry shortly, or stop it with 'pan kill ${agentOrIssueId}'.`;
  } else if (hasLiveTmuxSession && isStopped) {
    recommendedAction = 'resume';
    reason = `Agent ${agentId} has a live tmux session but is stopped. Use 'pan resume ${agentOrIssueId}' to continue or 'pan start ${agentOrIssueId}' will kill the session and start fresh.`;
  } else if (isOrphaned) {
    recommendedAction = 'start';
    reason = hasSavedSession
      ? `Agent ${agentId} has stale/orphaned session metadata without a resumable workspace-backed agent state. Start Agent should create a fresh session.`
      : `Agent ${agentId} is an orphaned placeholder/stale record. Start Agent should create a fresh session.`;
  } else if (requiresSessionResetBeforeFreshStart) {
    recommendedAction = 'resume';
    reason = sessionResetRequiredReason(agentId, agentOrIssueId);
  } else if (hasSavedSession && !hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed)) {
    recommendedAction = 'start';
    reason = `Agent ${agentId} has a saved Claude session id but its transcript is missing on disk (jsonl-missing). Start Agent will create a fresh session in the existing workspace.`;
  } else if (hasAgentState && !hasSavedSession && isStopped) {
    recommendedAction = 'start';
    reason = `Agent ${agentId} is stopped and has no saved Claude session. Start Agent will create a fresh session in the existing workspace.`;
  } else if (!hasAgentState && !hasSavedSession) {
    recommendedAction = 'start';
    reason = `Agent ${agentId} has no prior resumable session. Start Agent will create a fresh workspace-backed session.`;
  }

  return {
    agentId,
    hasAgentState,
    hasLivePane: hasLiveTmuxSession,
    hasLiveTmuxSession,
    hasSavedSession,
    hasResumableTranscript,
    hasWorkspace,
    isOrphaned,
    isRunning,
    isRunningButStuck,
    isStopped,
    isCompleted,
    isCrashed,
    handedOff,
    runtimeState: runtime,
    agentStatus,
    canStartFresh: (!hasLiveTmuxSession || (hasLiveTmuxSession && isStopped)) && (!requiresSessionResetBeforeFreshStart || isOrphaned),
    // A live, actively-running agent (isRunning=true, isRunningButStuck=false) is already in
    // session — no resume needed. Stuck agents (isRunning=true, isRunningButStuck=true) must
    // use the dedicated isRunningButStuck flag at call sites; canResumeSession stays false for
    // them so `isRunning` and `canResumeSession` are never simultaneously true.
    // PAN-2908: the async snapshot used to omit hasSavedSession here — every stopped agent with
    // a workspace looked resumable, so the CTA offered Resume with nothing to resume (PAN-806).
    // Handed-off agents are resumable too (operator decision 2026-09-21, supersedes PAN-3334);
    // owesRework only selects the reason text above.
    canResumeSession: !isRunning && hasSavedSession && hasResumableTranscript && hasResumableBackingState && (isStopped || isCrashed),
    canRestartWithContext: hasAgentState && hasWorkspace,
    canResetSession: hasSavedSession && hasResumableTranscript && hasResumableBackingState,
    requiresSessionResetBeforeFreshStart,
    recommendedAction,
    reason,
  };
}

interface StartFreshOptions {
  allowPausedForce?: boolean;
  allowTroubledForce?: boolean;
  allowLiveSessionReplacement?: boolean;
  /** True only when the caller carries an explicit operator `--fresh` intent.
   * PAN-3555: without it, a handed-off agent that owes rework and has a
   * resumable warm session must be refused a fresh start — plain `pan start`
   * silently abandoning the warm transcript is exactly the bug. Explicit
   * `--fresh` keeps working (the PAN-3543 escape from the reset deadlock). */
  explicitFresh?: boolean;
}

/** Assert the agent can start fresh; rejects with an Error naming the reason when it cannot. */
export async function assertCanStartFresh(agentOrIssueId: string, options: StartFreshOptions = {}): Promise<WorkAgentLifecycleState> {
  const lifecycle = await getWorkAgentLifecycleState(agentOrIssueId);
  const gateState = getAgentState(lifecycle.agentId);
  const gateForceOverride = lifecycle.requiresSessionResetBeforeFreshStart && (
    (options.allowPausedForce === true && gateState?.paused === true)
    || (options.allowTroubledForce === true && gateState?.troubled === true)
  );
  const liveSessionReplacement = options.allowLiveSessionReplacement === true && lifecycle.isRunning;
  if (liveSessionReplacement && lifecycle.canResetSession) {
    throw new Error(sessionResetRequiredReason(lifecycle.agentId, agentOrIssueId));
  }
  if (!canStartFresh(lifecycle, options.explicitFresh === true) && !gateForceOverride && !liveSessionReplacement) {
    throw new Error(lifecycle.reason || `Cannot start fresh for ${lifecycle.agentId}`);
  }
  return lifecycle;
}

/** Assert the agent's saved session can be resumed; rejects with the reason when it cannot. */
export async function assertCanResumeSession(agentOrIssueId: string): Promise<WorkAgentLifecycleState> {
  const lifecycle = await getWorkAgentLifecycleState(agentOrIssueId);
  if (!lifecycle.canResumeSession && !lifecycle.isRunningButStuck) {
    throw new Error(resumeRefusalReason(lifecycle));
  }
  return lifecycle;
}

/**
 * PAN-6068: a refusal says why, and when there is nothing to resume it names
 * the command that launches the agent fresh. A launch that never started its
 * harness (state.json still `starting`, no live pane, no transcript) matched no
 * reason branch above, so `pan resume` refused with a bare "Cannot resume
 * session" and no next step.
 */
function resumeRefusalReason(lifecycle: WorkAgentLifecycleState): string {
  const { agentId } = lifecycle;
  if (lifecycle.recommendedAction !== 'start' || lifecycle.hasLivePane) {
    return lifecycle.reason || `Cannot resume session for ${agentId}: status=${lifecycle.agentStatus}, its pane is still live.`;
  }
  const reason = lifecycle.reason
    || `Agent ${agentId} has no harness session to resume (status=${lifecycle.agentStatus}, no live pane${lifecycle.hasSavedSession && !lifecycle.hasResumableTranscript ? ', and its saved session wrote no transcript' : ''}).`;
  const state = getAgentState(agentId);
  const command = state ? freshLaunchCommand(state) : null;
  return command ? `${reason} Run '${command}' to launch it fresh.` : reason;
}


import { existsSync, unlinkSync } from 'fs';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { agentResumeFailureId } from '@overdeck/contracts';
import { emitActivityEntry, emitActivityEntryPortable } from '../activity-logger.js';
import { BLANKED_PROVIDER_ENV } from '../child-env.js';
import { buildCompactRecoverySeedMessage } from '../context-overflow.js';
import { resolveHarness } from '../harness-resolve.js';
import { prepareHarnessLaunch } from '../harness-binary.js';
import { launchModelId, normalizeModelOverride, requireModelOverride } from '../model-validation.js';
import { claudeSessionTranscriptExists, sessionFilePath } from '../runtimes/storage/claude-code.js';
import { logAgentLifecycle } from '../persistent-logger.js';
import { resolveRelaunchEffort } from './relaunch-effort.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { geminiRelaunchRefusal } from './gemini-relaunch-refusal.js';
import { hostDisplayName, hostTransportFor } from '../runtimes/host-transport.js';
import type { RuntimeName } from '../runtimes/types.js';
import { appendContinueSessionEntryForIssue } from '../xbrief/lifecycle-io.js';
import { closeAgentPane, launchAgentPane } from '../terminal-backends/launch.js';
import { markConversationRunning } from '../overdeck/conversations.js';
import { toPaneRole } from '../terminal-backends/prompt-guard.js';
import {
  beginAgentLaunch,
  decideResumeGate,
  getAgentDir,
  getAgentResumeGateBlockReason,
  getAgentState,
  markAgentRunning,
  saveAgentStateSync,
} from './agent-state.js';
import { freshLaunchCommand } from './agent-state-read.js';
import { resolveLatestSessionId, saveSessionId } from './activity.js';
import { clearAgentSessionPointers } from './session-pointers.js';
import {
  deliverAgentMessage,
  deliverInitialPromptWithRetry,
  deliverResumeMessageWithTranscriptConfirmation,
  resilientDeliveryMethod,
} from './delivery.js';
import { clearReadySignal, normalizeAgentId, waitForReadySignal } from './identity.js';
import { isAlive, isConfirmedDead } from './liveness.js';
import {
  getAgentRuntimeStateSync,
  saveAgentRuntimeState,
  sessionResumeDriftReasons,
} from './runtime-state.js';
import { decideResumeSpawnPlan } from './resume-spawn-plan.js';
import { deliverPastResumeQuestion, prepareAutonomousAgentResumePane } from './resume-pane-choice.js';
import {
  writeLauncherScriptAtomic,
  writeOhmypiAgentPrompt,
} from './runtime-command.js';
import {
  buildResumeContinueMessage,
  buildResumeMessageForAgent,
  markKickoffRedelivered,
  prepareSupervisorForRelaunch,
} from './supervisor-channels.js';
import {
  assertWorkspaceStackHealthyForSpawn,
  buildAgentLaunchConfig,
} from './spawn-prep.js';
import { buildResumeContract, type ResumeCause } from '../resume-contract.js';
import { withReviewLifecycleGuardForAgent } from '../review-lifecycle-guard.js';
import { ensureOnCurrentClaudeAccount } from '../claude-account-use.js';
import { claimSavedMail, retireSavedCopies, waitForSentMail } from './saved-mail.js';
import { admitAgentRelaunch, isBudgetRefusal } from '../cloister/factory-limits-gate.js';
import { adoptedRelaunchRefusal } from '../workspace-manager/issue-members.js';

/**
 * Resume a suspended agent (PAN-80)
 *
 * Reads saved session ID and relaunches the agent's pane with --resume, on the
 * terminal backend the host selects now (PAN-3960).
 * Optionally sends a message after resuming.
 *
 * Auto-resume triggers:
 * - Specialists: When queued work arrives
 * - Work agents: When message is sent via /work-tell
 */
/**
 * PAN-1781: Build the opening prompt for a compact-recovery respawn — an
 * out-of-band summary of the wedged session plus durable-artifact reseed
 * instructions. Replaces PAN-1675's in-place JSONL compaction
 * (compactAgentSession), which appended a compact_boundary the harness's
 * resume leaf selection bypassed ~half the time, silently rebuilding the full
 * pre-compact context. The old JSONL is read-only here — never mutated.
 *
 * Never throws and never returns an unusable seed: smart summary → fallback
 * heuristic summary → reseed-instructions-only, in that order. A missing
 * sessionId or workspace skips straight to the reseed-only seed.
 */
export async function buildCompactRecoverySeed(agentId: string): Promise<{ seed: string; summarized: boolean }> {
  const normalizedId = normalizeAgentId(agentId);
  const agentState = getAgentState(normalizedId);
  const sessionId = resolveLatestSessionId(normalizedId).sessionId;
  const issueId = agentState?.issueId || normalizedId.replace(/^agent-/, '').toUpperCase();

  let summary: string | null = null;
  if (agentState?.workspace && sessionId) {
    const sessionFile = sessionFilePath(agentState.workspace, sessionId);
    try {
      // Dynamic imports: keep conversation-compaction out of agents.ts's
      // top-level import graph (it pulls in dashboard server services).
      const [{ getConversationCompactionSettings }, { generateSmartSummary }] = await Promise.all([
        import('../../dashboard/server/services/conversation-compaction.js'),
        import('../conversations/smart-compaction.js'),
      ]);
      const settings = getConversationCompactionSettings();
      const result = await generateSmartSummary({
        jsonlPath: sessionFile,
        model: settings.model,
        richMode: settings.richCompaction,
        mode: 'fork',
      });
      summary = result.summary;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logAgentLifecycle(normalizedId, `compact-recovery smart summary failed (${error}); trying heuristic fallback`);
      try {
        const { generateFallbackSummary } = await import('../conversations/summary-fork.js');
        summary = await generateFallbackSummary(sessionFile);
      } catch (fallbackErr) {
        const fallbackError = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        logAgentLifecycle(normalizedId, `compact-recovery fallback summary failed (${fallbackError}); seeding with reseed instructions only`);
      }
    }
  }

  return {
    seed: buildCompactRecoverySeedMessage(issueId, summary),
    summarized: summary !== null,
  };
}

type ResumeAgentOptions = { model?: string; harness?: RuntimeName; allowHost?: boolean; compact?: boolean; recoverGated?: boolean; startedBy?: string; resumeCause?: ResumeCause };
/** PAN-6224's wait for a composer or a menu, reading the pane the resume just launched. */
async function waitForResumeScreen(agentId: string, read: (id: string) => Promise<string>): Promise<void> {
  const { waitForClaudeResumeSurface } = await import('../overdeck/claude-readiness.js');
  await waitForClaudeResumeSurface(agentId, { read });
}

type ResumeAgentResult = { success: boolean; messageDelivered?: boolean; error?: string };

export async function resumeAgent(agentId: string, message?: string, opts?: ResumeAgentOptions): Promise<ResumeAgentResult> {
  const normalizedId = normalizeAgentId(agentId);
  return withReviewLifecycleGuardForAgent(
    normalizedId,
    () => resumeAgentWithinLifecycle(normalizedId, message, opts),
  );
}

async function resumeAgentWithinLifecycle(normalizedId: string, message?: string, opts?: ResumeAgentOptions): Promise<ResumeAgentResult> {
  const requestedModel = normalizeModelOverride(opts?.model);
  logAgentLifecycle(normalizedId, `resumeAgent called (message=${message ? 'yes' : 'no'}, harness=${opts?.harness || 'unchanged'})`);

  // Check runtime state — allow both suspended (auto-suspend) and stopped/idle (manual stop, crash)
  const runtimeState = getAgentRuntimeStateSync(normalizedId);
  const agentState = getAgentState(normalizedId);
  const gateBlock = agentState ? getAgentResumeGateBlockReason(agentState) : undefined;
  const gateDecision = decideResumeGate(gateBlock, 'operator-start');
  const bypassTroubledGate = opts?.compact === true && opts.recoverGated === true && agentState?.troubled === true && agentState.paused !== true;
  if (gateDecision.decision === 'block' && !bypassTroubledGate) {
    const reason = `Cannot resume ${normalizedId}: ${gateDecision.reason}. Clear the gate before resuming.`;
    logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${reason}`);
    return { success: false, error: reason };
  }
  // PAN-6983: no agent works on an adopted PR's own branch; callers such as feedback delivery then spawn, which refuses too.
  const adopted = adoptedRelaunchRefusal(agentState);
  if (adopted) return { success: false, error: adopted };
  if (gateDecision.decision === 'proceed' && gateDecision.warning) {
    logAgentLifecycle(normalizedId, `resumeAgent: ${gateDecision.warning}`);
  }
  if (bypassTroubledGate) {
    logAgentLifecycle(normalizedId, `resumeAgent: bypassing troubled gate for explicit compact recovery (${gateBlock?.reason})`);
  }
  const hasWorkspace = !!agentState?.workspace && existsSync(agentState.workspace);
  const allowedRuntimeStates = ['suspended', 'idle'];
  const allowedAgentStatuses = ['stopped', 'completed'];

  // Also allow resuming a "running" OR "starting" agent with no live tmux session —
  // this happens after a system crash where tmux was killed but state.json was never
  // updated to 'stopped'. For 'starting' this is a spawn that got past model
  // resolution but whose tmux session died mid-launch (the deacon-lite routine
  // settleDeadAgentStates, PAN-6068, records such a launch as failed once it
  // has had no pane for STUCK_LAUNCH_THRESHOLD_MS, but only while the deacon
  // runs and is not frozen). A non-placeholder
  // 'starting' agent with a saved session is resumable exactly like a crashed
  // 'running' agent; placeholder 'starting' agents (model starts with 'pending-')
  // are still rejected below because they never produced a resumable session.
  // The lifecycle UI model already treats runtime=stopped as isStopped, so this
  // keeps the gate consistent with the Resume button that model enables.
  // PAN-2098: a crash leaves the agent at status='running'/'starting' but with no
  // live process. Two shapes: (a) tmux session gone entirely, or (b) the tmux
  // session is still up while the harness process inside its pane has exited — a
  // "keep-alive corpse" (remain-on-exit leaves a dead pane in a live session).
  // The old check used `!sessionExists` alone, so a corpse (session present, pane
  // dead) was misclassified as a healthy running agent and refused resume with a
  // reasonless "Cannot resume … runtime=active, status=running". Treat a dead pane
  // as crashed too, matching the start path (flywheel-actions.ts isPaneDead).
  // PAN-3960: the verdict comes from liveness.ts, the one backend-aware oracle —
  // a Herdr agent has no tmux session, so a tmux probe would call every healthy
  // Herdr agent crashed. `runtime-indeterminate` is never a crash. On a Herdr
  // host a live tmux session of this name (an agent from before the switch)
  // answers alive too, so it is never killed and relaunched (review of #3992, M3).
  const isRunningOrStarting = agentState?.status === 'running' || agentState?.status === 'starting';
  const isCrashed = isRunningOrStarting && isConfirmedDead(await isAlive(normalizedId));

  // PAN-1675 (keystone): a `compact` resume exists specifically to recover a
  // context-wedged agent, which is typically status='running' with a LIVE (but
  // stuck) tmux session sitting at an overflow/idle prompt. The normal canResume
  // gate rejects running+live-session agents — which would make
  // resumeAgent({compact:true}) (the deacon's overflow recovery tiers AND
  // `pan resume --compact`) a silent no-op for exactly the agents it targets.
  // So a compact-resume of a running agent is allowed: the flow below compacts
  // the JSONL out-of-band and then kills the wedged session before relaunch.
  // This is safe because the only callers of {compact:true} act on agents they
  // have already determined to be context-overflow-wedged.
  const isCompactRecovery = opts?.compact === true && agentState?.status === 'running';

  const canResume = (runtimeState && allowedRuntimeStates.includes(runtimeState.state))
    || (agentState && allowedAgentStatuses.includes(agentState.status))
    || isCrashed
    || isCompactRecovery;

  // PAN-6360 trigger 3: a live pane refused for the old Claude account is moved
  // (the move resumes it on the current account), not refused as healthy.
  if (!canResume && isRunningOrStarting) {
    const accountMove = await ensureOnCurrentClaudeAccount(normalizedId, 'resume');
    if (accountMove.outcome === 'failed') {
      const reason = `Cannot resume ${normalizedId}: moving it to the current Claude account failed: ${accountMove.error}`;
      logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${reason}`);
      return { success: false, error: reason };
    }
    if (accountMove.outcome === 'moved') {
      logAgentLifecycle(normalizedId, 'resumeAgent: moved a live pane to the current Claude account (PAN-6360)');
      if (!message) return { success: true };
      const delivery = await deliverAgentMessage(normalizedId, message, 'resumeAgent:account-move');
      return { success: true, messageDelivered: delivery.ok };
    }
  }

  if (!canResume) {
    // PAN-2098: never refuse without a concrete reason. A running/starting agent
    // that reached here has a live session AND a live pane (a crash would have set
    // isCrashed above), so it is genuinely healthy and there is nothing to resume.
    const reason = isRunningOrStarting
      ? `Cannot resume ${normalizedId}: it appears healthy (its pane is up and the harness process is alive) — there is nothing to resume. Stop it first if you intend to restart it.`
      : `Cannot resume ${normalizedId}: runtime=${runtimeState?.state || 'unknown'}, status=${agentState?.status || 'unknown'} is not a resumable state.`;
    logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${reason}`);
    return {
      success: false,
      error: reason
    };
  }

  // Get saved session ID from any available source
  const sessionResolution = resolveLatestSessionId(normalizedId);
  const sessionId = sessionResolution.sessionId;
  if (!sessionId) {
    // PAN-2098: state the concrete reason and enumerate the sources actually
    // checked so the operator can distinguish missing local pointers from a
    // failed durable-plane/event-store reconstruction.
    const harnessLabel = agentState?.harness ?? 'unknown';
    // PAN-6068: name the command that launches it fresh.
    const command = agentState ? freshLaunchCommand(agentState) : null;
    const reason = `Cannot resume ${normalizedId} (harness=${harnessLabel}): no resumable session id found. Checked ${sessionResolution.checked.join(', ')}. ${command ? `Run '${command}' to launch it fresh.` : 'Start a fresh agent instead.'}`;
    logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${reason}`);
    return {
      success: false,
      error: reason
    };
  }
  if (!agentState || !hasWorkspace) {
    const reason = 'Saved Claude session is orphaned because the backing workspace/agent state is missing. Start a fresh agent instead.';
    logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${reason}`);
    return {
      success: false,
      error: reason
    };
  }

  // PAN-7431: before the pane is closed and before the first state write.
  const geminiRefusal = geminiRelaunchRefusal(
    agentState.issueId || normalizedId.replace(/^agent-/, '').toUpperCase(),
    opts?.harness ?? agentState.harness,
    requestedModel ?? (agentState.model && launchModelId(agentState.model)),
  );
  if (geminiRefusal) {
    logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${geminiRefusal}`);
    return { success: false, error: geminiRefusal };
  }

  try {
    await assertWorkspaceStackHealthyForSpawn(
      agentState.issueId || normalizedId.replace(/^agent-/, '').toUpperCase(),
      agentState.role ?? 'work',
      opts?.allowHost === true || agentState.hostOverride === true,
      agentState.workspace,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${reason}`);
    return { success: false, error: reason };
  }

  // PAN-1781: compact recovery = summarize the wedged session out-of-band and
  // respawn a FRESH session seeded with that summary. The previous approach
  // (PAN-1675: append a compact_boundary to the JSONL and relaunch with
  // --resume) was silently bypassed by the harness's resume leaf selection
  // ~half the time in the field — the relaunched session rebuilt the full
  // pre-compact context, re-overflowed, and escalated to /clear. A fresh
  // seeded session has nothing stale to rewind to, so its starting context is
  // bounded by construction. The old JSONL stays untouched on disk.
  // buildCompactRecoverySeed never throws: it degrades smart summary →
  // heuristic summary → reseed-instructions-only.
  let compactSeed: string | null = null;
  if (opts?.compact) {
    const seedResult = await buildCompactRecoverySeed(normalizedId);
    compactSeed = seedResult.seed;
    logAgentLifecycle(normalizedId, `compact recovery: respawning fresh session (seed=${seedResult.summarized ? 'summary' : 'reseed-only'})`);
  }

  // PAN-2009: capture whether the ohmypi process is actually alive BEFORE we kill any
  // zombie session below. A DEAD omp process cannot be resumed by session id —
  // `omp --resume` against a cleaned-up session never writes ready.json (the "did
  // not become ready within 30s" hang) — and there is no live transcript to
  // protect, so it must be fresh-launched (recovery, not rotation). A live
  // (suspended) omp process stays on the normal resume path.
  const piProcessWasAlive = getHarnessBehavior(agentState.harness).usesRpcFifo
    ? (await isAlive(normalizedId)).alive
    : false;

  // Close any zombie pane or tmux session (crashed agent left behind). On a
  // Herdr host this also closes a tmux session the agent had before the host
  // moved to Herdr — the relaunch below lands on the backend selected now.
  await closeAgentPane(normalizedId);

  // Remove completed marker so the agent can work again
  const completedFile = join(getAgentDir(normalizedId), 'completed');
  if (existsSync(completedFile)) {
    try { unlinkSync(completedFile); } catch { /* non-fatal */ }
  }

  // Append 'resume' session entry to continue state (PAN-946: workspace-44p).
  // PAN-6062: the continue file is the work agent's session history; a
  // reviewer or other specialist resume must not write into it.
  try {
    if (agentState?.workspace && agentState.role === 'work') {
      const issueId = agentState.issueId || normalizedId.replace('agent-', '').toUpperCase();
      const resolved = resolveProjectFromIssueSync(issueId);
      if (resolved) {
        appendContinueSessionEntryForIssue(resolved.projectPath, issueId, {
          reason: 'resume',
          agentModel: agentState.model || undefined,
        });
      }
    }
  } catch (continueErr: any) {
    console.warn(`[resumeAgent] Failed to append resume entry to continue state (non-fatal): ${continueErr?.message ?? continueErr}`);
  }

  // PAN-3923 review 2: the relaunch below marks the run `starting`. Every exit
  // that does not reach markAgentRunning restores the status (and stoppedAt)
  // the run had before, so a failed resume stays visible to auto-resume
  // (`stopped`) and crash detection (`running`) instead of sitting at
  // `starting` with no pane.
  let priorStatus: { status: typeof agentState.status; stoppedAt: typeof agentState.stoppedAt } | undefined;
  let resumed = false;
  try {
    const resumeStartedAt = new Date().toISOString();
    const startedBy = opts?.startedBy?.trim() || agentState.startedBy?.trim() || 'resume-agent';
    agentState.startedBy = startedBy;
    // Clear ready signal before resuming (clean slate for PAN-87 fix)
    clearReadySignal(normalizedId);

    // PAN-3859: no hardcoded model fallback — a state file with no model and
    // no explicit override fails loudly here, naming the agent, instead of
    // silently resuming on a model nobody chose.
    if (!requestedModel && !agentState.model) {
      throw new Error(
        `Cannot resume ${normalizedId}: agent state has no model and no model override was requested (PAN-3859: no hardcoded fallback)`,
      );
    }
    const model = requestedModel || requireModelOverride(agentState.model);
    if (requestedModel && requestedModel !== agentState.model) {
      agentState.model = requestedModel;
      saveAgentStateSync(agentState);
    }
    // PAN-1797: agents predating session-origin metadata must not have their
    // stored harness treated as `explicit` on auto-resume — that pins a stale
    // pairing (e.g. gpt-5.5 on claude-code) over the provider default forever.
    // Re-resolve from the model for origin-less agents (only an operator-supplied
    // opts.harness counts as explicit); agents WITH origin metadata keep prior
    // behavior and are handled by sessionResumeDriftReasons below.
    const hasSessionOrigin = !!(runtimeState?.sessionModel && runtimeState?.sessionHarness);
    const priorHarness = agentState.harness;
    const effectiveHarness = await resolveHarness({
      explicit: hasSessionOrigin ? (opts?.harness ?? agentState.harness) : opts?.harness,
      role: agentState.role,
      model,
    });
    const harnessLaunch = await prepareHarnessLaunch(effectiveHarness, { model });
    const legacyHarnessMigrated =
      !hasSessionOrigin && priorHarness !== undefined && priorHarness !== effectiveHarness;
    agentState.harness = effectiveHarness;
    const supervisorLaunch = await prepareSupervisorForRelaunch(normalizedId, agentState, model, effectiveHarness);
    saveAgentStateSync(agentState);
    // PAN-8044: a session that began on a retired model goes on with its successor. That is
    // no drift; counted as drift, the resume would be refused (PAN-1980).
    const sessionOrigin = runtimeState?.sessionModel
      ? { ...runtimeState, sessionModel: launchModelId(runtimeState.sessionModel) }
      : runtimeState;
    const resumeDriftReasons = sessionResumeDriftReasons(sessionOrigin, model, effectiveHarness);
    if (legacyHarnessMigrated) {
      // PAN-1797: a harness change counts as drift, because the saved session belongs
      // to the other harness. While rotation is off (PAN-1980) the resume is refused.
      resumeDriftReasons.push(`legacy harness ${priorHarness}→${effectiveHarness} (PAN-1797 re-default)`);
    }
    const expectedClaudeJsonl = sessionFilePath(agentState.workspace, sessionId);
    const spawnPlan = decideResumeSpawnPlan({
      harness: effectiveHarness,
      compactSeed: Boolean(compactSeed),
      driftReasons: resumeDriftReasons,
      piProcessWasAlive,
      transcriptExists: effectiveHarness !== 'claude-code'
        || claudeSessionTranscriptExists(agentState.workspace, sessionId),
      allowExplicitRecovery: opts?.compact === true && opts.recoverGated === true,
    });
    const piDeadRecovery = spawnPlan.freshReason === 'pi-dead-recovery';
    if (piDeadRecovery) {
      logAgentLifecycle(normalizedId, 'resumeAgent: dead ohmypi process — fresh-launching for recovery instead of omp --resume (PAN-2009)');
    }
    const claudeJsonlMissingRecovery = spawnPlan.freshReason === 'claude-jsonl-missing';
    if (spawnPlan.clearSessionPointers) {
      logAgentLifecycle(
        normalizedId,
        `resumeAgent: saved Claude transcript is missing at ${expectedClaudeJsonl} — clearing stale pointers and fresh-launching (PAN-2895)`,
      );
      await clearAgentSessionPointers(normalizedId);
    }
    const shouldResumeSavedSession = spawnPlan.mode === 'resume-saved';
    // PAN-1980: refuse to rotate to a new session. A resume that would need a
    // fresh session — compact/overflow recovery or model/harness drift — now
    // errors and stops instead of starting a new transcript.
    if (spawnPlan.rotationRefused) {
      const reason = compactSeed
        ? 'context-overflow compaction would respawn a fresh session'
        : `session drift (${resumeDriftReasons.join(', ')})`;
      const errMsg = `Refusing to rotate ${normalizedId} to a new session — ${reason}; session rotation is disabled (PAN-1980). Agent left stopped.`;
      logAgentLifecycle(normalizedId, `resumeAgent: ${errMsg}`);
      emitActivityEntry({ id: agentResumeFailureId(normalizedId), source: 'work-agent', level: 'error', audience: 'feed', message: `${normalizedId}: ${errMsg}`, issueId: agentState.issueId });
      return { success: false, error: errMsg };
    }
    const freshSessionId = !shouldResumeSavedSession && effectiveHarness === 'claude-code'
      ? randomUUID()
      : undefined;
    if (resumeDriftReasons.length > 0) {
      logAgentLifecycle(normalizedId, `resumeAgent: starting fresh session instead of --resume because session origin drifted (${resumeDriftReasons.join(', ')})`);
    }
    if (freshSessionId) {
      saveSessionId(normalizedId, freshSessionId);
      agentState.sessionId = freshSessionId;
    }

    // Compute the effective message before building the launcher so codex can
    // embed it as the inline prompt in `codex exec resume <threadId> <message>`.
    // PAN-1781: a compact recovery skips the kickoff-redelivery machinery — its
    // seed (summary + reseed instructions) IS the opening prompt of the fresh
    // session; a caller-supplied message rides along after it.
    const issueId = agentState.issueId || normalizedId.replace(/^agent-/, '').toUpperCase();
    const resumeCause = opts?.resumeCause ?? (agentState.stoppedByUser === true ? 'operator' : message ? 'message' : 'system');
    const defaultResumeMessage = buildResumeContinueMessage(agentState);
    const resumeMessage: { message?: string; redeliveringKickoff: boolean; error?: string } = compactSeed
      ? { message: `${message ? `${compactSeed}\n\n${message}` : compactSeed}\n\n${buildResumeContract(resumeCause)}`, redeliveringKickoff: false }
      : resumeDriftReasons.length > 0
        ? { message: `${message ?? defaultResumeMessage}\n\n${buildResumeContract(resumeCause)}`, redeliveringKickoff: false }
      : await buildResumeMessageForAgent(agentState, defaultResumeMessage, message, resumeCause);
    if (resumeMessage.error) {
      console.error(`[resumeAgent] ${resumeMessage.error}`);
      emitActivityEntry({
        id: agentResumeFailureId(normalizedId),
        source: 'work-agent',
        level: 'error',
        audience: 'feed',
        message: `${normalizedId}: ${resumeMessage.error}`,
        issueId,
      });
      return { success: false, error: resumeMessage.error };
    }
    // PAN-6517: a budget refusal returns before the launcher write and beginAgentLaunch.
    try {
      await admitAgentRelaunch({ state: { ...agentState, id: normalizedId }, issueId, model });
    } catch (err) {
      if (!isBudgetRefusal(err)) throw err;
      logAgentLifecycle(normalizedId, `resumeAgent BLOCKED: ${err.message}`);
      return { success: false, error: err.message };
    }
    // PAN-8371: the first turn also brings what was saved while the agent was stopped. When
    // this resume fails, the files stay in mail/sending/ and the next one takes them again.
    const savedMail = await claimSavedMail(normalizedId, { callerMessage: message });
    const ownMessage = resumeMessage.message ?? defaultResumeMessage;
    const effectiveMessage = savedMail ? `${ownMessage}\n\n---\n\n${savedMail.text}` : ownMessage;

    const relaunchEffort = resolveRelaunchEffort(agentState, { model, harness: effectiveHarness });
    if (relaunchEffort.warning) logAgentLifecycle(normalizedId, `relaunch effort: ${relaunchEffort.warning}`);
    agentState.effort = relaunchEffort.effort;
    agentState.effortSource = relaunchEffort.source;

    const { launcherContent, providerEnv } = await buildAgentLaunchConfig({
      agentId: normalizedId,
      model,
      workspace: agentState.workspace,
      role: agentState.role,
      isPlanning: agentState.role === 'plan',
      // PAN-1781/PAN-1787: compact recovery and model/harness drift launch a
      // fresh session. Normal resumes keep re-attaching to the saved session.
      ...(shouldResumeSavedSession ? { spawnMode: 'resume' as const, resumeSessionId: sessionId } : {}),
      sessionId: freshSessionId,
      harness: effectiveHarness,
      harnessBinaryPath: harnessLaunch.binaryPath,
      useSupervisor: supervisorLaunch.useSupervisor,
      supervisorScriptPath: supervisorLaunch.supervisorScriptPath,
      extraEnvExports: [harnessLaunch.pathExport],
      effort: relaunchEffort.effort,
    });

    const launcherScript = join(getAgentDir(normalizedId), 'launcher.sh');
    await writeLauncherScriptAtomic(launcherScript, launcherContent);

    // PAN-3923 review (F3): the relaunched harness sits idle at its prompt
    // until the continue message lands. Mark the run `starting`, as
    // restartAgent does, so a concurrent same-id dispatch never reaps it.
    // markAgentRunning below flips it back once the message is delivered.
    priorStatus = { status: agentState.status, stoppedAt: agentState.stoppedAt };
    beginAgentLaunch(agentState);
    saveAgentStateSync(agentState);

    // PAN-3960: relaunch through the terminal backend the host selects NOW —
    // never the backend the agent's previous pane used — with the same four
    // pane tokens spawn.ts stamps.
    const pane = await launchAgentPane({
      issueId,
      cwd: agentState.workspace,
      agentId: normalizedId,
      argv: ['bash', launcherScript],
      env: {
        ...BLANKED_PROVIDER_ENV,
        OVERDECK_AGENT_ID: normalizedId,
        OVERDECK_ISSUE_ID: agentState.issueId || '',
        OVERDECK_SESSION_TYPE: agentState.role,
        OVERDECK_AGENT_STARTED_BY: startedBy,
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
        GIT_SEQUENCE_EDITOR: 'false',
        ...providerEnv
      },
      tokens: {
        issue: issueId,
        role: toPaneRole(agentState.role),
        harness: effectiveHarness,
        model,
      },
    });
    agentState.backend = pane.backend;
    agentState.paneId = pane.paneId;
    saveAgentStateSync(agentState);
    if (freshSessionId) {
      await saveAgentRuntimeState(normalizedId, {
        claudeSessionId: freshSessionId,
        sessionModel: model,
        sessionHarness: effectiveHarness,
      });
    }

    // Always wake the resumed agent with a continue prompt — without it, the
    // re-attached session sits silently at its last state, and the user (or
    // deacon nudge loop) ends up sending one manually anyway. Default matches
    // restartAgent's wording so behaviour is consistent across both entry points.
    // Caller-supplied message wins.

    let messageDelivered = false;
    // PAN-8357: what a failed resume says stopped it.
    const noTurnReason = 'the continue message did not start a turn';
    let failureReason = noTurnReason;
    const hostTransport = hostTransportFor(effectiveHarness);
    if (getHarnessBehavior(effectiveHarness).usesRpcFifo) {
      // ohmypi does not fire the Claude SessionStart hook; wait for ready.json and
      // deliver the auto-continue prompt through the FIFO JSONL protocol.
      try {
        await writeOhmypiAgentPrompt(normalizedId, effectiveMessage);
        messageDelivered = true;
        if (resumeMessage.redeliveringKickoff) markKickoffRedelivered(agentState);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[resumeAgent] ohmypi prompt delivery failed: ${msg}`);
        failureReason = `${noTurnReason}: ${msg}`;
      }
    } else if (hostTransport) {
      const delivery = await deliverInitialPromptWithRetry(
        normalizedId,
        effectiveMessage,
        `resumeAgent:${hostTransport}-continue`,
      );
      messageDelivered = delivery.ok;
      if (delivery.ok && resumeMessage.redeliveringKickoff) markKickoffRedelivered(agentState);
      if (!delivery.ok) {
        await closeAgentPane(normalizedId);
        return {
          success: false,
          error: `${hostDisplayName(hostTransport)} continue prompt did not land: ${delivery.failure ?? 'unknown failure'}`,
        };
      }
    } else if (effectiveHarness === 'codex') {
      const delivery = await deliverInitialPromptWithRetry(normalizedId, effectiveMessage, 'resumeAgent:codex-continue', resilientDeliveryMethod(agentState.deliveryMethod));
      messageDelivered = delivery.ok;
      if (delivery.ok && resumeMessage.redeliveringKickoff) markKickoffRedelivered(agentState);
      if (!delivery.ok) {
        console.error(`[resumeAgent] Codex continue prompt did not land: ${delivery.failure ?? 'unknown failure'}`);
        if (delivery.failure) failureReason = `${noTurnReason}: ${delivery.failure}`;
      }
    } else if (effectiveHarness === 'kimi-code') {
      // PAN-1837 review fix: native Kimi never fires the Claude SessionStart
      // hook and never writes Claude JSONL, so the final Claude branch below
      // (waitForReadySignal + deliverResumeMessageWithTranscriptConfirmation)
      // always times out for it — the continue message never lands, but the
      // pre-fix code still fell through to reporting success. deliverInitialPromptWithRetry
      // waits for readiness through the native kimi-session-signal path
      // (waitForKimiCodeTuiReady) and delivers via the PTY supervisor, the
      // same shape as the acp/codex branches above; this covers both a true
      // -S resume and a fresh relaunch since the launcher config already
      // resolved which one applies.
      //
      // PAN-1837 review fix (cycle 6): mirror ACP's strict contract — a failed
      // delivery must not be reported as a successfully resumed agent. Kimi
      // has no fallback signal (no hook, no JSONL) to confirm the message
      // landed any other way, so a failure here means the operator's
      // continue/rework prompt is genuinely lost; killing the session and
      // failing the resume surfaces that instead of leaving Kimi sitting idle
      // at its prompt while the caller believes the resume succeeded.
      const delivery = await deliverInitialPromptWithRetry(normalizedId, effectiveMessage, 'resumeAgent:kimi-code-continue');
      messageDelivered = delivery.ok;
      if (delivery.ok && resumeMessage.redeliveringKickoff) markKickoffRedelivered(agentState);
      if (!delivery.ok) {
        await closeAgentPane(normalizedId);
        return {
          success: false,
          error: `Kimi Code continue prompt did not land: ${delivery.failure ?? 'unknown failure'}`,
        };
      }
    } else if (!shouldResumeSavedSession) {
      // Fresh session fallback — deliver like a kickoff. Transcript
      // confirmation is impossible here: the new session's id is unknown until
      // its SessionStart hook fires, and the saved sessionId points at the
      // archived or mismatched session. deliverInitialPromptWithRetry waits for
      // the ready signal internally.
      const delivery = await deliverInitialPromptWithRetry(normalizedId, effectiveMessage, 'resumeAgent:compact-seed', resilientDeliveryMethod(agentState.deliveryMethod));
      messageDelivered = delivery.ok;
      if (!delivery.ok) {
        console.error(`[resumeAgent] Fresh-session continue prompt did not land: ${delivery.failure ?? 'unknown failure'}`);
        if (delivery.failure) failureReason = `${noTurnReason}: ${delivery.failure}`;
      }
    } else {
      // Wait for SessionStart hook to signal ready (PAN-87: reliable message delivery)
      const ready = await waitForReadySignal(normalizedId, 30);
      if (ready) {
        // PAN-3636: long-lived Claude sessions may open on the harness's
        // resume-summary gate instead of a composer. Autonomous pipeline agents
        // have no operator attached to answer it, so cross only that exact menu
        // through the typed pane-choice door before injecting the continuation.
        // Review of #3992 (M2): the relaunched pane is read and keyed on the
        // backend it landed on; a Herdr pane that cannot be read fails safe.
        // PAN-8357: Claude Code draws its screen, and a question, after the
        // ready signal, so the look waits for a settled screen. Another harness
        // shows no such screen and would wait the full time.
        const panePreparation = await prepareAutonomousAgentResumePane(normalizedId, agentState.role, {
          pane,
          ...(getHarnessBehavior(effectiveHarness).readinessKind === 'claude-session-signal'
            ? { settle: waitForResumeScreen }
            : {}),
        });
        if (!panePreparation.ready) {
          failureReason = panePreparation.reason;
          console.error(`[resumeAgent] Auto-continue prompt not sent: ${panePreparation.reason}`);
        } else {
          if (panePreparation.action === 'resumed-from-summary') {
            logAgentLifecycle(normalizedId, 'resumeAgent: selected Claude Resume from summary before continuation delivery');
          }
          try {
            const delivery = await deliverResumeMessageWithTranscriptConfirmation({
              agentId: normalizedId,
              workspace: agentState.workspace,
              sessionId,
              message: effectiveMessage,
              caller: 'resumeAgent:auto-continue',
              deliver: deliverPastResumeQuestion(deliverAgentMessage, { agentId: normalizedId, role: agentState.role, pane }),
              // A relaunched Claude work/strike agent owns a fresh supervisor socket;
              // require that verified PTY path instead of silently falling back to a
              // tmux paste whose compaction summary can masquerade as prompt landing.
              deliveryMethod: supervisorLaunch.useSupervisor
                ? 'supervisor'
                : resilientDeliveryMethod(agentState.deliveryMethod),
            });
            messageDelivered = delivery.delivered;
            if (delivery.delivered && resumeMessage.redeliveringKickoff) markKickoffRedelivered(agentState);
            if (!delivery.delivered) {
              console.error(`[resumeAgent] Auto-continue prompt did not land after ${delivery.attempts} delivery attempts`);
              const failure = delivery.lastDelivery?.failure;
              if (failure) failureReason = `${noTurnReason}: ${failure}`;
            }
          } catch (deliveryError) {
            // A thrown delivery abort (e.g. the pane is blocked on a choice menu —
            // the PAN-3212 guard) must reach the kill-on-failure path below, not
            // escape to the caller with the wedged session still alive: a live
            // wedge blocks every fresh-spawn fallback with "already running"
            // (observed as an unbreakable review-restart loop after the
            // 2026-08-04 OOM killed a reviewer mid-cycle).
            messageDelivered = false;
            const msg = deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
            console.error(`[resumeAgent] Auto-continue delivery threw: ${msg}`);
            failureReason = deliveryError instanceof Error && deliveryError.name === 'ResumeBlockedError'
              ? msg
              : `${noTurnReason}: ${msg}`;
          }
        }
      } else {
        console.error('Claude SessionStart hook did not fire during resume, continue prompt not sent');
        failureReason = 'Claude Code did not report that it was ready within 30 seconds';
      }
    }

    if (!messageDelivered) {
      await closeAgentPane(normalizedId);
      const error = `Could not resume ${normalizedId}: ${failureReason}`;
      logAgentLifecycle(normalizedId, `resumeAgent FAILED: ${error}`);
      return { success: false, messageDelivered: false, error };
    }

    const resumedAt = new Date().toISOString();
    if (compactSeed) {
      console.log(`[agents] Respawned ${normalizedId} fresh with compact-recovery seed (archived session ${sessionId}${freshSessionId ? `, new session ${freshSessionId}` : ''})`);
      logAgentLifecycle(normalizedId, `resumeAgent SUCCESS: compact-recovery fresh respawn (archived sessionId=${sessionId}${freshSessionId ? `, newSessionId=${freshSessionId}` : ''}), messageDelivered=${messageDelivered}`);
    } else if (piDeadRecovery) {
      console.log(`[agents] Respawned ${normalizedId} fresh because the prior Pi process was dead (archived session ${sessionId})`);
      logAgentLifecycle(normalizedId, `resumeAgent SUCCESS: fresh respawn after dead Pi process (archived sessionId=${sessionId}), messageDelivered=${messageDelivered}`);
    } else if (claudeJsonlMissingRecovery) {
      console.log(`[agents] Respawned ${normalizedId} fresh because the saved Claude transcript was missing (stale session ${sessionId}${freshSessionId ? `, new session ${freshSessionId}` : ''})`);
      logAgentLifecycle(normalizedId, `resumeAgent SUCCESS: fresh respawn after missing Claude JSONL (stale sessionId=${sessionId}${freshSessionId ? `, newSessionId=${freshSessionId}` : ''}), messageDelivered=${messageDelivered}`);
    } else if (!shouldResumeSavedSession) {
      console.log(`[agents] Respawned ${normalizedId} fresh because session origin drifted (archived session ${sessionId}${freshSessionId ? `, new session ${freshSessionId}` : ''})`);
      logAgentLifecycle(normalizedId, `resumeAgent SUCCESS: fresh respawn after origin drift (archived sessionId=${sessionId}${freshSessionId ? `, newSessionId=${freshSessionId}` : ''}), messageDelivered=${messageDelivered}`);
    } else {
      console.log(`[agents] Resumed ${normalizedId} with Claude session ${sessionId}`);
      logAgentLifecycle(normalizedId, `resumeAgent SUCCESS: sessionId=${sessionId}, messageDelivered=${messageDelivered}`);
    }
    await saveAgentRuntimeState(normalizedId, {
      state: 'active',
      lastActivity: resumedAt,
    });

    // Update agent state
    if (agentState) {
      if (bypassTroubledGate) {
        delete agentState.troubled;
        delete agentState.troubledAt;
        delete agentState.consecutiveFailures;
        delete agentState.firstFailureInRunAt;
        delete agentState.lastFailureAt;
        delete agentState.lastFailureReason;
        delete agentState.lastFailureNextRetryAt;
      }
      agentState.lastResumeAt = resumeStartedAt;
      markAgentRunning(agentState, { preserveFailureTracking: true });
      saveAgentStateSync(agentState);
    }
    try { markConversationRunning(normalizedId); } catch { /* the row may not exist; liveness passes repair it */ }
    resumed = true;

    // PAN-3917: the context_overflow `stuck` flag this used to clear lived on a
    // `review_status` row. The table is dropped and nothing writes the flag any
    // more — a resumed agent is simply running again, which every surface reads
    // from its liveness.

    // PAN-6848: clears a failed resume from the feed. Portable, because `pan resume` runs this in the CLI.
    await emitActivityEntryPortable({
      id: agentResumeFailureId(normalizedId), source: 'work-agent', level: 'success', audience: 'diagnostic',
      message: `${normalizedId} resumed.`, issueId: agentState.issueId,
    });

    if (message) await retireSavedCopies(normalizedId, message);
    if (savedMail) {
      const answered = await waitForSentMail(normalizedId);
      logAgentLifecycle(normalizedId, answered
        ? `resumeAgent: the agent answered the prompt with ${savedMail.id}`
        : `resumeAgent: no answer to ${savedMail.id} yet; the next resume or keyed message looks again`);
    }

    return { success: true, messageDelivered };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logAgentLifecycle(normalizedId, `resumeAgent FAILED: ${msg}`);
    return {
      success: false,
      error: `Failed to resume agent: ${msg}`
    };
  } finally {
    if (priorStatus && !resumed) {
      agentState.status = priorStatus.status;
      if (priorStatus.stoppedAt) agentState.stoppedAt = priorStatus.stoppedAt;
      else delete agentState.stoppedAt;
      try {
        saveAgentStateSync(agentState);
      } catch (restoreError) {
        logAgentLifecycle(normalizedId, `resumeAgent: could not restore status ${priorStatus.status} after a failed resume: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
      }
    }
  }
}


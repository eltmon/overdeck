import { existsSync, mkdirSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Effect } from 'effect';
import { agentResumeFailureId } from '@overdeck/contracts';
import { emitActivityEntry } from '../activity-logger.js';
import { BLANKED_PROVIDER_ENV } from '../child-env.js';
import { ensureOnCurrentClaudeAccount } from '../claude-account-use.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { launchWorkspaceEnv } from '../fleet/owner-restrict.js';
import { prepareCodexOverdeckMcp, prepareAgentLaunchAccess } from '../mcp/agent-injection.js';
import { prepareHarnessLaunch } from '../harness-binary.js';
import { appendOperatorInterventionEvent } from '../operator-interventions.js';
import { launchModelId } from '../model-validation.js';
import { logAgentLifecycle } from '../persistent-logger.js';
import { resolveRelaunchEffort } from './relaunch-effort.js';
import { relaunchGitGuardMode } from './worker/git-guard-mode.js';
import { getProviderForModel, setupCredentialFileAuth, clearCredentialFileAuth } from '../providers.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { hostTransportFor } from '../runtimes/host-transport.js';
import type { RuntimeName } from '../runtimes/types.js';
import { ALLOW_SESSION_ROTATION_ON_RESUME } from '../session-rotation.js';
import type { ModelId } from '../settings.js';
import { closeAgentPane, launchAgentPane } from '../terminal-backends/launch.js';
import { promptAuthorityRefusal, senderRefusalOf, tokensFromLaunchMetadata, toPaneRole } from '../terminal-backends/prompt-guard.js';
import type { PromptSender } from '../terminal-backends/types.js';
import { ensureMainInputTarget, type InputTarget } from './input-target.js';
import { isAlive, isConfirmedDead } from './liveness.js';
import {
  clearReadySignal,
  normalizeAgentId,
  waitForAgentIdle,
} from './identity.js';
import {
  decideResumeGate,
  getAgentDir,
  getAgentResumeGateBlockReason,
  getIssuePause,
  getAgentState,
  markAgentRunning,
  saveAgentStateSync,
  type AgentState,
  type MessageAgentRedriveOptions,
  type ResumeGateDecision,
  type Role,
} from './agent-state.js';
import { getLatestSessionId } from './activity.js';
import {
  deliverAgentMessage,
  deliverMessageWithTranscriptConfirmation,
  resilientDeliveryMethod,
} from './delivery.js';
import { inferMessageOrigin, runWithMessageOrigin } from './message-origin.js';
import { agentMailDir, formatMailFileContent } from './monitor-transport.js';
import { getAgentRuntimeStateSync } from './runtime-state.js';
import { keyedMailStem, retireSavedCopies, savedMailState } from './saved-mail.js';
import {
  claudeSystemPromptFiles,
  getCodexLauncherFields,
  getCodexAppServerStatus,
  getOhmypiLauncherFields,
  getRoleRuntimeBaseCommand,
  waitForPromptReady,
} from './runtime-command.js';
import {
  buildResumeMessageForAgent,
  markKickoffRedelivered,
  prepareSupervisorForRelaunch,
} from './supervisor-channels.js';
import {
  getProviderEnvForModel,
  getProviderExportsForModel,
} from './provider-env.js';
import { writeLauncherScriptAtomic } from './launcher-write.js';

export interface MessageDeliveryOutcome {
  delivered: boolean;
  queuedToMail: boolean;
  /** PAN-8371: the text did not reach the agent and is in a mail file that the next resume delivers.
   * Never set for a conversation, because nothing resumes one with its mail. */
  savedForResume?: true;
  reason?: string;
  deduplicated?: boolean;
  /** true when a transcript probe saw the message land as a new turn (Claude Code only). */
  confirmed?: boolean;
  /** Set when Claude Code routed the message into a running subagent instead of
   * the main conversation (PAN-4247); the caller's intent was to reach the main
   * agent, so this is never treated as delivered. */
  landedInSubagent?: { agentId: string; description: string };
  /** PAN-4268: typed input was confirmed to go to Claude Code's main agent before delivery. */
  inputTarget?: 'main';
  /** PAN-4268: the subagent the selector was switched away from before delivery. */
  switchedFromSubagent?: string;
  /** PAN-4268: delivery was refused because input could not be moved to the main agent. */
  inputTargetRefusal?: { reason: string; inputTarget: InputTarget };
  /** PAN-6286: the prompt guard does not let `opts.sender` write to this agent. Nothing was typed or queued. */
  senderRefusal?: string;
}

export type MessageAgentOutcome = 'delivered' | 'queued';

/**
 * How a mail file is named says whether its message reached the agent
 * (PAN-3738, PAN-8371):
 *
 * - `queued` → `<ts>.md` / `dedup-<hash>.md`. The message did not reach the
 *   agent. The file always has a `source:` and a `date:` header.
 * - `delivered` → `<ts>.delivered.md` / `dedup-<hash>.delivered.md`. A durable
 *   backup of a message that was sent; the suffix stops a receipt from reading
 *   as queued mail to anyone inspecting `mail/`.
 */
type MailKind = 'queued' | 'delivered';

const MAIL_FILENAME_SUFFIX: Record<MailKind, string> = {
  queued: '.md',
  delivered: '.delivered.md',
};

/** Writes the message to the agent's durable mail dir and returns the file path
 * it wrote, so callers can name it in operator-facing output (PAN-3736). */
function queueAgentMail(
  agentId: string,
  message: string,
  kind: MailKind = 'queued',
  dedupKey?: string,
  source?: string,
): string {
  const mailDir = agentMailDir(agentId);
  mkdirSync(mailDir, { recursive: true });
  const now = new Date();
  const suffix = MAIL_FILENAME_SUFFIX[kind];
  // Keyed messages get a deterministic filename so a crash-replayed send
  // overwrites the same durable file instead of stacking a second copy.
  const filename = dedupKey !== undefined
    ? `${keyedMailStem(dedupKey)}${suffix}`
    : `${now.toISOString().replace(/[:.]/g, '-')}${suffix}`;
  // Every `queued` file gets the provenance header (PAN-3015, PAN-8371).
  // Receipts keep the legacy `# Message\n\n<body>` shape.
  const content = source ? formatMailFileContent(message, source, now) : `# Message\n\n${message}\n`;
  const mailPath = join(mailDir, filename);
  writeFileSync(mailPath, content
  );
  return mailPath;
}

const USER_MESSAGE_INTERVENTION_SOURCES = new Set(['pan-tell', 'dashboard:user-message']);

export function resolveAgentDeliveryMethod(
  state: Pick<AgentState, 'harness' | 'deliveryMethod'> | null | undefined,
): 'auto' | 'supervisor' | 'channels' | 'tmux' | undefined {
  if (hostTransportFor(state?.harness) !== null) return 'auto';
  return resilientDeliveryMethod(state?.deliveryMethod);
}

async function appendTellInterventionForUserSource(normalizedId: string, caller: string): Promise<void> {
  if (!USER_MESSAGE_INTERVENTION_SOURCES.has(caller)) return;
  // Conversations never carry an issueId; interventions are per issue (PAN-4465).
  if (normalizedId.startsWith('conv-')) return;

  const agentState = getAgentState(normalizedId);
  if (!agentState?.issueId) {
    console.debug(`[agents] Skipping tell intervention for ${normalizedId}; state.json has no issueId`);
    return;
  }

  await appendOperatorInterventionEvent({
    issueId: agentState.issueId,
    kind: 'tell',
    source: caller,
  });
}

type DeliveryMethod = 'auto' | 'supervisor' | 'channels' | 'tmux' | undefined;

/** Call the delivery door with the idempotency key only when one is set, so
 * unkeyed callers keep their exact pre-key call shape. */
function deliverWithOptionalKey(
  normalizedId: string,
  message: string,
  caller: string,
  deliveryMethod: DeliveryMethod,
  dedupKey: string | undefined,
  steer = false,
  sender?: PromptSender,
) {
  const from = sender ? { sender } : {};
  if (steer) return deliverAgentMessage(normalizedId, message, caller, deliveryMethod, { submit: 'steer', ...from });
  if (dedupKey !== undefined) return deliverAgentMessage(normalizedId, message, caller, deliveryMethod, { dedupKey, ...from });
  return sender
    ? deliverAgentMessage(normalizedId, message, caller, deliveryMethod, from)
    : deliverAgentMessage(normalizedId, message, caller, deliveryMethod);
}

/** PAN-6286: the outcome for a sender the prompt guard refuses. It leaves no mail: the target must not read the text later. */
function senderRefused(normalizedId: string, reason: string): MessageDeliveryOutcome {
  logAgentLifecycle(normalizedId, `messageAgent refused the sender: ${reason}`);
  return { delivered: false, queuedToMail: false, reason, senderRefusal: reason };
}

/**
 * PAN-8371: the outcome for a key that a resume already took along from the
 * saved mail, or null when the message must be sent.
 */
async function answerFromSavedMail(normalizedId: string, dedupKey: string): Promise<MessageDeliveryOutcome | null> {
  const state = await savedMailState(normalizedId, dedupKey);
  if (state === 'none') return null;
  logAgentLifecycle(normalizedId, `messageAgent: a resume already took this key along (${state})`);
  return state === 'delivered'
    ? { delivered: true, queuedToMail: false, deduplicated: true, reason: 'deduplicated' }
    : { delivered: false, queuedToMail: true, savedForResume: true, reason: 'the message went in with the resume; the agent has not answered yet' };
}

/**
 * PAN-4292: why a steer to this target must be refused, or undefined when it
 * may proceed. A steer interrupts a running Claude Code turn, so it needs the
 * send-now harness and a live, local, running agent; anything else is refused
 * outright rather than queued, because a queued steer is just a message.
 */
async function steerRefusalReason(
  normalizedId: string,
  harness: RuntimeName,
  agentState: AgentState | null,
  dedupKey: string | undefined,
): Promise<string | undefined> {
  const behavior = getHarnessBehavior(harness);
  if (behavior.steerKind !== 'send-now-keys') {
    const piHint = behavior.steerKind === 'control-channel' ? ', or steer Pi from the dashboard composer' : '';
    return `steer is supported for Claude Code only; ${normalizedId} runs ${behavior.displayName}. Send it without steer to deliver a normal message${piHint}.`;
  }
  if (dedupKey !== undefined) return `a keyed message cannot steer ${normalizedId}`;
  const notRunning = agentState?.paused === true ? 'paused'
    : getAgentRuntimeStateSync(normalizedId)?.state === 'suspended' ? 'suspended'
      : agentState?.status === 'stopped' ? 'stopped'
        : undefined;
  if (notRunning) {
    return `${normalizedId} is ${notRunning}, so it has no running turn to interrupt. Send it without steer to queue the message.`;
  }
  const { loadRemoteAgentState } = await import('../remote/remote-agents.js');
  if (loadRemoteAgentState(normalizedId)?.vmName) {
    return `steer is not supported for remote agents (${normalizedId}). Send it without steer to deliver a normal message.`;
  }
  return undefined;
}

/**
 * Keyed delivery to an agent that must be resumed first (PAN-2997 review
 * cycle 7). The keyed message NEVER rides the resume kickoff prompt: the
 * kickoff is delivered by components that cannot enforce the key, so a
 * dashboard crash after the kickoff but before any post-hoc key bookkeeping
 * would replay the wake. Instead the agent is resumed with its bare
 * auto-continue prompt, and the keyed message then goes through the keyed
 * delivery door, where the crash-independent component — the new session's
 * supervisor key set or the tmux session's two-phase markers — enforces
 * at-most-once across the whole replay window. An earlier copy that was SAVED
 * under the key may ride it: its proof is in the session file (PAN-8371), so
 * the saved mail is asked before the key is sent.
 */
async function resumeThenDeliverKeyed(
  normalizedId: string,
  message: string,
  caller: string,
  agentState: AgentState | null,
  dedupKey: string,
  sender?: PromptSender,
): Promise<MessageDeliveryOutcome> {
  const { resumeAgent } = await import('../agents.js');
  // PAN-7204: the resume prompt is Overdeck's own text; only the keyed message below has the sender's origin.
  const result = await runWithMessageOrigin({ origin: 'system', senderId: null }, () => resumeAgent(normalizedId));
  if (!result.success) {
    throw new Error(`Failed to auto-resume agent: ${result.error}`);
  }
  const answered = await answerFromSavedMail(normalizedId, dedupKey);
  if (answered) return answered;
  const delivery = await deliverAgentMessage(
    normalizedId,
    message,
    `messageAgent:${caller}`,
    resolveAgentDeliveryMethod(agentState),
    { dedupKey, ...(sender ? { sender } : {}) },
  );
  await appendTellInterventionForUserSource(normalizedId, caller);
  return {
    delivered: delivery.ok,
    queuedToMail: false,
    ...(delivery.failure ? { reason: delivery.failure } : {}),
    ...(delivery.deduplicated ? { deduplicated: true } : {}),
  };
}

export async function messageAgent(
  agentId: string,
  message: string,
  caller = 'internal',
  opts: MessageAgentRedriveOptions = {},
): Promise<MessageDeliveryOutcome> {
  // PAN-7204: a stopped agent gets the message from `resumeAgent`, which does not know the sender.
  const outcome = await runWithMessageOrigin(inferMessageOrigin(caller, opts), () => messageAgentNow(agentId, message, caller, opts));
  if (outcome.delivered) await retireSavedCopies(normalizeAgentId(agentId), message, opts.dedupKey);
  return outcome;
}

async function messageAgentNow(
  agentId: string,
  message: string,
  caller: string,
  opts: MessageAgentRedriveOptions,
): Promise<MessageDeliveryOutcome> {
  const normalizedId = normalizeAgentId(agentId);
  // `let`: a PAN-6360 account move below relaunches the pane and rewrites the state.
  let agentState = getAgentState(normalizedId);
  let savedFile = '';
  /** Saves a message that did not reach the agent, and says if a resume delivers it (PAN-8371). */
  const saveUndelivered = (): Pick<MessageDeliveryOutcome, 'queuedToMail' | 'savedForResume'> => {
    savedFile = queueAgentMail(normalizedId, message, 'queued', opts.dedupKey, caller);
    return { queuedToMail: true, ...(agentState && !normalizedId.startsWith('conv-') ? { savedForResume: true as const } : {}) };
  };

  // PAN-6286: before a resume, queued mail or a key press. The delivery door checks again.
  if (opts.sender) {
    const refusal = promptAuthorityRefusal(tokensFromLaunchMetadata(agentState), opts.sender);
    if (refusal) return senderRefused(normalizedId, refusal);
  }

  if (opts.dedupKey !== undefined) {
    const answered = await answerFromSavedMail(normalizedId, opts.dedupKey);
    // Without an answer this holds only for a live agent. Any other is resumed, which settles the
    // batch or sends it again.
    if (answered && (answered.delivered || (agentState?.paused !== true && (await isAlive(normalizedId)).alive))) return answered;
  }

  // PAN-3879: conversations (conv-*) have no agents/<id>/state.json, so the
  // harness must come from the conversation row — the same resolver the
  // dashboard message path uses. Without this, expectedHarness falls back to
  // claude-code and a live acp-host/codex pane reads as a zombie, and the
  // guard below calls resumeAgent, which refuses conversations outright.
  // Lazy import: overdeck/conversations.js deliberately avoids the agents
  // graph (import-cycle comment at its call site), and this keeps the
  // agent hot path import graph unchanged.
  const isConversationTarget = normalizedId.startsWith('conv-');
  let conversationHarness: RuntimeName | undefined;
  if (isConversationTarget && !agentState) {
    try {
      const { getConversationByName } = await import('../overdeck/conversations.js');
      // Rows are keyed by the bare name; the target carries the conv- prefix (PAN-4223 FR-17).
      // The Flywheel's row keeps the full session name, conv-flywheel (PAN-5615).
      const row =
        getConversationByName(normalizedId.slice('conv-'.length)) ?? getConversationByName(normalizedId);
      conversationHarness = row?.harness ?? undefined;
    } catch {
      // The conversations store may be unavailable in minimal installs or
      // tests — fall through to the agent-state default below.
    }
  }

  const steer = opts.steer === true;
  if (steer) {
    const refusal = await steerRefusalReason(
      normalizedId,
      agentState?.harness ?? conversationHarness ?? 'claude-code',
      agentState,
      opts.dedupKey,
    );
    if (refusal) {
      logAgentLifecycle(normalizedId, `messageAgent steer refused: ${refusal}`);
      return { delivered: false, queuedToMail: false, reason: refusal };
    }
  }

  // PAN-2668: pipeline feedback that owes rework (failed verification/review)
  // is a re-drive, not a casual message. Consult the intent policy so the
  // documented completed-handoff exception can clear stoppedByUser and deliver,
  // instead of saving feedback for a resume that nobody may start.
  const decideMessageGate = (): ResumeGateDecision => {
    // PAN-3911: an issue pause stops the issue's in-flight review with no
    // per-agent gate; the issue gate is the hold. A message must not resume a
    // reviewer that pause stopped while the issue is still paused. Only that:
    // other roles, reviewers the pause did not stop, and an issue whose pause
    // cannot be read (`unknown`) all fall through to the per-agent gate.
    if (agentState?.role === 'review' && agentState.issueId) {
      const issuePause = getIssuePause(agentState.issueId);
      if (issuePause.status === 'paused' && issuePause.stoppedAgents.includes(normalizedId)) {
        return { decision: 'queue-message', reason: `issue ${agentState.issueId.toUpperCase()} is paused` };
      }
    }
    const block = agentState ? getAgentResumeGateBlockReason(agentState) : undefined;
    const agentDir = getAgentDir(normalizedId);
    const hasCompletedHandoff = existsSync(join(agentDir, 'completed'))
      || existsSync(join(agentDir, 'completed.processed'));
    const decision = decideResumeGate(block, 'message-delivery', {
      hasCompletedHandoff,
      owesRework: opts.owesRework === true,
    });
    if (decision.decision === 'proceed' && decision.clearStoppedByUser && agentState) {
      console.log(`[agents] ${normalizedId} was operator-stopped but owes rework after a completed handoff — clearing stop gate to deliver feedback (PAN-2668)`);
      logAgentLifecycle(normalizedId, 'stoppedByUser cleared: completed handoff owes rework; delivering pipeline feedback (PAN-2668)');
      delete agentState.stoppedByUser;
      saveAgentStateSync(agentState);
    }
    return decision;
  };
  if (agentState?.paused === true) {
    const gateBlockReason = getAgentResumeGateBlockReason(agentState)?.reason ?? 'agent is paused';
    const saved = saveUndelivered();
    logAgentLifecycle(normalizedId, `messageAgent queued mail without resume: ${gateBlockReason}`);
    console.log(`[agents] Queued message for ${normalizedId}; ${gateBlockReason}`);
    return { delivered: false, ...saved, reason: gateBlockReason };
  }

  // Check if agent is suspended - auto-resume if so (PAN-80)
  const runtimeState = getAgentRuntimeStateSync(normalizedId);
  if (runtimeState?.state === 'suspended') {
    const suspendedGate = decideMessageGate();
    if (suspendedGate.decision !== 'proceed') {
      const gateBlockReason = suspendedGate.reason ?? 'agent is gated';
      const saved = saveUndelivered();
      logAgentLifecycle(normalizedId, `messageAgent queued mail without resume: ${gateBlockReason}`);
      console.log(`[agents] Queued message for ${normalizedId}; ${gateBlockReason}`);
      return { delivered: false, ...saved, reason: gateBlockReason };
    }
    console.log(`[agents] Auto-resuming suspended agent ${normalizedId} to deliver message`);
    if (opts.dedupKey !== undefined) {
      return resumeThenDeliverKeyed(normalizedId, message, caller, agentState, opts.dedupKey, opts.sender);
    }
    const { resumeAgent } = await import('../agents.js');
    const result = await resumeAgent(normalizedId, message);
    if (!result.success) {
      throw new Error(`Failed to auto-resume agent: ${result.error}`);
    }
    if (result.messageDelivered === false) {
      throw new Error(`Agent resumed but ready signal did not fire — message not delivered.`);
    }
    // Message already sent during resume
    await appendTellInterventionForUserSource(normalizedId, caller);
    return { delivered: true, queuedToMail: false };
  }

  // Check if agent is stopped — auto-resume to deliver feedback (PAN-367 / PAN-705)
  //
  // IMPORTANT: We delegate to resumeAgent() so we pick up the saved Claude session id
  // (`claude --resume <id>`) instead of fresh-launching with a new, empty session.
  // The previous implementation of this branch called `getAgentRuntimeBaseCommand(model)`
  // and passed an inline "You are resuming work" prompt as a positional argument,
  // which booted Claude Code in a fresh session (ctx 0%) with no memory of the
  // prior conversation, destroying agent continuity every time feedback arrived.
  //
  // We also restart when the tmux session still exists. Planning/work sessions use
  // `remain-on-exit on` so the shell persists after the agent process exits, and the
  // liveness oracle (src/lib/agents/liveness.ts) reports that dead shell as not alive.
  // resumeAgent() kills the zombie session before re-creating it.
  if (agentState && agentState.status === 'stopped') {
    const stoppedGate = decideMessageGate();
    if (stoppedGate.decision !== 'proceed') {
      const gateBlockReason = stoppedGate.reason ?? 'agent is gated';
      const saved = saveUndelivered();
      logAgentLifecycle(normalizedId, `messageAgent queued mail without resume: ${gateBlockReason}`);
      console.log(`[agents] Queued message for ${normalizedId}; ${gateBlockReason}`);
      return { delivered: false, ...saved, reason: gateBlockReason };
    }
    console.log(`[agents] Auto-resuming stopped agent ${normalizedId} to deliver feedback (alive: ${(await isAlive(normalizedId)).alive})`);

    if (opts.dedupKey !== undefined) {
      // Keyed deliveries resume bare and then enforce the key at the delivery
      // door — no kickoff-riding, no post-hoc key recording, and no mail
      // backup (a keyed mail file is a replay channel: a monitor started
      // later would drain and print it as a second copy).
      return resumeThenDeliverKeyed(normalizedId, message, caller, agentState, opts.dedupKey, opts.sender);
    }

    const { resumeAgent } = await import('../agents.js');
    const resumeResult = await resumeAgent(normalizedId, message);

    if (resumeResult.success && resumeResult.messageDelivered !== false) {
      queueAgentMail(normalizedId, message, 'delivered');
      await appendTellInterventionForUserSource(normalizedId, caller);
      console.log(`[agents] Resumed ${normalizedId} and delivered feedback`);
      return { delivered: true, queuedToMail: true };
    }

    // Save it before the fallback below, which can throw.
    const saved = saveUndelivered();

    // Resume failed OR message was not delivered (ready signal timed out). Fall back to
    // a fresh launch so feedback is not silently dropped. This path intentionally mirrors
    // spawnAgent's launcher (provider exports + unset of leaked env vars) so the fallback
    // doesn't inherit stale ANTHROPIC_BASE_URL / OPENAI_API_KEY from the parent process.
    if (!resumeResult.success) {
      console.warn(`[agents] Resume failed for ${normalizedId}: ${resumeResult.error} — falling back to fresh launch`);
    } else {
      console.warn(`[agents] Resume succeeded for ${normalizedId} but message not delivered (ready signal timed out) — falling back to fresh launch`);
    }

    // PAN-1980: session rotation is disabled — do NOT fresh-launch a new session
    // as a fallback (that rotates the transcript and hides the resume failure).
    // Leave the agent stopped and surface it; the feedback was already queued in
    // the mail queue above, so it is not dropped.
    if (!ALLOW_SESSION_ROTATION_ON_RESUME) {
      const why = !resumeResult.success
        ? `resume failed (${resumeResult.error})`
        : 'resume succeeded but message delivery timed out';
      const stopMsg = `Not restarting ${normalizedId} with a fresh session — ${why}; session rotation is disabled (PAN-1980). Agent left stopped; feedback queued in mail.`;
      console.warn(`[agents] ${stopMsg}`);
      emitActivityEntry({ id: agentResumeFailureId(normalizedId), source: 'work-agent', level: 'error', audience: 'feed', message: `${normalizedId}: ${stopMsg}`, issueId: agentState.issueId });
      return { delivered: false, ...saved, reason: stopMsg };
    }

    // PAN-1048 C4: resume must relaunch with the agent's actual role, not
    // hardcoded 'work'. A stopped review/test/ship run was previously
    // resurrected as a work agent because launcher generation ignored the
    // saved role. Use agentState.role and route through getRoleRuntimeBaseCommand
    // so the role-specific .claude/agents/* definition file is loaded.
    const resumeRole: Role = agentState.role ?? 'work';
    // PAN-4145: no recorded model → the routed role model, never a literal.
    const { resolveRoutedSpawnModel } = await import('../agents.js');
    const resumeModel = agentState.model ? launchModelId(agentState.model) : resolveRoutedSpawnModel({
      role: resumeRole,
      issueId: agentState.issueId || normalizedId.replace(/^(agent|planning)-/, '').toUpperCase(),
      workspace: agentState.workspace,
    });
    const fallbackHarness = agentState.harness ?? 'claude-code';
    const providerEnv = await getProviderEnvForModel(resumeModel, fallbackHarness);
    const provider = getProviderForModel(resumeModel as ModelId);
    if (provider.authType === 'credential-file') {
      setupCredentialFileAuth(provider, agentState.workspace);
    } else {
      clearCredentialFileAuth(agentState.workspace);
    }

    clearReadySignal(normalizedId);
    // Close any leftover pane or session unconditionally — closeAgentPane is a
    // no-op when there is none and never throws.
    await closeAgentPane(normalizedId);

    const providerExports = await getProviderExportsForModel(resumeModel, fallbackHarness);
    const fallbackLauncher = join(getAgentDir(normalizedId), 'launcher.sh');
    // PAN-1048 review feedback 006 (S1): Pi-backed resumes need the same
    // launcher fields the fresh-spawn path threads through generateLauncherScriptSync.
    // buildPiCommand throws on missing piSessionDir, so the previous fallback
    // emitted a launcher that would crash on resume for any Pi role agent.
    const relaunchEffort = resolveRelaunchEffort(agentState, { model: resumeModel, harness: fallbackHarness });
    agentState.effort = relaunchEffort.effort;
    agentState.effortSource = relaunchEffort.source;
    const harnessLaunch = await prepareHarnessLaunch(fallbackHarness, { model: resumeModel });
    const { assertWorkspaceStackHealthyForSpawn } = await import('../agents.js');
    await assertWorkspaceStackHealthyForSpawn(
      agentState.issueId || normalizedId.replace(/^agent-/, '').toUpperCase(),
      resumeRole,
      agentState.hostOverride === true,
      agentState.workspace,
    );
    const fallbackPiFields = getHarnessBehavior(fallbackHarness).usesRpcFifo
      ? await getOhmypiLauncherFields(normalizedId, resumeModel, relaunchEffort.effort, fallbackHarness)
      : {};
    const fallbackCodexFields = fallbackHarness === 'codex'
      ? getCodexLauncherFields(normalizedId, resumeModel, agentState.workspace, resumeRole, relaunchEffort.effort, await prepareCodexOverdeckMcp({ agentId: normalizedId, agentKind: 'agent', role: resumeRole, harness: fallbackHarness, cwd: agentState.workspace, issueId: agentState.issueId }))
      : {};
    const fallbackSupervisorLaunch = await prepareSupervisorForRelaunch(normalizedId, agentState, resumeModel, fallbackHarness);
    const fallbackContent = generateLauncherScript({
      role: resumeRole,
      workingDir: agentState.workspace, workspaceEnv: await launchWorkspaceEnv(agentState.workspace),
      changeDir: false,
      setTerminalEnv: true,
      providerExports,
      extraEnvExports: [harnessLaunch.pathExport],
      baseCommand: await getRoleRuntimeBaseCommand(
        resumeModel,
        normalizedId,
        resumeRole,
        fallbackHarness,
        undefined,
        relaunchEffort.effort,
      ),
      appendSystemPromptFiles: await claudeSystemPromptFiles(agentState.workspace, fallbackHarness),
      managedStateKey: normalizedId,
      overdeckEnv: {
        agentId: normalizedId,
        issueId: agentState.issueId,
        sessionType: resumeRole,
      },
      gitGuardMode: relaunchGitGuardMode(normalizedId, resumeRole),
      useSupervisor: fallbackSupervisorLaunch.useSupervisor,
      supervisorScriptPath: fallbackSupervisorLaunch.supervisorScriptPath,
      ...fallbackPiFields,
      ...fallbackCodexFields,
      ...(await prepareAgentLaunchAccess({ agentId: normalizedId, agentKind: 'agent', role: resumeRole, harness: fallbackHarness, cwd: agentState.workspace, issueId: agentState.issueId })), // PAN-5754
    });
    await writeLauncherScriptAtomic(fallbackLauncher, fallbackContent); // PAN-5720: a fresh 0700 temp file renamed into place; never new content under an old mode.
    // PAN-3960: relaunch on the backend the host selects now, stamped like a spawn.
    const fallbackIssueId = agentState.issueId || normalizedId.replace(/^(agent|planning)-/, '').toUpperCase();
    const fallbackPane = await launchAgentPane({
      issueId: fallbackIssueId,
      cwd: agentState.workspace,
      agentId: normalizedId,
      argv: ['bash', fallbackLauncher],
      env: {
        ...BLANKED_PROVIDER_ENV,
        OVERDECK_AGENT_ID: normalizedId,
        OVERDECK_ISSUE_ID: agentState.issueId || '',
        OVERDECK_SESSION_TYPE: agentState.role,
        CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
        GIT_SEQUENCE_EDITOR: 'false',
        ...providerEnv
      },
      tokens: {
        issue: fallbackIssueId,
        role: toPaneRole(resumeRole),
        harness: fallbackHarness,
        model: resumeModel,
      },
    });
    agentState.backend = fallbackPane.backend;
    agentState.paneId = fallbackPane.paneId;

    markAgentRunning(agentState);
    saveAgentStateSync(agentState);

    const ready = await waitForPromptReady(normalizedId, fallbackHarness, 30);
    const fallbackResumePrompt = `You are resuming work on ${agentState.issueId}. Check .pan/feedback/ for specialist feedback that arrived while you were stopped, then continue working.\n\n${message}`;
    const resumeMessage = await buildResumeMessageForAgent(agentState, fallbackResumePrompt, message);
    let delivered = false;
    let reason: string | undefined;
    if (resumeMessage.error) {
      reason = resumeMessage.error;
      console.error(`[agents] Fallback-restarted ${normalizedId} but ${resumeMessage.error}`);
      emitActivityEntry({
        id: agentResumeFailureId(normalizedId),
        source: 'work-agent',
        level: 'error',
        audience: 'feed',
        message: `${normalizedId}: ${resumeMessage.error}`,
        issueId: agentState.issueId,
      });
    } else if (ready && resumeMessage.message) {
      if (fallbackHarness === 'claude-code') {
        const fallbackSessionId = getLatestSessionId(
          normalizedId,
          { getAgentState: () => agentState },
        );
        if (fallbackSessionId) {
          const delivery = await deliverMessageWithTranscriptConfirmation({
            agentId: normalizedId,
            workspace: agentState.workspace,
            sessionId: fallbackSessionId,
            message: resumeMessage.message,
            caller: 'resumeAgent:resume-prompt',
            deliveryMethod: resolveAgentDeliveryMethod(agentState),
          });
          delivered = delivery.delivered;
          if (!delivery.delivered) {
            reason = `resume prompt did not land after ${delivery.attempts} delivery attempts`;
            console.error(`[agents] Fallback resume prompt did not land after ${delivery.attempts} delivery attempts`);
          }
        } else {
          reason = 'no session id was recorded';
          console.error(`[agents] Fallback-restarted ${normalizedId} but no session id was recorded — feedback in mail queue`);
        }
      } else {
        const delivery = await deliverWithOptionalKey(normalizedId, resumeMessage.message, 'resumeAgent:resume-prompt', resolveAgentDeliveryMethod(agentState), opts.dedupKey, false, opts.sender);
        delivered = delivery.ok;
        if (!delivery.ok) reason = 'resume prompt delivery failed';
      }
      if (delivered) {
        if (resumeMessage.redeliveringKickoff) markKickoffRedelivered(agentState);
        await appendTellInterventionForUserSource(normalizedId, caller);
        console.log(`[agents] Fallback-restarted ${normalizedId} and delivered feedback`);
      }
    } else {
      reason = 'ready signal not detected';
      console.warn(`[agents] Fallback-restarted ${normalizedId} but ready signal not detected — feedback in mail queue`);
    }

    if (delivered) {
      renameSync(savedFile, savedFile.replace(/\.md$/, '.delivered.md'));
      return { delivered, queuedToMail: true };
    }
    return { delivered, ...saved, ...(reason ? { reason } : {}) };
  }

  // Check if this is a remote agent
  const { loadRemoteAgentState, sendToRemoteAgent } = await import('../remote/remote-agents.js');
  const remoteState = loadRemoteAgentState(normalizedId);
  if (remoteState && remoteState.vmName) {
    console.log(`[agents] Sending message to remote agent ${normalizedId} on ${remoteState.vmName}`);
    if (opts.dedupKey !== undefined) {
      // Keyed: the REMOTE tmux server is the crash-independent component and
      // enforces the key across the complete paste-settle-submit transaction
      // via the same two-phase marker protocol as the local tmux tier — a
      // dashboard crash mid-send replays into a dedup, never a second wake.
      const { sendToRemoteAgentKeyed } = await import('../remote/remote-agents.js');
      const remoteOutcome = await sendToRemoteAgentKeyed(normalizedId, remoteState.vmName, message, opts.dedupKey);
      // Durable backup (idempotent keyed filename); the remote agent never
      // drains the local mail dir, so this cannot replay.
      queueAgentMail(normalizedId, message, 'delivered', opts.dedupKey);
      await appendTellInterventionForUserSource(normalizedId, caller);
      return {
        delivered: true,
        queuedToMail: true,
        ...(remoteOutcome === 'deduplicated'
          ? { reason: 'deduplicated', deduplicated: true }
          : {}),
      };
    }
    await sendToRemoteAgent(normalizedId, remoteState.vmName, message);

    // Also save a durable backup of the delivered message.
    queueAgentMail(normalizedId, message, 'delivered');
    await appendTellInterventionForUserSource(normalizedId, caller);
    return { delivered: true, queuedToMail: true };
  }

  const expectedHarness = agentState?.harness ?? conversationHarness ?? 'claude-code';

  let appServerState: string | undefined;
  try {
    appServerState = (await getCodexAppServerStatus(normalizedId)).state;
  } catch {
    // A missing/unresponsive app-server means this target uses another
    // transport. Continue through the legacy tmux liveness path.
  }
  if (appServerState && appServerState !== 'closed' && appServerState !== 'error') {
    // The app-server host takes a message in every live state: during an
    // active turn Codex adds it to that turn as user input. So deliver now,
    // the way the dashboard composer does. Codex app-server does not run the
    // notify hook at each turn end, so a `turn-completed` marker is no idle
    // signal here, and nothing drains `*.pending.md` mail for these targets:
    // gating on the marker parked every message for good (2026-11-06).
    const deliveryMethod = resolveAgentDeliveryMethod(agentState);
    const delivery = await deliverWithOptionalKey(normalizedId, message, `messageAgent:${caller}`, deliveryMethod, opts.dedupKey, false, opts.sender);
    const refusal = senderRefusalOf(delivery.failure);
    if (refusal) return senderRefused(normalizedId, refusal);
    queueAgentMail(normalizedId, message, 'delivered', opts.dedupKey);
    await appendTellInterventionForUserSource(normalizedId, caller);
    return {
      delivered: delivery.ok,
      queuedToMail: true,
      ...(delivery.failure ? { reason: delivery.failure } : {}),
      ...(delivery.deduplicated ? { deduplicated: true } : {}),
    };
  }

  // Guard: if the tmux session exists but the harness process is gone (a
  // remain-on-exit dead shell), resume instead of typing the message into a
  // bare bash shell. Liveness is the single oracle (PAN-3849): session +
  // live pane + harness process in the pane's process subtree. Only a
  // CONFIRMED death takes the resume path — an indeterminate probe delivers
  // normally and lets the transport fail on its own rather than resuming a
  // possibly-healthy agent.
  // PAN-3879: a conversation has no agent state, so the oracle's default
  // harness reader would fall back to claude-code and report a live
  // acp-host/codex pane as runtime-missing. Probe with the harness the
  // conversation row declares.
  const liveness = await isAlive(normalizedId, { readHarness: () => expectedHarness });
  if (!liveness.alive && liveness.reason === 'no-session') {
    throw new Error(`Agent ${normalizedId} not running`);
  }
  // PAN-3849 + PAN-3879: the liveness oracle decides whether the pane is a
  // zombie (one module, and `runtime-indeterminate` is NOT death — a broken
  // probe must never trigger a resume). The conversation handling below is
  // PAN-3879's: resumeAgent requires agent state plus a resumable session
  // pointer and refuses conv- ids outright, so a conversation is never resumed.
  if (!liveness.alive && isConfirmedDead(liveness)) {
    if (isConversationTarget) {
      // For host-backed harnesses (opencode/acp/prime-agent) and codex the
      // delivery door already routes by harness (a host transport fails loudly
      // on a dead socket instead of typing into a dead shell), so skip the
      // zombie resume and hand off.
      if (hostTransportFor(expectedHarness) !== null || expectedHarness === 'codex') {
        console.warn(`[agents] ${normalizedId} pane shows no ${expectedHarness} runtime (${liveness.reason}) — skipping the zombie resume and handing off to the harness delivery door`);
        logAgentLifecycle(normalizedId, `messageAgent: pane shows no ${expectedHarness} runtime; handing off to the delivery door (conversations are never resumed, PAN-3879)`);
      } else {
        throw new Error(`Conversation ${normalizedId} tmux session is dead (no ${expectedHarness} runtime in its pane) and conversations cannot be resumed by pan tell — resume it from the dashboard, then send again.`);
      }
    } else {
      console.warn(`[agents] ${normalizedId} tmux session is a zombie (no ${expectedHarness} runtime) — attempting resume`);
      if (opts.dedupKey !== undefined) {
        return resumeThenDeliverKeyed(normalizedId, message, caller, agentState, opts.dedupKey, opts.sender);
      }
      const { resumeAgent } = await import('../agents.js');
      const resumeResult = await resumeAgent(normalizedId, message);
      if (resumeResult.success) {
        const delivered = resumeResult.messageDelivered !== false;
        if (delivered) {
          await appendTellInterventionForUserSource(normalizedId, caller);
        }
        return { delivered, queuedToMail: false };
      }
      throw new Error(`Agent ${normalizedId} session is dead and resume failed: ${resumeResult.error}`);
    }
  }

  // PAN-6360 trigger 2: a live pane that Claude Code refused for the old account
  // moves to the current one first, then gets the message. Any other pane is
  // left alone (PAN-8182). A failed move keeps the message in mail, like the ensure-main
  // refusal below.
  const accountMove = await ensureOnCurrentClaudeAccount(normalizedId, 'message');
  if (accountMove.outcome === 'failed') {
    const saved = saveUndelivered();
    logAgentLifecycle(normalizedId, `messageAgent: account move failed: ${accountMove.error}`);
    return { delivered: false, ...saved, reason: `Could not move ${normalizedId} to the current Claude account: ${accountMove.error}` };
  }
  if (accountMove.outcome === 'moved') {
    agentState = getAgentState(normalizedId);
    const answered = opts.dedupKey === undefined ? null : await answerFromSavedMail(normalizedId, opts.dedupKey);
    if (answered) return answered;
  }

  // Claude Code uses its hook-driven runtime mirror (PAN-1594); on Herdr the
  // pane's agent_status answers as well (PAN-4186).
  // A steer interrupts the running turn, so it never waits for idle (PAN-4292).
  const promptReady = steer || await waitForAgentIdle(normalizedId, 5000);
  if (!promptReady) {
    console.warn(`[agents] ${normalizedId} not at idle prompt after 5s — sending message anyway`);
  }

  // PAN-4268: Claude Code sends typed input to whichever agent its selector
  // marks with ●. Move it back to main before pasting, or refuse.
  let mainTarget: Pick<MessageDeliveryOutcome, 'inputTarget' | 'switchedFromSubagent'> = {};
  if (expectedHarness === 'claude-code') {
    const target = await ensureMainInputTarget(normalizedId);
    if (!target.ok) {
      const saved = saveUndelivered();
      logAgentLifecycle(normalizedId, `messageAgent refused: ${target.reason}`);
      return {
        delivered: false,
        ...saved,
        confirmed: false,
        reason: target.reason,
        inputTargetRefusal: { reason: target.reason, inputTarget: target.inputTarget },
      };
    }
    mainTarget = { inputTarget: 'main', ...(target.switchedFromSubagent ? { switchedFromSubagent: target.switchedFromSubagent } : {}) };
  }

  const deliveryMethod = resolveAgentDeliveryMethod(agentState);
  const deliveryCaller = `messageAgent:${caller}`;
  const transcriptSessionId = getHarnessBehavior(expectedHarness).transcriptKind === 'claude-jsonl'
    ? getLatestSessionId(normalizedId, { getAgentState: () => agentState })
    : undefined;

  if (agentState?.workspace && transcriptSessionId && opts.dedupKey === undefined) {
    // Claude Code, unkeyed: deliver and wait for the transcript to show the turn.
    const confirmedDelivery = await deliverMessageWithTranscriptConfirmation({
      agentId: normalizedId,
      workspace: agentState.workspace,
      sessionId: transcriptSessionId,
      message,
      caller: deliveryCaller,
      // A supervisor-backed agent owns a verified PTY socket; require that path
      // instead of silently falling back to a tmux paste whose compaction
      // summary can masquerade as the message landing (same guard as resume).
      deliveryMethod: agentState.deliveryMethod === 'supervisor' || agentState.supervisorEnabled === true
        ? 'supervisor'
        : deliveryMethod,
      ...(steer ? { submit: 'steer' as const } : {}),
      ...(opts.sender ? { sender: opts.sender } : {}),
    });
    const refusal = senderRefusalOf(confirmedDelivery.lastDelivery?.failure);
    if (refusal) return senderRefused(normalizedId, refusal);
    const steerDegraded = steer && confirmedDelivery.lastDelivery?.steered === false
      ? confirmedDelivery.lastDelivery.failure ?? 'delivered as a normal submit'
      : undefined;
    await appendTellInterventionForUserSource(normalizedId, caller);
    if (confirmedDelivery.landing.kind === 'subagent') {
      const { agentId: subagentId, description } = confirmedDelivery.landing;
      // The caller wanted the main agent; a retry would route into the same
      // subagent again, so this is saved, not redelivered now.
      const saved = saveUndelivered();
      logAgentLifecycle(normalizedId, `messageAgent landed in subagent ${subagentId}`);
      const reason = `Claude Code routed the message into running subagent "${description}" (${subagentId}), not the main conversation. Stop or finish that subagent, then resend.`;
      return {
        delivered: false,
        ...saved,
        confirmed: false,
        landedInSubagent: { agentId: subagentId, description },
        reason,
      };
    }
    queueAgentMail(normalizedId, message, 'delivered');
    if (!confirmedDelivery.delivered) {
      const reason = `message was injected but no turn appeared in transcript ${transcriptSessionId} within the confirmation window (${confirmedDelivery.attempts} attempts)`;
      logAgentLifecycle(normalizedId, `messageAgent NOT confirmed: ${reason}`);
      return { delivered: false, queuedToMail: true, confirmed: false, reason, ...mainTarget };
    }
    logAgentLifecycle(normalizedId, `messageAgent confirmed turn in ${transcriptSessionId} (caller: ${caller})`);
    return { delivered: true, queuedToMail: true, confirmed: true, ...(steerDegraded ? { reason: steerDegraded } : {}), ...mainTarget };
  }

  // Claude Code agent without an identifiable transcript: the confirmed-turn
  // contract (PAN-3846 FR-1) cannot be satisfied, so fail loudly instead of
  // falling through to an unconfirmed composer delivery that reports
  // delivered:true. Conversations (no agent state) and keyed or non-Claude
  // deliveries keep the composer-level contract below.
  if (agentState && getHarnessBehavior(expectedHarness).transcriptKind === 'claude-jsonl' && opts.dedupKey === undefined) {
    const reason = `cannot confirm delivery: no Claude transcript identifiable for ${normalizedId} (workspace: ${agentState.workspace ?? 'none'}, sessionId: ${transcriptSessionId ?? 'none'})`;
    logAgentLifecycle(normalizedId, `messageAgent NOT confirmed: ${reason}`);
    const saved = saveUndelivered();
    await appendTellInterventionForUserSource(normalizedId, caller);
    return { delivered: false, ...saved, confirmed: false, reason, ...mainTarget };
  }

  // Keyed deliveries and non-Claude harnesses keep the composer-level contract.
  const delivery = await deliverWithOptionalKey(
    normalizedId,
    message,
    deliveryCaller,
    deliveryMethod,
    opts.dedupKey,
    steer,
    opts.sender,
  );
  const refusal = senderRefusalOf(delivery.failure);
  if (refusal) return senderRefused(normalizedId, refusal);

  // Save a durable backup. Unlike `.pending.md` busy-turn mail, the Codex hook
  // does not replay `.delivered.md` backups because they have already landed —
  // and the suffix says so to anyone reading `mail/` (PAN-3738).
  // Keyed deliveries skip the backup: the caller's outbox is the durable
  // receipt, and a keyed mail file is a replay channel — a monitor started
  // later would drain and print it as a second visible copy (cycle 7).
  if (opts.dedupKey === undefined) {
    queueAgentMail(normalizedId, message, 'delivered');
  }
  await appendTellInterventionForUserSource(normalizedId, caller);

  return {
    delivered: delivery.ok,
    queuedToMail: opts.dedupKey === undefined,
    confirmed: false,
    ...(delivery.failure ? { reason: delivery.failure } : {}),
    ...(delivery.deduplicated ? { deduplicated: true } : {}),
    ...mainTarget,
  };
}

export async function messageAgentWithOutcome(
  agentId: string,
  message: string,
  caller = 'internal',
  opts: MessageAgentRedriveOptions = {},
): Promise<MessageAgentOutcome> {
  const outcome = await messageAgent(agentId, message, caller, opts);
  return outcome.delivered ? 'delivered' : 'queued';
}

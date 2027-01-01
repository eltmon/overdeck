import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';

import { HttpServerResponse } from 'effect/http';

import { startFailureMessage } from '../deploy/deployment-coherence.js';
import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { loadConfigSync } from '../config-yaml.js';
import { parseIssueId } from '../issue-id.js';
import { launchModelId, MODEL_ID_PATTERN } from '../model-validation.js';
import { resolveProjectKeyForCwdAsync } from '../projects.js';
import { findPrimaryCheckout, primaryCheckoutLabel } from '../projects/primary-checkout.js';
import { cwdRefusal } from './cwd-containment.js';
import { isValidConversationEffort, resolveConversationEffort } from './conversation-effort.js';

import {
  createConversation,
  getConversationByName,
  getStuckForks,
  incrementForkRetryCount,
  markConversationActive,
  markConversationEnded,
  MANAGED_BOT_CONVERSATION_PREFIX,
  recordConversationHandoff,
  setForkRequest,
  updateConversationForkFallbackReason,
  updateConversationTitle,
  updateForkStatus,
  type ForkRequest,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { managedBotJobOfSession } from './managed-bot-runner.js';
import {
  extractModelFromSessionFile,
  resolveAllowedHarness,
  resolveRegisteredProject,
  spawnConversationSession,
  waitForPiTuiReady,
  waitForTmuxSession,
} from './conversation-runtime.js';
import { resolveConversationDeliveryMethod } from './conversation-delivery.js';
import { conversationLaunchContext } from './conversation-launch-context.js';
import { ConversationSkillFlagError, parseSkillFlagList, resolveConversationSkillFlags } from '../skill-overrides/conversation-flags.js';
import { holdKickoff, restoreHeldKickoff } from './conversation-kickoff-store.js';
import { inheritSimpleViewMark } from './home-view.js';
import { deliverAgentMessage, getAgentRuntimeStateSync, waitForReadySignal } from '../agents.js';
import { getTranscriptAdapter } from '../conversations/transcript-adapter.js';
import {
  authorHandoffExternal,
  copySessionFromCompactBoundary,
  generateFallbackSummary,
  generateSummaryForFork,
  handoffFailureReason,
  handoffPreconditionFallbackReason,
  logHandoffFallback,
  prependFallbackFocus,
  requestHandoffFromAgent,
  reserveSummaryForkSession,
  type HandoffAuthor,
  type SummaryForkMode,
} from '../conversations/summary-fork.js';
import { HandoffAuthorModelError, resolveHandoffAuthorModel } from '../conversations/handoff-author-model.js';
import { discardFailedHandoff, keptDocumentNote } from './handoff-discard.js';
import { UnknownModelError } from '../providers.js';
import { sessionFilePath } from '../runtimes/storage/claude-code.js';
import { HarnessResolutionError } from '../harness-resolve.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { ConversationStartOrigin } from './conversation-started-by.js';
import { getAgentRuntimeStateSync as getAgentRuntimeStateSyncFromAgents } from '../agents.js';
import { activeComposerRegion } from '../pane-composer.js';
import { capturePane, capturePaneViewport, deliveryVerifyLine, sendRawKeystroke, sessionExists } from '../tmux.js';
import { Effect } from 'effect';
import type { DeliveryResult } from '../agents/delivery.js';
import { refusedBeforeTyping } from '../terminal-backends/agent-pane-io.js';
import { conversationHarnessAlive, conversationSessionAlive } from './conversation-liveness.js';
import { writeConversationPaneRole } from './conversation-pane-role.js';
import { findHandoffInProgress, handoffInProgressBody } from './handoff-in-progress.js';
import { getIssueWorkspacePath } from './issue-projects.js';
import { isAgentRole, type AgentRole } from '@overdeck/contracts';
import { resolveForkSourceSessionFile, resolvePlainForkTargetSessionFile } from './fork-source-session.js';
import { freshStartLaneRefusal, freshStartTitle } from './fork-fresh.js';
import { withHandoffBranchRule } from './handoff-branch-rule.js';
import { detectIssueIdFromBranch, missingFolderRefusal, sessionEndedError } from './handoff-start.js';
import * as self from './conversation-forks.js';
import { FORK_MESSAGE_GONE, forkThroughBody, forkThroughOwnsPipeline, locateForkCut, resolveForkCutAt, runForkThrough, type ForkCutAt } from './conversation-fork-through.js';
import { copyClaudeSessionBefore } from '../conversations/rewind-transcript.js';
import { isRewinding } from '../conversations/rewind-lock.js';

// Canonical model-id shape (allows the `[1m]` suffix) — see model-validation.ts (PAN-2979).
const SAFE_MODEL_PATTERN = MODEL_ID_PATTERN;

export function parseSummaryForkFocus(value: unknown): { ok: true; focus: string | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, focus: undefined };
  if (typeof value !== 'string') return { ok: false, error: 'focus must be a string' };
  const focus = value.trim();
  if (!focus) return { ok: true, focus: undefined };
  // PAN-3737: 10k is a sanity ceiling, not a steering-length guard — the old
  // 500-char reject failed handoffs after the fact on essentially every long
  // focus. Newlines/tabs are allowed; title derivation collapses whitespace.
  if (focus.length > 10_000) return { ok: false, error: 'focus must be 10000 characters or fewer' };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(focus)) return { ok: false, error: 'focus must not contain control characters' };
  return { ok: true, focus };
}

export function buildForkRequest(params: ForkRequest): ForkRequest {
  return {
    parentConversationName: params.parentConversationName,
    sessionId: params.sessionId,
    forkMode: params.forkMode,
    ...(params.issueId !== undefined ? { issueId: params.issueId } : {}),
    ...(params.summaryModel !== undefined ? { summaryModel: params.summaryModel } : {}),
    localSummaryOnly: params.localSummaryOnly,
    ...(params.includeThinkingInSummary !== undefined ? { includeThinkingInSummary: params.includeThinkingInSummary } : {}),
    ...(params.summaryHarness !== undefined ? { summaryHarness: params.summaryHarness } : {}),
    ...(params.handoffFocus !== undefined ? { handoffFocus: params.handoffFocus } : {}),
    handoffAuthor: params.handoffAuthor,
    ...(params.handoffAuthorModel !== undefined ? { handoffAuthorModel: params.handoffAuthorModel } : {}),
    ...(params.handoffAuthorHarness !== undefined ? { handoffAuthorHarness: params.handoffAuthorHarness } : {}),
    ...(params.title !== undefined ? { title: params.title } : {}),
    ...(params.hold ? { hold: true } : {}),
    ...(params.fresh ? { fresh: true } : {}),
    ...(params.throughMessageId !== undefined ? { throughMessageId: params.throughMessageId } : {}),
  };
}

export async function handleConversationHandoffDoc(
  name: string,
): Promise<HttpServerResponse.HttpServerResponse> {
  const conv = getConversationByName(name);
  if (!conv) {
    return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  }
  if (!conv.handoffDocPath) {
    return jsonResponse({ error: 'Handoff document not found' }, { status: 404 });
  }
  try {
    const docText = await readFile(conv.handoffDocPath, 'utf-8');
    return HttpServerResponse.text(docText, {
      contentType: 'text/markdown',
      headers: {
        'Content-Disposition': `inline; filename="${conv.name}-handoff.md"`,
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return jsonResponse({ error: 'Handoff document is no longer available' }, { status: 410 });
    }
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[conversations] failed to read handoff doc for "${name}":`, msg);
    return jsonResponse({ error: 'Failed to read handoff document' }, { status: 500 });
  }
}

/**
 * Title a handoff conversation after the work it carries (the focus), not the
 * parent's title. A handoff with no focus falls back to "Handoff: <parent>".
 */
function handoffTitleFromFocus(focus: string | undefined, fallback: string): string {
  const f = focus?.replace(/\s+/g, ' ').trim();
  if (!f) return `Handoff: ${fallback}`;
  const trimmed = f.length > 70 ? `${f.slice(0, 69).trimEnd()}…` : f;
  return `Handoff: ${trimmed}`;
}

type ForkPipelineRuntimeOverrides = Partial<{
  sessionExists: (sessionName: string) => Promise<boolean>;
  isHarnessProcessAlive: (sessionName: string) => Promise<boolean>;
  spawnConversationSession: typeof spawnConversationSession;
  waitForTmuxSession: typeof waitForTmuxSession;
  getAgentRuntimeStateSync: typeof getAgentRuntimeStateSyncFromAgents;
}>;

let forkPipelineRuntimeOverrides: ForkPipelineRuntimeOverrides = {};

export function __setForkPipelineRuntimeOverridesForTest(overrides: ForkPipelineRuntimeOverrides): void {
  forkPipelineRuntimeOverrides = overrides;
}

export function __resetForkPipelineRuntimeOverridesForTest(): void {
  forkPipelineRuntimeOverrides = {};
}

async function forkSessionExists(sessionName: string): Promise<boolean> {
  return forkPipelineRuntimeOverrides.sessionExists
    ? forkPipelineRuntimeOverrides.sessionExists(sessionName)
    : conversationSessionAlive(sessionName);
}

async function forkHarnessProcessAlive(sessionName: string): Promise<boolean> {
  return forkPipelineRuntimeOverrides.isHarnessProcessAlive
    ? forkPipelineRuntimeOverrides.isHarnessProcessAlive(sessionName)
    : conversationHarnessAlive(sessionName);
}

function forkRuntimeState(sessionName: string): ReturnType<typeof getAgentRuntimeStateSync> {
  return forkPipelineRuntimeOverrides.getAgentRuntimeStateSync
    ? forkPipelineRuntimeOverrides.getAgentRuntimeStateSync(sessionName)
    : getAgentRuntimeStateSync(sessionName);
}

async function forkSpawnConversationSession(...args: Parameters<typeof spawnConversationSession>): Promise<void> {
  return (forkPipelineRuntimeOverrides.spawnConversationSession ?? spawnConversationSession)(...args);
}

async function forkWaitForTmuxSession(...args: Parameters<typeof waitForTmuxSession>): Promise<void> {
  return (forkPipelineRuntimeOverrides.waitForTmuxSession ?? waitForTmuxSession)(...args);
}

export async function confirmForkPromptAccepted(
  tmuxSession: string,
  timeoutMs: number,
): Promise<'accepted' | 'still-idle' | 'unknown'> {
  const deadline = Date.now() + timeoutMs;
  let sawIdle = false;
  do {
    const state = forkRuntimeState(tmuxSession)?.state;
    if (state === 'active' || state === 'waiting-on-human') return 'accepted';
    if (state === 'idle') sawIdle = true;
    await new Promise(resolve => setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  return sawIdle ? 'still-idle' : 'unknown';
}

export async function readExistingHandoffDoc(conv: Pick<Conversation, 'handoffDocPath'>): Promise<string | null> {
  if (!conv.handoffDocPath || !existsSync(conv.handoffDocPath)) return null;
  return readFile(conv.handoffDocPath, 'utf-8');
}

export async function ensureForkSessionReady(
  conv: Conversation,
  sessionId: string,
  resume: boolean,
  plainFork = false,
): Promise<void> {
  const tmuxAlive = await forkSessionExists(conv.tmuxSession);
  if (tmuxAlive) {
    const harnessAlive = await forkHarnessProcessAlive(conv.tmuxSession);
    if (harnessAlive) {
      console.info(`[fork-pipeline] Reusing existing live tmux session ${conv.tmuxSession} for ${conv.name}`);
      return;
    }
    console.warn(`[fork-pipeline] Existing tmux session ${conv.tmuxSession} for ${conv.name} is a keep-alive corpse — recreating`);
  }
  await forkSpawnConversationSession(
    conv.tmuxSession,
    conv.cwd,
    sessionId,
    conv.model ?? undefined,
    conv.effort ?? undefined,
    conv.issueId ?? undefined,
    resume,
    conv.harness ?? 'claude-code',
    plainFork,
    conversationLaunchContext(conv),
  );
  await forkWaitForTmuxSession(conv.tmuxSession).catch((error: unknown) => { throw sessionEndedError(conv.cwd, error); });
}

/**
 * Deliver and submit the first fork turn. `submitted` means the runtime mirror
 * accepted it or pane evidence shows the composer cleared; `stranded` means the
 * composer stayed full after two standalone-Enter nudges and must be surfaced as
 * a failed fork without re-delivering duplicate text.
 */
/**
 * PAN-4242: a delivery refused before any byte was typed (Herdr's pre-paste
 * `agent_blocked`, the prompt guard). Re-sending its text later cannot
 * duplicate it. A Herdr refusal after the paste is a plain Error.
 */
export class ForkDeliveryRefusedError extends Error {}

/** A refused or failed delivery must surface as a failed fork, never vanish (PAN-3921). */
function assertForkDelivered(conv: Conversation, caller: string, delivery: DeliveryResult): void {
  if (delivery.ok) return;
  const message = `[${caller}] fork summary not delivered to ${conv.name}: ${delivery.failure ?? delivery.path}`;
  throw refusedBeforeTyping(delivery.failure) ? new ForkDeliveryRefusedError(message) : new Error(message);
}

async function tmuxSessionPresent(sessionName: string): Promise<boolean> {
  return Effect.runPromise(sessionExists(sessionName)).catch(() => false);
}

export async function injectForkSummary(conv: Conversation, summary: string, caller: string): Promise<'submitted' | 'stranded'> {
  updateForkStatus(conv.name, 'injecting');
  const method = resolveConversationDeliveryMethod(conv);
  const behavior = getHarnessBehavior(conv.harness);
  if (behavior.transcriptKind === 'ohmypi-jsonl') {
    await waitForPiTuiReady(conv.tmuxSession, 60000, conv.harness ?? undefined);
    assertForkDelivered(conv, caller, await deliverAgentMessage(conv.tmuxSession, summary, caller, method, { origin: 'handoff' }));
    return 'submitted';
  }
  const ready = await waitForReadySignal(conv.tmuxSession, 60);
  if (!ready) {
    console.warn(`[${caller}] ready signal not detected for ${conv.name} within 60s — delivering and confirming anyway`);
  }
  const delivery = await deliverAgentMessage(conv.tmuxSession, summary, caller, method, { origin: 'handoff' });
  assertForkDelivered(conv, caller, delivery);
  const outcome = await self.confirmForkPromptAccepted(conv.tmuxSession, 8000);
  if (outcome === 'accepted') return 'submitted';
  // The composer evidence below reads the tmux pane. `agent.prompt` submits on
  // its own, and a pane with no tmux session (Herdr) shows nothing to check, so
  // an empty read there is no sign of a stranded turn (PAN-3921).
  if (delivery.path === 'herdr' || !(await tmuxSessionPresent(conv.tmuxSession))) return 'submitted';

  const normalizePaneVerification = (value: string): string => value
    .replace(/[─-╿]/g, '')
    .replace(/\s+/g, '');
  const verify = normalizePaneVerification(deliveryVerifyLine(summary).slice(0, 40));

  // Match only the cursor-anchored active composer, never the whole pane:
  // TUIs (notably codex) keep the submitted prompt as transcript scrollback,
  // so a whole-pane substring match stays positive forever after submission
  // and stranded perfectly healthy forks. Fall back to the legacy whole-pane
  // evidence only when the composer cannot be anchored at all.
  const composerStillHoldsPayload = async (): Promise<boolean> => {
    if (verify.length < 3) return false;
    const viewport = await capturePaneViewport(conv.tmuxSession);
    if (viewport) {
      const composer = activeComposerRegion(viewport);
      if (composer !== null) return normalizePaneVerification(composer).includes(verify);
    }
    return normalizePaneVerification(await capturePane(conv.tmuxSession, 40)).includes(verify);
  };

  for (let nudge = 1; nudge <= 2; nudge++) {
    if (!(await composerStillHoldsPayload())) {
      // `still-idle` is affirmative evidence that the first turn did not land;
      // without independent acceptance evidence, surface the ambiguity rather
      // than re-delivering or silently declaring success. `unknown` can mean a
      // successful Enter cleared the composer before the runtime mirror caught up.
      return outcome === 'unknown' ? 'submitted' : 'stranded';
    }

    console.warn(`[${caller}] ${conv.name} still has the delivered summary in its composer — sending standalone Enter (${nudge}/2)`);
    await Effect.runPromise(sendRawKeystroke(conv.tmuxSession, 'C-m', `${caller}:enter-nudge`));
    if (await self.confirmForkPromptAccepted(conv.tmuxSession, 8000) === 'accepted') return 'submitted';

    if (!(await composerStillHoldsPayload())) return 'submitted';
  }
  return 'stranded';
}

export function handleForkPipelineFailure(name: string, err: unknown, note = ''): void {
  console.error(`[fork-pipeline] Failed for ${name}:`, err);
  // PAN-7119 FR-8: a missing own chunk stores the cause and the fix.
  const msg = startFailureMessage(err);
  updateForkStatus(name, 'failed', `${msg}${note}`);
  markConversationEnded(name);
}

/**
 * PAN-4499 D7: the shared delivery tail for a fork's kickoff — a fresh fork or a kickoff door claim.
 * PAN-7976: `newSession` also fails the delivery when the just-launched harness is gone. A held kickoff
 * omits it, because its error path restores the kickoff and could send it twice.
 */
export async function deliverForkSeed(conv: Conversation, seed: string, caller: string, opts: { newSession?: boolean } = {}): Promise<void> {
  const ended = async (): Promise<boolean> => !!opts.newSession && !(await forkHarnessProcessAlive(conv.tmuxSession));
  let injection: 'submitted' | 'stranded';
  try {
    injection = await self.injectForkSummary(conv, seed, caller);
  } catch (error) {
    // PAN-4242: a refusal typed nothing, so keep the kickoff for a later Start or
    // resume. restoreHeldKickoff never overwrites a kickoff already held.
    if (error instanceof ForkDeliveryRefusedError) restoreHeldKickoff(conv.name, seed);
    else if (await ended()) throw sessionEndedError(conv.cwd, error);
    throw error;
  }
  // Before the status is cleared: `pan handoff` reads a null status as success.
  if (await ended()) throw sessionEndedError(conv.cwd);
  markConversationActive(conv.name);
  if (injection === 'stranded') {
    updateForkStatus(
      conv.name,
      'failed',
      'Summary was delivered to the terminal but never submitted. Open the Terminal tab and press Enter to submit it; the session is alive.',
    );
    return;
  }
  updateForkStatus(conv.name, null);
}

export async function runForkPipeline(
  convName: string,
  parentConv: Conversation,
  sessionId: string,
  summaryModel?: string,
  forkMode: SummaryForkMode = 'summary',
  localSummaryOnly = false,
  includeThinkingInSummary?: boolean,
  summaryHarness?: RuntimeName,
  handoffFocus?: string,
  handoffAuthor: HandoffAuthor = 'external',
  handoffAuthorModel?: string,
  handoffAuthorHarness?: RuntimeName,
  customTitle?: string,
  hold = false,
  fresh = false,
  cutAt?: ForkCutAt,
): Promise<void> {
  const conv = getConversationByName(convName);
  if (!conv) throw new Error(`Fork conversation ${convName} not found`);
  if (fresh) {
    // PAN-4565: the source is a defaults donor only — never read its transcript.
    updateForkStatus(convName, 'spawning');
    await self.ensureForkSessionReady(conv, sessionId, false);
    const seed = handoffFocus && await withHandoffBranchRule(handoffFocus, conv.cwd);
    if (seed && !hold) return self.deliverForkSeed(conv, seed, 'fresh-start', { newSession: true });
    if (seed) holdKickoff(convName, seed);
    markConversationActive(convName);
    updateForkStatus(convName, null);
    return;
  }
  const parentSessionFile = await resolveForkSourceSessionFile(parentConv);
  if (!parentSessionFile) throw new Error(`Parent has no session file`);
  // PAN-5852 D-22: a fork through a response from a non-Claude source runs that source's tier.
  if (cutAt && forkThroughOwnsPipeline(parentConv)) {
    return runForkThrough(conv, parentConv, sessionId, cutAt, parentSessionFile, { ensureForkSessionReady: self.ensureForkSessionReady, deliverForkSeed: self.deliverForkSeed });
  }
  if (forkMode === 'plain') {
    if (getHarnessBehavior(conv.harness).transcriptKind !== 'claude-jsonl') {
      throw new Error(`Plain forks cannot launch under the ${conv.harness} harness — it cannot consume Claude session history.`);
    }
    const tmuxAlive = await forkSessionExists(conv.tmuxSession);
    const reusableSession = tmuxAlive && await forkHarnessProcessAlive(conv.tmuxSession);
    if (!reusableSession) {
      const forkSessionFile = resolvePlainForkTargetSessionFile(conv);
      if (!forkSessionFile) throw new Error(`Fork conversation ${convName} has no session file`);
      if (cutAt?.cut) await copyClaudeSessionBefore(parentSessionFile, forkSessionFile, cutAt.cut.rowId);
      else await copySessionFromCompactBoundary(parentSessionFile, forkSessionFile);
    }
    updateForkStatus(convName, 'spawning');
    await ensureForkSessionReady(conv, sessionId, true, true);
    markConversationActive(convName);
    updateForkStatus(convName, null);
    return;
  }
  let summary: string;
  let effectiveForkMode = forkMode;
  let handoffDocPath: string | null = null;
  let forkFallbackReason: string | null = null;
  const buildSummary = async (): Promise<string> => {
    if (localSummaryOnly) {
      try {
        return await generateFallbackSummary(parentSessionFile, parentConv.harness ?? undefined);
      } catch (error) {
        console.warn(
          `[fork-pipeline] Heuristic fallback summary failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return '';
      }
    }
    try {
      const result = await generateSummaryForFork(
        parentSessionFile,
        summaryModel,
        includeThinkingInSummary,
        summaryHarness,
        parentConv.harness ?? undefined,
      );
      return result.summary;
    } catch (error) {
      if (!forkFallbackReason) {
        forkFallbackReason = `LLM summary failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      console.warn(
        `[fork-pipeline] LLM summary failed, falling back to heuristic: ${error instanceof Error ? error.message : String(error)}`,
      );
      try {
        return await generateFallbackSummary(parentSessionFile, parentConv.harness ?? undefined);
      } catch (heuristicError) {
        console.warn(
          `[fork-pipeline] Heuristic fallback also failed: ${heuristicError instanceof Error ? heuristicError.message : String(heuristicError)}`,
        );
        return '';
      }
    }
  };
  if (forkMode === 'handoff') {
    const existingHandoffDoc = await readExistingHandoffDoc(conv);
    if (existingHandoffDoc !== null) {
      summary = existingHandoffDoc;
      handoffDocPath = conv.handoffDocPath;
    } else if (handoffAuthor === 'external') {
      try {
        const handoff = await authorHandoffExternal(
          parentConv,
          parentSessionFile,
          handoffFocus,
          handoffAuthorModel,
          handoffAuthorHarness,
        );
        summary = handoff.docText;
        handoffDocPath = handoff.docPath;
      } catch (error) {
        // PAN-3860/PAN-7121: no usable author model fails the pipeline; never a summary fork.
        if (error instanceof HandoffAuthorModelError) throw error;
        forkFallbackReason = handoffFailureReason(error);
        effectiveForkMode = 'summary';
        logHandoffFallback(parentConv, forkFallbackReason);
        summary = prependFallbackFocus(await buildSummary(), handoffFocus, forkFallbackReason);
      }
    } else {
      const preconditionFallback = await handoffPreconditionFallbackReason(parentConv);
      if (preconditionFallback) {
        forkFallbackReason = preconditionFallback;
        effectiveForkMode = 'summary';
        logHandoffFallback(parentConv, preconditionFallback);
        summary = prependFallbackFocus(await buildSummary(), handoffFocus, preconditionFallback);
      } else {
        try {
          const handoff = await requestHandoffFromAgent(parentConv, handoffFocus);
          summary = handoff.docText;
          handoffDocPath = handoff.docPath;
        } catch (error) {
          forkFallbackReason = handoffFailureReason(error);
          effectiveForkMode = 'summary';
          logHandoffFallback(parentConv, forkFallbackReason);
          summary = prependFallbackFocus(await buildSummary(), handoffFocus, forkFallbackReason);
        }
      }
    }
  } else {
    summary = await buildSummary();
  }
  updateConversationForkFallbackReason(convName, forkFallbackReason);
  if (effectiveForkMode === 'handoff') summary = await withHandoffBranchRule(summary, conv.cwd);
  // An operator-provided title (--title / fork modal) is authoritative in every
  // mode and every fallback — re-deriving from the focus here silently
  // overwrote it once the session came up (PAN-3774).
  updateConversationTitle(
    convName,
    customTitle ?? (effectiveForkMode === 'handoff'
      ? handoffTitleFromFocus(handoffFocus, parentConv.title || parentConv.name)
      : `Summary Fork: ${parentConv.title || parentConv.name}`),
    'manual',
  );
  if (handoffDocPath) {
    recordConversationHandoff(parentConv.name, convName, handoffDocPath);
  }
  updateForkStatus(convName, 'spawning');
  await self.ensureForkSessionReady(conv, sessionId, false);
  if (hold) {
    holdKickoff(convName, summary);
    markConversationActive(convName);
    updateForkStatus(convName, null);
    return;
  }
  await self.deliverForkSeed(conv, summary, effectiveForkMode === 'handoff' ? 'handoff' : 'summary-fork', { newSession: true });
}

function parsePersistedForkRequest(raw: string): ForkRequest | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ForkRequest>;
    if (typeof parsed.parentConversationName !== 'string') return null;
    if (typeof parsed.sessionId !== 'string') return null;
    if (parsed.forkMode !== 'summary' && parsed.forkMode !== 'plain' && parsed.forkMode !== 'handoff') return null;
    if (typeof parsed.localSummaryOnly !== 'boolean') return null;
    if (parsed.handoffAuthor !== 'source' && parsed.handoffAuthor !== 'external') return null;
    return parsed as ForkRequest;
  } catch {
    return null;
  }
}

const inFlightForkPipelines = new Set<Promise<void>>();

export function registerInFlightForkPipeline(pipeline: Promise<void>): Promise<void> {
  const tracked = pipeline.finally(() => {
    inFlightForkPipelines.delete(tracked);
  });
  inFlightForkPipelines.add(tracked);
  return tracked;
}

/** Test seam: no production caller; tests use it to set up or observe module state (PAN-3958 CH-8). */
export function getInFlightForkPipelineCount(): number {
  return inFlightForkPipelines.size;
}

export async function waitForInFlightForkPipelines(timeoutMs = 10_000): Promise<{ completed: boolean; count: number }> {
  const pipelines = [...inFlightForkPipelines];
  const count = pipelines.length;
  if (count === 0) return { completed: true, count: 0 };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(pipelines).then(() => ({ completed: true, count })),
      new Promise<{ completed: boolean; count: number }>((resolve) => {
        timeout = setTimeout(() => resolve({ completed: false, count }), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function recoverStuckForks(): Promise<number> {
  const forks = getStuckForks();
  let recovered = 0;
  for (const fork of forks) {
    try {
      if (!fork.forkRequest) {
        // PAN-3860: an in-memory fork pipeline cannot survive a dashboard
        // restart. Every give-up branch below must end the row alongside
        // marking forkStatus='failed' — otherwise the conversation-lifecycle
        // sweeper's forkStatus-based skip (added for PAN-3860) treats it as
        // still in flight and the row never gets its normal tmux-liveness
        // pass, leaving status='active' with no live session indefinitely.
        updateForkStatus(fork.name, 'failed', 'Dashboard restarted during fork before recovery metadata was persisted');
        markConversationEnded(fork.name);
        continue;
      }
      const request = parsePersistedForkRequest(fork.forkRequest);
      if (!request) {
        updateForkStatus(fork.name, 'failed', 'Persisted fork request is invalid');
        markConversationEnded(fork.name);
        continue;
      }
      const tmuxAlive = await forkSessionExists(fork.tmuxSession);
      const harnessAlive = tmuxAlive && await forkHarnessProcessAlive(fork.tmuxSession);
      const runtimeState = harnessAlive ? forkRuntimeState(fork.tmuxSession)?.state : undefined;
      if (harnessAlive && (runtimeState === 'active' || runtimeState === 'waiting-on-human')) {
        markConversationActive(fork.name);
        updateForkStatus(fork.name, null);
        recovered += 1;
        continue;
      }
      if (fork.forkRetryCount >= 2) {
        updateForkStatus(fork.name, 'failed', 'Fork recovery retry limit reached');
        markConversationEnded(fork.name);
        continue;
      }
      incrementForkRetryCount(fork.name);
      const parentConv = getConversationByName(request.parentConversationName);
      if (!parentConv) {
        updateForkStatus(fork.name, 'failed', `Parent conversation ${request.parentConversationName} not found`);
        markConversationEnded(fork.name);
        continue;
      }
      // PAN-5852 D-22: never fall back to copying the whole transcript.
      const cutAt = request.throughMessageId ? await locateForkCut(parentConv, request.throughMessageId) : undefined;
      if (request.throughMessageId && !cutAt) {
        updateForkStatus(fork.name, 'failed', FORK_MESSAGE_GONE);
        markConversationEnded(fork.name);
        continue;
      }
      await registerInFlightForkPipeline(runForkPipeline(
        fork.name,
        parentConv,
        request.sessionId,
        request.summaryModel,
        request.forkMode,
        request.localSummaryOnly,
        request.includeThinkingInSummary,
        request.summaryHarness,
        request.handoffFocus,
        request.handoffAuthor,
        request.handoffAuthorModel,
        request.handoffAuthorHarness,
        request.title,
        request.hold === true,
        request.fresh === true,
        cutAt ?? undefined,
      ));
      recovered += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[fork-recovery] Failed to recover ${fork.name}:`, error);
      updateForkStatus(fork.name, 'failed', message);
      markConversationEnded(fork.name);
    }
  }
  return recovered;
}

export async function resolveForkProjectKey(
  requested: string | undefined,
  source: Pick<Conversation, 'projectKey' | 'cwd'>,
): Promise<{ projectKey?: string } | { error: string }> {
  if (requested !== undefined) {
    const resolved = await resolveRegisteredProject(requested);
    return 'error' in resolved ? resolved : { projectKey: resolved.key };
  }
  if (source.projectKey) return { projectKey: source.projectKey };
  return { projectKey: await resolveProjectKeyForCwdAsync(source.cwd) ?? undefined };
}

/** The issue's workspace directory when it exists on disk. */
async function existingIssueWorkspace(issueId: string): Promise<string | undefined> {
  const workspace = getIssueWorkspacePath(issueId);
  if (!workspace) return undefined;
  return (await stat(workspace).then((info) => info.isDirectory(), () => false)) ? workspace : undefined;
}

export async function handleConversationSummaryFork(
  name: string,
  requestBody: Record<string, unknown>,
  startOrigin?: ConversationStartOrigin,
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const conv = getConversationByName(name);
    if (!conv) {
      return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    }
    // PAN-5852 D-21: Fork from here resolves the cut, then pins the body to the source.
    const throughMessageId = typeof requestBody['throughMessageId'] === 'string' && requestBody['throughMessageId'] ? requestBody['throughMessageId'] : undefined;
    let body = requestBody;
    let cutAt: ForkCutAt | undefined;
    if (throughMessageId) {
      if (isRewinding(conv.name)) return jsonResponse({ error: 'This conversation is being rewound.', code: 'rewinding' }, { status: 409 });
      const resolved = await resolveForkCutAt(conv, throughMessageId, typeof requestBody['expectedLastRowId'] === 'string' ? requestBody['expectedLastRowId'] : null);
      if (!resolved.ok) return jsonResponse(resolved.body, { status: resolved.status });
      cutAt = resolved.cutAt;
      body = forkThroughBody(requestBody, conv);
    }
    const sourceAdapter = getTranscriptAdapter(conv.harness ?? undefined);
    // PAN-4565 D1: a boolean flag, not a fourth forkMode — the source is only
    // a defaults donor under fresh, so every source-transcript gate below is
    // skipped for it (D2/D3).
    const fresh = body['fresh'] === true;
    const sourceSessionFile = await sourceAdapter.resolveSessionFile(conv);
    if (!fresh && (!sourceSessionFile || !existsSync(sourceSessionFile))) {
      return jsonResponse({ error: `No session file found for conversation ${conv.name}` }, { status: 400 });
    }
    const model = typeof body['model'] === 'string'
      ? body['model'].trim()
      : undefined;
    const summaryModel = typeof body['summaryModel'] === 'string'
      ? launchModelId(body['summaryModel'].trim())
      : undefined;
    const cwd = typeof body['cwd'] === 'string' && body['cwd'].trim()
      ? body['cwd'].trim()
      : undefined;
    const requestedForkMode = body['forkMode'];
    let forkMode: SummaryForkMode = 'summary';
    if (requestedForkMode !== undefined) {
      if (requestedForkMode !== 'summary' && requestedForkMode !== 'plain' && requestedForkMode !== 'handoff') {
        return jsonResponse({ error: 'Invalid forkMode' }, { status: 400 });
      }
      forkMode = requestedForkMode;
    } else if (body['plain'] === true) {
      console.debug('[summary-fork] legacy plain=true mapped to forkMode=plain');
      forkMode = 'plain';
    }
    if (fresh && forkMode !== 'handoff') {
      return jsonResponse({ error: 'fresh is only valid with forkMode "handoff"' }, { status: 400 });
    }
    if (fresh) {
      const laneRefusal = freshStartLaneRefusal(conv.name);
      if (laneRefusal) return jsonResponse({ error: laneRefusal }, { status: 400 });
    }
    const hold = body['hold'] === true;
    if (hold && forkMode === 'plain') {
      return jsonResponse({ error: 'hold is not supported for plain forks' }, { status: 400 });
    }
    const focusResult = parseSummaryForkFocus(body['focus']);
    if (!focusResult.ok) {
      return jsonResponse({ error: focusResult.error }, { status: 400 });
    }
    const handoffFocus = focusResult.focus;
    if (fresh && hold && !handoffFocus) {
      return jsonResponse({ error: 'fresh with hold needs focus text: there is nothing to hold' }, { status: 400 });
    }
    const requestedIssueId = body['issueId'];
    let explicitIssueId: string | undefined;
    if (requestedIssueId !== undefined) {
      if (typeof requestedIssueId !== 'string' || !parseIssueId(requestedIssueId.trim())) {
        return jsonResponse({ error: 'Invalid issueId' }, { status: 400 });
      }
      explicitIssueId = requestedIssueId.trim();
    }
    const requestedRole = body['role'];
    if (requestedRole !== undefined && !isAgentRole(requestedRole)) {
      return jsonResponse({ error: 'Invalid role' }, { status: 400 });
    }
    const paneRole: AgentRole = isAgentRole(requestedRole) ? requestedRole : 'conversation';
    const requestedProject = body['projectKey'];
    if (requestedProject !== undefined && (typeof requestedProject !== 'string' || !requestedProject.trim())) {
      return jsonResponse({ error: 'Invalid projectKey' }, { status: 400 });
    }
    const projectResult = await resolveForkProjectKey(
      typeof requestedProject === 'string' ? requestedProject.trim() : undefined,
      conv,
    );
    if ('error' in projectResult) {
      return jsonResponse({ error: projectResult.error }, { status: 400 });
    }
    const requestedHandoffAuthor = body['handoffAuthor'];
    let handoffAuthor: HandoffAuthor = 'external';
    if (requestedHandoffAuthor !== undefined) {
      if (requestedHandoffAuthor !== 'source' && requestedHandoffAuthor !== 'external') {
        return jsonResponse({ error: 'Invalid handoffAuthor (expected "source" or "external")' }, { status: 400 });
      }
      handoffAuthor = requestedHandoffAuthor;
    }
    const handoffAuthorModel = typeof body['handoffAuthorModel'] === 'string'
      ? launchModelId(body['handoffAuthorModel'].trim())
      : undefined;
    if (handoffAuthorModel && !SAFE_MODEL_PATTERN.test(handoffAuthorModel)) {
      return jsonResponse({ error: 'Invalid handoffAuthorModel' }, { status: 400 });
    }
    if (forkMode === 'plain' && !sourceAdapter.supportsPlainForkAsSource) {
      return jsonResponse({
        error: `Plain forks are not supported for ${sourceAdapter.name} sources — only Claude Code can be the source of a plain fork. Use a summary or handoff fork instead.`,
      }, { status: 400 });
    }
    if (!fresh && forkMode === 'handoff' && handoffAuthor === 'source' && !sourceAdapter.supportsSourceAuthoredHandoff) {
      return jsonResponse({
        error: `Source-authored handoffs are not supported for ${sourceAdapter.name} sources because the harness has no signaling channel for the .done sentinel. Use external authoring (handoffAuthor: "external") instead.`,
      }, { status: 400 });
    }
    const localSummaryOnly = body['localSummaryOnly'] === true;
    const includeThinkingInSummary = body['includeThinkingInSummary'] === true;
    const customTitle = typeof body['title'] === 'string' ? body['title'].trim() : undefined;
    if (cwd) {
      const refusedCwd = await cwdRefusal(cwd);
      if (refusedCwd) return jsonResponse({ error: refusedCwd }, { status: 400 });
      const primary = await findPrimaryCheckout(cwd);
      const operatorOverride = body['allowPrimary'] === true
        && (body['callerKind'] === undefined || body['callerKind'] === 'operator');
      if (primary && !operatorOverride) {
        return jsonResponse({
          error: `Invalid cwd: ${cwd} is the primary checkout of ${primaryCheckoutLabel(primary)}; use a worktree`,
        }, { status: 400 });
      }
    }
    if (typeof body['model'] === 'string' && !model) {
      return jsonResponse({ error: 'model must not be blank' }, { status: 400 });
    }
    if (model && !SAFE_MODEL_PATTERN.test(model)) {
      return jsonResponse({ error: 'Invalid model' }, { status: 400 });
    }
    if (typeof body['summaryModel'] === 'string' && summaryModel && !SAFE_MODEL_PATTERN.test(summaryModel)) {
      return jsonResponse({ error: 'Invalid summaryModel' }, { status: 400 });
    }
    // PAN-3921 FR-6: a handoff for an issue is placed in the issue's workspace
    // when it exists; an explicit cwd still wins.
    const issueWorkspaceCwd = !cwd && explicitIssueId ? await existingIssueWorkspace(explicitIssueId) : undefined;
    const effectiveCwd = cwd || issueWorkspaceCwd || conv.cwd || process.cwd();
    // PAN-4499 FR-1–FR-4, D1, D4: --skill/--pack apply to the successor's skill layer only.
    let flagOverrides: Record<string, boolean> | undefined;
    try {
      const skills = parseSkillFlagList(body['skills'], 'skills');
      const packs = parseSkillFlagList(body['packs'], 'packs');
      if (skills.length > 0 || packs.length > 0) {
        const project = projectResult.projectKey ? await resolveRegisteredProject(projectResult.projectKey) : undefined;
        const projectRoot = project && !('error' in project) ? project.config.path : undefined;
        flagOverrides = await resolveConversationSkillFlags({ skills, packs }, { cwd: effectiveCwd, projectRoot });
      }
    } catch (error) {
      if (error instanceof ConversationSkillFlagError) return jsonResponse({ error: error.message }, { status: 400 });
      throw error;
    }
    const mergedSkillOverrides = flagOverrides ? { ...(conv.skillOverrides ?? {}), ...flagOverrides } : undefined;
    if (mergedSkillOverrides && Object.keys(mergedSkillOverrides).length > 200) {
      return jsonResponse({ error: 'too many skill overrides' }, { status: 400 });
    }
    if (forkMode === 'handoff' && !fresh) {
      const missingFolder = await missingFolderRefusal(effectiveCwd);
      if (missingFolder) return jsonResponse({ error: missingFolder }, { status: 400 });
    }
    // PAN-4565 FR-10: by default a fresh successor starts without the source's issue, as it starts without its context.
    const inheritedIssueId = fresh ? undefined : conv.issueId;
    const branchIssueId =
      explicitIssueId === undefined && inheritedIssueId == null
        ? await detectIssueIdFromBranch(effectiveCwd)
        : undefined;
    const chosenModel = model || conv.model;
    const launchModel = chosenModel && launchModelId(chosenModel); // PAN-8044: a new row starts on the successor
    const launchHarness = await resolveAllowedHarness(body['harness'], launchModel);
    const requestedEffort = typeof body['effort'] === 'string' && body['effort'].trim() ? body['effort'].trim() : undefined;
    if (requestedEffort && !isValidConversationEffort(requestedEffort, launchHarness)) return jsonResponse({ error: 'Invalid effort' }, { status: 400 });
    const inheritedEffort = conv.effort && isValidConversationEffort(conv.effort, launchHarness) ? conv.effort : undefined;
    const successorEffort = requestedEffort ?? inheritedEffort;
    const launchEffort = successorEffort
      ? resolveConversationEffort({ effort: successorEffort, model: launchModel ?? undefined, harness: launchHarness, issueId: explicitIssueId ?? inheritedIssueId ?? undefined })
      : undefined;
    // PAN-7121: choose the author before anything is created.
    const author = forkMode === 'handoff' && !fresh && handoffAuthor === 'external'
      ? await resolveHandoffAuthorModel({
        requested: handoffAuthorModel,
        sourceModel: async () => conv.model || (sourceSessionFile ? extractModelFromSessionFile(sourceSessionFile) : null),
      })
      : undefined;
    const authorModel = author?.model ?? handoffAuthorModel;
    const { sessionId } = await reserveSummaryForkSession(effectiveCwd);
    const timestamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const suffix = randomUUID().slice(0, 4);
    // PAN-8188: the successor of a bot's session works for the same bot, so the same people are kept out of it.
    const isBots = !fresh && managedBotJobOfSession('conversation', conv.name) !== null;
    const newName = `${isBots ? MANAGED_BOT_CONVERSATION_PREFIX : ''}${timestamp}-${suffix}`;
    const newTmux = `conv-${newName}`;
    // PAN-4160: same source generateSummaryForFork falls back to, so the
    // summary harness is chosen for the model that actually runs.
    const effectiveSummaryModel = summaryModel || loadConfigSync().config.conversations.forkSummaryModel;
    const summaryHarness = await resolveAllowedHarness(body['summaryHarness'], effectiveSummaryModel);
    const handoffAuthorHarness = body['handoffAuthorHarness'] !== undefined
      ? await resolveAllowedHarness(body['handoffAuthorHarness'], authorModel || effectiveSummaryModel)
      : undefined;
    if (forkMode === 'plain' && getHarnessBehavior(launchHarness).transcriptKind !== 'claude-jsonl') {
      return jsonResponse({
        error: `Plain forks cannot launch under ${launchHarness} — it cannot consume Claude session history. Use a summary fork instead.`,
      }, { status: 400 });
    }
    const defaultTitle = fresh
      ? freshStartTitle(handoffFocus)
      : forkMode === 'plain'
        ? `Fork: ${conv.title || conv.name}`
        : forkMode === 'handoff'
          ? handoffTitleFromFocus(handoffFocus, conv.title || conv.name)
          : `Summary Fork: ${conv.title || conv.name}`;
    // PAN-6087: refuse a repeat of a running handoff. The pane role is written before the row exists,
    // so restart recovery always finds it, and no await comes between the last check and setForkRequest.
    const findRunning = () => forkMode === 'handoff' ? findHandoffInProgress({ sourceName: conv.name, cwd: effectiveCwd, focus: handoffFocus }) : null;
    let running = findRunning();
    if (!running) {
      await writeConversationPaneRole(newTmux, paneRole);
      running = findRunning();
    }
    if (running) return jsonResponse(handoffInProgressBody(running, conv.name), { status: 409 });
    const newConv = createConversation({
      ...(startOrigin ? { startOrigin } : {}),
      name: newName,
      tmuxSession: newTmux,
      cwd: effectiveCwd,
      issueId: explicitIssueId ?? inheritedIssueId ?? branchIssueId ?? undefined,
      projectKey: projectResult.projectKey,
      title: customTitle || defaultTitle,
      titleSource: 'manual',
      titleSeed: fresh
        ? 'Fresh start'
        : forkMode === 'plain'
          ? `Fork of ${conv.name}`
          : forkMode === 'handoff'
            ? `Handoff of ${conv.name}`
            : `Summary Fork of ${conv.name}`,
      claudeSessionId: sessionId,
      model: launchModel ?? undefined,
      effort: launchEffort,
      harness: launchHarness,
      forkStatus: fresh ? 'spawning' : forkMode === 'plain' ? 'spawning' : forkMode === 'handoff' ? 'handoff' : 'summarizing',
      // PAN-4185: a fork of a bare conversation stays bare.
      ...conversationLaunchContext(conv),
      ...(mergedSkillOverrides ? { skillOverrides: mergedSkillOverrides } : {}),
      // Gauntlet lanes D3: the successor nests under its source — except a
      // fresh start (PAN-4565), which is a root with no parent link.
      ...(fresh ? {} : { parentName: conv.name }),
    });
    inheritSimpleViewMark(conv.name, newName); // PAN-8315
    const forkRequest = buildForkRequest({
      parentConversationName: conv.name,
      sessionId,
      forkMode,
      ...(explicitIssueId !== undefined ? { issueId: explicitIssueId } : {}),
      ...(summaryModel !== undefined ? { summaryModel } : {}),
      localSummaryOnly,
      includeThinkingInSummary,
      ...(summaryHarness !== undefined ? { summaryHarness } : {}),
      ...(handoffFocus !== undefined ? { handoffFocus } : {}),
      handoffAuthor,
      ...(authorModel !== undefined ? { handoffAuthorModel: authorModel } : {}),
      ...(handoffAuthorHarness !== undefined ? { handoffAuthorHarness } : {}),
      ...(customTitle !== undefined ? { title: customTitle } : {}),
      ...(hold ? { hold: true } : {}),
      ...(fresh ? { fresh: true } : {}),
      ...(throughMessageId ? { throughMessageId } : {}),
    });
    // PAN-7121 FR-6: a failed handoff that started nothing leaves no row.
    const failFork = async (err: unknown): Promise<void> => {
      if (forkMode === 'handoff' && await discardFailedHandoff({ name: newConv.name, source: conv, error: err })) return;
      handleForkPipelineFailure(newConv.name, err, keptDocumentNote(getConversationByName(newConv.name)?.handoffDocPath));
    };
    try {
      setForkRequest(newConv.name, JSON.stringify(forkRequest));
    } catch (err) { await failFork(err); throw err; }
    markConversationActive(newConv.name);
    void registerInFlightForkPipeline(
      runForkPipeline(newConv.name, conv, sessionId, summaryModel, forkMode, localSummaryOnly, includeThinkingInSummary, summaryHarness, handoffFocus, handoffAuthor, authorModel, handoffAuthorHarness, customTitle, hold, fresh, cutAt).catch(failFork),
    );
    return jsonResponse({
      success: true,
      conversation: newConv,
      ...(author ? { handoffAuthorModel: author } : {}),
    });
  } catch (error: unknown) {
    if (error instanceof HandoffAuthorModelError) return jsonResponse({ error: `${error.message} No conversation was created.`, code: 'handoff-author-unavailable' }, { status: 400 });
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] create summary fork failed:', msg);
    const refused = error instanceof UnknownModelError || error instanceof HarnessResolutionError; // PAN-7431: a refused pair names its reason
    return jsonResponse({ error: refused ? msg : 'Internal server error' }, { status: refused ? 400 : 500 });
  }
}

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

import { Effect } from 'effect';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { validateOriginHeaders, getHeaderFromMap, type HeaderMap } from '../../dashboard/server/routes/origin-validation.js';
import type { DashboardCredential } from '../../dashboard/server/routes/dashboard-auth.js';
import { detectAwaitingInputForAgent, isCodexHooksReviewPrompt, parseCodexApprovalPrompt } from '../agent-input-detection.js';
import { parsePermissionPrompt } from '../agents/permission-prompt.js';
import { isPlanAction, planMenuMove } from '../agents/plan-menu.js';
import { PANE_CAPTURE_LINES } from '../session-pane-choice.js';
import { formatCodexHooksReviewQuestion, type CodexHooksReview } from '../codex/app-server-host-hooks.js';
import {
  getConversationById,
  getConversationByName,
  setConversationEffort,
  updateConversationDeliveryMethod,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { clearedConversationRefusal, isSupersededConversation } from './conversation-clear-chain.js';
import { guardCodexApproval, type CodexApprovalOptions } from './codex-approval-guard.js';
import { conversationWriteRefusal } from './conversation-release.js';
import { conversationHarnessAlive } from './conversation-liveness.js';
import { isEffortLevel } from '@overdeck/contracts';
import { canonicalConversationEffort } from './conversation-effort.js';
import { resolveEffort } from '../agents/resolve-effort.js';
import { applyClaudeLiveEffort, LIVE_EFFORT_FAILURE_STATUS } from '../agents/effort-live.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { hostEndpoint, hostTransportFor, type HostTransport } from '../runtimes/host-transport.js';
import type { RuntimeName } from '../runtimes/types.js';
import { loadConfigSync } from '../config-yaml.js';
import {
  writeConversationControlCommand,
  type ControlCommand,
  type ThinkingLevel,
} from '../runtimes/conversation-control.js';
import { sendRawKeystroke } from '../tmux.js';
import { resolveAgentPaneIo } from '../terminal-backends/agent-pane-io.js';
import { pasteSettleMs } from '../terminal-backends/herdr-submit.js';
import { tmuxSessionExists } from './conversation-runtime.js';
import { answerPiAskModal, type PiAskModalDeps } from '../pi-ask-modal.js';
import type { PendingAskUserQuestionSnapshot, PendingInputKind } from '../agent-enrichment.js';
import { noteOperatorAnswer } from '../push/operator-answers.js';
import { getOverdeckHome } from '../paths.js';
import { BRIDGE_TOKEN_HEADER } from '../bridge-token.js';

const CONTROL_ACK_TIMEOUT_MS = 10_000;

export interface ConversationControlAck {
  id: string
  ok: boolean
  error?: string
}

interface PendingConversationControlAck {
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingConversationControlAcks = new Map<string, PendingConversationControlAck>();

interface CodexAppServerPendingRequest {
  id: string | number;
  method: string;
  params?: unknown;
  /** Absent on hosts started before PAN-7057. */
  receivedAt?: string;
}

interface CodexAppServerStatus {
  pendingRequests?: CodexAppServerPendingRequest[];
  /** PAN-6975: hooks the operator still has to trust; absent on hosts that predate it. */
  hooksReview?: CodexHooksReview;
}

/** Who answers a Codex approval. Only the operator may answer hook trust (PAN-6975). */
export interface CodexApprovalCaller {
  operator: boolean;
}

/**
 * PAN-6975: hook trust lets a hook run outside the sandbox, so only the
 * operator's own credentials on this machine answer it: the internal token,
 * the root session (the local dashboard), and a paired device or phone. Every
 * other credential, an agent token, an OAuth or connector token, a request
 * with no credential, and any machine link, is refused. A machine link carries
 * a forwarded caller whose own credential this machine cannot check.
 */
export function codexApprovalCaller(credential: DashboardCredential | null): CodexApprovalCaller {
  switch (credential?.kind) {
    case 'internal-token':
    case 'root-session':
    case 'device':
    case 'phone':
      return { operator: true };
    default:
      return { operator: false };
  }
}

/** PAN-6975: a Codex hooks review blocks no turn; untrusted hooks just do not run. */
export function isCodexHooksReviewToolUseId(toolUseId: unknown): boolean {
  return typeof toolUseId === 'string' && toolUseId.startsWith(CODEX_APPROVAL_TOOL_PREFIX) && toolUseId.includes(`:${CODEX_HOOKS_REVIEW_MARK}`);
}

const PLAN_ANSWER_UNSENT = 'The plan answer may not have reached the agent. Look in the Terminal tab before you answer again.';
const PLAN_KEY_PAUSE_MS = 60;
const PLAN_FEEDBACK_PAUSE_MS = 300;

/**
 * PAN-1520 (FR-4) — answer Claude Code's plan menu in any agent's pane
 * (conversation or agent), on Herdr or tmux. PAN-8345: the row is picked by its
 * label with arrow keys and Enter; feedback is pasted into its row, because
 * Herdr refuses a message to an agent at a menu. Returns null on success, or
 * the sentence that tells the person why nothing (or not all) was sent.
 */
export async function deliverPlanActionToSession(
  sessionName: string,
  action: string,
  feedback: string,
): Promise<string | null> {
  if (!isPlanAction(action)) return `Invalid action: ${action}`;
  if (action === 'reject-feedback' && !feedback) return 'Write what to change first.';
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const caller = `plan-action-${action}`;
  try {
    const io = await resolveAgentPaneIo(sessionName);
    const screen = await io.read(PANE_CAPTURE_LINES);
    // PAN-7057: Enter would answer a permission prompt, not the plan.
    if (parsePermissionPrompt(screen) !== null) {
      return 'The agent is waiting for a permission answer, not a plan answer. Answer the permission prompt first.';
    }
    const move = planMenuMove(screen, action);
    if (move.kind === 'no-menu') {
      return "No plan question is on the agent's screen. It may be answered already; look in the Terminal tab.";
    }
    if (move.kind === 'not-offered') {
      return `The agent's question does not offer this answer. It offers: ${move.rows.join('; ')}.`;
    }
    for (const key of move.keys) {
      await io.sendKey(key, caller);
      await pause(PLAN_KEY_PAUSE_MS);
    }
    if (action === 'reject-feedback') {
      await pause(PLAN_FEEDBACK_PAUSE_MS);
      await io.pasteText(feedback);
      await pause(pasteSettleMs(feedback));
    }
    await io.sendKey('Enter', caller);
    return null;
  } catch (error: unknown) {
    console.error('[conversations] plan answer failed:', error);
    return PLAN_ANSWER_UNSENT;
  }
}

export function registerConversationControlAck(
  commandId: string,
  timeoutMs: number = CONTROL_ACK_TIMEOUT_MS,
): Promise<void> {
  const existing = pendingConversationControlAcks.get(commandId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.reject(new Error(`Replaced pending conversation control ack ${commandId}`));
    pendingConversationControlAcks.delete(commandId);
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingConversationControlAcks.delete(commandId);
      reject(new Error(`Timed out waiting for conversation control ack ${commandId}`));
    }, timeoutMs);
    pendingConversationControlAcks.set(commandId, {
      resolve: () => {
        clearTimeout(timer);
        pendingConversationControlAcks.delete(commandId);
        resolve();
      },
      reject: (error: Error) => {
        clearTimeout(timer);
        pendingConversationControlAcks.delete(commandId);
        reject(error);
      },
      timer,
    });
  });
}

export function resolveConversationControlAck(ack: ConversationControlAck): 'resolved' | 'rejected' | 'unknown' {
  const pending = pendingConversationControlAcks.get(ack.id);
  if (!pending) return 'unknown';
  if (ack.ok) {
    pending.resolve();
    return 'resolved';
  }
  pending.reject(new Error(ack.error || `Conversation control command ${ack.id} failed`));
  return 'rejected';
}

export function getPendingConversationControlAckCount(): number {
  return pendingConversationControlAcks.size;
}

export function clearPendingConversationControlAcksForTests(): void {
  for (const pending of pendingConversationControlAcks.values()) {
    clearTimeout(pending.timer);
  }
  pendingConversationControlAcks.clear();
}

export function handleConversationControlAck(
  body: Record<string, unknown>,
): { status: number; body: { ok: true; outcome: 'resolved' | 'rejected' | 'unknown' } | { error: string } } {
  const id = typeof body['id'] === 'string' ? body['id'].trim() : '';
  if (!id) return { status: 400, body: { error: 'id is required' } };
  const ok = body['ok'] === true;
  const error = typeof body['error'] === 'string' ? body['error'] : undefined;
  const outcome = resolveConversationControlAck({ id, ok, ...(error !== undefined ? { error } : {}) });
  return { status: 200, body: { ok: true, outcome } };
}

export function validateConversationControlAckOrigin(
  headers: HeaderMap,
  method = 'POST',
): { ok: true } | { ok: false; error: string } {
  const origin = getHeaderFromMap(headers, 'origin');
  const referer = getHeaderFromMap(headers, 'referer');
  if (!origin && !referer) return { ok: true };
  return validateOriginHeaders(headers, method);
}

export async function handleConversationCodexApproval(
  rawId: string,
  body: Record<string, unknown>,
  caller: CodexApprovalCaller = { operator: false },
  options: CodexApprovalOptions = {},
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const optionNumber = Number((body as { optionNumber?: unknown }).optionNumber);
    const requestedToolUseId = typeof body.toolUseId === 'string' ? body.toolUseId : undefined;
    if (!Number.isInteger(optionNumber) || optionNumber < 1 || optionNumber > 9) {
      return jsonResponse({ error: 'optionNumber must be an integer 1-9' }, { status: 400 });
    }
    const numericId = Number(rawId);
    const conv = !Number.isNaN(numericId) && /^\d+$/.test(rawId)
      ? getConversationById(numericId)
      : getConversationByName(rawId);
    if (!conv) {
      return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    }
    if (getHarnessBehavior(conv.harness).transcriptKind !== 'codex-rollout-jsonl') {
      return jsonResponse({ error: 'Not a Codex conversation' }, { status: 400 });
    }
    if (!(await tmuxSessionExists(conv.tmuxSession))) {
      return jsonResponse({ error: 'Conversation session is not running' }, { status: 409 });
    }
    const hooksReviewPrefix = `${CODEX_APPROVAL_TOOL_PREFIX}${conv.tmuxSession}:${CODEX_HOOKS_REVIEW_MARK}`;
    if (codexUsesAppServerTransport() && requestedToolUseId?.startsWith(hooksReviewPrefix)) {
      return await answerCodexHooksReview(conv.tmuxSession, requestedToolUseId.slice(hooksReviewPrefix.length), optionNumber, caller);
    }
    if (codexUsesAppServerTransport()) {
      const pending = firstAppServerApproval(await readAppServerStatus(conv.tmuxSession));
      if (!pending) {
        return jsonResponse({ error: 'No Codex approval prompt is currently pending' }, { status: 409 });
      }
      const expectedToolUseId = `${CODEX_APPROVAL_TOOL_PREFIX}${conv.tmuxSession}:${pending.id}`;
      if (!requestedToolUseId) {
        return jsonResponse({ error: 'Codex approval request id is required' }, { status: 400 });
      }
      if (requestedToolUseId !== expectedToolUseId) {
        return jsonResponse({ error: 'Codex approval request changed; refresh pending input before responding' }, { status: 409 });
      }
      const decision = codexAppServerDecisionForOption(optionNumber);
      if (!decision) {
        return jsonResponse({ error: 'optionNumber out of range (1-2)' }, { status: 400 });
      }
      const guard = await guardCodexApproval(conv, {
        since: pending.receivedAt, toolName: `Codex ${pending.method}`, deny: decision === 'reject', confirmedSince: body['confirmedSince'],
      }, options);
      if (guard.refusal) return jsonResponse(guard.refusal, { status: 409 });
      await postCodexAppServerOp(conv.tmuxSession, { op: 'approval', requestId: pending.id, decision });
      guard.answered();
      // PAN-5111: the id was checked against the live approval, so the push history may credit it.
      noteOperatorAnswer(`auq:${expectedToolUseId}`);
      return jsonResponse({ ok: true, optionNumber, decision });
    }
    // Re-detect uncached so we only send keystrokes when the menu is still
    // up, and so we can bound optionNumber to the options actually shown.
    const detection = await detectAwaitingInputForAgent(conv.tmuxSession, { isPlanning: false, cache: false });
    const parsed = detection ? parseCodexApprovalPrompt(detection.prompt) : null;
    if (!parsed) {
      return jsonResponse({ error: 'No Codex approval prompt is currently pending' }, { status: 409 });
    }
    if (isCodexHooksReviewPrompt(parsed.header) && !caller.operator) {
      return jsonResponse({ error: CODEX_HOOKS_OPERATOR_ONLY }, { status: 403 });
    }
    if (optionNumber > parsed.options.length) {
      return jsonResponse({ error: `optionNumber out of range (1-${parsed.options.length})` }, { status: 400 });
    }
    // Hook trust is not a tool call, so its age says nothing about the workspace.
    const chosen = parsed.options.find((option) => option.number === optionNumber)?.label ?? '';
    const guard = isCodexHooksReviewPrompt(parsed.header) ? null : await guardCodexApproval(conv, {
      since: undefined, toolName: 'Codex command', deny: /^(?:no|reject|deny|cancel|decline)\b/i.test(chosen), confirmedSince: body['confirmedSince'],
    }, options);
    if (guard?.refusal) return jsonResponse(guard.refusal, { status: 409 });
    await deliverCodexApprovalChoice(conv.tmuxSession, optionNumber, parsed.selectedNumber ?? 1);
    guard?.answered();
    return jsonResponse({ ok: true, optionNumber });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] codex approval failed:', msg);
    return jsonResponse({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function handleConversationPlanAction(
  name: string,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const conv = getConversationByName(name);
    if (!conv) {
      return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    }
    const refusal = conversationWriteRefusal(conv); if (refusal) return refusal;
    // PAN-4485: a superseded /clear row answers nothing; its chain head does.
    if (isSupersededConversation(conv)) return jsonResponse(clearedConversationRefusal(conv), { status: 409 });
    const action = typeof body['action'] === 'string' ? body['action'] : '';
    const feedback = typeof body['feedback'] === 'string' ? body['feedback'].trim() : '';
    const error = await deliverPlanActionToSession(conv.tmuxSession, action, feedback);
    if (error) {
      return jsonResponse({ error }, { status: 400 });
    }
    return jsonResponse({ ok: true });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] plan action failed:', msg);
    return jsonResponse({ error: 'Internal server error' }, { status: 500 });
  }
}

type ConversationControlDeliverAs = Extract<ControlCommand['type'], 'prompt' | 'steer' | 'follow_up'>;
type ConversationControlCommandInput = ControlCommand extends infer C
  ? C extends { id: string }
    ? Omit<C, 'id'>
    : never
  : never;

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const satisfies readonly ThinkingLevel[];
const PI_CONVERSATION_ABORT_KEY = 'Escape';

/** pi and ohmypi conversations take messages through the extension's control channel. */
export function isPiControlChannelHarness(harness: RuntimeName): boolean {
  return getHarnessBehavior(harness).usesRpcFifo;
}

function parseThinkingLevel(value: unknown): ThinkingLevel | null {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
    ? value as ThinkingLevel
    : null;
}

export function pickDeliverAs(bodyDeliverAs: unknown): ConversationControlDeliverAs {
  if (bodyDeliverAs === 'follow_up') return 'follow_up';
  return 'steer';
}

export function resolveConversationDeliveryMethod(conv: Pick<Conversation, 'harness' | 'deliveryMethod'>): 'auto' | 'tmux' {
  const harness = conv.harness ?? 'claude-code';
  if (hostTransportFor(harness) !== null) return 'auto';
  if (isPiControlChannelHarness(harness)) return 'auto';
  if (harness === 'codex' && loadConfigSync().config.codex?.transport !== 'tui') return 'auto';
  return conv.deliveryMethod ?? (getHarnessBehavior(harness).deliveryKind === 'rpc-fifo' ? 'tmux' : 'auto');
}

export async function sendConversationControlCommand(
  conv: Pick<Conversation, 'tmuxSession'>,
  commandInput: ConversationControlCommandInput,
): Promise<void> {
  const id = randomUUID();
  const ackPromise = registerConversationControlAck(id);
  const command: ControlCommand = { id, ...commandInput };

  try {
    await writeConversationControlCommand(conv.tmuxSession, command);
  } catch (err) {
    resolveConversationControlAck({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  await ackPromise;
}

export async function deliverConversationViaControlChannel(
  conv: Pick<Conversation, 'tmuxSession'>,
  message: string,
  options: {
    source: 'operator' | 'orchestrator'
    deliverAs: ConversationControlDeliverAs
  },
): Promise<void> {
  await sendConversationControlCommand(conv, {
    type: options.deliverAs,
    message,
    source: options.source,
  });
}

/**
 * PAN-3766 follow-up — answer a pi conversation's `ask` modal. The control
 * channel cannot do it: a steer queues behind the modal and is never seen.
 * The answer must drive the modal with keystrokes (see pi-ask-modal.ts).
 */
export async function handleConversationPiAskAnswer(
  rawId: string,
  body: Record<string, unknown>,
  deps: PiAskModalDeps = {},
): Promise<{ body: Record<string, unknown>; status?: number }> {
  try {
    const numericId = Number(rawId);
    const conv = !Number.isNaN(numericId) && /^\d+$/.test(rawId)
      ? getConversationById(numericId)
      : getConversationByName(rawId);
    if (!conv) {
      return { body: { error: 'Conversation not found' }, status: 404 };
    }
    if (!isPiControlChannelHarness(conv.harness ?? 'claude-code')) {
      return { body: { error: 'Not a Pi conversation' }, status: 400 };
    }
    if (conv.status === 'ended') {
      return { body: { error: 'Session has ended — start a new run to interact' }, status: 422 };
    }
    return await answerPiAskModal(conv.tmuxSession, body, {
      ...deps,
      sessionExists: deps.sessionExists ?? tmuxSessionExists,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] pi ask answer failed:', msg);
    return { body: { error: 'Internal server error' }, status: 500 };
  }
}

export interface ConversationThinkingLevelDeps {
  applyLiveEffort?: typeof applyClaudeLiveEffort;
  persistEffort?: typeof setConversationEffort;
}

/**
 * PAN-4255: claude-code has no control channel, so the change is `/effort
 * <level>` typed into the pane. The level is stored only after the transcript
 * confirms it.
 */
async function handleClaudeConversationEffort(
  conv: Conversation,
  body: Record<string, unknown>,
  deps: ConversationThinkingLevelDeps,
): Promise<ReturnType<typeof jsonResponse>> {
  if (conv.status === 'ended') {
    return jsonResponse({ error: 'Session has ended — start a new run to interact' }, { status: 422 });
  }
  const level = body['level'];
  if (!isEffortLevel(level)) return jsonResponse({ error: 'Invalid thinking level' }, { status: 400 });
  if (!conv.claudeSessionId) {
    return jsonResponse({ error: 'The session has no transcript yet; send a message first.' }, { status: 422 });
  }

  const resolved = resolveEffort({ explicit: level, model: conv.model ?? undefined, harness: 'claude-code' });
  const result = await (deps.applyLiveEffort ?? applyClaudeLiveEffort)({
    paneId: conv.tmuxSession,
    workspace: conv.cwd,
    sessionId: conv.claudeSessionId,
    deliveryMethod: resolveConversationDeliveryMethod(conv),
    caller: 'conversation-effort',
  }, resolved.effort);
  if (!result.ok) {
    return jsonResponse({ error: result.error, code: result.code }, { status: LIVE_EFFORT_FAILURE_STATUS[result.code] });
  }
  (deps.persistEffort ?? setConversationEffort)(conv.name, result.effort);
  return jsonResponse({
    ok: true,
    effort: result.effort,
    source: 'explicit',
    ...(resolved.warning ? { warning: resolved.warning } : {}),
  });
}

export async function handleConversationThinkingLevel(
  name: string,
  body: Record<string, unknown>,
  deps: ConversationThinkingLevelDeps = {},
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });

  const harness: RuntimeName = conv.harness ?? 'claude-code';
  if (harness === 'claude-code') return handleClaudeConversationEffort(conv, body, deps);
  const hostTransport = hostTransportFor(harness);
  if (harness !== 'codex' && hostTransport === null && !isPiControlChannelHarness(harness)) {
    return jsonResponse({ error: 'Thinking level control is supported for Claude Code, Codex, ACP, OpenCode, Prime Agent, and Pi conversations' }, { status: 400 });
  }
  if (conv.status === 'ended') {
    return jsonResponse({ error: 'Session has ended — start a new run to interact' }, { status: 422 });
  }

  const isPiFamily = harness !== 'codex' && hostTransport === null;
  // PAN-8570: Pi and Oh My Pi take no level above xhigh, so a higher one is lowered as a start does, never refused.
  const resolved = isPiFamily && isEffortLevel(body['level'])
    ? resolveEffort({ explicit: body['level'], model: conv.model ?? undefined, harness })
    : null;
  const level = isPiFamily
    ? parseThinkingLevel(resolved?.effort ?? body['level'])
    : (isEffortLevel(body['level']) ? body['level'] : null);
  if (!level) return jsonResponse({ error: 'Invalid thinking level' }, { status: 400 });

  if (hostTransport !== null) {
    const result = await postCodexAppServerOp<{ effort: string }>(conv.tmuxSession, { op: 'set-effort', effort: level }, hostTransport);
    setConversationEffort(name, result.effort);
    return jsonResponse({ ok: true, effort: result.effort });
  }
  if (harness === 'codex') {
    // Use the live socket, not a mutable global transport preference.
    await postCodexAppServerOp(conv.tmuxSession, { op: 'set-effort', effort: level });
  } else {
    await sendConversationControlCommand(conv, { type: 'set_thinking_level', level: level as ThinkingLevel });
  }
  setConversationEffort(name, canonicalConversationEffort(level));
  const updated = getConversationByName(name) ?? conv;
  return jsonResponse({ ok: true, effort: updated.effort ?? level, ...(resolved?.warning ? { warning: resolved.warning } : {}) });
}

export async function handleConversationCompact(name: string): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  const refusal = conversationWriteRefusal(conv); if (refusal) return refusal;

  const harness: RuntimeName = conv.harness ?? 'claude-code';
  if (!isPiControlChannelHarness(harness)) {
    return jsonResponse({ error: 'Compact control endpoint is only supported for Pi conversations' }, { status: 400 });
  }
  if (conv.status === 'ended') {
    return jsonResponse({ error: 'Session has ended — start a new run to interact' }, { status: 422 });
  }

  await sendConversationControlCommand(conv, { type: 'compact' });
  return jsonResponse({ ok: true });
}

export async function handleConversationAbort(name: string): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });

  const harness: RuntimeName = conv.harness ?? 'claude-code';
  if (!isPiControlChannelHarness(harness)) {
    return jsonResponse({ error: 'Abort control endpoint is only supported for Pi conversations' }, { status: 400 });
  }
  if (conv.status === 'ended') {
    return jsonResponse({ error: 'Session has ended — start a new run to interact' }, { status: 422 });
  }

  // PAN-8345: ask first, because a key into a dead tmux pane reports success.
  if (!(await conversationHarnessAlive(conv.tmuxSession))) {
    return jsonResponse({
      error: 'Stop reached nobody: no running agent was found in the terminal of this conversation.',
      code: 'no-terminal',
    }, { status: 409 });
  }
  try {
    await (await resolveAgentPaneIo(conv.tmuxSession)).sendKey(PI_CONVERSATION_ABORT_KEY, 'conversation-abort');
  } catch (error: unknown) {
    console.error('[conversations] abort key failed:', error);
    return jsonResponse({
      error: 'Stop may not have reached the agent. Try again, or press Esc in the Terminal tab.',
      code: 'key-not-sent',
    }, { status: 503 });
  }
  return jsonResponse({ ok: true, key: PI_CONVERSATION_ABORT_KEY });
}

export async function handleConversationDeliveryMethod(
  name: string,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  const deliveryMethod = body['deliveryMethod'] ?? body['method'];
  if (deliveryMethod !== 'auto' && deliveryMethod !== 'tmux' && deliveryMethod !== null) {
    return jsonResponse({ error: "deliveryMethod must be 'auto', 'tmux', or null" }, { status: 400 });
  }
  updateConversationDeliveryMethod(name, deliveryMethod as 'auto' | 'tmux' | null);
  return jsonResponse({ ok: true, deliveryMethod });
}

const CODEX_APPROVAL_TOOL_PREFIX = 'codex-approval:';

export async function codexConversationPendingInput(
  conv: Conversation,
  sessionAlive: boolean,
  askedAt: string,
): Promise<{ kinds: PendingInputKind[]; approval?: PendingAskUserQuestionSnapshot }> {
  if (!sessionAlive || getHarnessBehavior(conv.harness).transcriptKind !== 'codex-rollout-jsonl') return { kinds: [] };
  try {
    if (codexUsesAppServerTransport()) {
      const status = await readAppServerStatus(conv.tmuxSession);
      const pending = firstAppServerApproval(status);
      if (!pending) return status.hooksReview ? codexHooksReviewPendingInput(conv.tmuxSession, status.hooksReview, askedAt) : { kinds: [] };
      return {
        kinds: ['permissionRequest'],
        approval: {
          toolUseId: `${CODEX_APPROVAL_TOOL_PREFIX}${conv.tmuxSession}:${pending.id}`,
          askedAt: pending.receivedAt ?? askedAt,
          questions: [{
            question: formatAppServerApprovalQuestion(pending),
            header: 'Codex approval',
            multiSelect: false,
            options: [
              { label: '1. accept' },
              { label: '2. reject' },
            ],
          }],
        },
      };
    }
    const detection = await detectAwaitingInputForAgent(conv.tmuxSession, { isPlanning: false });
    if (!detection) return { kinds: [] };
    if (detection.reason === 'session_resume') return { kinds: ['sessionResume'] };

    const parsed = parseCodexApprovalPrompt(detection.prompt);
    if (parsed) {
      return {
        kinds: ['permissionRequest'],
        approval: {
          toolUseId: `${CODEX_APPROVAL_TOOL_PREFIX}${conv.tmuxSession}`,
          askedAt,
          questions: [{
            question: parsed.detail ? `${parsed.header}\n\n${parsed.detail}` : parsed.header,
            header: isCodexHooksReviewPrompt(parsed.header) ? 'Codex hooks' : 'Codex approval',
            multiSelect: false,
            // PAN-6975: the hook prompt's "Review hooks" opens a TUI screen the dashboard cannot show.
            options: parsed.options
              .filter((o) => !(isCodexHooksReviewPrompt(parsed.header) && /^Review hooks\b/i.test(o.label)))
              .map((o) => ({ label: `${o.number}. ${o.label}` })),
          }],
        },
      };
    }
    return { kinds: ['permissionRequest'] };
  } catch {
    return { kinds: [] };
  }
}

/** PAN-5685: a Herdr-held conversation answers through its Herdr pane; otherwise the tmux keystroke. */
/** Moves from the menu's current row (PAN-6975: the cursor row, not always 1) to `optionNumber`, then Enter. */
async function deliverCodexApprovalChoice(tmuxSession: string, optionNumber: number, selectedNumber: number): Promise<void> {
  const io = await resolveAgentPaneIo(tmuxSession);
  const press = io.backend === 'herdr'
    ? (key: 'Up' | 'Down' | 'Enter') => io.sendKey(key)
    : (key: 'Up' | 'Down' | 'Enter') => Effect.runPromise(sendRawKeystroke(tmuxSession, key, 'codex-approval'));
  const key = optionNumber > selectedNumber ? 'Down' : 'Up';
  for (let i = 0; i < Math.abs(optionNumber - selectedNumber); i += 1) {
    await press(key);
    await new Promise((r) => setTimeout(r, 60));
  }
  await press('Enter');
}

function codexUsesAppServerTransport(): boolean {
  return loadConfigSync().config.codex?.transport !== 'tui';
}

function codexAppServerDecisionForOption(optionNumber: number): 'accept' | 'reject' | null {
  if (optionNumber === 1) return 'accept';
  if (optionNumber === 2) return 'reject';
  return null;
}

function readAppServerStatus(tmuxSession: string): Promise<CodexAppServerStatus> {
  return postCodexAppServerOp<CodexAppServerStatus>(tmuxSession, { op: 'status' });
}

function firstAppServerApproval(status: CodexAppServerStatus): CodexAppServerPendingRequest | null {
  return status.pendingRequests?.find(request => /requestApproval/i.test(request.method)) ?? null;
}

const CODEX_HOOKS_REVIEW_MARK = 'hooks-review:';
const CODEX_HOOKS_OPERATOR_ONLY = 'Only the operator can answer Codex hook trust; an agent token cannot.';

/** PAN-6975: hooks the operator has not trusted, as one pending input answered by Trust or Run without. */
function codexHooksReviewPendingInput(
  tmuxSession: string,
  review: CodexHooksReview,
  askedAt: string,
): { kinds: PendingInputKind[]; approval: PendingAskUserQuestionSnapshot } {
  return {
    kinds: ['permissionRequest'],
    approval: {
      toolUseId: `${CODEX_APPROVAL_TOOL_PREFIX}${tmuxSession}:${CODEX_HOOKS_REVIEW_MARK}${review.id}`,
      askedAt,
      questions: [{
        question: formatCodexHooksReviewQuestion(review),
        header: 'Codex hooks',
        multiSelect: false,
        options: [
          { label: '1. Trust' },
          { label: '2. Run without these hooks' },
        ],
      }],
    },
  };
}

async function answerCodexHooksReview(
  tmuxSession: string,
  reviewId: string,
  optionNumber: number,
  caller: CodexApprovalCaller,
): Promise<ReturnType<typeof jsonResponse>> {
  if (!caller.operator) return jsonResponse({ error: CODEX_HOOKS_OPERATOR_ONLY }, { status: 403 });
  const decision = optionNumber === 1 ? 'trust' : optionNumber === 2 ? 'skip' : null;
  if (!decision) return jsonResponse({ error: 'optionNumber out of range (1-2)' }, { status: 400 });
  const status = await readAppServerStatus(tmuxSession);
  if (status.hooksReview?.id !== reviewId) {
    return jsonResponse({ error: 'Codex hooks changed; refresh pending input before responding' }, { status: 409 });
  }
  const result = await postCodexAppServerOp(tmuxSession, { op: 'hooks-review', decision, reviewId });
  noteOperatorAnswer(`auq:${CODEX_APPROVAL_TOOL_PREFIX}${tmuxSession}:${CODEX_HOOKS_REVIEW_MARK}${reviewId}`);
  return jsonResponse({ ...result, ok: true, optionNumber, decision });
}

function formatAppServerApprovalQuestion(request: CodexAppServerPendingRequest): string {
  const params = asRecord(request.params);
  const command = typeof params.command === 'string' ? params.command : undefined;
  const path = typeof params.path === 'string' ? params.path : undefined;
  if (command) return `Codex requests approval to run:\n\n${command}`;
  if (path) return `Codex requests approval for:\n\n${path}`;
  return `Codex requests approval for ${request.method}`;
}

export async function postCodexAppServerOp<T = Record<string, unknown>>(tmuxSession: string, body: Record<string, unknown>, transport: 'appserver' | HostTransport = 'appserver'): Promise<T> {
  const socketPath = join(getOverdeckHome(), 'sockets', `${transport}-${tmuxSession}.sock`);
  const tokenPath = join(getOverdeckHome(), 'agents', tmuxSession, `${transport}-token`);
  if (!existsSync(socketPath)) throw new Error(`app-server socket missing for ${tmuxSession}`);
  if (!existsSync(tokenPath)) throw new Error(`app-server token missing for ${tmuxSession}`);
  const token = (await readFile(tokenPath, 'utf-8')).trim();
  if (!token) throw new Error(`app-server token missing for ${tmuxSession}`);
  const payload = JSON.stringify(body);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`app-server op timed out after 2000ms`));
      reject(new Error(`app-server op timed out after 2000ms`));
    }, 2_000);
    const finishErr = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const finishOk = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };
    const req = httpRequest(
      {
        socketPath: hostEndpoint(socketPath),
        path: '/',
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          [BRIDGE_TOKEN_HEADER]: token,
        },
      },
      (res) => {
        let responseBody = '';
        res.setEncoding('utf-8');
        res.on('data', chunk => { responseBody += chunk; });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            finishErr(new Error(`app-server op returned HTTP ${status}`));
            return;
          }
          try {
            finishOk(JSON.parse(responseBody) as T);
          } catch (error) {
            finishErr(new Error(`app-server op returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
          }
        });
      },
    );
    req.on('error', finishErr);
    req.write(payload);
    req.end();
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
